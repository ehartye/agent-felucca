/** @lane merge */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { P_INDEX, SOFT_CLIP_CEILING, softClipSample } from '../../src/engine/types.ts';
import {
  DEFAULT_WASM_PATH,
  LFO_DEST_INDEX,
  LFO_WAVE_INDEX,
  SAMPLE_RATE,
  WasmSynthHost,
} from '../../src/wasm/host.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const GOLDEN_PATH = resolve(__dirname, 'golden-48k.json');
const TABLES_PATH = resolve(REPO_ROOT, 'dsp/fe_tables_48k.h');

interface GoldenEntry {
  engine: string;
  presetIndex: number;
  presetName: string;
  sha256: string;
  peak: number;
}

interface GoldenFile {
  sampleRate: number;
  frames: number;
  entries: GoldenEntry[];
}

const PHRASE_FRAMES = 28800; // 0.6s at 48 kHz

function renderPresetPhrase(
  host: WasmSynthHost,
  engineIndex: number,
  presetIndex: number,
): { left: Float32Array; right: Float32Array; sha256: string; peak: number } {
  host.reset();
  host.setEngine(0, engineIndex);
  host.loadPreset(0, presetIndex);
  host.setPartMix(0, 32767, 0);

  const left = new Float32Array(PHRASE_FRAMES);
  const right = new Float32Array(PHRASE_FRAMES);

  host.noteOn(0, 48, 110);
  host.renderInto(left, right, 4800, 0);

  host.noteOn(0, 60, 100);
  host.renderInto(left, right, 4800, 4800);

  host.noteOn(0, 67, 90);
  host.renderInto(left, right, 9600, 9600);

  host.allNotesOff(0);
  host.renderInto(left, right, 9600, 19200);

  let peak = 0;
  for (let i = 0; i < PHRASE_FRAMES; i++) {
    const l = left[i];
    const r = right[i];
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw new Error(`Non-finite sample at frame ${i}: L=${l}, R=${r}`);
    }
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return { left, right, sha256: hash.digest('hex'), peak };
}

function hashStereo(left: Float32Array, right: Float32Array): string {
  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return hash.digest('hex');
}

