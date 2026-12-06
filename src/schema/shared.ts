import { z, type ZodError } from 'zod';
import type { EngineRegistry } from '../engine/registry.ts';
import {
  P_INDEX,
  type EngineMeta,
  type ParamDesc,
  type ParamFormat,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';

export const VALIDATED_DOC_BRAND = Symbol('felucca.validatedDocument');

export const DRUM_NOTE_ALIASES: Readonly<Record<string, number>> = {
  kick: 36,
  bd: 36,
  snare: 38,
  sd: 38,
  clap: 39,
  cp: 39,
  chh: 42,
  hh: 42,
  ohh: 46,
  ltom: 45,
  htom: 50,
  perc: 56,
  cb: 56,
  rim: 56,
};

const NOTE_SEMITONES: Record<string, number> = {
  c: 0,
  d: 2,
  e: 4,
  f: 5,
  g: 7,
  a: 9,
  b: 11,
};

const NOTE_NAME_RE = /^([A-Ga-g])([#b]?)(-?\d+)$/;

export const INTEGER_PARAM_FORMATS: ReadonlySet<ParamFormat> = new Set([
  'int',
  'enum',
  'onoff',
  'semi',
  'oct',
  'note',
  'steps',
]);

export function escapeJsonPointerSegment(segment: string | number): string {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

export function formatJsonPointer(path: readonly (string | number | symbol)[]): string {
  if (path.length === 0) {
    return '/';
  }
  return (
    '/' +
    path
      .map((seg) => escapeJsonPointerSegment(typeof seg === 'symbol' ? String(seg) : seg))
      .join('/')
  );
}

export function lookupPath(root: unknown, path: readonly (string | number)[]): unknown {
  let cursor: unknown = root;
  for (const seg of path) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') {
      return undefined;
    }
    if (Array.isArray(cursor)) {
      const idx = typeof seg === 'number' ? seg : Number(seg);
      cursor = Number.isInteger(idx) ? cursor[idx] : undefined;
    } else {
      cursor = (cursor as Record<string, unknown>)[String(seg)];
    }
  }
  return cursor;
}

export function zodErrorToFeluccaError(error: ZodError, rawInput: unknown): FeluccaError {
  const issue = error.issues[0];
  if (!issue) {
    return new FeluccaError('E_SCHEMA', 'Schema validation failed', {
      pointer: '/',
      received: rawInput,
    });
  }

  const segments: (string | number)[] = issue.path.map((seg) =>
    typeof seg === 'symbol' ? String(seg) : seg,
  );
  if (
    issue.code === 'unrecognized_keys' &&
    'keys' in issue &&
    Array.isArray(issue.keys) &&
    issue.keys.length > 0
  ) {
    segments.push(String(issue.keys[0]));
  }

  const pointer = formatJsonPointer(segments);
  const received = segments.length > 0 ? lookupPath(rawInput, segments) : rawInput;
  return new FeluccaError('E_SCHEMA', issue.message, { pointer, received });
}

export function parseNoteValue(value: number | string, pointer?: string): number {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 127) {
      throw new FeluccaError('E_SCHEMA', `MIDI note must be an integer 0..127 (got ${value})`, {
        pointer,
        received: value,
      });
    }
    return value;
  }

  const trimmed = value.trim();
  const drumMidi = DRUM_NOTE_ALIASES[trimmed.toLowerCase()];
  if (drumMidi !== undefined) {
    return drumMidi;
  }

  const match = NOTE_NAME_RE.exec(trimmed);
  if (!match) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Invalid note name "${value}" (expected MIDI 0..127, note name like C4/F#2/Bb3, or drum alias like kick/snare/chh/ohh)`,
      { pointer, received: value },
    );
  }

  const letter = match[1].toLowerCase();
  const accidental = match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0;
  const octave = Number.parseInt(match[3], 10);
  const midi = (octave + 1) * 12 + NOTE_SEMITONES[letter] + accidental;

  if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Note "${value}" resolves to MIDI ${midi}, outside valid range 0..127`,
      { pointer, received: value },
    );
  }
  return midi;
}

export const parseNoteInput = parseNoteValue;

export const lfoWaveSchema = z.enum(['sine', 'tri', 'saw', 'sqr', 'sh']);
export type LfoWave = z.infer<typeof lfoWaveSchema>;

export const lfoSyncSchema = z.enum([
  '1/1',
  '1/2',
  '1/4',
  '1/8',
  '1/16',
  '1/4t',
  '1/8t',
  '1/16t',
]);
export type LfoSyncDivision = z.infer<typeof lfoSyncSchema>;

export const LFO_SYNC_DIVISORS: Readonly<Record<LfoSyncDivision, number>> = {
  '1/1': 240,
  '1/2': 120,
  '1/4': 60,
  '1/8': 30,
  '1/16': 15,
  '1/4t': 40,
  '1/8t': 20,
  '1/16t': 10,
};

export const lfoSchema = z
  .strictObject({
    wave: lfoWaveSchema.optional(),
    rateHz: z.number().finite().min(0.05).max(40).optional(),
    sync: lfoSyncSchema.optional(),
    depth: z.number().finite().min(-127).max(127),
    target: z.string().trim().min(1),
  })
  .superRefine((lfo, ctx) => {
    if (lfo.rateHz !== undefined && lfo.sync !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['sync'],
        message: 'LFO cannot specify both "rateHz" and "sync"',
      });
    }
  });
export type LfoConfig = z.infer<typeof lfoSchema>;

export const sendsSchema = z.strictObject({
  chorus: z.number().finite().min(0).max(100).optional(),
  delay: z.number().finite().min(0).max(100).optional(),
  reverb: z.number().finite().min(0).max(100).optional(),
});
export type SendsConfig = z.infer<typeof sendsSchema>;

export const delaySyncSchema = z.enum(['1/4', '3/16', '1/8', '1/16']);
export type DelaySyncDivision = z.infer<typeof delaySyncSchema>;

export const DELAY_SYNC_BEATS: Readonly<Record<DelaySyncDivision, number>> = {
  '1/4': 1,
  '3/16': 0.75,
  '1/8': 0.5,
  '1/16': 0.25,
};

export const fxSchema = z
  .strictObject({
    delayTimeMs: z.number().finite().min(10).max(2000).optional(),
    delaySync: delaySyncSchema.optional(),
    delayFeedback: z.number().finite().min(0).max(90).optional(),
    reverbSize: z.number().finite().min(0).max(100).optional(),
    reverbDamp: z.number().finite().min(0).max(100).optional(),
  })
  .superRefine((fx, ctx) => {
    if (fx.delayTimeMs !== undefined && fx.delaySync !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['delaySync'],
        message: 'FX cannot specify both "delayTimeMs" and "delaySync"',
      });
    }
  });
export type FxConfig = z.infer<typeof fxSchema>;

export type ResolvedLfoDestination =
  | { readonly kind: 'pitch' }
  | { readonly kind: 'cutoff'; readonly jsParam?: ParamDesc }
  | { readonly kind: 'amp' }
  | { readonly kind: 'pan' }
  | { readonly kind: 'param'; readonly slotIndex: number; readonly param: ParamDesc };

export interface ValidatedLfo {
  readonly wave: LfoWave;
  readonly rateHz: number;
  readonly sync?: LfoSyncDivision;
  readonly depth: number;
  readonly target: string;
  readonly destination: ResolvedLfoDestination;
}

export interface ValidatedSends {
  readonly chorus: number;
  readonly delay: number;
  readonly reverb: number;
}

export interface ValidatedFx {
  readonly delayTimeMs?: number;
  readonly delaySync?: DelaySyncDivision;
  readonly delaySec: number;
  readonly delayFeedback: number;
  readonly reverbSize: number;
  readonly reverbDamp: number;
}

export function validateAndResolveLfo(
  engineMeta: EngineMeta,
  paramDescs: readonly ParamDesc[],
  rawLfo: LfoConfig | undefined,
  bpm: number,
  registry: EngineRegistry,
  basePointer: string,
): ValidatedLfo | undefined {
  if (!rawLfo) {
    return undefined;
  }
  if (rawLfo.rateHz !== undefined && rawLfo.sync !== undefined) {
    throw new FeluccaError('E_SCHEMA', 'LFO cannot specify both "rateHz" and "sync"', {
      pointer: `${basePointer}/sync`,
      received: rawLfo.sync,
    });
  }

  const wave: LfoWave = rawLfo.wave ?? 'sine';
  const sync: LfoSyncDivision | undefined =
    rawLfo.rateHz === undefined ? (rawLfo.sync ?? '1/4') : undefined;
  const rateHz =
    rawLfo.rateHz !== undefined
      ? rawLfo.rateHz
      : Math.max(0.05, Math.min(40, bpm / LFO_SYNC_DIVISORS[sync!]));

  const targetPtr = `${basePointer}/target`;
  const normTarget = rawLfo.target.trim().toLowerCase();
  let destination: ResolvedLfoDestination;

  if (normTarget === 'pitch') {
    if (engineMeta.kind === 'js') {
      const jsEngine = registry.getJsEngine(engineMeta.id);
      const probePart = jsEngine?.createPart(48000);
      if (!probePart || typeof probePart.setPitchBend !== 'function') {
        throw new FeluccaError(
          'E_SCHEMA',
          `Custom engine "${engineMeta.name}" does not implement setPitchBend() required for LFO target "pitch"`,
          {
            pointer: targetPtr,
            received: rawLfo.target,
            hint: 'Add setPitchBend(semitones) to createPart() or modulate a declared parameter instead.',
          },
        );
      }
    }
    destination = { kind: 'pitch' };
  } else if (normTarget === 'cutoff') {
    if (engineMeta.kind === 'js') {
      const cutoffParam = paramDescs.find((p) => p.fmt === 'cutoff');
      if (!cutoffParam) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Custom engine "${engineMeta.name}" has no parameter with fmt "cutoff" for LFO target "cutoff"`,
          {
            pointer: targetPtr,
            received: rawLfo.target,
            hint: `Valid targets for ${engineMeta.name}: amp, pan, ${paramDescs.map((d) => d.label).join(', ')}`,
          },
        );
      }
      destination = { kind: 'cutoff', jsParam: cutoffParam };
    } else {
      destination = { kind: 'cutoff' };
    }
  } else if (normTarget === 'amp') {
    destination = { kind: 'amp' };
  } else if (normTarget === 'pan') {
    destination = { kind: 'pan' };
  } else {
    const slotMatch = /^e([0-7])$/.exec(normTarget);
    let desc: ParamDesc | undefined;
    let slotIndex = 0;
    if (slotMatch) {
      slotIndex = Number.parseInt(slotMatch[1], 10);
      desc =
        paramDescs.find((d) => d.index === P_INDEX.E0 + slotIndex) ??
        (engineMeta.kind === 'wasm' ? paramDescs[slotIndex] : undefined);
    } else {
      desc = paramDescs.find((d) => d.label.trim().toLowerCase() === normTarget);
      if (desc) {
        slotIndex = Math.max(0, desc.index - P_INDEX.E0);
      }
    }

    if (!desc) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Unknown LFO target "${rawLfo.target}" for engine ${engineMeta.name}`,
        {
          pointer: targetPtr,
          received: rawLfo.target,
          hint: `Valid LFO targets for ${engineMeta.name}: pitch, cutoff, amp, pan, e0..e7, ${paramDescs.map((d) => d.label).join(', ')}`,
        },
      );
    }
    destination = { kind: 'param', slotIndex, param: desc };
  }

  return {
    wave,
    rateHz,
    ...(sync !== undefined ? { sync } : {}),
    depth: rawLfo.depth,
    target: rawLfo.target,
    destination,
  };
}

export function resolveSendsConfig(rawSends: SendsConfig | undefined): ValidatedSends | undefined {
  if (!rawSends) {
    return undefined;
  }
  return {
    chorus: rawSends.chorus ?? 0,
    delay: rawSends.delay ?? 0,
    reverb: rawSends.reverb ?? 0,
  };
}

export function resolveFxConfig(
  rawFx: FxConfig | undefined,
  bpm: number,
  basePointer: string,
): ValidatedFx | undefined {
  if (!rawFx) {
    return undefined;
  }
  if (rawFx.delayTimeMs !== undefined && rawFx.delaySync !== undefined) {
    throw new FeluccaError('E_SCHEMA', 'FX cannot specify both "delayTimeMs" and "delaySync"', {
      pointer: `${basePointer}/delaySync`,
      received: rawFx.delaySync,
    });
  }

  let delaySec = 0.375;
  if (rawFx.delayTimeMs !== undefined) {
    delaySec = rawFx.delayTimeMs / 1000;
  } else if (rawFx.delaySync !== undefined) {
    delaySec = Math.max(0.01, Math.min(2.0, (60 / bpm) * DELAY_SYNC_BEATS[rawFx.delaySync]));
  }

  return {
    ...(rawFx.delayTimeMs !== undefined ? { delayTimeMs: rawFx.delayTimeMs } : {}),
    ...(rawFx.delaySync !== undefined ? { delaySync: rawFx.delaySync } : {}),
    delaySec,
    delayFeedback: rawFx.delayFeedback ?? 45,
    reverbSize: rawFx.reverbSize ?? 60,
    reverbDamp: rawFx.reverbDamp ?? 40,
  };
}

export function createNoteInputSchema() {
  return z
    .union([z.number().int().min(0).max(127), z.string().min(1)])
    .superRefine((val, ctx) => {
      try {
        parseNoteValue(val);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          message: err instanceof Error ? err.message : `Invalid note: ${String(val)}`,
        });
      }
    });
}

export function createAmpSchema() {
  return z.strictObject({
    attack: z.number().int().min(0).max(127).optional(),
    decay: z.number().int().min(0).max(127).optional(),
    sustain: z.number().int().min(0).max(127).optional(),
    release: z.number().int().min(0).max(127).optional(),
  });
}

export function createFilterTypeSchema() {
  return z.enum(['lp', 'bp', 'hp']);
}

export function createParamsRecordSchema() {
  return z.record(z.string().min(1), z.union([z.number().finite(), z.string().min(1)]));
}

export const noteInputSchema = createNoteInputSchema();

export const ampSchema = createAmpSchema();
export type AmpConfig = z.infer<typeof ampSchema>;

export const filterTypeSchema = createFilterTypeSchema();
export type FilterType = z.infer<typeof filterTypeSchema>;

export const FILTER_TYPE_INDEX: Record<FilterType, number> = {
  lp: 0,
  bp: 1,
  hp: 2,
};

export const paramValueSchema = z.union([z.number().finite(), z.string().min(1)]);
export const paramsRecordSchema = createParamsRecordSchema();

export interface ResolvedParam {
  readonly index: number;
  readonly label: string;
  readonly value: number;
}

export function validateAndResolveParams(
  engineMeta: EngineMeta,
  paramDescs: readonly ParamDesc[],
  rawParams: Record<string, number | string> | undefined,
  basePointer: string,
): ResolvedParam[] {
  if (!rawParams) {
    return [];
  }

  const seenIndices = new Set<number>();
  const resolved: ResolvedParam[] = [];

  for (const [key, rawValue] of Object.entries(rawParams)) {
    const pointer = `${basePointer}/${escapeJsonPointerSegment(key)}`;
    const normKey = key.trim().toLowerCase();

    let desc = paramDescs.find((d) => d.label.trim().toLowerCase() === normKey);
    if (!desc) {
      const slotMatch = /^e([0-7])$/.exec(normKey);
      if (slotMatch) {
        const slotIdx = Number.parseInt(slotMatch[1], 10);
        desc = paramDescs.find((d) => d.index === P_INDEX.E0 + slotIdx) ?? paramDescs[slotIdx];
      }
    }

    if (!desc) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Unknown parameter "${key}" for engine ${engineMeta.name}`,
        {
          pointer,
          received: key,
          hint: `Valid parameters for ${engineMeta.name}: ${paramDescs.map((d) => d.label).join(', ')}`,
        },
      );
    }

    if (seenIndices.has(desc.index)) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Duplicate parameter assignment for "${desc.label}" via key "${key}"`,
        { pointer, received: rawValue },
      );
    }
    seenIndices.add(desc.index);

    if (typeof rawValue === 'string') {
      if (desc.fmt !== 'enum' || !desc.names || desc.names.length === 0) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Parameter "${desc.label}" (${desc.fmt}) requires a numeric value in ${desc.min}..${desc.max}, not string "${rawValue}"`,
          { pointer, received: rawValue },
        );
      }
      const target = rawValue.trim().toLowerCase();
      const enumIdx = desc.names.findIndex((n) => n.trim().toLowerCase() === target);
      if (enumIdx < 0) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Invalid enum value "${rawValue}" for parameter "${desc.label}"`,
          {
            pointer,
            received: rawValue,
            hint: `Allowed values for ${desc.label}: ${desc.names.join(', ')}`,
          },
        );
      }
      const numValue = desc.min + enumIdx;
      if (numValue < desc.min || numValue > desc.max) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Enum value "${rawValue}" resolves out of range (${desc.min}..${desc.max}) for "${desc.label}"`,
          { pointer, received: rawValue },
        );
      }
      resolved.push({ index: desc.index, label: desc.label, value: numValue });
    } else {
      if (!Number.isFinite(rawValue) || rawValue < desc.min || rawValue > desc.max) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Parameter "${desc.label}" value ${rawValue} out of range (${desc.min}..${desc.max})`,
          { pointer, received: rawValue },
        );
      }
      if (INTEGER_PARAM_FORMATS.has(desc.fmt) && !Number.isInteger(rawValue)) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Parameter "${desc.label}" (${desc.fmt}) requires an integer value`,
          { pointer, received: rawValue },
        );
      }
      resolved.push({ index: desc.index, label: desc.label, value: rawValue });
    }
  }

  return resolved;
}
