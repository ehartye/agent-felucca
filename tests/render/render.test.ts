/** @lane merge */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { measureAudio } from '../../src/audio/measure.ts';
import { encodeWav, parseWavHeader } from '../../src/audio/wav.ts';
import { EngineRegistry } from '../../src/engine/registry.ts';
import { P_INDEX, SOFT_CLIP_CEILING, type FeluccaJsEngine } from '../../src/engine/types.ts';
import { FeluccaError } from '../../src/errors.ts';
import { renderDocument, renderFileToWav } from '../../src/render/render.ts';
import { compilePatternSequence } from '../../src/render/sequence.ts';
import { parsePatternDocument } from '../../src/schema/pattern.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSineJsEngine(id = 'custom-sine', name = 'CUSTOM_SINE'): FeluccaJsEngine {
  return {
    id,
    name,
    params: [
      { index: 7, label: 'LEVEL', fmt: 'pct', min: 0, max: 127, def: 100 },
      { index: 8, label: 'DETUNE', fmt: 'int', min: -24, max: 24, def: 0 },
    ],
    presets: [
      { index: 0, name: 'PURE', params: [100, 0], env: [2, 30, 100, 20], fenv: 0, mono: false },
    ],
    createPart(sampleRate: number) {
      let active = false;
      let phase = 0;
      let freq = 440;
      let velGain = 0;
      let level = 100 / 127;
      let detuneSemis = 0;
      return {
        reset() {
          active = false;
          phase = 0;
          velGain = 0;
          level = 100 / 127;
          detuneSemis = 0;
        },
        setParam(index: number, value: number) {
          if (index === 7) level = Math.max(0, Math.min(127, value)) / 127;
          if (index === 8) detuneSemis = value;
        },
        noteOn(note: number, vel: number) {
          active = true;
          freq = 440 * 2 ** ((note + detuneSemis - 69) / 12);
          velGain = Math.max(0, Math.min(127, vel)) / 127;
        },
        noteOff() {
          active = false;
        },
        allNotesOff() {
          active = false;
        },
        render(outL: Float32Array, outR: Float32Array, n: number) {
          if (!active) return;
          const inc = (2 * Math.PI * freq) / sampleRate;
          const amp = 0.8 * velGain * level;
          for (let i = 0; i < n; i++) {
            const s = Math.sin(phase) * amp;
            outL[i] += s;
            outR[i] += s;
            phase += inc;
          }
        },
      };
    },
  };
}

describe('Sequencer (swing, gate, accent, per-step locks)', () => {
  it('applies swing, accent velocity boost, and restores baseline params after locked steps', async () => {
    const registry = await EngineRegistry.create();
    const doc = parsePatternDocument(
      {
        schema: 'felucca/pattern@1',
        name: 'Lock And Swing Test',
        bpm: 120,
        stepsPerBeat: 4,
        swing: 0.5,
        tracks: {
          bass: {
            engine: 'ANALOG',
            params: { CUT: 40 },
            steps: [
              { note: 'C2', vel: 90, gate: 0.5, locks: { CUT: 120 } },
              { note: 'G2', vel: 90, accent: true },
            ],
          },
        },
      },
      registry,
    );

    const seq = compilePatternSequence(doc);
    const noteOns = seq.events.filter((e) => e.type === 'noteOn');
    expect(noteOns).toHaveLength(2);
    expect(noteOns[0].frame).toBe(0);
    // 120 BPM, 4 steps/beat -> 6000 frames/step; swing 0.5 shifts odd step > 6000
    expect(noteOns[1].frame).toBeGreaterThan(6000);
    expect(noteOns[1].frame).toBeLessThan(12000);
    // Accent boosts velocity above base 90
    expect(noteOns[1].velocity).toBeGreaterThan(noteOns[0].velocity);

    // Param lock at step 0 sets CUT=120, and step 1 restores baseline CUT=40 before step 1 noteOn
    const paramEvents = seq.events.filter((e) => e.type === 'param');
    expect(paramEvents.some((e) => e.frame === 0 && e.value === 120)).toBe(true);
    expect(paramEvents.some((e) => e.frame === noteOns[1].frame && e.value === 40)).toBe(true);
  });
});

