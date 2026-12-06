// @ts-nocheck -- plain Node ESM script shared by setup and the skill launcher; exercised by tests/managed-runtime.test.ts
// Shared by setup and the skill launcher. Runtime selection never uses PATH.
// Setup copies the runtime files to ~/.agent-felucca/releases/<key> (or AGENT_FELUCCA_HOME),
// installs production npm dependencies there, verifies standalone felucca.wasm in Node 24
// (zero Docker or C compiler required), and writes a receipt. Skills run the launcher only.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';

const NAME = 'agent-felucca';
const RUNTIME_FILES = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'src',
  'scripts',
  'runtime',
  'templates',
  '.claude-plugin/plugin.json',
];
const RECEIPT = 'managed-install.json';
const TEXT = /\.(?:[cm]?[jt]s|json|html|css|svg|txt|py|md)$/;

export const managedHome = () =>
  resolve(process.env.AGENT_FELUCCA_HOME || join(homedir(), '.agent-felucca'));

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const samePath = (a, b) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const inside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

function canonical(path) {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) return path;
  return join(canonical(parent), basename(path));
}

function runtimeFiles(root) {
  const paths = [];
  function visit(name) {
    const fullPath = join(root, name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Runtime source must not contain symlinks: ${fullPath}`);
    }
    if (stat.isDirectory()) {
      for (const child of readdirSync(fullPath).sort()) {
        visit(`${name}/${child}`);
      }
    } else if (stat.isFile()) {
      paths.push(name);
    }
  }
  for (const name of RUNTIME_FILES) visit(name);
  return paths;
}

export function describeSource(source) {
  source = realpathSync(source);
  const pkg = readJson(join(source, 'package.json'));
  if (pkg.name !== NAME || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version)) {
    throw new Error(`Invalid ${NAME} package/version`);
  }
  const pluginPath = join(source, '.claude-plugin', 'plugin.json');
  if (existsSync(pluginPath)) {
    const plugin = readJson(pluginPath);
    if (plugin.name !== pkg.name || plugin.version !== pkg.version) {
      throw new Error('Plugin and CLI package version mismatch');
    }
  }
  const lock = readJson(join(source, 'package-lock.json'));
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    throw new Error('Package and lockfile version mismatch');
  }
  const files = runtimeFiles(source);
  const hash = createHash('sha256');
  for (const name of files) {
    const bytes = readFileSync(join(source, name));
    // Git checkouts can change CRLF on text files. Normalize text, fingerprint binaries (.wasm) verbatim.
    const content = TEXT.test(name) ? bytes.toString('utf8').replaceAll('\r\n', '\n') : bytes;
    hash.update(name).update('\0').update(content).update('\0');
  }
  const fingerprint = hash.digest('hex');
  const key = `${pkg.version}-${fingerprint.slice(0, 16)}-${process.platform}-${process.arch}-${process.versions.modules}`;
  return { source, name: pkg.name, version: pkg.version, fingerprint, key, files };
}

function location(source, home) {
  const expected = describeSource(source);
  home = canonical(resolve(home));
  if (inside(expected.source, home) || inside(home, expected.source)) {
    throw new Error(
      'Managed installation must be outside the plugin/checkout, in a separate directory',
    );
  }
  const root = join(home, 'releases', expected.key);
  if (!inside(home, canonical(root))) {
    throw new Error('Managed release resolves outside its installation home');
  }
  return { ...expected, home, root, cli: join(root, 'scripts', 'felucca.mjs') };
}

export function resolveRuntime(source, { home = managedHome() } = {}) {
  const runtime = location(source, home);
  const receiptPath = join(runtime.root, RECEIPT);
  if (!existsSync(receiptPath)) {
    throw new Error(
      `Managed CLI ${runtime.version} is missing. Run the felucca-setup skill (node "${join(runtime.source, 'scripts', 'setup.js')}").`,
    );
  }
  const receipt = readJson(receiptPath);
  if (
    receipt.fingerprint !== runtime.fingerprint ||
    receipt.key !== runtime.key ||
    describeSource(runtime.root).fingerprint !== runtime.fingerprint
  ) {
    throw new Error(
      `Managed runtime modified or version mismatch at ${runtime.root}. Move this managed release aside and rerun felucca-setup.`,
    );
  }
  return runtime;
}

function npmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const entry of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    candidates.push(join(entry, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    const npm = join(entry, 'npm');
    if (existsSync(npm)) {
      try {
        candidates.push(realpathSync(npm));
      } catch {
        // Ignore broken PATH symlinks.
      }
    }
  }
  const found = candidates.find((p) => p && p.endsWith('npm-cli.js') && existsSync(p));
  if (!found) {
    throw new Error('Cannot locate npm-cli.js. Install Node.js with npm, then rerun felucca-setup.');
  }
  return found;
}

export function runNpm(args, { cwd, progress = false } = {}) {
  try {
    return (
      execFileSync(process.execPath, [npmCli(), ...args], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        stdio: progress ? ['ignore', 2, 2] : ['ignore', 'pipe', 'pipe'],
      })?.trim() || ''
    );
  } catch (error) {
    throw new Error(`npm ${args.join(' ')} failed: ${error.stderr || error.message}`);
  }
}

const nodeExec = (root, code) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: root,
    windowsHide: true,
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();

/** Verify Node 24+, production dependencies, and zero-import standalone felucca.wasm instantiation. */
export function checkDependencies(root) {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 24) {
    throw new Error(
      `agent-felucca runs TypeScript directly and needs Node 24 or newer; this is Node ${process.versions.node}`,
    );
  }
  const checkCode = [
    "await import('zod');",
    "await import('commander');",
    "const { readFileSync } = await import('node:fs');",
    "const bytes = readFileSync('runtime/wasm/felucca.wasm');",
    'const mod = await WebAssembly.compile(bytes);',
    'const imports = WebAssembly.Module.imports(mod);',
    "if (imports.length !== 0) throw new Error('felucca.wasm must have zero imports, found ' + imports.length);",
    'const inst = await WebAssembly.instantiate(mod, {});',
    'const rate = inst.exports.fl_init(48000);',
    'const count = inst.exports.fl_engine_count();',
    "if (rate !== 48000 || count !== 9) throw new Error('Unexpected WASM init result: rate=' + rate + ', count=' + count);",
    "console.log('ok');",
  ].join(' ');
  const out = nodeExec(root, checkCode);
  if (out !== 'ok') {
    throw new Error(`Runtime dependency/WASM check failed: ${out}`);
  }
}

function isDeadProcessLock(lockPath) {
  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch {
    return false;
  }
  if (!raw || raw.trim().length === 0) {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  const pid = parsed?.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return Boolean(err && err.code === 'ESRCH');
  }
}

export function installRuntime(
  source,
  {
    home = managedHome(),
    npm = runNpm,
    checkDependencies: check = checkDependencies,
    link = !process.env.AGENT_FELUCCA_HOME,
  } = {},
) {
  const runtime = location(source, home);
  mkdirSync(runtime.home, { recursive: true });
  const lock = join(runtime.home, 'setup.lock');
  const lockBusyError = () =>
    new Error(
      `Another setup may be running (${lock}). Remove a stale lock only after confirming no setup is active.`,
    );
  let fd;
  try {
    fd = openSync(lock, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') {
      if (!isDeadProcessLock(lock)) {
        throw lockBusyError();
      }
      try {
        unlinkSync(lock);
      } catch (unlinkErr) {
        if (unlinkErr.code !== 'ENOENT') {
          throw lockBusyError();
        }
      }
      try {
        fd = openSync(lock, 'wx');
      } catch (retryErr) {
        if (retryErr.code === 'EEXIST') {
          throw lockBusyError();
        }
        throw retryErr;
      }
    } else {
      throw error;
    }
  }
  let stage;
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
    if (!existsSync(runtime.root)) {
      const releases = join(runtime.home, 'releases');
      mkdirSync(releases, { recursive: true });
      stage = mkdtempSync(join(releases, '.install-'));
      for (const name of runtime.files) {
        mkdirSync(dirname(join(stage, name)), { recursive: true });
        copyFileSync(join(runtime.source, name), join(stage, name));
      }
      npm(['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: stage, progress: true });
      check(stage);
      if (describeSource(stage).fingerprint !== runtime.fingerprint) {
        throw new Error('Runtime source changed during installation; rerun setup');
      }
      writeFileSync(
        join(stage, RECEIPT),
        JSON.stringify(
          { key: runtime.key, version: runtime.version, fingerprint: runtime.fingerprint },
          null,
          2,
        ),
      );
      renameSync(stage, runtime.root);
      stage = undefined;
    } else {
      resolveRuntime(source, { home });
      try {
        check(runtime.root);
      } catch {
        npm(['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: runtime.root, progress: true });
        check(runtime.root);
      }
    }

    if (link) {
      try {
        npm(['link', '--omit=dev', '--no-audit', '--no-fund'], {
          cwd: runtime.root,
          progress: true,
        });
      } catch (error) {
        runtime.linkWarning = `Optional global npm link skipped: ${error.message}`;
      }
    }
    return runtime;
  } finally {
    closeSync(fd);
    if (stage && existsSync(stage) && inside(join(runtime.home, 'releases'), realpathSync(stage))) {
      rmSync(stage, { recursive: true, force: true });
    }
    if (existsSync(lock)) {
      unlinkSync(lock);
    }
  }
}

export function inspectInstallation(
  source,
  { home = managedHome(), npm = runNpm, checkDependencies: check = checkDependencies } = {},
) {
  const expected = location(source, home);
  const report = {
    ok: false,
    pluginVersion: expected.version,
    cliVersion: null,
    runtimeRoot: expected.root,
    fingerprint: expected.fingerprint,
    linked: false,
    dependencies: false,
    wasm: false,
    errors: [],
  };
  try {
    const runtime = resolveRuntime(source, { home });
    report.cliVersion = runtime.version;
    check(runtime.root);
    report.dependencies = true;
    report.wasm = true;

    try {
      const globalRoot = npm(['root', '--global'], { cwd: runtime.root });
      const linked = join(globalRoot, NAME);
      report.linkedRoot = existsSync(linked) ? realpathSync(linked) : null;
      report.linked =
        !!report.linkedRoot && samePath(report.linkedRoot, realpathSync(runtime.root));
      const prefix = npm(['prefix', '--global'], { cwd: runtime.root });
      report.pathDirectory = process.platform === 'win32' ? prefix : join(prefix, 'bin');
      report.pathConfigured = (process.env.PATH || '')
        .split(delimiter)
        .filter(Boolean)
        .some((p) => samePath(resolve(p), resolve(report.pathDirectory)));
      if (!report.pathConfigured) {
        report.pathHint = `Add ${report.pathDirectory} to your user PATH for the optional bare felucca command. Skills use the checked launcher regardless of PATH.`;
      }
    } catch {
      // Optional global npm link inspection is non-fatal when isolated or without global npm prefix.
      report.linked = false;
    }
  } catch (error) {
    report.errors.push(error.message);
  }
  report.ok = report.dependencies && report.wasm && report.errors.length === 0;
  return report;
}
