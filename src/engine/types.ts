export const P_INDEX = {
  ATK: 0,
  DEC: 1,
  SUS: 2,
  REL: 3,
  FTYPE: 4,
  FENV: 5,
  MONO: 6,
  E0: 7,
  E1: 8,
  E2: 9,
  E3: 10,
  E4: 11,
  E5: 12,
  E6: 13,
  E7: 14,
  COUNT: 15,
} as const;

export type ParamIndex = (typeof P_INDEX)[keyof typeof P_INDEX];

export type ParamFormat =
  | 'int'
  | 'pct'
  | 'bipct'
  | 'time'
  | 'lfohz'
  | 'cutoff'
  | 'db'
  | 'semi'
  | 'enum'
  | 'bpm'
  | 'note'
  | 'onoff'
  | 'oct'
  | 'steps';

export interface ParamDesc {
  readonly index: number;
  readonly label: string;
  readonly fmt: ParamFormat;
  readonly min: number;
  readonly max: number;
  readonly def: number;
  readonly names?: readonly string[];
  readonly unit?: string;
}

export interface PresetDesc {
  readonly index: number;
  readonly name: string;
  readonly params: readonly number[];
  readonly env: readonly [number, number, number, number];
  readonly fenv: number;
  readonly mono: boolean;
}

export interface EngineMeta {
  readonly id: string;
  readonly name: string;
  readonly kind: 'wasm' | 'js';
  readonly engineIndex?: number;
  readonly poly: number;
  readonly pageTitles?: readonly [string, string];
  readonly params: readonly ParamDesc[];
  readonly presets: readonly PresetDesc[];
}

export interface JsEnginePart {
  reset(): void;
  setParam(index: number, value: number): void;
  setPitchBend?(semitones: number): void;
  noteOn(note: number, vel: number): void;
  noteOff(note: number): void;
  allNotesOff(): void;
  render(outL: Float32Array, outR: Float32Array, n: number): void;
}

export interface FeluccaJsEngine {
  readonly id: string;
  readonly name: string;
  readonly params: readonly ParamDesc[];
  readonly presets: readonly PresetDesc[];
  createPart(sampleRate: number): JsEnginePart;
}

/** Per-part master headroom scaling factor (matches dsp/felucca_host.c). */
export const PART_HEADROOM = 0.25;

/** Stateless master soft-clipper knee (-1.5 dBFS). */
export const SOFT_CLIP_KNEE = Math.fround(0.84139514);

/** Stateless master soft-clipper hard ceiling (-1.0 dBFS, float32-safe <= -1.0 dBFS). */
export const SOFT_CLIP_CEILING = Math.fround(0.8912509);

const SOFT_CLIP_HEADROOM = Math.fround(SOFT_CLIP_CEILING - SOFT_CLIP_KNEE);
const KNEE_F32 = Math.fround(SOFT_CLIP_KNEE);
const CEILING_F32 = Math.fround(SOFT_CLIP_CEILING);

/**
 * Pure-float stateless soft-clipper matching dsp/felucca_host.c:
 * - Identity for |x| <= -1.5 dBFS
 * - C2-smooth Pade [3/2] tanh curve clamped at u=3 to -1.0 dBFS ceiling
 * - Maps NaN to 0 and +/-Infinity to +/-ceiling
 */
export function softClipSample(x: number): number {
  const xf = Math.fround(x);
  if (Number.isNaN(xf)) {
    return 0;
  }
  const ax = xf < 0 ? -xf : xf;
  if (ax <= KNEE_F32) {
    return xf;
  }
  const u = Math.fround(Math.fround(ax - KNEE_F32) / SOFT_CLIP_HEADROOM);
  let y: number;
  if (u >= 3) {
    y = CEILING_F32;
  } else {
    const u2 = Math.fround(u * u);
    const num = Math.fround(u * Math.fround(27 + u2));
    const den = Math.fround(27 + Math.fround(9 * u2));
    const t = Math.fround(num / den);
    y = Math.fround(KNEE_F32 + Math.fround(SOFT_CLIP_HEADROOM * t));
    if (y > CEILING_F32) {
      y = CEILING_F32;
    }
  }
  return xf < 0 ? -y : y;
}

/** Applies softClipSample in-place to the first `n` elements of `buf`. */
export function softClipBuffer(buf: Float32Array, n: number = buf.length): void {
  const len = Math.min(n, buf.length);
  for (let i = 0; i < len; i++) {
    buf[i] = softClipSample(buf[i]);
  }
}
