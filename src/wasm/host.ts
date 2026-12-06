import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineMeta, ParamDesc } from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_WASM_PATH = resolve(__dirname, '../../runtime/wasm/felucca.wasm');
export const SAMPLE_RATE = 48000;
export const MAX_PARTS = 4;
export const BLOCK_SIZE = 32;
export const MAX_WASM_CHUNK = 4096;
export const MAX_DELAY_SAMPLES = 96000;

export const LFO_WAVE_INDEX = {
  sine: 0,
  tri: 1,
  saw: 2,
  sqr: 3,
  sh: 4,
} as const;

export type LfoWaveName = keyof typeof LFO_WAVE_INDEX;
export type LfoWaveIndex = (typeof LFO_WAVE_INDEX)[LfoWaveName];

export const LFO_DEST_INDEX = {
  none: 0,
  pitch: 1,
  cutoff: 2,
  amp: 3,
  pan: 4,
  e0: 5,
  e1: 6,
  e2: 7,
  e3: 8,
  e4: 9,
  e5: 10,
  e6: 11,
  e7: 12,
} as const;

export type LfoDestName = keyof typeof LFO_DEST_INDEX;
export type LfoDestIndex = (typeof LFO_DEST_INDEX)[LfoDestName];

export interface ExternalMixBuffers {
  dryL?: Float32Array;
  dryR?: Float32Array;
  chorusL?: Float32Array;
  chorusR?: Float32Array;
  delayL?: Float32Array;
  delayR?: Float32Array;
  reverbL?: Float32Array;
  reverbR?: Float32Array;
}

interface FeluccaWasmExports {
  memory: WebAssembly.Memory;
  fl_init(sampleRate: number): number;
  fl_reset(): void;
  fl_sample_rate(): number;
  fl_engine_count(): number;
  fl_engine_meta_json(): number;
  fl_engine_meta_len(): number;
  fl_part_param_meta_json(part: number): number;
  fl_part_param_meta_len(): number;
  fl_set_engine(part: number, engineIdx: number): void;
  fl_load_preset(part: number, presetIdx: number): void;
  fl_set_param(part: number, paramIdx: number, value: number): void;
  fl_get_param(part: number, paramIdx: number): number;
  fl_set_part_mix(part: number, gainQ15: number, panQ15: number): void;
  fl_set_part_lfo(
    part: number,
    wave: number,
    rateMilliHz: number,
    depthQ8: number,
    dest: number,
    resetPhase: number,
  ): void;
  fl_set_part_fx(part: number, chorusQ15: number, delayQ15: number, reverbQ15: number): void;
  fl_set_fx_params(
    delaySamples: number,
    delayFbQ15: number,
    reverbSizeQ15: number,
    reverbDampQ15: number,
  ): void;
  fl_ext_buf(bus: number): number;
  fl_note_on(part: number, note: number, vel: number): void;
  fl_note_off(part: number, note: number): void;
  fl_all_notes_off(part: number): void;
  fl_render(nFrames: number): number;
  fl_render_mix(nFrames: number): number;
  fl_out_l(): number;
  fl_out_r(): number;
}

const REQUIRED_EXPORTS: readonly (keyof FeluccaWasmExports)[] = [
  'memory',
  'fl_init',
  'fl_reset',
  'fl_sample_rate',
  'fl_engine_count',
  'fl_engine_meta_json',
  'fl_engine_meta_len',
  'fl_part_param_meta_json',
  'fl_part_param_meta_len',
  'fl_set_engine',
  'fl_load_preset',
  'fl_set_param',
  'fl_get_param',
  'fl_set_part_mix',
  'fl_set_part_lfo',
  'fl_set_part_fx',
  'fl_set_fx_params',
  'fl_ext_buf',
  'fl_note_on',
  'fl_note_off',
  'fl_all_notes_off',
  'fl_render',
  'fl_render_mix',
  'fl_out_l',
  'fl_out_r',
];

export interface WasmHostOptions {
  wasmPath?: string;
  wasmBytes?: Uint8Array;
}

const UTF8_DECODER = new TextDecoder('utf-8');

function validateInstanceExports(instance: WebAssembly.Instance): FeluccaWasmExports {
  const rawExports = instance.exports as Record<string, unknown>;
  for (const sym of REQUIRED_EXPORTS) {
    if (rawExports[sym] === undefined) {
      throw new FeluccaError('E_WASM', `Missing required WASM export: ${sym}`);
    }
  }
  return rawExports as unknown as FeluccaWasmExports;
}

