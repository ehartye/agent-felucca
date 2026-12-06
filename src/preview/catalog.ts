import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { FeluccaError } from '../errors.ts';

export interface TrackMetadata {
  engine?: string;
  engines?: string[];
  preset?: string;
  presets?: string[];
  durationSec?: number;
  peakDb?: number;
  rmsDb?: number;
  dcOffset?: number;
  sampleRate?: number;
  channels?: number;
  frames?: number;
  format?: string;
  bpm?: number;
  schema?: string;
  documentSchema?: string;
  clippedSamples?: number;
  nonSilent?: boolean;
  sha256?: string;
}

export interface PublicTrack {
  id: number;
  basename: string;
  title: string;
  url: string;
  sizeBytes: number;
  meta?: TrackMetadata;
  sidecar?: Record<string, unknown>;
}

export interface CatalogEntry {
  publicTrack: PublicTrack;
  filePath: string;
  sizeBytes: number;
}

export interface PreviewCatalog {
  tracks: readonly CatalogEntry[];
  publicTracks: readonly PublicTrack[];
}

export interface BuildPreviewCatalogOptions {
  lenient?: boolean;
}

interface WavHeaderInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  format: 'float32' | 'pcm16' | 'pcm' | 'unknown';
  durationSec?: number;
}

const PATH_KEY_DENYLIST = new Set([
  'path',
  'filepath',
  'out',
  'outpath',
  'output',
  'outputpath',
  'input',
  'inputpath',
  'source',
  'sourcepath',
  'sourcefile',
  'file',
  'dir',
  'directory',
  'cwd',
  'abspath',
  'absolutepath',
  'wavpath',
  'sidecarpath',
  'manifestpath',
  'fullpath',
  'resolvedpath',
  'workdir',
  'homedir',
]);

const MAX_SIDECAR_BYTES = 1024 * 1024; // 1 MiB safety cap
const MAX_SANITIZE_DEPTH = 12;
const MAX_WAV_HEADER_SCAN_BYTES = 4 * 1024 * 1024; // 4 MiB chunk-walk cap
const MAX_WAV_CHUNKS = 64;
const REDACTED_PATH_TOKEN = '<redacted-path>';

const INLINE_FILE_URI_RE = /file:\/\/[^\s"',;<>()[\]{}]+/gi;
const INLINE_WIN_DRIVE_RE = /(?<![A-Za-z0-9])[A-Za-z]:(?:[\\/][^\s"',;<>()[\]{}]+)+/g;
const INLINE_UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+(?:\\[^\s"',;<>()[\]{}]+)+/g;
const INLINE_POSIX_HOST_PATH_RE =
  /(?<![A-Za-z0-9._-])\/(?:[Uu]sers|[Hh]ome|[Tt]mp|[Vv]ar|[Ee]tc|[Oo]pt|[Mm]nt|[Vv]olumes|[Pp]rivate|[Rr]oot|[A-Za-z]\/[Uu]sers)(?:\/[^\s"',;<>()[\]{}]+)+/g;

function redactInlinePaths(value: string): string {
  return value
    .replace(INLINE_FILE_URI_RE, REDACTED_PATH_TOKEN)
    .replace(INLINE_WIN_DRIVE_RE, REDACTED_PATH_TOKEN)
    .replace(INLINE_UNC_PATH_RE, REDACTED_PATH_TOKEN)
    .replace(INLINE_POSIX_HOST_PATH_RE, REDACTED_PATH_TOKEN);
}

function isAbsolutePathString(value: string): boolean {
  const trimmed = value.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]/.test(trimmed)) return true;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^\/(?!audio\/\d+$)[^/\s]+\/.+/.test(trimmed)) return true;
  return false;
}

function isPathLikeKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  return PATH_KEY_DENYLIST.has(normalized) || normalized.endsWith('path') || normalized.endsWith('file');
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_SANITIZE_DEPTH) {
    return undefined;
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    return isAbsolutePathString(value) ? undefined : redactInlinePaths(value);
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const clean = sanitizeJsonValue(item, depth + 1);
      if (clean !== undefined) {
        out.push(clean);
      }
    }
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isPathLikeKey(key) && typeof val === 'string') {
        continue;
      }
      const clean = sanitizeJsonValue(val, depth + 1);
      if (clean !== undefined) {
        out[key] = clean;
      }
    }
    return out;
  }
  return undefined;
}

