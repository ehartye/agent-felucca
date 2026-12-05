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
  fl_set_part_mix(part: number, gainQ15: number, panQ15: number): void;
  fl_note_on(part: number, note: number, vel: number): void;
  fl_note_off(part: number, note: number): void;
  fl_all_notes_off(part: number): void;
  fl_render(nFrames: number): number;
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
  'fl_set_part_mix',
  'fl_note_on',
  'fl_note_off',
  'fl_all_notes_off',
  'fl_render',
  'fl_out_l',
  'fl_out_r',
];

export interface WasmHostOptions {
  wasmPath?: string;
  wasmBytes?: Uint8Array;
}

const UTF8_DECODER = new TextDecoder('utf-8');

export class WasmSynthHost {
  readonly sampleRate: number;
  readonly engineCount: number;
  private readonly exports: FeluccaWasmExports;
  private cachedEngines: EngineMeta[] | null = null;

  private constructor(exports: FeluccaWasmExports) {
    this.exports = exports;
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

    const rawExports = instance.exports as Record<string, unknown>;
    for (const sym of REQUIRED_EXPORTS) {
      if (rawExports[sym] === undefined) {
        throw new FeluccaError('E_WASM', `Missing required WASM export: ${sym}`);
      }
    }

    return new WasmSynthHost(rawExports as unknown as FeluccaWasmExports);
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

  setPartMix(part: number, gainQ15: number, panQ15: number): void {
    this.assertPart(part);
    this.exports.fl_set_part_mix(part, Math.round(gainQ15) | 0, Math.round(panQ15) | 0);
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