export class WasmSynthHost {
  readonly sampleRate: number;
  readonly engineCount: number;
  private readonly compiledModule: WebAssembly.Module;
  private readonly exports: FeluccaWasmExports;
  private cachedEngines: EngineMeta[] | null = null;

  private constructor(
    compiledModule: WebAssembly.Module,
    exports: FeluccaWasmExports,
    cachedEngines: EngineMeta[] | null = null,
  ) {
    this.compiledModule = compiledModule;
    this.exports = exports;
    this.cachedEngines = cachedEngines;
    const rate = exports.fl_init(SAMPLE_RATE);
    this.sampleRate = exports.fl_sample_rate();
    this.engineCount = exports.fl_engine_count();
    if (rate !== SAMPLE_RATE || this.sampleRate !== SAMPLE_RATE) {
      throw new FeluccaError(
        'E_WASM',
        `Unexpected WASM sample rate: init=${rate}, fl_sample_rate=${this.sampleRate} (expected ${SAMPLE_RATE})`,
      );
    }
  }

  static async create(options: WasmHostOptions = {}): Promise<WasmSynthHost> {
    let bytes: Uint8Array;
    if (options.wasmBytes) {
      bytes = options.wasmBytes;
    } else {
      const wasmPath = options.wasmPath ?? DEFAULT_WASM_PATH;
      try {
        bytes = readFileSync(wasmPath);
      } catch (err) {
        throw new FeluccaError('E_WASM', `Failed to read WASM binary at ${wasmPath}`, {
          cause: err,
          hint: 'Run `npm run wasm:build` or verify runtime/wasm/felucca.wasm is present.',
        });
      }
    }

    let mod: WebAssembly.Module;
    try {
      mod = await WebAssembly.compile(bytes as BufferSource);
    } catch (err) {
      throw new FeluccaError('E_WASM', 'Failed to compile felucca.wasm module', { cause: err });
    }

    const imports = WebAssembly.Module.imports(mod);
    if (imports.length > 0) {
      const names = imports.map((i) => `${i.module}.${i.name}`).join(', ');
      throw new FeluccaError(
        'E_WASM',
        `felucca.wasm must be standalone with zero imports, but found ${imports.length}: ${names}`,
      );
    }

    let instance: WebAssembly.Instance;
    try {
      instance = await WebAssembly.instantiate(mod, {});
    } catch (err) {
      throw new FeluccaError('E_WASM', 'Failed to instantiate felucca.wasm module', { cause: err });
    }

    return new WasmSynthHost(mod, validateInstanceExports(instance));
  }

