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
const PREBUILT_WASM = resolve(REPO_ROOT, 'runtime/wasm/felucca.wasm');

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

  it('rebuilds standalone felucca.wasm with zero imports and identical exports', async () => {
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

      const rebuiltExports = WebAssembly.Module.exports(rebuiltMod)
        .map((e) => `${e.name}:${e.kind}`)
        .sort();
      const prebuiltExports = WebAssembly.Module.exports(prebuiltMod)
        .map((e) => `${e.name}:${e.kind}`)
        .sort();
      expect(rebuiltExports).toEqual(prebuiltExports);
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
});