function readWavHeader(filePath: string): WavHeaderInfo | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const fileSize = fstatSync(fd).size;
    if (fileSize < 44) {
      return undefined;
    }

    const initBuf = Buffer.alloc(Math.min(4096, fileSize));
    const initBytes = readSync(fd, initBuf, 0, initBuf.length, 0);
    if (initBytes < 44) {
      return undefined;
    }
    if (initBuf.toString('ascii', 0, 4) !== 'RIFF' || initBuf.toString('ascii', 8, 12) !== 'WAVE') {
      return undefined;
    }

    const readBytesAt = (pos: number, len: number, scratch: Buffer): boolean => {
      if (pos < 0 || pos + len > fileSize) {
        return false;
      }
      if (pos + len <= initBytes) {
        initBuf.copy(scratch, 0, pos, pos + len);
        return true;
      }
      return readSync(fd!, scratch, 0, len, pos) === len;
    };

    const chunkHdr = Buffer.alloc(8);
    const fmtBuf = Buffer.alloc(16);

    let offset = 12;
    let chunksScanned = 0;
    let audioFormat: number | undefined;
    let channels: number | undefined;
    let sampleRate: number | undefined;
    let byteRate: number | undefined;
    let bitsPerSample: number | undefined;
    let dataSize: number | undefined;

    while (
      chunksScanned < MAX_WAV_CHUNKS &&
      offset + 8 <= fileSize &&
      offset <= MAX_WAV_HEADER_SCAN_BYTES
    ) {
      if (!readBytesAt(offset, 8, chunkHdr)) {
        break;
      }
      const chunkId = chunkHdr.toString('ascii', 0, 4);
      const chunkSize = chunkHdr.readUInt32LE(4);
      const bodyStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && readBytesAt(bodyStart, 16, fmtBuf)) {
        audioFormat = fmtBuf.readUInt16LE(0);
        channels = fmtBuf.readUInt16LE(2);
        sampleRate = fmtBuf.readUInt32LE(4);
        byteRate = fmtBuf.readUInt32LE(8);
        bitsPerSample = fmtBuf.readUInt16LE(14);
      } else if (chunkId === 'data') {
        dataSize = chunkSize;
      }

      if (audioFormat !== undefined && dataSize !== undefined) {
        break;
      }

      // RIFF chunks are word-aligned
      const advance = 8 + chunkSize + (chunkSize % 2);
      if (!Number.isSafeInteger(advance) || advance < 8) {
        break;
      }
      offset += advance;
      chunksScanned++;
    }

    if (
      sampleRate === undefined ||
      channels === undefined ||
      bitsPerSample === undefined ||
      audioFormat === undefined ||
      sampleRate <= 0 ||
      channels <= 0
    ) {
      return undefined;
    }

    let format: WavHeaderInfo['format'] = 'unknown';
    if (audioFormat === 3 && bitsPerSample === 32) {
      format = 'float32';
    } else if (audioFormat === 1 && bitsPerSample === 16) {
      format = 'pcm16';
    } else if (audioFormat === 1) {
      format = 'pcm';
    }

    let durationSec: number | undefined;
    if (dataSize !== undefined && byteRate !== undefined && byteRate > 0) {
      durationSec = Number((dataSize / byteRate).toFixed(4));
    }

    return { sampleRate, channels, bitsPerSample, format, durationSec };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function readSidecar(wavPath: string): Record<string, unknown> | undefined {
  const sidecarPath = `${wavPath}.json`;
  try {
    const st = statSync(sidecarPath);
    if (!st.isFile() || st.size > MAX_SIDECAR_BYTES) {
      return undefined;
    }
    const rawText = readFileSync(sidecarPath, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const sanitized = sanitizeJsonValue(parsed, 0);
    if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
      return undefined;
    }
    return sanitized as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickFiniteNumber(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function pickBoolean(obj: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') {
      return val;
    }
  }
  return undefined;
}

function collectNestedEngines(sidecar: Record<string, unknown>): string[] | undefined {
  const engines = new Set<string>();
  const direct = sidecar.engines;
  if (Array.isArray(direct)) {
    for (const item of direct) {
      if (typeof item === 'string' && item.trim().length > 0) {
        engines.add(item.trim());
      }
    }
  }
  const tracks = sidecar.tracks;
  if (tracks && typeof tracks === 'object') {
    const values = Array.isArray(tracks) ? tracks : Object.values(tracks as Record<string, unknown>);
    for (const track of values) {
      if (track && typeof track === 'object' && !Array.isArray(track)) {
        const eng = (track as Record<string, unknown>).engine;
        if (typeof eng === 'string' && eng.trim().length > 0) {
          engines.add(eng.trim());
        }
      }
    }
  }
  return engines.size > 0 ? [...engines] : undefined;
}

function collectNestedPresets(sidecar: Record<string, unknown>): string[] | undefined {
  const presets = new Set<string>();
  const direct = sidecar.presets;
  if (Array.isArray(direct)) {
    for (const item of direct) {
      if (typeof item === 'string' && item.trim().length > 0) {
        presets.add(item.trim());
      }
    }
  }
  const tracks = sidecar.tracks;
  if (tracks && typeof tracks === 'object') {
    const values = Array.isArray(tracks) ? tracks : Object.values(tracks as Record<string, unknown>);
    for (const track of values) {
      if (track && typeof track === 'object' && !Array.isArray(track)) {
        const preset = (track as Record<string, unknown>).preset;
        if (typeof preset === 'string' && preset.trim().length > 0) {
          presets.add(preset.trim());
        }
      }
    }
  }
  return presets.size > 0 ? [...presets] : undefined;
}

function extractTrackMetadata(
  sidecar: Record<string, unknown> | undefined,
  wavInfo: WavHeaderInfo | undefined,
): TrackMetadata | undefined {
  const meta: TrackMetadata = {};

  const sources: Record<string, unknown>[] = [];
  if (sidecar) {
    sources.push(sidecar);
    for (const nestedKey of ['stats', 'audio', 'metrics', 'render', 'patch', 'pattern']) {
      const nested = sidecar[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        sources.push(nested as Record<string, unknown>);
      }
    }
  }

  for (const src of sources) {
    meta.engine ??= pickString(src, ['engine']);
    meta.preset ??= pickString(src, ['preset']);
    meta.durationSec ??= pickFiniteNumber(src, ['durationSec', 'duration']);
    meta.peakDb ??= pickFiniteNumber(src, ['samplePeakDb', 'peakDb', 'peakDbfs', 'peak']);
    meta.rmsDb ??= pickFiniteNumber(src, ['rmsDb', 'rmsDbfs', 'rms']);
    meta.dcOffset ??= pickFiniteNumber(src, ['dcOffset', 'dc']);
    meta.sampleRate ??= pickFiniteNumber(src, ['sampleRate', 'sample_rate']);
    meta.channels ??= pickFiniteNumber(src, ['channels']);
    meta.frames ??= pickFiniteNumber(src, ['frames']);
    meta.format ??= pickString(src, ['format']);
    meta.bpm ??= pickFiniteNumber(src, ['bpm']);
    meta.schema ??= pickString(src, ['schema']);
    meta.documentSchema ??= pickString(src, ['documentSchema']);
    meta.clippedSamples ??= pickFiniteNumber(src, ['clippedSamples']);
    meta.nonSilent ??= pickBoolean(src, ['nonSilent']);
    meta.sha256 ??= pickString(src, ['sha256']);
  }

  if (sidecar) {
    meta.engines ??= collectNestedEngines(sidecar);
    meta.presets ??= collectNestedPresets(sidecar);
  }

  if (meta.engine === undefined && meta.engines && meta.engines.length === 1) {
    meta.engine = meta.engines[0];
  }
  if (meta.preset === undefined && meta.presets && meta.presets.length > 0) {
    meta.preset = meta.presets.join(', ');
  }

  if (wavInfo) {
    meta.sampleRate ??= wavInfo.sampleRate;
    meta.channels ??= wavInfo.channels;
    meta.durationSec ??= wavInfo.durationSec;
    if (wavInfo.format !== 'unknown') {
      meta.format ??= wavInfo.format;
    }
  }

  return Object.keys(meta).length > 0 ? meta : undefined;
}

function compareDeterministic(a: string, b: string): number {
  const aLow = a.toLowerCase();
  const bLow = b.toLowerCase();
  if (aLow < bLow) return -1;
  if (aLow > bLow) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const TRANSIENT_FS_ERROR_CODES = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'ENOTDIR']);

function isTransientFsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code);
}

export function buildPreviewCatalog(
  targets: readonly string[],
  options: BuildPreviewCatalogOptions = {},
): PreviewCatalog {
  const lenient = options.lenient === true;
  if (!targets || targets.length === 0) {
    if (lenient) {
      return { tracks: [], publicTracks: [] };
    }
    throw new FeluccaError('E_NOT_FOUND', 'No preview targets provided.', {
      hint: 'Pass one or more .wav files or directories containing .wav files.',
    });
  }

  const seenKeys = new Set<string>();
  const resolvedFiles: string[] = [];

  const addWavFile = (absPath: string): void => {
    const dedupKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      resolvedFiles.push(absPath);
    }
  };

  for (const rawTarget of targets) {
    const absTarget = resolve(rawTarget);
    let st;
    try {
      st = statSync(absTarget);
    } catch (err) {
      if (lenient && isTransientFsError(err)) {
        continue;
      }
      throw new FeluccaError('E_NOT_FOUND', `Preview target not found: ${basename(rawTarget)}`, {
        pointer: basename(rawTarget),
        hint: 'Verify that the .wav file or directory exists before running preview.',
      });
    }

    if (st.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(absTarget, { withFileTypes: true });
      } catch (err) {
        if (lenient && isTransientFsError(err)) {
          continue;
        }
        throw err;
      }
      const wavNames = entries
        .filter((entry) => {
          if (!entry.name.toLowerCase().endsWith('.wav')) {
            return false;
          }
          if (entry.isFile()) {
            return true;
          }
          if (entry.isSymbolicLink()) {
            try {
              return statSync(join(absTarget, entry.name)).isFile();
            } catch {
              return false;
            }
          }
          return false;
        })
        .map((entry) => entry.name)
        .sort(compareDeterministic);

      for (const name of wavNames) {
        addWavFile(join(absTarget, name));
      }
    } else if (st.isFile()) {
      if (absTarget.toLowerCase().endsWith('.wav')) {
        addWavFile(absTarget);
      }
    }
  }

  if (resolvedFiles.length === 0) {
    if (lenient) {
      return { tracks: [], publicTracks: [] };
    }
    throw new FeluccaError('E_NOT_FOUND', 'No .wav files found in the provided preview targets.', {
      hint: 'Render a 48 kHz WAV file first or pass a directory containing .wav files.',
    });
  }

  const tracks: CatalogEntry[] = [];
  for (const filePath of resolvedFiles) {
    let st;
    try {
      st = statSync(filePath);
    } catch (err) {
      if (lenient && isTransientFsError(err)) {
        continue;
      }
      throw err;
    }
    if (!st.isFile()) {
      continue;
    }

    const idx = tracks.length;
    const fileBase = basename(filePath);
    const sidecar = readSidecar(filePath);
    const wavInfo = readWavHeader(filePath);
    const meta = extractTrackMetadata(sidecar, wavInfo);

    const sidecarName = sidecar ? pickString(sidecar, ['name', 'title']) : undefined;
    const stem = fileBase.replace(/\.wav$/i, '');
    const title = sidecarName ?? stem;

    const publicTrack: PublicTrack = {
      id: idx,
      basename: fileBase,
      title,
      url: `/audio/${idx}`,
      sizeBytes: st.size,
      ...(meta ? { meta } : {}),
      ...(sidecar ? { sidecar } : {}),
    };

    tracks.push({
      publicTrack,
      filePath,
      sizeBytes: st.size,
    });
  }

  if (tracks.length === 0 && !lenient) {
    throw new FeluccaError('E_NOT_FOUND', 'No .wav files found in the provided preview targets.', {
      hint: 'Render a 48 kHz WAV file first or pass a directory containing .wav files.',
    });
  }

  return {
    tracks,
    publicTracks: tracks.map((t) => t.publicTrack),
  };
}