describe('Audio WAV encoder & measurement', () => {
  it('writes exact 44-byte RIFF/WAVE headers for float32 and pcm16 and rejects NaN/Infinity with E_DSP_VERIFY', () => {
    const frames = 128;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
      right[i] = Math.cos((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }

    const f32 = encodeWav(left, right, { format: 'float32' });
    expect(f32.length).toBe(44 + frames * 2 * 4);
    const h32 = parseWavHeader(f32);
    expect(h32.audioFormat).toBe(3);
    expect(h32.channels).toBe(2);
    expect(h32.sampleRate).toBe(48000);
    expect(h32.bitsPerSample).toBe(32);
    expect(h32.dataBytes).toBe(frames * 2 * 4);

    const p16 = encodeWav(left, right, { format: 'pcm16' });
    expect(p16.length).toBe(44 + frames * 2 * 2);
    const h16 = parseWavHeader(p16);
    expect(h16.audioFormat).toBe(1);
    expect(h16.bitsPerSample).toBe(16);
    expect(h16.dataBytes).toBe(frames * 2 * 2);

    const metrics = measureAudio(left, right, { format: 'float32', wavBuffer: f32 });
    expect(metrics.sampleRate).toBe(48000);
    expect(metrics.channels).toBe(2);
    expect(metrics.frames).toBe(frames);
    expect(metrics.nonSilent).toBe(true);
    expect(metrics.clippedSamples).toBe(0);
    expect(metrics.sha256).toMatch(/^[0-9a-f]{64}$/);

    const bad = new Float32Array(frames);
    bad[10] = Number.NaN;
    expect(() => encodeWav(bad, right)).toThrow(FeluccaError);
    try {
      encodeWav(bad, right);
    } catch (err) {
      expect((err as FeluccaError).code).toBe('E_DSP_VERIFY');
    }

    const inf = new Float32Array(frames);
    inf[5] = Number.POSITIVE_INFINITY;
    try {
      encodeWav(inf, right);
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as FeluccaError).code).toBe('E_DSP_VERIFY');
    }
  });
});

