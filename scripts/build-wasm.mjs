#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitCodeForError, FeluccaError, formatErrorJson } from '../src/errors.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const HOST_SOURCE = resolve(REPO_ROOT, 'dsp/felucca_host.c');
const DEFAULT_OUT = resolve(REPO_ROOT, 'runtime/wasm/felucca.wasm');
const VENDOR_DIR = resolve(REPO_ROOT, 'vendor/felucca-engines');
const DOCKER_EMSCRIPTEN_IMAGE = 'emscripten/emsdk:3.1.74';

function fail(code, message, hint) {
  const err = new FeluccaError(code, message, hint ? { hint } : {});
  process.stderr.write(`${formatErrorJson(err)}\n`);
  process.exit(exitCodeForError(err));
}

function parseArgs(argv) {
  let outPath = DEFAULT_OUT;
  let verifyUpstream = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const next = argv[++i];
      if (!next) {
        fail('E_USAGE', 'Missing path after --out');
      }
      outPath = resolve(process.cwd(), next);
    } else if (arg === '--verify-upstream') {
      verifyUpstream = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        JSON.stringify({
          usage: 'node scripts/build-wasm.mjs [--out <path>] [--verify-upstream]',
        }) + '\n',
      );
      process.exit(0);
    } else {
      fail('E_USAGE', `Unknown argument: ${arg}`);
    }
  }
  return { outPath, verifyUpstream };
}

function runCmd(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
}

function hasDocker() {
  const res = runCmd('docker', ['info'], { timeout: 15000 });
  return !res.error && res.status === 0;
}

const PYTHON_MIN_CHECK = 'import sys; raise SystemExit(0 if sys.version_info >= (3, 14) else 1)';

