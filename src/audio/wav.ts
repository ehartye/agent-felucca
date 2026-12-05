import { FeluccaError } from '../errors.ts';
import { SAMPLE_RATE } from '../wasm/host.ts';

export type WavFormat = 'float32' | 'pcm16';

export const WAV_HEADER_BYTES = 44;
export const WAV_CHANNELS = 2;

export interface EncodeWavOptions {
  format?: WavFormat;
  sampleRate?: number;
}

export interface ParsedWavHeader {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
}

export function assertFiniteStereoSamples(left: Float32Array, right: Float32Array): void {
  if (left.length !== right.length) {
    throw new FeluccaError(
      'E_USAGE',
      `Stereo buffer length mismatch: left=${left.length}, right=${right.length}`,
      { received: { left: left.length, right: right.length } },
    );
  }
  for (let i = 0; i < left.length; i++) {
    const l = left[i];
    const r = right[i];
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `Non-finite audio sample detected at frame ${i} (L=${l}, R=${r})`,
        { received: { frame: i, left: l, right: r } },
      );
    }
  }
}

export function encodeWav(
  left: Float32Array,
  right: Float32Array,
  options: EncodeWavOptions = {},
): Buffer {
  assertFiniteStereoSamples(left, right);

  const format: WavFormat = options.format ?? 'float32';
  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new FeluccaError('E_USAGE', `Invalid WAV sample rate: ${sampleRate}`, {
      received: sampleRate,
    });
  }

  const frames = left.length;
  const audioFormat = format === 'float32' ? 3 : 1;
  const bitsPerSample = format === 'float32' ? 32 : 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = WAV_CHANNELS * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = frames * blockAlign;
  if (36 + dataBytes > 0xffffffff) {
    throw new FeluccaError('E_USAGE', `WAV payload exceeds 4 GiB RIFF limit (${dataBytes} bytes)`, {
      received: dataBytes,
    });
  }

  const buf = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);

  // Exact 44-byte little-endian RIFF/WAVE header
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(WAV_CHANNELS, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  let offset = WAV_HEADER_BYTES;
  if (format === 'float32') {
    for (let i = 0; i < frames; i++) {
      const l = left[i] === 0 ? 0 : left[i];
      const r = right[i] === 0 ? 0 : right[i];
      buf.writeFloatLE(l, offset);
      buf.writeFloatLE(r, offset + 4);
      offset += 8;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      const cl = Math.max(-1, Math.min(1, left[i]));
      const cr = Math.max(-1, Math.min(1, right[i]));
      const il = Math.max(-32768, Math.min(32767, Math.round(cl < 0 ? cl * 32768 : cl * 32767)));
      const ir = Math.max(-32768, Math.min(32767, Math.round(cr < 0 ? cr * 32768 : cr * 32767)));
      buf.writeInt16LE(il, offset);
      buf.writeInt16LE(ir, offset + 2);
      offset += 4;
    }
  }

  return buf;
}

export function parseWavHeader(buf: Uint8Array): ParsedWavHeader {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < WAV_HEADER_BYTES) {
    throw new FeluccaError('E_SCHEMA', `WAV buffer too short: ${b.length} bytes`, {
      received: b.length,
    });
  }
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new FeluccaError('E_SCHEMA', 'Buffer is not a RIFF/WAVE file');
  }
  if (b.toString('ascii', 12, 16) !== 'fmt ' || b.readUInt32LE(16) !== 16) {
    throw new FeluccaError('E_SCHEMA', 'Expected canonical 16-byte fmt chunk at offset 12');
  }
  if (b.toString('ascii', 36, 40) !== 'data') {
    throw new FeluccaError('E_SCHEMA', 'Expected canonical data chunk at offset 36');
  }

  const audioFormat = b.readUInt16LE(20);
  const channels = b.readUInt16LE(22);
  const sampleRate = b.readUInt32LE(24);
  const byteRate = b.readUInt32LE(28);
  const blockAlign = b.readUInt16LE(32);
  const bitsPerSample = b.readUInt16LE(34);
  const dataBytes = b.readUInt32LE(40);
  const frames = blockAlign > 0 ? Math.floor(dataBytes / blockAlign) : 0;

  return {
    audioFormat,
    channels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    dataOffset: WAV_HEADER_BYTES,
    dataBytes,
    frames,
  };
}
