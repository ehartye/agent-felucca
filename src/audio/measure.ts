import { createHash } from 'node:crypto';
import { SAMPLE_RATE } from '../wasm/host.ts';
import { assertFiniteStereoSamples, WAV_CHANNELS, type WavFormat } from './wav.ts';

const FLOOR_DB = -120;

export interface AudioMetrics {
  sampleRate: number;
  channels: number;
  format: WavFormat;
  frames: number;
  durationSec: number;
  sha256: string;
  samplePeakDb: number;
  rmsDb: number;
  dcOffset: number;
  clippedSamples: number;
  nonSilent: boolean;
}

export interface MeasureAudioOptions {
  format?: WavFormat;
  sampleRate?: number;
  wavBuffer?: Uint8Array;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toDbfs(linear: number): number {
  if (linear <= 0) {
    return FLOOR_DB;
  }
  const db = 20 * Math.log10(linear);
  return db < FLOOR_DB ? FLOOR_DB : roundTo(db, 4);
}

export function measureAudio(
  left: Float32Array,
  right: Float32Array,
  options: MeasureAudioOptions = {},
): AudioMetrics {
  assertFiniteStereoSamples(left, right);

  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  const format: WavFormat = options.format ?? 'float32';
  const frames = left.length;

  let peak = 0;
  let sumSq = 0;
  let sumL = 0;
  let sumR = 0;
  let clippedSamples = 0;

  for (let i = 0; i < frames; i++) {
    const l = left[i];
    const r = right[i];
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
    if (al >= 1.0) clippedSamples++;
    if (ar >= 1.0) clippedSamples++;
    sumSq += l * l + r * r;
    sumL += l;
    sumR += r;
  }

  const rms = frames > 0 ? Math.sqrt(sumSq / (frames * WAV_CHANNELS)) : 0;
  const dcL = frames > 0 ? sumL / frames : 0;
  const dcR = frames > 0 ? sumR / frames : 0;
  const dcOffsetRaw = Math.abs(dcL) >= Math.abs(dcR) ? dcL : dcR;

  const hash = createHash('sha256');
  if (options.wavBuffer) {
    hash.update(options.wavBuffer);
  } else {
    hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
    hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  }

  const samplePeakDb = toDbfs(peak);
  const rmsDb = toDbfs(rms);
  const nonSilent = rmsDb > -60 && peak > 1e-4;

  return {
    sampleRate,
    channels: WAV_CHANNELS,
    format,
    frames,
    durationSec: roundTo(frames / sampleRate, 6),
    sha256: hash.digest('hex'),
    samplePeakDb,
    rmsDb,
    dcOffset: roundTo(dcOffsetRaw, 6),
    clippedSamples,
    nonSilent,
  };
}
