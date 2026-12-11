import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseWavHeader } from '../../src/audio/wav.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const CLI_BIN = join(REPO_ROOT, 'scripts', 'felucca.mjs');
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  out: unknown;
  err: {
    code: string;
    category: string;
    retryable: boolean;
    message: string;
    pointer?: string;
    hint?: string;
    received?: unknown;
  } | null;
}

function runCli(args: string[], cwd = REPO_ROOT, timeout = 30_000): CliRunResult {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  });

  let out: unknown = undefined;
  if (res.stdout.trim().length > 0) {
    try {
      out = JSON.parse(res.stdout);
    } catch {
      out = undefined;
    }
  }

  let err: CliRunResult['err'] = null;
  if (res.stderr.trim().length > 0) {
    try {
      const parsed = JSON.parse(res.stderr.trim()) as { error?: CliRunResult['err'] };
      err = parsed.error ?? null;
    } catch {
      err = null;
    }
  }

  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    out,
    err,
  };
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('felucca CLI', () => {
  it('capabilities returns schema versions, version 0.2.0, sampleRate 48000, all 9 built-in engines, WASM sha256, commands, and errorCodes', () => {
    const res = runCli(['capabilities']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr.trim()).toBe('');

    const payload = res.out as Record<string, unknown>;
    expect(payload).toBeDefined();
    expect(payload.version).toBe('0.4.0');
    expect(payload.sampleRate).toBe(48000);
    expect(payload.schemas).toEqual(['felucca/patch@1', 'felucca/pattern@1', 'felucca/arrangement@1']);
    expect(payload.wasmSha256).toMatch(/^[0-9a-f]{64}$/);

    const engines = payload.engines as Array<{ id: string; name: string }>;
    expect(engines.map((e) => e.name)).toEqual([
      'ANALOG',
      'PHASE',
      'LOFI',
      'TRIO',
      'WHEEL',
      'NOISE',
      'FM6',
      'PHYS',
      'DRUM',
    ]);

    const commands = payload.commands as Array<{ name: string }>;
    const commandNames = commands.map((c) => c.name);
    for (const expected of [
      'capabilities',
      'engines',
      'render',
      'check',
      'engine new',
      'engine check',
      'preview',
    ]) {
      expect(commandNames).toContain(expected);
    }

    const errorCodes = payload.errorCodes as string[];
    expect(errorCodes).toEqual(
      expect.arrayContaining([
        'E_USAGE',
        'E_SCHEMA',
        'E_NOT_FOUND',
        'E_CONFLICT',
        'E_TOOLCHAIN',
        'E_DSP_VERIFY',
        'E_WASM',
        'E_INTERNAL',
      ]),
    );
  });

  it('supports global --pretty formatting on stdout', () => {
    const compact = runCli(['capabilities']);
    const pretty = runCli(['--pretty', 'capabilities']);
    expect(compact.status).toBe(0);
    expect(pretty.status).toBe(0);
    expect(compact.stdout.trim().split('\n')).toHaveLength(1);
    expect(pretty.stdout.trim().split('\n').length).toBeGreaterThan(10);
    expect(pretty.out).toEqual(compact.out);
  });

  it('engines lists all 9 built-in engines with 8 params and 54 factory presets, and supports single-engine lookup', () => {
    const listRes = runCli(['engines']);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listPayload = listRes.out as {
      count: number;
      engines: Array<{ id: string; name: string; params: unknown[]; presets: unknown[] }>;
    };
    expect(listPayload.count).toBe(9);
    expect(listPayload.engines).toHaveLength(9);
    let totalPresets = 0;
    for (const eng of listPayload.engines) {
      expect(eng.params).toHaveLength(8);
      expect(eng.presets.length).toBeGreaterThan(0);
      totalPresets += eng.presets.length;
    }
    expect(totalPresets).toBe(54);

    for (const expectedName of ['ANALOG', 'FM6', 'PHYS', 'DRUM']) {
      const singleRes = runCli(['engines', expectedName]);
      expect(singleRes.status, singleRes.stderr).toBe(0);
      const single = singleRes.out as { id: string; name: string; params: unknown[]; presets: unknown[] };
      expect(single.name).toBe(expectedName);
      expect(single.params).toHaveLength(8);
      expect(single.presets.length).toBeGreaterThan(0);
    }

    const missingRes = runCli(['engines', 'NO_SUCH_ENGINE']);
    expect(missingRes.status).toBe(1);
    expect(missingRes.stdout.trim()).toBe('');
    expect(missingRes.stderr.trim().split('\n')).toHaveLength(1);
    expect(missingRes.err?.code).toBe('E_NOT_FOUND');
    expect(missingRes.err?.category).toBe('not_found');
  });

  it('renders examples/synth-quartet.pattern.json to canonical 48 kHz float32 WAV with --manifest sidecar', () => {
    const dir = makeTempDir('felucca-cli-render-');
    const outWav = join(dir, 'quartet.wav');
    const patternPath = join(EXAMPLES_DIR, 'synth-quartet.pattern.json');

    const res = runCli(['render', patternPath, '--out', outWav, '--manifest']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr.trim()).toBe('');

    const payload = res.out as Record<string, unknown>;
    expect(payload.sampleRate).toBe(48000);
    expect(payload.channels).toBe(2);
    expect(payload.format).toBe('float32');
    expect(payload.clippedSamples).toBe(0);
    expect(payload.nonSilent).toBe(true);
    expect(existsSync(outWav)).toBe(true);
    expect(existsSync(`${outWav}.json`)).toBe(true);

    const header = parseWavHeader(readFileSync(outWav));
    expect(header.audioFormat).toBe(3); // IEEE float
    expect(header.channels).toBe(2);
    expect(header.sampleRate).toBe(48000);
    expect(header.bitsPerSample).toBe(32);

    const sidecar = JSON.parse(readFileSync(`${outWav}.json`, 'utf8')) as Record<string, unknown>;
    expect(sidecar.sampleRate).toBe(48000);
    expect(sidecar.format).toBe('float32');
    expect(sidecar.nonSilent).toBe(true);
  });

  it('renders pcm16 when --format pcm16 is specified and rejects unknown keys with E_SCHEMA + pointer without writing WAV', () => {
    const dir = makeTempDir('felucca-cli-fmt-');
    const pcmWav = join(dir, 'acid.wav');
    const patchPath = join(EXAMPLES_DIR, 'analog-acid.patch.json');

    const pcmRes = runCli(['render', patchPath, '--out', pcmWav, '--format', 'pcm16']);
    expect(pcmRes.status, pcmRes.stderr).toBe(0);
    expect((pcmRes.out as Record<string, unknown>).format).toBe('pcm16');
    const header = parseWavHeader(readFileSync(pcmWav));
    expect(header.audioFormat).toBe(1);
    expect(header.bitsPerSample).toBe(16);

    const badWav = join(dir, 'bad.wav');
    const badJson = join(EXAMPLES_DIR, 'invalid-unknown-key.json');
    const badRes = runCli(['render', badJson, '--out', badWav]);
    expect(badRes.status).toBe(1);
    expect(badRes.stdout.trim()).toBe('');
    expect(badRes.stderr.trim().split('\n')).toHaveLength(1);
    expect(badRes.err?.code).toBe('E_SCHEMA');
    expect(badRes.err?.pointer).toBe('/unexpectedKnob');
    expect(existsSync(badWav)).toBe(false);
  });

  it('check validates and renders in memory without writing a WAV file', () => {
    const patchPath = join(EXAMPLES_DIR, 'analog-acid.patch.json');
    const res = runCli(['check', patchPath]);
    expect(res.status, res.stderr).toBe(0);

    const payload = res.out as Record<string, unknown>;
    expect(payload.ok).toBe(true);
    expect(payload.finite).toBe(true);
    expect(payload.nonSilent).toBe(true);
    expect(payload.sampleRate).toBe(48000);
    expect(typeof payload.samplePeakDb).toBe('number');
    expect(typeof payload.rmsDb).toBe('number');
    expect(typeof payload.dcOffset).toBe('number');

    const badRes = runCli(['check', join(EXAMPLES_DIR, 'invalid-unknown-key.json')]);
    expect(badRes.status).toBe(1);
    expect(badRes.err?.code).toBe('E_SCHEMA');
    expect(badRes.err?.pointer).toBe('/unexpectedKnob');
  });

  it('checks all v0.2 showcase spotlights and groovebox patterns and renders a pattern with DRUM aliases, FM6, PHYS, LFO, and send FX', () => {
    for (const rel of [
      'spot-fm6.patch.json',
      'spot-phys.patch.json',
      'spot-drum.patch.json',
      'neon-groovebox.pattern.json',
      'silk-road-resonator.pattern.json',
    ]) {
      const checkRes = runCli(['check', join(EXAMPLES_DIR, 'showcase', rel)]);
      expect(checkRes.status, `${rel}: ${checkRes.stderr}`).toBe(0);
      const metrics = checkRes.out as {
        ok: boolean;
        finite: boolean;
        nonSilent: boolean;
        clippedSamples: number;
        samplePeakDb: number;
      };
      expect(metrics.ok).toBe(true);
      expect(metrics.finite).toBe(true);
      expect(metrics.nonSilent).toBe(true);
      expect(metrics.clippedSamples).toBe(0);
      expect(metrics.samplePeakDb).toBeLessThanOrEqual(-1.0);
    }

    const dir = makeTempDir('felucca-cli-v02-e2e-');
    const patPath = join(dir, 'expressive.pattern.json');
    const outWav = join(dir, 'expressive.wav');
    writeFileSync(
      patPath,
      JSON.stringify({
        schema: 'felucca/pattern@1',
        name: 'CLI Expressive Groovebox Test',
        bpm: 122,
        fx: {
          delaySync: '3/16',
          delayFeedback: 48,
          reverbSize: 70,
          reverbDamp: 35,
        },
        tracks: {
          drums: {
            engine: 'DRUM',
            preset: 'CLUB 909',
            gainDb: 0,
            sends: { reverb: 14 },
            steps: [
              { note: 'kick', vel: 120 },
              { note: 'chh', vel: 84 },
              { note: 'ohh', vel: 92 },
              { note: 'chh', vel: 86 },
              { notes: ['snare', 'clap'], vel: 114 },
              { note: 'chh', vel: 82 },
              { note: 'kick', vel: 112 },
              { note: 'perc', vel: 88 },
            ],
          },
          bass: {
            engine: 'FM6',
            preset: 'DX BASS',
            mono: true,
            gainDb: -2,
            lfo: { wave: 'tri', sync: '1/8', depth: 18, target: 'INDEX' },
            sends: { chorus: 18 },
            steps: [
              { note: 'C2', vel: 112, gate: 0.8 },
              null,
              { note: 'C2', vel: 96, gate: 0.6 },
              { note: 'Eb2', vel: 104, gate: 0.75 },
              { note: 'F2', vel: 110, gate: 0.85 },
              null,
              { note: 'G2', vel: 108, gate: 0.8 },
              null,
            ],
          },
          pluck: {
            engine: 'PHYS',
            preset: 'KOTO',
            gainDb: -3,
            pan: 0.25,
            lfo: { wave: 'sine', rateHz: 5.2, depth: 0.2, target: 'pitch' },
            sends: { delay: 38, reverb: 52 },
            steps: [
              { note: 'C4', vel: 102 },
              null,
              { note: 'G4', vel: 96 },
              { note: 'Bb4', vel: 104 },
              null,
              { note: 'C5', vel: 108 },
              { note: 'G4', vel: 92 },
              null,
            ],
          },
        },
      }),
      'utf8',
    );

    const renderRes = runCli(['render', patPath, '--out', outWav, '--manifest']);
    expect(renderRes.status, renderRes.stderr).toBe(0);
    const payload = renderRes.out as {
      sampleRate: number;
      nonSilent: boolean;
      clippedSamples: number;
      samplePeakDb: number;
    };
    expect(payload.sampleRate).toBe(48000);
    expect(payload.nonSilent).toBe(true);
    expect(payload.clippedSamples).toBe(0);
    expect(payload.samplePeakDb).toBeLessThanOrEqual(-1.0);
    expect(existsSync(outWav)).toBe(true);
    expect(existsSync(`${outWav}.json`)).toBe(true);
  });

  it('scaffolds, DSP-verifies, lists, checks, and renders a custom JS engine end-to-end and fails broken engines with E_DSP_VERIFY', () => {
    const dir = makeTempDir('felucca-cli-custom-');
    const customDir = join(dir, 'custom');

    const newRes = runCli(['engine', 'new', 'test-bell', '--dir', customDir]);
    expect(newRes.status, newRes.stderr).toBe(0);
    const engineFile = join(customDir, 'test-bell.engine.mjs');
    const patchFile = join(customDir, 'test-bell.patch.json');
    expect(existsSync(engineFile)).toBe(true);
    expect(existsSync(patchFile)).toBe(true);

    // Refuses overwrite without --force
    const conflictRes = runCli(['engine', 'new', 'test-bell', '--dir', customDir]);
    expect(conflictRes.status).toBe(1);
    expect(conflictRes.err?.code).toBe('E_CONFLICT');

    // DSP check passes
    const checkEngRes = runCli(['engine', 'check', engineFile]);
    expect(checkEngRes.status, checkEngRes.stderr).toBe(0);
    const checkReport = checkEngRes.out as { ok: boolean; id: string; cases: Array<{ deterministic: boolean }> };
    expect(checkReport.ok).toBe(true);
    expect(checkReport.id).toBe('test-bell');
    expect(checkReport.cases.every((c) => c.deterministic)).toBe(true);

    // Appears in engines with --engine and --engines-dir
    const withEngine = runCli(['engines', 'test-bell', '--engine', engineFile]);
    expect(withEngine.status, withEngine.stderr).toBe(0);
    expect((withEngine.out as { id: string; kind: string }).kind).toBe('js');

    const withDir = runCli(['engines', '--engines-dir', customDir]);
    expect(withDir.status, withDir.stderr).toBe(0);
    expect((withDir.out as { count: number }).count).toBe(10);

    // Renders custom patch with --engine
    const bellWav = join(dir, 'bell.wav');
    const renderRes = runCli(['render', patchFile, '--engine', engineFile, '--out', bellWav]);
    expect(renderRes.status, renderRes.stderr).toBe(0);
    expect((renderRes.out as { nonSilent: boolean }).nonSilent).toBe(true);
    expect(existsSync(bellWav)).toBe(true);

    // Broken custom engine returning NaN fails with E_DSP_VERIFY
    const brokenFile = join(dir, 'broken-nan.engine.mjs');
    writeFileSync(
      brokenFile,
      `export default {
  id: 'broken-nan',
  name: 'BROKEN NAN',
  params: [{ index: 7, label: 'GAIN', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render(outL, outR, n) {
        for (let i = 0; i < n; i++) {
          outL[i] = Number.NaN;
          outR[i] = 0;
        }
      },
    };
  },
};
`,
      'utf8',
    );
    const brokenRes = runCli(['engine', 'check', brokenFile]);
    expect(brokenRes.status).toBe(1);
    expect(brokenRes.err?.code).toBe('E_DSP_VERIFY');
  });

  it('exits 2 with one-line E_USAGE JSON on stderr for invalid commands or missing required flags', () => {
    const unknownCmd = runCli(['definitely-not-a-command']);
    expect(unknownCmd.status).toBe(2);
    expect(unknownCmd.stdout.trim()).toBe('');
    expect(unknownCmd.stderr.trim().split('\n')).toHaveLength(1);
    expect(unknownCmd.err?.code).toBe('E_USAGE');
    expect(unknownCmd.err?.category).toBe('usage');

    const missingOut = runCli(['render', join(EXAMPLES_DIR, 'analog-acid.patch.json')]);
    expect(missingOut.status).toBe(2);
    expect(missingOut.err?.code).toBe('E_USAGE');

    const badFormat = runCli([
      'render',
      join(EXAMPLES_DIR, 'analog-acid.patch.json'),
      '--out',
      join(makeTempDir('felucca-cli-badfmt-'), 'x.wav'),
      '--format',
      'mp3',
    ]);
    expect(badFormat.status).toBe(2);
    expect(badFormat.err?.code).toBe('E_USAGE');
  });

  it('preview rejects contradictory --token and --no-token flags in either order with exit 2 and E_USAGE', () => {
    const dir = makeTempDir('felucca-cli-token-conflict-');
    const wavPath = join(dir, 'acid.wav');
    const renderRes = runCli([
      'render',
      join(EXAMPLES_DIR, 'analog-acid.patch.json'),
      '--out',
      wavPath,
    ]);
    expect(renderRes.status, renderRes.stderr).toBe(0);

    const tokenFirst = runCli(
      [
        'preview',
        wavPath,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--token',
        'secret-token-1234',
        '--no-token',
      ],
      REPO_ROOT,
      3_000,
    );
    expect(tokenFirst.status).toBe(2);
    expect(tokenFirst.stdout.trim()).toBe('');
    expect(tokenFirst.stderr.trim().split('\n')).toHaveLength(1);
    expect(tokenFirst.err?.code).toBe('E_USAGE');
    expect(tokenFirst.err?.category).toBe('usage');

    const noTokenFirst = runCli(
      [
        'preview',
        wavPath,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--no-token',
        '--token',
        'secret-token-1234',
      ],
      REPO_ROOT,
      3_000,
    );
    expect(noTokenFirst.status).toBe(2);
    expect(noTokenFirst.stdout.trim()).toBe('');
    expect(noTokenFirst.stderr.trim().split('\n')).toHaveLength(1);
    expect(noTokenFirst.err?.code).toBe('E_USAGE');
    expect(noTokenFirst.err?.category).toBe('usage');
  });

  it('documents the trusted local JS/TS execution boundary in CLI help', () => {
    const helpRes = runCli(['engine', '--help']);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toMatch(/trusted/i);
    expect(helpRes.stdout).toMatch(/in-process/i);
  });

  it('preview starts plain-HTTP server, prints JSON metadata, serves HTML/API/Range WAV, and stops cleanly', async () => {
    const dir = makeTempDir('felucca-cli-preview-');
    const wavPath = join(dir, 'quartet.wav');
    const renderRes = runCli([
      'render',
      join(EXAMPLES_DIR, 'synth-quartet.pattern.json'),
      '--out',
      wavPath,
      '--manifest',
    ]);
    expect(renderRes.status, renderRes.stderr).toBe(0);
    const wavBytes = readFileSync(wavPath);

    const child = spawn(
      process.execPath,
      [CLI_BIN, 'preview', wavPath, '--host', '127.0.0.1', '--port', '0', '--no-token'],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    try {
      const firstLine = await new Promise<string>((resolveLine, rejectLine) => {
        let buf = '';
        const timer = setTimeout(() => rejectLine(new Error('Timed out waiting for preview JSON')), 10_000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            resolveLine(buf.slice(0, nl));
          }
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          rejectLine(new Error(`Preview process exited prematurely with code ${String(code)}`));
        });
      });

      const info = JSON.parse(firstLine) as {
        url: string;
        host: string;
        port: number;
        tokenEnabled: boolean;
        tracks: Array<{ id: number; basename: string }>;
      };
      expect(info.host).toBe('127.0.0.1');
      expect(info.port).toBeGreaterThan(0);
      expect(info.tokenEnabled).toBe(false);
      expect(info.url).toBe(`http://127.0.0.1:${info.port}/`);
      expect(info.tracks).toHaveLength(1);
      expect(info.tracks[0].basename).toBe('quartet.wav');

      const htmlRes = await fetch(info.url);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-type')).toContain('text/html');
      expect(await htmlRes.text()).toContain('quartet.wav');

      const tracksRes = await fetch(`${info.url}api/tracks`);
      expect(tracksRes.status).toBe(200);
      const tracksJson = (await tracksRes.json()) as { count: number };
      expect(tracksJson.count).toBe(1);

      const rangeRes = await fetch(`${info.url}audio/0`, { headers: { Range: 'bytes=0-43' } });
      expect(rangeRes.status).toBe(206);
      const partial = Buffer.from(await rangeRes.arrayBuffer());
      expect(partial.equals(wavBytes.subarray(0, 44))).toBe(true);

      const badRes = await fetch(`${info.url}audio/999`);
      expect(badRes.status).toBe(404);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.killed) {
          child.once('exit', () => resolveExit());
          setTimeout(() => resolveExit(), 2000);
        } else {
          resolveExit();
        }
      });
    }
  });
});