  /**
   * Synchronously instantiates an isolated WASM host from the already-compiled
   * WebAssembly.Module with zero disk I/O and independent linear memory.
   */
  clone(): WasmSynthHost {
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(this.compiledModule, {});
    } catch (err) {
      throw new FeluccaError('E_WASM', 'Failed to clone felucca.wasm instance', { cause: err });
    }
    return new WasmSynthHost(this.compiledModule, validateInstanceExports(instance), this.cachedEngines);
  }

  reset(): void {
    this.exports.fl_reset();
  }

  getEngines(): EngineMeta[] {
    if (this.cachedEngines) {
      return this.cachedEngines;
    }
    const ptr = this.exports.fl_engine_meta_json() >>> 0;
    const len = this.exports.fl_engine_meta_len() >>> 0;
    const json = this.readUtf8(ptr, len);
    try {
      const parsed = JSON.parse(json) as EngineMeta[];
      if (!Array.isArray(parsed)) {
        throw new Error('Engine metadata root is not an array');
      }
      this.cachedEngines = parsed;
      return parsed;
    } catch (err) {
      throw new FeluccaError('E_WASM', 'Failed to parse static engine metadata JSON from WASM', {
        cause: err,
      });
    }
  }

  getPartParamMeta(part: number): ParamDesc[] {
    this.assertPart(part);
    const ptr = this.exports.fl_part_param_meta_json(part) >>> 0;
    const len = this.exports.fl_part_param_meta_len() >>> 0;
    const json = this.readUtf8(ptr, len);
    try {
      const parsed = JSON.parse(json) as ParamDesc[];
      if (!Array.isArray(parsed)) {
        throw new Error('Part param metadata root is not an array');
      }
      return parsed;
    } catch (err) {
      throw new FeluccaError('E_WASM', `Failed to parse part ${part} param metadata JSON from WASM`, {
        cause: err,
      });
    }
  }

  setEngine(part: number, engineIndex: number): void {
    this.assertPart(part);
    if (!Number.isInteger(engineIndex) || engineIndex < 0 || engineIndex >= this.engineCount) {
      throw new FeluccaError('E_NOT_FOUND', `Invalid WASM engine index: ${engineIndex}`, {
        received: engineIndex,
      });
    }
    this.exports.fl_set_engine(part, engineIndex);
  }

  loadPreset(part: number, presetIndex: number): void {
    this.assertPart(part);
    if (!Number.isInteger(presetIndex) || presetIndex < 0) {
      throw new FeluccaError('E_NOT_FOUND', `Invalid preset index: ${presetIndex}`, {
        received: presetIndex,
      });
    }
    this.exports.fl_load_preset(part, presetIndex);
  }

  setParam(part: number, paramIndex: number, value: number): void {
    this.assertPart(part);
    this.exports.fl_set_param(part, paramIndex | 0, Math.round(value) | 0);
  }

  getParam(part: number, paramIndex: number): number {
    this.assertPart(part);
    return this.exports.fl_get_param(part, paramIndex | 0) | 0;
  }

  setPartMix(part: number, gainQ15: number, panQ15: number): void {
    this.assertPart(part);
    this.exports.fl_set_part_mix(part, Math.round(gainQ15) | 0, Math.round(panQ15) | 0);
  }

  /**
   * Configures deterministic 32-sample control-rate LFO on a WASM part.
   * - `wave`: 0=SIN, 1=TRI, 2=SAW, 3=SQR, 4=SH (`LFO_WAVE_INDEX`)
   * - `rateMilliHz`: 50..40000 (`0.05..40.0 Hz`)
   * - `depthQ8`: signed Q8 modulation depth (`-32512..32512`, i.e., `depth * 256`;
   *   for `PITCH`, `256 = 1.0 semitone` so fractional vibrato like `0.25 st = 64` works smoothly;
   *   when `depthQ8 == 0`, LFO is completely bypassed)
   * - `dest`: 0=NONE, 1=PITCH, 2=CUTOFF, 3=AMP, 4=PAN, 5..12=E0..E7 (`LFO_DEST_INDEX`)
   * - `resetPhase`: resets LFO phase and deterministic S&H xorshift32 seed when truthy
   */
  setPartLfo(
    part: number,
    wave: number,
    rateMilliHz: number,
    depthQ8: number,
    dest: number,
    resetPhase: boolean | number = false,
  ): void {
    this.assertPart(part);
    this.exports.fl_set_part_lfo(
      part,
      Math.round(wave) | 0,
      Math.round(rateMilliHz) | 0,
      Math.round(depthQ8) | 0,
      Math.round(dest) | 0,
      resetPhase ? 1 : 0,
    );
  }

  /**
   * Configures stereo send levels (`0..32767` Q15) for a WASM part into the unified
   * Chorus / Delay / Reverb FX bus.
   */
  setPartFx(part: number, chorusQ15: number, delayQ15: number, reverbQ15: number): void {
    this.assertPart(part);
    this.exports.fl_set_part_fx(
      part,
      Math.round(chorusQ15) | 0,
      Math.round(delayQ15) | 0,
      Math.round(reverbQ15) | 0,
    );
  }

  /**
   * Configures global stereo Delay (`480..96000` samples = `10ms..2.0s` at 48 kHz,
   * feedback `0..29491` Q15 = up to `90%`) and Schroeder/Moorer Reverb (`0..32767` Q15).
   */
  setFxParams(
    delaySamples: number,
    delayFbQ15: number,
    reverbSizeQ15: number,
    reverbDampQ15: number,
  ): void {
    this.exports.fl_set_fx_params(
      Math.round(delaySamples) | 0,
      Math.round(delayFbQ15) | 0,
      Math.round(reverbSizeQ15) | 0,
      Math.round(reverbDampQ15) | 0,
    );
  }

  noteOn(part: number, note: number, velocity: number): void {
    this.assertPart(part);
    this.exports.fl_note_on(part, Math.round(note) | 0, Math.round(velocity) | 0);
  }

  noteOff(part: number, note: number): void {
    this.assertPart(part);
    this.exports.fl_note_off(part, Math.round(note) | 0);
  }

  allNotesOff(part: number): void {
    this.assertPart(part);
    this.exports.fl_all_notes_off(part);
  }

  renderInto(outL: Float32Array, outR: Float32Array, frames: number, offset = 0): void {
    if (!Number.isInteger(frames) || frames < 0) {
      throw new FeluccaError('E_USAGE', `Invalid render frame count: ${frames}`, {
        received: frames,
      });
    }
    if (offset < 0 || offset + frames > outL.length || offset + frames > outR.length) {
      throw new FeluccaError(
        'E_USAGE',
        `Render slice [${offset}, ${offset + frames}) exceeds output buffer length`,
      );
    }

    let remaining = frames;
    let cursor = offset;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_WASM_CHUNK);
      const rendered = this.exports.fl_render(chunk) >>> 0;
      if (rendered !== chunk) {
        throw new FeluccaError(
          'E_WASM',
          `WASM fl_render returned ${rendered} frames for requested ${chunk}`,
        );
      }
      const lPtr = this.exports.fl_out_l() >>> 0;
      const rPtr = this.exports.fl_out_r() >>> 0;
      const buf = this.exports.memory.buffer;
      outL.set(new Float32Array(buf, lPtr, chunk), cursor);
      outR.set(new Float32Array(buf, rPtr, chunk), cursor);
      cursor += chunk;
      remaining -= chunk;
    }
  }

  /**
   * Renders `frames` of WASM synthesis mixed sample-accurately with external JS track
   * dry + stereo FX send buses through the unified C99 Chorus/Delay/Reverb + single
   * -1.0 dBFS master soft-clipper.
   */
  renderIntoWithExternalMix(
    outL: Float32Array,
    outR: Float32Array,
    frames: number,
    extBuffers: ExternalMixBuffers,
    offset = 0,
    extOffset = 0,
  ): void {
    if (!Number.isInteger(frames) || frames < 0) {
      throw new FeluccaError('E_USAGE', `Invalid render frame count: ${frames}`, {
        received: frames,
      });
    }
    if (offset < 0 || offset + frames > outL.length || offset + frames > outR.length) {
      throw new FeluccaError(
        'E_USAGE',
        `Render slice [${offset}, ${offset + frames}) exceeds output buffer length`,
      );
    }

    const buses: readonly (Float32Array | undefined)[] = [
      extBuffers.dryL,
      extBuffers.dryR,
      extBuffers.chorusL,
      extBuffers.chorusR,
      extBuffers.delayL,
      extBuffers.delayR,
      extBuffers.reverbL,
      extBuffers.reverbR,
    ];
    for (let b = 0; b < buses.length; b++) {
      const arr = buses[b];
      if (arr !== undefined && (extOffset < 0 || extOffset + frames > arr.length)) {
        throw new FeluccaError(
          'E_USAGE',
          `External mix bus ${b} slice [${extOffset}, ${extOffset + frames}) exceeds buffer length ${arr.length}`,
        );
      }
    }

    let remaining = frames;
    let outCursor = offset;
    let extCursor = extOffset;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_WASM_CHUNK);
      const memBuf = this.exports.memory.buffer;
      for (let b = 0; b < buses.length; b++) {
        const src = buses[b];
        if (src !== undefined) {
          const ptr = this.exports.fl_ext_buf(b) >>> 0;
          if (ptr === 0) {
            throw new FeluccaError('E_WASM', `fl_ext_buf(${b}) returned null pointer`);
          }
          new Float32Array(memBuf, ptr, chunk).set(src.subarray(extCursor, extCursor + chunk));
        }
      }

      const rendered = this.exports.fl_render_mix(chunk) >>> 0;
      if (rendered !== chunk) {
        throw new FeluccaError(
          'E_WASM',
          `WASM fl_render_mix returned ${rendered} frames for requested ${chunk}`,
        );
      }
      const lPtr = this.exports.fl_out_l() >>> 0;
      const rPtr = this.exports.fl_out_r() >>> 0;
      const postBuf = this.exports.memory.buffer;
      outL.set(new Float32Array(postBuf, lPtr, chunk), outCursor);
      outR.set(new Float32Array(postBuf, rPtr, chunk), outCursor);

      outCursor += chunk;
      extCursor += chunk;
      remaining -= chunk;
    }
  }

  renderFramesWithExternalMix(
    nFrames: number,
    extBuffers: ExternalMixBuffers,
  ): { left: Float32Array; right: Float32Array } {
    const left = new Float32Array(nFrames);
    const right = new Float32Array(nFrames);
    this.renderIntoWithExternalMix(left, right, nFrames, extBuffers, 0, 0);
    return { left, right };
  }

  render(frames: number): { left: Float32Array; right: Float32Array } {
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    this.renderInto(left, right, frames, 0);
    return { left, right };
  }

  private assertPart(part: number): void {
    if (!Number.isInteger(part) || part < 0 || part >= MAX_PARTS) {
      throw new FeluccaError('E_USAGE', `Part index out of range 0..${MAX_PARTS - 1}: ${part}`, {
        received: part,
      });
    }
  }

  private readUtf8(ptr: number, len: number): string {
    const view = new Uint8Array(this.exports.memory.buffer, ptr, len);
    return UTF8_DECODER.decode(view);
  }
}
