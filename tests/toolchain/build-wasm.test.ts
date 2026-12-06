/** @lane scheduled @subject scripts/build-wasm.mjs */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ERROR_REGISTRY } from '../../src/errors.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const BUILD_SCRIPT = resolve(REPO_ROOT, 'scripts/build-wasm.mjs');
const VERIFY_SCRIPT = resolve(REPO_ROOT, 'scripts/verify-wasm.mjs');
const PREBUILT_WASM = resolve(REPO_ROOT, 'runtime/wasm/felucca.wasm');

function publicAbiExports(mod: WebAssembly.Module): string[] {
  return WebAssembly.Module.exports(mod)
    .filter((e) => e.name === 'memory' || e.name.startsWith('fl_'))
    .map((e) => `${e.name}:${e.kind}`)
    .sort();
}

describe('WASM toolchain build & upstream 44.1 kHz parity', () => {
  it('verifies 122/122 upstream 44.1 kHz golden hashes via --verify-upstream', () => {
    const stdout = execFileSync(process.execPath, [BUILD_SCRIPT, '--verify-upstream'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120000,
    });
    const report = JSON.parse(stdout) as {
      ok: boolean;
      upstreamMatched: number;
      upstreamTotal: number;
    };
    expect(report.ok).toBe(true);
    expect(report.upstreamTotal).toBe(122);
    expect(report.upstreamMatched).toBe(122);
  });

  it('rebuilds standalone felucca.wasm with zero imports, matching public ABI exports, and passing verify-wasm', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'felucca-wasm-build-'));
    try {
      const outPath = join(tempDir, 'felucca.wasm');
      const stdout = execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 120000,
      });
      const report = JSON.parse(stdout) as { ok: boolean; outPath: string; bytes: number };
      expect(report.ok).toBe(true);
      expect(report.bytes).toBeGreaterThan(1024);

      const rebuiltBytes = readFileSync(outPath);
      const prebuiltBytes = readFileSync(PREBUILT_WASM);

      const rebuiltMod = await WebAssembly.compile(rebuiltBytes);
      const prebuiltMod = await WebAssembly.compile(prebuiltBytes);

      expect(WebAssembly.Module.imports(rebuiltMod)).toHaveLength(0);

      const rebuiltAbi = publicAbiExports(rebuiltMod);
      const prebuiltAbi = publicAbiExports(prebuiltMod);
      expect(rebuiltAbi).toEqual(prebuiltAbi);
      expect(rebuiltAbi).toContain('fl_set_part_lfo:function');
      expect(rebuiltAbi).toContain('fl_set_part_fx:function');
      expect(rebuiltAbi).toContain('fl_set_fx_params:function');
      expect(rebuiltAbi).toContain('fl_ext_buf:function');
      expect(rebuiltAbi).toContain('fl_render_mix:function');

      const verifyStdout = execFileSync(process.execPath, [VERIFY_SCRIPT, outPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 120000,
      });
      const verifyReport = JSON.parse(verifyStdout) as {
        ok: boolean;
        imports: number;
        engineCount: number;
        presetCount: number;
        drumChokeVerified: boolean;
      };
      expect(verifyReport.ok).toBe(true);
      expect(verifyReport.imports).toBe(0);
      expect(verifyReport.engineCount).toBe(9);
      expect(verifyReport.presetCount).toBe(54);
      expect(verifyReport.drumChokeVerified).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exits 2 with E_USAGE and matching error category on invalid CLI arguments', () => {
    const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--unknown-flag'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(2);
    const parsed = JSON.parse(res.stderr.trim()) as {
      error: { code: string; category: string; retryable: boolean };
    };
    expect(parsed.error.code).toBe('E_USAGE');
    expect(parsed.error.category).toBe(ERROR_REGISTRY.E_USAGE.category);
    expect(parsed.error.retryable).toBe(false);
  });

  it('guards freestanding memset/memcpy in dsp/felucca_host.c for Emscripten compatibility', () => {
    const hostSrc = readFileSync(resolve(REPO_ROOT, 'dsp/felucca_host.c'), 'utf8');
    expect(hostSrc).toMatch(/#if\s+!defined\(__EMSCRIPTEN__\)/);
  });

  it('enforces Python >= 3.14 via FELUCCA_PYTHON and configures Python 3.14 in Ubuntu CI', () => {
    for (const badPython of [join(REPO_ROOT, 'missing-python-314-bin'), process.execPath]) {
      const res = spawnSync(process.execPath, [BUILD_SCRIPT, '--verify-upstream'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, FELUCCA_PYTHON: badPython },
      });
      expect(res.status).toBe(1);
      expect(res.stdout.trim()).toBe('');
      const parsed = JSON.parse(res.stderr.trim()) as {
        error: { code: string; category: string; retryable: boolean; message: string };
      };
      expect(parsed.error.code).toBe('E_TOOLCHAIN');
      expect(parsed.error.category).toBe(ERROR_REGISTRY.E_TOOLCHAIN.category);
      expect(parsed.error.message).toMatch(/3\.14/);
    }

    const pagesWorkflow = readFileSync(resolve(REPO_ROOT, '.github/workflows/pages.yml'), 'utf8');
    expect(pagesWorkflow).toContain('actions/setup-python@v5');
    expect(pagesWorkflow).toMatch(/python-version:\s*['"]3\.14['"]/);
    expect(pagesWorkflow).toContain('FELUCCA_PYTHON:');
  });
});
