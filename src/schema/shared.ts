import { z, type ZodError } from 'zod';
import {
  P_INDEX,
  type EngineMeta,
  type ParamDesc,
  type ParamFormat,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';

export const VALIDATED_DOC_BRAND = Symbol('felucca.validatedDocument');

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

const INTEGER_PARAM_FORMATS: ReadonlySet<ParamFormat> = new Set([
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
  const match = NOTE_NAME_RE.exec(trimmed);
  if (!match) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Invalid note name "${value}" (expected MIDI 0..127 or note name like C4, F#2, Bb3)`,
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