describe('felucca.wasm host contract & 48 kHz golden hashes', () => {
  it('uses 48 kHz generated tables in dsp/fe_tables_48k.h', () => {
    const tablesSrc = readFileSync(TABLES_PATH, 'utf8');
    expect(tablesSrc).toMatch(/#define\s+FS\s+48000\b/);
    expect(tablesSrc).toMatch(/#define\s+FE_RATE_CONSTS\s+1\b/);
  });

  it('instantiates standalone WASM with zero imports and exposes 9 engines (54 presets) at 48 kHz', async () => {
    const wasmBytes = readFileSync(DEFAULT_WASM_PATH);
    const mod = await WebAssembly.compile(wasmBytes);
    expect(WebAssembly.Module.imports(mod)).toHaveLength(0);

    const instance = await WebAssembly.instantiate(mod, {});
    expect(instance.exports).toBeDefined();

    const host = await WasmSynthHost.create({ wasmBytes });
    expect(host.sampleRate).toBe(SAMPLE_RATE);
    expect(host.engineCount).toBe(9);

    const engines = host.getEngines();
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
    expect(engines.map((e) => e.id)).toEqual([
      'analog',
      'phase',
      'lofi',
      'trio',
      'wheel',
      'noise',
      'fm6',
      'phys',
      'drum',
    ]);
    expect(engines.reduce((sum, e) => sum + e.presets.length, 0)).toBe(54);

    const fm6 = engines[6];
    expect(fm6.presets.map((p) => p.name)).toEqual([
      'E.PIANO',
      'DX BASS',
      'BRASS',
      'GLASS BELL',
      'WARM PAD',
      'TUBULAR',
    ]);
    const phys = engines[7];
    expect(phys.presets.map((p) => p.name)).toEqual([
      'NYLON GTR',
      'KOTO',
      'CELLO BOW',
      'MARIMBA',
      'TEMPLE BELL',
      'SYMP HARP',
    ]);
    const drum = engines[8];
    expect(drum.presets.map((p) => p.name)).toEqual([
      'ANALOG 808',
      'CLUB 909',
      'ELECTRO',
      'CHIP KIT',
      'CRUNCH KIT',
    ]);

    for (const eng of engines) {
      expect(eng.kind).toBe('wasm');
      expect(eng.params).toHaveLength(8);
      expect(eng.presets.length).toBeGreaterThan(0);
      for (const preset of eng.presets) {
        expect(preset.params).toHaveLength(8);
        expect(preset.env).toHaveLength(4);
        expect(typeof preset.fenv).toBe('number');
        expect(typeof preset.mono).toBe('boolean');
      }
    }
  });

  it('evaluates mode-dependent parameter metadata dynamically via fl_part_param_meta_json (including PHYS 4 modes)', async () => {
    const host = await WasmSynthHost.create();
    const engines = host.getEngines();
    const analogIdx = engines.findIndex((e) => e.name === 'ANALOG');
    const lofiIdx = engines.findIndex((e) => e.name === 'LOFI');
    const noiseIdx = engines.findIndex((e) => e.name === 'NOISE');
    const physIdx = engines.findIndex((e) => e.name === 'PHYS');
    expect(physIdx).toBe(7);

    host.reset();
    host.setEngine(0, analogIdx);
    host.setParam(0, P_INDEX.E0, 0); // SAW
    const sawParams = host.getPartParamMeta(0);
    expect(sawParams[1].label).toBe('DTN');
    expect(sawParams[2].label).toBe('MIX');

    host.setParam(0, P_INDEX.E0, 5); // SYNC
    const syncParams = host.getPartParamMeta(0);
    expect(syncParams[1].label).toBe('SYNC');

    host.setParam(0, P_INDEX.E0, 6); // SUB
    const subParams = host.getPartParamMeta(0);
    expect(subParams[2].label).toBe('SUB');

    host.setEngine(0, lofiIdx);
    host.setParam(0, P_INDEX.E0, 0); // 4BIT
    host.setParam(0, P_INDEX.E1, 0); // PLS
    const lofiDefault = host.getPartParamMeta(0);
    expect(lofiDefault[2].label).toBe('DUTY');
    expect(lofiDefault[3].label).toBe('CRSH');

    host.setParam(0, P_INDEX.E0, 4); // STEP
    host.setParam(0, P_INDEX.E1, 4); // WRAM
    const lofiDynamic = host.getPartParamMeta(0);
    expect(lofiDynamic[2].label).toBe('WAV#');
    expect(lofiDynamic[2].names?.length).toBe(16);
    expect(lofiDynamic[3].label).toBe('DCY');
    expect(lofiDynamic[3].names?.length).toBe(32);

    host.setEngine(0, noiseIdx);
    host.setParam(0, P_INDEX.E0, 2); // LFSR
    const noiseLfsr = host.getPartParamMeta(0);
    expect(noiseLfsr[5].label).toBe('LEN');
    expect(noiseLfsr[7].label).toBe('CLK');

    // PHYS dynamic E1 across all 4 MODEL modes, keeping min=0, max=127
    host.setEngine(0, physIdx);
    const expectedPhysE1 = ['STIFF', 'PRESS', 'INHRM', 'COUPLE'];
    for (let mode = 0; mode < 4; mode++) {
      host.setParam(0, P_INDEX.E0, mode);
      const physMeta = host.getPartParamMeta(0);
      expect(physMeta[1].label).toBe(expectedPhysE1[mode]);
      expect(physMeta[1].min).toBe(0);
      expect(physMeta[1].max).toBe(127);
    }
  });

  it('resets WHEEL file-scope state (drw_t/drw_v) cleanly across fl_reset calls', async () => {
    const host = await WasmSynthHost.create();
    const wheelIdx = host.getEngines().findIndex((e) => e.name === 'WHEEL');

    const run1 = renderPresetPhrase(host, wheelIdx, 2); // GOSPEL (with percussion + fast rotor)
    const run2 = renderPresetPhrase(host, wheelIdx, 2);
    expect(run1.peak).toBeGreaterThan(1e-3);
    expect(run1.sha256).toBe(run2.sha256);
  });

  it('honors ANALOG P_FENV cutoff modulation and LOFI stepped amp hook', async () => {
    const host = await WasmSynthHost.create();
    const engines = host.getEngines();
    const analogIdx = engines.findIndex((e) => e.name === 'ANALOG');
    const lofiIdx = engines.findIndex((e) => e.name === 'LOFI');

    const renderAnalogFenv = (fenv: number) => {
      host.reset();
      host.setEngine(0, analogIdx);
      host.loadPreset(0, 8); // PLUCK
      host.setParam(0, P_INDEX.E4, 30); // low cutoff
      host.setParam(0, P_INDEX.FENV, fenv);
      host.setPartMix(0, 32767, 0);
      host.noteOn(0, 48, 120);
      return host.render(9600);
    };

    const fenv0 = renderAnalogFenv(0);
    const fenv60 = renderAnalogFenv(60);
    expect(hashStereo(fenv0.left, fenv0.right)).not.toBe(hashStereo(fenv60.left, fenv60.right));

    let diffEnergy = 0;
    for (let i = 0; i < fenv0.left.length; i++) {
      const d = fenv60.left[i] - fenv0.left[i];
      diffEnergy += d * d;
    }
    expect(Math.sqrt(diffEnergy / fenv0.left.length)).toBeGreaterThan(1e-3);

    // LOFI CHIP=STEP (4) uses lofi_amp stepped envelope instead of plain ADSR
    const renderLofiChip = (chip: number) => {
      host.reset();
      host.setEngine(0, lofiIdx);
      host.loadPreset(0, 4); // STEP LEAD
      host.setParam(0, P_INDEX.E0, chip);
      host.setParam(0, P_INDEX.E3, 34); // DCY D7 in STEP mode
      host.setPartMix(0, 32767, 0);
      host.noteOn(0, 60, 120);
      return host.render(19200);
    };

    const stepOut = renderLofiChip(4);
    const bit4Out = renderLofiChip(0);
    expect(hashStereo(stepOut.left, stepOut.right)).not.toBe(hashStereo(bit4Out.left, bit4Out.right));
    // Verify STEP mode actually decays toward silence while held (one-shot D7)
    let tailRms = 0;
    for (let i = 16000; i < 19200; i++) {
      tailRms += stepOut.left[i] * stepOut.left[i];
    }
    tailRms = Math.sqrt(tailRms / 3200);
    let headRms = 0;
    for (let i = 0; i < 3200; i++) {
      headRms += stepOut.left[i] * stepOut.left[i];
    }
    headRms = Math.sqrt(headRms / 3200);
    expect(headRms).toBeGreaterThan(1e-3);
    expect(tailRms).toBeLessThan(headRms * 0.5);
  });

  it('handles polyphonic voice stealing (10+ notes) and mono retrigger without NaN or clipping past -1.0 dBFS', async () => {
    const host = await WasmSynthHost.create();
    const analogIdx = host.getEngines().findIndex((e) => e.name === 'ANALOG');

    // Poly voice stealing: 12 simultaneous notes on 8-voice part
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.MONO, 0);
    host.setPartMix(0, 32767, 0);

    let polyPeak = 0;
    for (let n = 0; n < 12; n++) {
      host.noteOn(0, 48 + n * 2, 127);
      const { left, right } = host.render(512);
      for (let i = 0; i < left.length; i++) {
        expect(Number.isFinite(left[i])).toBe(true);
        expect(Number.isFinite(right[i])).toBe(true);
        polyPeak = Math.max(polyPeak, Math.abs(left[i]), Math.abs(right[i]));
      }
    }
    expect(polyPeak).toBeGreaterThan(0.05);
    expect(polyPeak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);

    // Mono retrigger: P_MONO = 1 retriggering sounding voice 0
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 4); // ACID (mono=1)
    host.setParam(0, P_INDEX.MONO, 1);
    host.setPartMix(0, 32767, 0);

    let monoPeak = 0;
    const notes = [36, 48, 43, 55, 36];
    for (const note of notes) {
      host.noteOn(0, note, 127);
      const { left, right } = host.render(1024);
      for (let i = 0; i < left.length; i++) {
        expect(Number.isFinite(left[i])).toBe(true);
        expect(Number.isFinite(right[i])).toBe(true);
        monoPeak = Math.max(monoPeak, Math.abs(left[i]), Math.abs(right[i]));
      }
    }
    expect(monoPeak).toBeGreaterThan(0.05);
    expect(monoPeak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);
  });

  it('matches pinned 48 kHz golden hashes across all built-in presets and two fresh WASM instances', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenFile;
    expect(golden.sampleRate).toBe(SAMPLE_RATE);
    expect(golden.frames).toBe(PHRASE_FRAMES);

    const hostA = await WasmSynthHost.create();
    const hostB = await WasmSynthHost.create();
    const engines = hostA.getEngines();

    const expectedTotalPresets = engines.reduce((sum, e) => sum + e.presets.length, 0);
    expect(expectedTotalPresets).toBe(54);
    expect(golden.entries).toHaveLength(54);

    let cursor = 0;
    for (let ei = 0; ei < engines.length; ei++) {
      const eng = engines[ei];
      for (let pi = 0; pi < eng.presets.length; pi++) {
        const entry = golden.entries[cursor++];
        expect(entry.engine).toBe(eng.id);
        expect(entry.presetIndex).toBe(pi);
        expect(entry.presetName).toBe(eng.presets[pi].name);

        const resA = renderPresetPhrase(hostA, ei, pi);
        const resB = renderPresetPhrase(hostB, ei, pi);

        expect(resA.peak).toBeGreaterThan(1e-4);
        expect(resA.peak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);
        expect(resA.sha256).toBe(resB.sha256);
        expect(resA.sha256).toBe(entry.sha256);
      }
    }
  });

  it('bounds softClipSample strictly at or below -1.0 dBFS in float32 with zero tolerance', () => {
    const pos = Math.fround(softClipSample(100));
    const neg = Math.fround(softClipSample(-100));
    expect(20 * Math.log10(pos)).toBeLessThanOrEqual(-1.0);
    expect(20 * Math.log10(Math.abs(neg))).toBeLessThanOrEqual(-1.0);
    expect(20 * Math.log10(SOFT_CLIP_CEILING)).toBeLessThanOrEqual(-1.0);
  });

  it('supports positive part mix gain boosts up to +12 dB while capping output strictly <= -1.0 dBFS', async () => {
    const host = await WasmSynthHost.create();
    const analogIdx = host.getEngines().findIndex((e) => e.name === 'ANALOG');

    const renderQuietAtGain = (gainQ15: number) => {
      host.reset();
      host.setEngine(0, analogIdx);
      host.loadPreset(0, 5); // SINE KEY
      host.setPartMix(0, gainQ15, 0);
      host.noteOn(0, 60, 40);
      const { left } = host.render(4800);
      let peak = 0;
      for (let i = 0; i < left.length; i++) {
        const a = Math.abs(left[i]);
        if (a > peak) peak = a;
      }
      return peak;
    };

    const peak0dB = renderQuietAtGain(32768);
    const peakPlus6dB = renderQuietAtGain(65536);
    expect(peak0dB).toBeGreaterThan(1e-3);
    expect(peakPlus6dB).toBeGreaterThan(peak0dB * 1.7);
    expect(20 * Math.log10(Math.fround(peakPlus6dB))).toBeLessThanOrEqual(-1.0);

    // Hot chord at +12 dB (131072) must saturate cleanly at or below -1.0 dBFS strictly
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.MONO, 0);
    host.setPartMix(0, 131072, 0);
    for (const note of [48, 52, 55, 60, 64, 67]) {
      host.noteOn(0, note, 127);
    }
    const { left, right } = host.render(4800);
    let hotPeak = 0;
    for (let i = 0; i < left.length; i++) {
      expect(Number.isFinite(left[i])).toBe(true);
      expect(Number.isFinite(right[i])).toBe(true);
      hotPeak = Math.max(hotPeak, Math.abs(left[i]), Math.abs(right[i]));
    }
    expect(hotPeak).toBeGreaterThan(0.8);
    expect(20 * Math.log10(Math.fround(hotPeak))).toBeLessThanOrEqual(-1.0);
  });

  it('synthesizes 8 distinct DRUM voices, preserves one-shot decay past noteOff, and chokes OHH on CHH', async () => {
    const host = await WasmSynthHost.create();
    const drumIdx = host.getEngines().findIndex((e) => e.name === 'DRUM');
    expect(drumIdx).toBe(8);

    const drumNotes = [36, 38, 39, 42, 46, 45, 50, 56]; // KICK, SNARE, CLAP, CHH, OHH, LTOM, HTOM, PERC
    const seenHashes = new Set<string>();
    for (const note of drumNotes) {
      host.reset();
      host.setEngine(0, drumIdx);
      host.loadPreset(0, 0); // ANALOG 808
      host.setPartMix(0, 32767, 0);
      host.noteOn(0, note, 118);
      const { left, right } = host.render(14400);
      let peak = 0;
      for (let i = 0; i < left.length; i++) {
        expect(Number.isFinite(left[i])).toBe(true);
        expect(Number.isFinite(right[i])).toBe(true);
        peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
      }
      expect(peak).toBeGreaterThan(0.02);
      expect(peak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);
      seenHashes.add(hashStereo(left, right));
    }
    expect(seenHashes.size).toBe(8);

    // Chromatic fallback notes ((note - 36) & 7) must also render deterministically
    host.reset();
    host.setEngine(0, drumIdx);
    host.loadPreset(0, 1); // CLUB 909
    host.noteOn(0, 61, 100);
    const fallbackOut = host.render(4800);
    expect(Math.max(...fallbackOut.left.map(Math.abs))).toBeGreaterThan(0.01);

    // One-shot ownenv: immediate noteOff with REL=0 must NOT cut off kick decay
    host.reset();
    host.setEngine(0, drumIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.REL, 0);
    host.noteOn(0, 36, 120);
    host.render(64);
    host.noteOff(0, 36);
    const kickTail = host.render(7200);
    let kickTailRms = 0;
    for (let i = 512; i < 4800; i++) {
      kickTailRms += kickTail.left[i] * kickTail.left[i];
    }
    kickTailRms = Math.sqrt(kickTailRms / (4800 - 512));
    expect(kickTailRms).toBeGreaterThan(0.02);

    // CHH (42) must choke active OHH (46) smoothly within milliseconds
    host.reset();
    host.setEngine(0, drumIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E6, 115); // long HATDC
    host.noteOn(0, 46, 124); // OHH
    host.render(2400); // 50 ms into open hat
    const unchoked = host.render(7200);
    let unchokedRms = 0;
    for (let i = 2400; i < 7200; i++) {
      unchokedRms += unchoked.left[i] * unchoked.left[i];
    }
    unchokedRms = Math.sqrt(unchokedRms / 4800);
    expect(unchokedRms).toBeGreaterThan(0.008);

    host.reset();
    host.setEngine(0, drumIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E6, 115);
    host.noteOn(0, 46, 124); // OHH
    host.render(2400);
    host.noteOn(0, 42, 1); // very quiet CHH triggers OHH 96-sample choke ramp
    const choked = host.render(7200);
    let chokedRms = 0;
    for (let i = 2400; i < 7200; i++) {
      chokedRms += choked.left[i] * choked.left[i];
    }
    chokedRms = Math.sqrt(chokedRms / 4800);
    expect(chokedRms).toBeLessThan(unchokedRms * 0.08);
    expect(chokedRms).toBeLessThan(1e-3);
  });

  it('modulates PITCH (including LOFI), CUTOFF, PAN, and E0..E7 via setPartLfo without mutating permanent t->p state', async () => {
    const host = await WasmSynthHost.create();
    const engines = host.getEngines();
    const analogIdx = engines.findIndex((e) => e.name === 'ANALOG');
    const lofiIdx = engines.findIndex((e) => e.name === 'LOFI');
    const fm6Idx = engines.findIndex((e) => e.name === 'FM6');

    // depthQ8 == 0 must be 100% bit-identical to reset bypass
    const baseline = renderPresetPhrase(host, analogIdx, 0);
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setPartMix(0, 32767, 0);
    host.setPartLfo(0, LFO_WAVE_INDEX.sine, 5000, 0, LFO_DEST_INDEX.pitch, true);
    const left0 = new Float32Array(PHRASE_FRAMES);
    const right0 = new Float32Array(PHRASE_FRAMES);
    host.noteOn(0, 48, 110);
    host.renderInto(left0, right0, 4800, 0);
    host.noteOn(0, 60, 100);
    host.renderInto(left0, right0, 4800, 4800);
    host.noteOn(0, 67, 90);
    host.renderInto(left0, right0, 9600, 9600);
    host.allNotesOff(0);
    host.renderInto(left0, right0, 9600, 19200);
    expect(hashStereo(left0, right0)).toBe(baseline.sha256);

    // PITCH modulation on LOFI (verifying pitch16 + cents_inc integration)
    const renderLofiPitch = (depthQ8: number) => {
      host.reset();
      host.setEngine(0, lofiIdx);
      host.loadPreset(0, 0);
      host.setPartMix(0, 32767, 0);
      host.setPartLfo(0, LFO_WAVE_INDEX.sine, 6000, depthQ8, LFO_DEST_INDEX.pitch, true);
      host.noteOn(0, 60, 110);
      return host.render(9600);
    };
    const lofiNoVib = renderLofiPitch(0);
    const lofiVib = renderLofiPitch(2 * 256); // +/- 2 semitones
    expect(hashStereo(lofiNoVib.left, lofiNoVib.right)).not.toBe(
      hashStereo(lofiVib.left, lofiVib.right),
    );

    // CUTOFF and PAN modulation on ANALOG
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E4, 40);
    host.setPartMix(0, 32767, 0);
    host.noteOn(0, 48, 115);
    const dryMono = host.render(9600);
    expect(hashStereo(dryMono.left, dryMono.left)).toBe(hashStereo(dryMono.right, dryMono.right));

    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E4, 40);
    host.setPartMix(0, 32767, 0);
    host.setPartLfo(0, LFO_WAVE_INDEX.tri, 5000, 36 * 256, LFO_DEST_INDEX.cutoff, true);
    host.noteOn(0, 48, 115);
    const modCut = host.render(9600);
    expect(hashStereo(modCut.left, modCut.right)).not.toBe(hashStereo(dryMono.left, dryMono.right));

    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setPartMix(0, 32767, 0);
    host.setPartLfo(0, LFO_WAVE_INDEX.sine, 4000, 100 * 256, LFO_DEST_INDEX.pan, true);
    host.noteOn(0, 60, 110);
    const modPan = host.render(9600);
    let lrDiff = 0;
    for (let i = 0; i < modPan.left.length; i++) {
      const d = modPan.left[i] - modPan.right[i];
      lrDiff += d * d;
    }
    expect(Math.sqrt(lrDiff / modPan.left.length)).toBeGreaterThan(0.01);

    // E0..E7 modulation (FM6 E2 = INDEX) must restore original t->p after every block
    host.reset();
    host.setEngine(0, fm6Idx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E2, 22);
    expect(host.getParam(0, P_INDEX.E2)).toBe(22);
    host.noteOn(0, 60, 110);
    const fmUnmod = host.render(9600);

    host.reset();
    host.setEngine(0, fm6Idx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.E2, 22);
    host.setPartLfo(0, LFO_WAVE_INDEX.sine, 7000, 55 * 256, LFO_DEST_INDEX.e2, true);
    host.noteOn(0, 60, 110);
    const fmMod = host.render(9600);
    expect(hashStereo(fmMod.left, fmMod.right)).not.toBe(hashStereo(fmUnmod.left, fmUnmod.right));
    expect(host.getParam(0, P_INDEX.E2)).toBe(22);
  });

  it('processes stereo chorus, 2.0s delay, reverb, renderFramesWithExternalMix, and isolated host.clone()', async () => {
    const host = await WasmSynthHost.create();
    const analogIdx = host.getEngines().findIndex((e) => e.name === 'ANALOG');

    // 1. Stereo Chorus creates true stereo L/R spread from a centered mono part
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 5); // SINE KEY
    host.setPartMix(0, 32767, 0);
    host.setPartFx(0, 26000, 0, 0);
    host.noteOn(0, 60, 110);
    const choOut = host.render(12000);
    let choDiff = 0;
    for (let i = 1000; i < choOut.left.length; i++) {
      const d = choOut.left[i] - choOut.right[i];
      choDiff += d * d;
    }
    expect(Math.sqrt(choDiff / 11000)).toBeGreaterThan(1e-3);

    // 2. Stereo Delay produces distinct delayed echo at configured delaySamples (up to 96,000 frames)
    const renderStaccatoDelay = (delaySendQ15: number, delaySamples: number) => {
      host.reset();
      host.setEngine(0, analogIdx);
      host.loadPreset(0, 5);
      host.setParam(0, P_INDEX.REL, 5);
      host.setPartMix(0, 32767, 0);
      host.setFxParams(delaySamples, 16384, 16384, 16384);
      host.setPartFx(0, 0, delaySendQ15, 0);
      host.noteOn(0, 72, 120);
      const a = host.render(1600);
      host.noteOff(0, 72);
      const b = host.render(22400);
      const totalL = new Float32Array(24000);
      totalL.set(a.left, 0);
      totalL.set(b.left, 1600);
      return totalL;
    };
    const dryStaccato = renderStaccatoDelay(0, 12000);
    const wetDelay = renderStaccatoDelay(28000, 12000);
    let dryEchoEnergy = 0;
    let wetEchoEnergy = 0;
    for (let i = 12000; i < 15000; i++) {
      dryEchoEnergy += dryStaccato[i] * dryStaccato[i];
      wetEchoEnergy += wetDelay[i] * wetDelay[i];
    }
    expect(Math.sqrt(dryEchoEnergy / 3000)).toBeLessThan(1e-5);
    expect(Math.sqrt(wetEchoEnergy / 3000)).toBeGreaterThan(5e-3);

    // 3. Stereo Reverb sustains lush tail after dry note ends
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 8); // PLUCK
    host.setParam(0, P_INDEX.REL, 8);
    host.setPartMix(0, 32767, 0);
    host.setFxParams(18000, 12000, 28000, 10000);
    host.setPartFx(0, 0, 0, 28000);
    host.noteOn(0, 64, 120);
    host.render(2400);
    host.noteOff(0, 64);
    const revTail = host.render(24000);
    let revRms = 0;
    for (let i = 8000; i < 20000; i++) {
      revRms += revTail.left[i] * revTail.left[i] + revTail.right[i] * revTail.right[i];
    }
    expect(Math.sqrt(revRms / 24000)).toBeGreaterThan(1e-3);

    // 4. renderFramesWithExternalMix routes JS dry + send audio through unified FX & single -1.0 dBFS soft-clipper
    host.reset();
    host.setFxParams(6000, 14000, 20000, 12000);
    const nExt = 12000;
    const extDryL = new Float32Array(nExt);
    const extDryR = new Float32Array(nExt);
    const extDlyL = new Float32Array(nExt);
    const extDlyR = new Float32Array(nExt);
    for (let i = 0; i < 800; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 2.0; // intentionally hot (> 0 dBFS)
      extDryL[i] = s;
      extDryR[i] = s;
      extDlyL[i] = s * 0.4;
      extDlyR[i] = s * 0.4;
    }
    const extOut = host.renderFramesWithExternalMix(nExt, {
      dryL: extDryL,
      dryR: extDryR,
      delayL: extDlyL,
      delayR: extDlyR,
    });
    let extPeak = 0;
    let extEcho = 0;
    for (let i = 0; i < nExt; i++) {
      expect(Number.isFinite(extOut.left[i])).toBe(true);
      expect(Number.isFinite(extOut.right[i])).toBe(true);
      extPeak = Math.max(extPeak, Math.abs(extOut.left[i]), Math.abs(extOut.right[i]));
      if (i >= 6000 && i < 7200) {
        extEcho += extOut.left[i] * extOut.left[i];
      }
    }
    expect(extPeak).toBeGreaterThan(0.85);
    expect(20 * Math.log10(Math.fround(extPeak))).toBeLessThanOrEqual(-1.0);
    expect(Math.sqrt(extEcho / 1200)).toBeGreaterThan(0.01);

    // 5. host.clone() synchronously creates an isolated WASM instance sharing compiled Module
    const cloned = host.clone();
    expect(cloned).not.toBe(host);
    expect(cloned.engineCount).toBe(9);
    // Dirty original host with active notes and high reverb
    host.reset();
    host.setEngine(0, analogIdx);
    host.setPartFx(0, 30000, 30000, 30000);
    host.noteOn(0, 36, 127);
    host.render(1024);

    // Cloned instance renders completely clean v0.1 golden phrase unaffected by original host
    const cleanGolden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenFile;
    const clonedPhrase = renderPresetPhrase(cloned, 0, 0);
    expect(clonedPhrase.sha256).toBe(cleanGolden.entries[0].sha256);
  });
});