function findPython() {
  const envPy = process.env.FELUCCA_PYTHON?.trim();
  if (envPy) {
    const res = runCmd(envPy, ['-c', PYTHON_MIN_CHECK], { timeout: 10000 });
    if (!res.error && res.status === 0) {
      return { bin: envPy, prefix: [] };
    }
    fail(
      'E_TOOLCHAIN',
      `FELUCCA_PYTHON ("${envPy}") is missing or older than Python >= 3.14.`,
      'Install Python >= 3.14 or point FELUCCA_PYTHON at a Python >= 3.14 interpreter.',
    );
  }

  const candidates = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  for (const bin of candidates) {
    const prefix = bin === 'py' ? ['-3'] : [];
    const res = runCmd(bin, [...prefix, '-c', PYTHON_MIN_CHECK], { timeout: 10000 });
    if (!res.error && res.status === 0) {
      return { bin, prefix };
    }
  }
  fail(
    'E_TOOLCHAIN',
    'Python >= 3.14 is required to run gen_engine_tables.py for --verify-upstream.',
    'Install Python >= 3.14 on PATH or set FELUCCA_PYTHON.',
  );
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function buildWithClang(clangBin, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  const args = [
    '--target=wasm32',
    '-O2',
    '-ffp-contract=off',
    '-std=gnu99',
    '-nostdlib',
    '-fno-builtin',
    '-Wl,--no-entry',
    '-Wl,--export-dynamic',
    '-Wl,--initial-memory=16777216',
    '-Wl,-z,stack-size=1048576',
    '-o',
    outPath,
    HOST_SOURCE,
  ];
  return runCmd(clangBin, args, { cwd: REPO_ROOT, timeout: 120000 });
}

function buildWithEmcc(emccBin, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  const args = [
    '-O2',
    '-ffp-contract=off',
    '-std=gnu99',
    '--no-entry',
    '-sSTANDALONE_WASM',
    '-sSTACK_SIZE=1048576',
    '-sINITIAL_MEMORY=16777216',
    '-sFILESYSTEM=0',
    '-o',
    outPath,
    HOST_SOURCE,
  ];
  return runCmd(emccBin, args, { cwd: REPO_ROOT, timeout: 120000 });
}

function buildWithDockerEmcc(outPath) {
  const stageDir = mkdtempSync(join(REPO_ROOT, '.tmp-wasm-'));
  try {
    chmodSync(stageDir, 0o777);
    const stageOut = join(stageDir, 'felucca.wasm');
    const relOut = toPosix(relative(REPO_ROOT, stageOut));
    const args = [
      'run',
      '--rm',
      '-v',
      `${REPO_ROOT}:/work`,
      '-w',
      '/work',
      DOCKER_EMSCRIPTEN_IMAGE,
      'emcc',
      '-O2',
      '-ffp-contract=off',
      '-std=gnu99',
      '--no-entry',
      '-sSTANDALONE_WASM',
      '-sSTACK_SIZE=1048576',
      '-sINITIAL_MEMORY=16777216',
      '-sFILESYSTEM=0',
      '-o',
      relOut,
      'dsp/felucca_host.c',
    ];
    const res = runCmd('docker', args, { cwd: REPO_ROOT, timeout: 180000 });
    if (!res.error && res.status === 0) {
      mkdirSync(dirname(outPath), { recursive: true });
      copyFileSync(stageOut, outPath);
    }
    return res;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function compileWasm(outPath) {
  const attempts = [];
  const rawBackend = process.env.FELUCCA_BACKEND?.trim();

  if (rawBackend) {
    const backend = rawBackend.toLowerCase();
    if (backend === 'clang') {
      const clangBin = process.env.FELUCCA_CLANG || 'clang';
      const res = buildWithClang(clangBin, outPath);
      if (!res.error && res.status === 0) {
        return process.env.FELUCCA_CLANG ? 'env:FELUCCA_CLANG' : 'backend:clang';
      }
      fail(
        'E_TOOLCHAIN',
        `FELUCCA_BACKEND=clang failed (${clangBin}): ${res.stderr || res.error?.message || `exit ${res.status}`}`,
      );
    }
    if (backend === 'emcc') {
      const emccBin = process.env.FELUCCA_EMCC || (process.platform === 'win32' ? 'emcc.bat' : 'emcc');
      const res = buildWithEmcc(emccBin, outPath);
      if (!res.error && res.status === 0) {
        return process.env.FELUCCA_EMCC ? 'env:FELUCCA_EMCC' : 'backend:emcc';
      }
      fail(
        'E_TOOLCHAIN',
        `FELUCCA_BACKEND=emcc failed (${emccBin}): ${res.stderr || res.error?.message || `exit ${res.status}`}`,
      );
    }
    if (backend === 'docker') {
      if (!hasDocker()) {
        fail('E_TOOLCHAIN', 'FELUCCA_BACKEND=docker requested, but Docker is unavailable.');
      }
      const res = buildWithDockerEmcc(outPath);
      if (!res.error && res.status === 0) {
        return `docker:${DOCKER_EMSCRIPTEN_IMAGE}`;
      }
      fail(
        'E_TOOLCHAIN',
        `FELUCCA_BACKEND=docker failed: ${res.stderr || res.error?.message || `exit ${res.status}`}`,
      );
    }
    fail(
      'E_USAGE',
      `Invalid FELUCCA_BACKEND "${rawBackend}" (expected "clang", "emcc", or "docker")`,
    );
  }

  if (process.env.FELUCCA_CLANG) {
    const res = buildWithClang(process.env.FELUCCA_CLANG, outPath);
    if (!res.error && res.status === 0) {
      return 'env:FELUCCA_CLANG';
    }
    fail(
      'E_TOOLCHAIN',
      `FELUCCA_CLANG failed: ${res.stderr || res.error?.message || `exit ${res.status}`}`,
    );
  }

  if (process.env.FELUCCA_EMCC) {
    const res = buildWithEmcc(process.env.FELUCCA_EMCC, outPath);
    if (!res.error && res.status === 0) {
      return 'env:FELUCCA_EMCC';
    }
    fail(
      'E_TOOLCHAIN',
      `FELUCCA_EMCC failed: ${res.stderr || res.error?.message || `exit ${res.status}`}`,
    );
  }

  // Try clang on PATH
  const clangProbe = runCmd('clang', ['--version'], { timeout: 10000 });
  if (!clangProbe.error && clangProbe.status === 0) {
    const res = buildWithClang('clang', outPath);
    if (!res.error && res.status === 0) {
      return 'path:clang';
    }
    attempts.push(`clang: ${(res.stderr || '').trim().slice(0, 200)}`);
  }

  // Try emcc on PATH
  const emccName = process.platform === 'win32' ? 'emcc.bat' : 'emcc';
  const emccProbe = runCmd(emccName, ['--version'], { timeout: 10000 });
  if (!emccProbe.error && emccProbe.status === 0) {
    const res = buildWithEmcc(emccName, outPath);
    if (!res.error && res.status === 0) {
      return 'path:emcc';
    }
    attempts.push(`emcc: ${(res.stderr || '').trim().slice(0, 200)}`);
  }

  // Try Docker emscripten/emsdk:3.1.74
  if (hasDocker()) {
    const res = buildWithDockerEmcc(outPath);
    if (!res.error && res.status === 0) {
      return `docker:${DOCKER_EMSCRIPTEN_IMAGE}`;
    }
    attempts.push(`docker: ${(res.stderr || res.error?.message || '').trim().slice(0, 200)}`);
  }

  fail(
    'E_TOOLCHAIN',
    `No working WASM C compiler found. Attempts: ${attempts.join('; ') || 'none detected'}`,
    'Set FELUCCA_CLANG or FELUCCA_EMCC, install clang/emcc on PATH, or start Docker.',
  );
}

function runUpstreamVerify() {
  const goldenPath = join(VENDOR_DIR, 'tests/golden.txt');
  const feHostSource = join(VENDOR_DIR, 'tests/fe_host.c');
  const genTables = join(VENDOR_DIR, 'tools/gen_engine_tables.py');

  if (!existsSync(goldenPath) || !existsSync(feHostSource) || !existsSync(genTables)) {
    fail('E_TOOLCHAIN', 'Vendored Felucca-Engines files are incomplete under vendor/felucca-engines/');
  }

  const py = findPython();

  const tempDir = mkdtempSync(join(tmpdir(), 'felucca-upstream-'));
  try {
    const tables44 = join(tempDir, 'fe_tables.h');
    const genRes = runCmd(py.bin, [...py.prefix, genTables, '--fs', '44100', tables44], {
      cwd: REPO_ROOT,
      timeout: 30000,
    });
    if (genRes.error || genRes.status !== 0) {
      fail(
        'E_TOOLCHAIN',
        `gen_engine_tables.py failed: ${genRes.stderr || genRes.error?.message || `exit ${genRes.status}`}`,
      );
    }

    const exeName = process.platform === 'win32' ? 'fe_host.exe' : 'fe_host';
    const exePath = join(tempDir, exeName);
    let toolchain = '';
    let runOutput = null;

    const tryNativeDirect = (ccBin, label) => {
      const res = runCmd(ccBin, ['-O2', '-I', tempDir, '-o', exePath, feHostSource], {
        cwd: REPO_ROOT,
        timeout: 60000,
      });
      if (!res.error && res.status === 0 && existsSync(exePath)) {
        const execRes = runCmd(exePath, [], { timeout: 60000 });
        if (!execRes.error && execRes.status === 0) {
          toolchain = label;
          runOutput = execRes.stdout;
          return true;
        }
      }
      return false;
    };

    // 1. Windows MSVC environment + FELUCCA_CLANG (or clang on PATH)
    if (process.platform === 'win32' && process.env.FELUCCA_VCVARS) {
      const clangBin = process.env.FELUCCA_CLANG || 'clang';
      const cmdLine = `call "${process.env.FELUCCA_VCVARS}" >NUL && "${clangBin}" -O2 -I "${tempDir}" -o "${exePath}" "${feHostSource}"`;
      const buildRes = runCmd('cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
        cwd: REPO_ROOT,
        timeout: 90000,
        windowsVerbatimArguments: true,
      });
      if (!buildRes.error && buildRes.status === 0 && existsSync(exePath)) {
        const execRes = runCmd(exePath, [], { timeout: 60000 });
        if (!execRes.error && execRes.status === 0) {
          toolchain = 'env:FELUCCA_VCVARS+FELUCCA_CLANG';
          runOutput = execRes.stdout;
        } else {
          fail(
            'E_TOOLCHAIN',
            `fe_host execution failed: ${execRes.stderr || execRes.error?.message || `exit ${execRes.status}`}`,
          );
        }
      } else {
        fail(
          'E_TOOLCHAIN',
          `Native upstream compile failed with FELUCCA_VCVARS: ${buildRes.stderr || buildRes.stdout || buildRes.error?.message || `exit ${buildRes.status}`}`,
        );
      }
    }

    // 2. Explicit FELUCCA_NATIVE_CC
    if (runOutput === null && process.env.FELUCCA_NATIVE_CC) {
      if (!tryNativeDirect(process.env.FELUCCA_NATIVE_CC, 'env:FELUCCA_NATIVE_CC')) {
        fail('E_TOOLCHAIN', `FELUCCA_NATIVE_CC failed compiling ${feHostSource}`);
      }
    }

    // 3. Native compilers on PATH
    if (runOutput === null) {
      for (const cc of ['cc', 'gcc', 'clang']) {
        const probe = runCmd(cc, ['--version'], { timeout: 10000 });
        if (!probe.error && probe.status === 0) {
          if (tryNativeDirect(cc, `path:${cc}`)) {
            break;
          }
        }
      }
    }

    // 4. Docker fallback (compile and run fe_host natively inside container using host-generated tables44)
    if (runOutput === null && hasDocker()) {
      const dockerScript = [
        'set -e',
        'cc -O2 -I /tables -o /tmp/fe_host vendor/felucca-engines/tests/fe_host.c',
        '/tmp/fe_host',
      ].join(' && ');
      const res = runCmd(
        'docker',
        [
          'run',
          '--rm',
          '-v',
          `${REPO_ROOT}:/work:ro`,
          '-v',
          `${tempDir}:/tables:ro`,
          '-w',
          '/work',
          DOCKER_EMSCRIPTEN_IMAGE,
          'bash',
          '-lc',
          dockerScript,
        ],
        { cwd: REPO_ROOT, timeout: 180000 },
      );
      if (!res.error && res.status === 0) {
        toolchain = `docker:${DOCKER_EMSCRIPTEN_IMAGE}`;
        runOutput = res.stdout;
      }
    }

    if (runOutput === null) {
      fail(
        'E_TOOLCHAIN',
        'Unable to compile and run upstream tests/fe_host.c.',
        'Set FELUCCA_VCVARS + FELUCCA_CLANG on Windows, set FELUCCA_NATIVE_CC, install cc/gcc/clang, or start Docker.',
      );
    }

    const expectedLines = readFileSync(goldenPath, 'utf8')
      .replace(/\r\n/g, '\n')
      .trimEnd()
      .split('\n');
    const actualLines = runOutput
      .replace(/\r\n/g, '\n')
      .trimEnd()
      .split('\n');

    if (expectedLines.length !== actualLines.length) {
      fail(
        'E_DSP_VERIFY',
        `Upstream golden line count mismatch: expected ${expectedLines.length}, got ${actualLines.length}`,
      );
    }

    let matched = 0;
    const mismatches = [];
    for (let i = 0; i < expectedLines.length; i++) {
      if (expectedLines[i] === actualLines[i]) {
        matched++;
      } else if (mismatches.length < 5) {
        mismatches.push(`line ${i + 1}: expected "${expectedLines[i]}", got "${actualLines[i]}"`);
      }
    }

    if (matched !== expectedLines.length) {
      fail(
        'E_DSP_VERIFY',
        `Upstream 44.1 kHz parity failed (${matched}/${expectedLines.length}): ${mismatches.join('; ')}`,
      );
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        toolchain,
        upstreamMatched: matched,
        upstreamTotal: expectedLines.length,
      }) + '\n',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  const { outPath, verifyUpstream } = parseArgs(process.argv.slice(2));
  if (verifyUpstream) {
    runUpstreamVerify();
    return;
  }

  const toolchain = await compileWasm(outPath);
  const wasmBytes = readFileSync(outPath);
  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length > 0) {
    fail(
      'E_WASM',
      `Built WASM has ${imports.length} unexpected import(s): ${imports.map((i) => `${i.module}.${i.name}`).join(', ')}`,
    );
  }
  const exports = WebAssembly.Module.exports(mod)
    .map((e) => e.name)
    .sort();

  process.stdout.write(
    JSON.stringify({
      ok: true,
      toolchain,
      outPath,
      bytes: statSync(outPath).size,
      imports: imports.length,
      exports,
    }) + '\n',
  );
}

main().catch((err) => {
  fail('E_TOOLCHAIN', err instanceof Error ? err.message : String(err));
});