describe('Offline Renderer (WASM, JS, Mixed, File I/O)', () => {
  it('renders examples/analog-acid.patch.json deterministically with finite audio <= -1.0 dBFS', async () => {
    const registry = await EngineRegistry.create();
    const raw = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'examples/analog-acid.patch.json'), 'utf8'),
    );

    const r1 = renderDocument(raw, registry);
    const r2 = renderDocument(raw, registry);

    expect(r1.metrics.sampleRate).toBe(48000);
    expect(r1.metrics.channels).toBe(2);
    expect(r1.metrics.format).toBe('float32');
    expect(r1.metrics.nonSilent).toBe(true);
    expect(r1.metrics.clippedSamples).toBe(0);
    expect(r1.metrics.samplePeakDb).toBeLessThanOrEqual(20 * Math.log10(SOFT_CLIP_CEILING) + 0.05);
    expect(r1.metrics.sha256).toBe(r2.metrics.sha256);
    expect(Buffer.compare(r1.wav, r2.wav)).toBe(0);
  });

  it('renders mixed WASM + JS custom engine pattern cleanly and deterministically', async () => {
    const registry = await EngineRegistry.create({ jsEngines: [createSineJsEngine()] });
    const mixedPattern = {
      schema: 'felucca/pattern@1',
      name: 'Mixed WASM And JS',
      bpm: 120,
      tracks: {
        wasmBass: {
          engine: 'ANALOG',
          preset: 'SQR BASS',
          gainDb: -3,
          pan: -0.3,
          steps: [{ note: 'C2' }, null, { note: 'G2' }, null],
        },
        jsLead: {
          engine: 'custom-sine',
          preset: 'PURE',
          gainDb: -3,
          pan: 0.3,
          steps: [null, { note: 'C5', locks: { DETUNE: 7 } }, null, { note: 'C5' }],
        },
      },
    };

    const run1 = renderDocument(mixedPattern, registry);
    const run2 = renderDocument(mixedPattern, registry);
    expect(run1.metrics.nonSilent).toBe(true);
    expect(run1.metrics.clippedSamples).toBe(0);
    expect(run1.metrics.sha256).toBe(run2.metrics.sha256);
    expect(run1.document.engines).toEqual(['analog', 'custom-sine']);
  });

  it('writes WAV + manifest sidecar, refuses input/output path conflicts with E_CONFLICT, and writes nothing on schema error', async () => {
    const registry = await EngineRegistry.create();
    const dir = makeTempDir('felucca-render-');
    const inputPath = resolve(REPO_ROOT, 'examples/synth-quartet.pattern.json');
    const outPath = join(dir, 'quartet.wav');

    const res = renderFileToWav(inputPath, outPath, registry, { manifest: true });
    expect(existsSync(outPath)).toBe(true);
    expect(res.manifestPath).toBe(`${outPath}.json`);
    expect(existsSync(res.manifestPath!)).toBe(true);

    const sidecar = JSON.parse(readFileSync(res.manifestPath!, 'utf8'));
    expect(sidecar.sampleRate).toBe(48000);
    expect(sidecar.channels).toBe(2);
    expect(sidecar.format).toBe('float32');
    expect(sidecar.sha256).toBe(res.metrics.sha256);
    expect(sidecar.nonSilent).toBe(true);

    // Input/output conflict -> E_CONFLICT
    const tempInput = join(dir, 'same.json');
    writeFileSync(tempInput, readFileSync(inputPath, 'utf8'));
    try {
      renderFileToWav(tempInput, tempInput, registry);
      expect.unreachable('should refuse overwriting input');
    } catch (err) {
      expect(err).toBeInstanceOf(FeluccaError);
      expect((err as FeluccaError).code).toBe('E_CONFLICT');
    }

    // Schema error writes no output file
    const badOut = join(dir, 'should-not-exist.wav');
    try {
      renderFileToWav(resolve(REPO_ROOT, 'examples/invalid-unknown-key.json'), badOut, registry);
      expect.unreachable('should reject invalid schema');
    } catch (err) {
      expect(err).toBeInstanceOf(FeluccaError);
      expect((err as FeluccaError).code).toBe('E_SCHEMA');
      expect((err as FeluccaError).pointer).toBeTruthy();
    }
    expect(existsSync(badOut)).toBe(false);
  });

  it('honors positive gainDb (+12 dB) pre-soft-clipper across multi-track WASM patterns and caps peak <= -1.0 dBFS', async () => {
    const registry = await EngineRegistry.create();

    const makeTwoTrackPattern = (gainDb: number) => ({
      schema: 'felucca/pattern@1' as const,
      name: `Two Track Gain ${gainDb}`,
      bpm: 120,
      tracks: {
        bass: {
          engine: 'ANALOG',
          preset: 'SQR BASS',
          gainDb,
          pan: -0.25,
          steps: [{ note: 'C2', vel: 100 }, null, { note: 'G2', vel: 100 }, null],
        },
        pluck: {
          engine: 'PHASE',
          preset: 'BELL',
          gainDb,
          pan: 0.25,
          steps: [null, { note: 'C4', vel: 90 }, null, { note: 'G4', vel: 90 }],
        },
      },
    });

    const ref0 = renderDocument(makeTwoTrackPattern(0), registry);
    const boosted12 = renderDocument(makeTwoTrackPattern(12), registry);

    expect(boosted12.metrics.sha256).not.toBe(ref0.metrics.sha256);
    expect(boosted12.metrics.rmsDb).toBeGreaterThan(ref0.metrics.rmsDb + 3);
    expect(boosted12.metrics.samplePeakDb).toBeGreaterThan(ref0.metrics.samplePeakDb + 3);
    expect(boosted12.metrics.samplePeakDb).toBeLessThanOrEqual(-1.0 + 1e-4);
    expect(boosted12.metrics.clippedSamples).toBe(0);

    const singleHotPatch = renderDocument(
      {
        schema: 'felucca/patch@1',
        name: 'Single Hot Analog',
        engine: 'ANALOG',
        preset: 'SAW LEAD',
        gainDb: 12,
        preview: { notes: ['C3', 'G3'], bpm: 120 },
      },
      registry,
    );
    expect(singleHotPatch.metrics.nonSilent).toBe(true);
    expect(singleHotPatch.metrics.samplePeakDb).toBeLessThanOrEqual(-1.0 + 1e-4);
    expect(singleHotPatch.metrics.clippedSamples).toBe(0);
  });

  it('locks E0 mode and dependent E1 params across multi-loop wrap-around with baseline restoration', async () => {
    const registry = await EngineRegistry.create();

    const lockedPattern = {
      schema: 'felucca/pattern@1' as const,
      name: 'Loop Wrap E0 Lock',
      bpm: 120,
      stepsPerBeat: 4,
      loops: 2,
      tracks: {
        lead: {
          engine: 'ANALOG',
          params: { WAVE: 'SAW', DTN: 10, CUT: 90 },
          steps: [
            { note: 'C3', vel: 100, gate: 0.75 },
            { note: 'G3', vel: 100, gate: 0.75, locks: { wave: 'SYNC', SYNC: 90 } },
            null,
            { note: 'E3', vel: 100, gate: 0.75, locks: { E0: 5, SYNC: 60 } },
          ],
        },
      },
    };

    const validated = parsePatternDocument(lockedPattern, registry);
    const seq = compilePatternSequence(validated);
    const noteOns = seq.events.filter((e) => e.type === 'noteOn');
    // 3 active steps per loop * 2 loops = 6 noteOns; index 3 is Loop 2 Step 0 (unlocked!)
    expect(noteOns).toHaveLength(6);
    const loop2Step0Frame = noteOns[3].frame;
    const loop2Step0Restores = seq.events.filter(
      (e) => e.type === 'param' && e.frame === loop2Step0Frame,
    );
    expect(loop2Step0Restores).toContainEqual(
      expect.objectContaining({ paramIndex: P_INDEX.E0, value: 0 }),
    );
    expect(loop2Step0Restores).toContainEqual(
      expect.objectContaining({ paramIndex: P_INDEX.E1, value: 10 }),
    );

    const run1 = renderDocument(lockedPattern, registry);
    const run2 = renderDocument(lockedPattern, registry);
    expect(run1.metrics.nonSilent).toBe(true);
    expect(run1.metrics.clippedSamples).toBe(0);
    expect(run1.metrics.samplePeakDb).toBeLessThanOrEqual(-1.0 + 1e-4);
    expect(run1.metrics.sha256).toBe(run2.metrics.sha256);

    const unlockedPattern = {
      ...lockedPattern,
      tracks: {
        lead: {
          ...lockedPattern.tracks.lead,
          steps: [
            { note: 'C3', vel: 100, gate: 0.75 },
            { note: 'G3', vel: 100, gate: 0.75 },
            null,
            { note: 'E3', vel: 100, gate: 0.75 },
          ],
        },
      },
    };
    const unlockedRun = renderDocument(unlockedPattern, registry);
    expect(run1.metrics.sha256).not.toBe(unlockedRun.metrics.sha256);
  });
});
