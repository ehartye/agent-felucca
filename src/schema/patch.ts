import { z } from 'zod';
import type { EngineRegistry } from '../engine/registry.ts';
import type { EngineMeta, ParamDesc, PresetDesc } from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import { parsePatternDocument, type ValidatedPattern } from './pattern.ts';
import {
  ampSchema,
  filterTypeSchema,
  fxSchema,
  lfoSchema,
  noteInputSchema,
  paramsRecordSchema,
  parseNoteValue,
  resolveFxConfig,
  resolveSendsConfig,
  sendsSchema,
  VALIDATED_DOC_BRAND,
  validateAndResolveLfo,
  validateAndResolveParams,
  zodErrorToFeluccaError,
  type AmpConfig,
  type FilterType,
  type ResolvedParam,
  type ValidatedFx,
  type ValidatedLfo,
  type ValidatedSends,
} from './shared.ts';

export {
  ampSchema,
  createAmpSchema,
  createFilterTypeSchema,
  createNoteInputSchema,
  createParamsRecordSchema,
  DELAY_SYNC_BEATS,
  delaySyncSchema,
  DRUM_NOTE_ALIASES,
  escapeJsonPointerSegment,
  FILTER_TYPE_INDEX,
  filterTypeSchema,
  formatJsonPointer,
  fxSchema,
  INTEGER_PARAM_FORMATS,
  LFO_SYNC_DIVISORS,
  lfoSchema,
  lfoSyncSchema,
  lfoWaveSchema,
  lookupPath,
  noteInputSchema,
  paramsRecordSchema,
  paramValueSchema,
  parseNoteInput,
  parseNoteValue,
  resolveFxConfig,
  resolveSendsConfig,
  sendsSchema,
  VALIDATED_DOC_BRAND,
  validateAndResolveLfo,
  validateAndResolveParams,
  zodErrorToFeluccaError,
  type AmpConfig,
  type DelaySyncDivision,
  type FilterType,
  type FxConfig,
  type LfoConfig,
  type LfoSyncDivision,
  type LfoWave,
  type ResolvedLfoDestination,
  type ResolvedParam,
  type SendsConfig,
  type ValidatedFx,
  type ValidatedLfo,
  type ValidatedSends,
} from './shared.ts';

export const patchPreviewSchema = z.strictObject({
  notes: z.array(noteInputSchema).min(1).max(64),
  bpm: z.number().finite().min(30).max(240).optional(),
  durationSec: z.number().finite().gt(0).max(60).optional(),
});

export const patchSchema = z.strictObject({
  schema: z.literal('felucca/patch@1'),
  name: z.string().min(1).max(120),
  engine: z.string().min(1),
  preset: z.union([z.number().int().min(0), z.string().min(1)]).optional(),
  params: paramsRecordSchema.optional(),
  amp: ampSchema.optional(),
  filterType: filterTypeSchema.optional(),
  fenv: z.number().int().min(-64).max(63).optional(),
  mono: z.boolean().optional(),
  gainDb: z.number().finite().min(-60).max(12).optional(),
  pan: z.number().finite().min(-1).max(1).optional(),
  lfo: lfoSchema.optional(),
  sends: sendsSchema.optional(),
  fx: fxSchema.optional(),
  preview: patchPreviewSchema.optional(),
});

export type PatchInput = z.infer<typeof patchSchema>;

export interface ValidatedPatchPreview {
  readonly notes: readonly number[];
  readonly bpm: number;
  readonly durationSec?: number;
}

export interface ValidatedPatch {
  readonly [VALIDATED_DOC_BRAND]: true;
  readonly schema: 'felucca/patch@1';
  readonly name: string;
  readonly engine: string;
  readonly engineMeta: EngineMeta;
  readonly preset?: number | string;
  readonly resolvedPreset?: PresetDesc;
  readonly params?: Record<string, number | string>;
  readonly resolvedParams: readonly ResolvedParam[];
  readonly dynamicParamDescs: readonly ParamDesc[];
  readonly amp?: AmpConfig;
  readonly filterType?: FilterType;
  readonly fenv?: number;
  readonly mono?: boolean;
  readonly gainDb: number;
  readonly pan: number;
  readonly lfo?: ValidatedLfo;
  readonly sends?: ValidatedSends;
  readonly fx?: ValidatedFx;
  readonly preview?: ValidatedPatchPreview;
}

export function parsePatchDocument(input: unknown, registry: EngineRegistry): ValidatedPatch {
  const result = patchSchema.safeParse(input);
  if (!result.success) {
    throw zodErrorToFeluccaError(result.error, input);
  }

  const data = result.data;
  const engineMeta = registry.getEngine(data.engine, '/engine');
  const resolvedPreset =
    data.preset !== undefined ? registry.resolvePreset(engineMeta.id, data.preset, '/preset') : undefined;
  const dynamicParamDescs = registry.resolveDynamicParams(engineMeta.id, data.params, data.preset);
  const resolvedParams = validateAndResolveParams(engineMeta, dynamicParamDescs, data.params, '/params');

  const preview: ValidatedPatchPreview | undefined = data.preview
    ? {
        notes: data.preview.notes.map((n, idx) => parseNoteValue(n, `/preview/notes/${idx}`)),
        bpm: data.preview.bpm ?? 120,
        ...(data.preview.durationSec !== undefined ? { durationSec: data.preview.durationSec } : {}),
      }
    : undefined;

  const effectiveBpm = preview?.bpm ?? 120;
  const lfo = validateAndResolveLfo(
    engineMeta,
    dynamicParamDescs,
    data.lfo,
    effectiveBpm,
    registry,
    '/lfo',
  );
  const sends = resolveSendsConfig(data.sends);
  const fx = resolveFxConfig(data.fx, effectiveBpm, '/fx');

  return {
    [VALIDATED_DOC_BRAND]: true,
    schema: 'felucca/patch@1',
    name: data.name,
    engine: engineMeta.id,
    engineMeta,
    preset: data.preset,
    resolvedPreset,
    params: data.params,
    resolvedParams,
    dynamicParamDescs,
    amp: data.amp,
    filterType: data.filterType,
    fenv: data.fenv,
    mono: data.mono,
    gainDb: data.gainDb ?? 0,
    pan: data.pan ?? 0,
    ...(lfo !== undefined ? { lfo } : {}),
    ...(sends !== undefined ? { sends } : {}),
    ...(fx !== undefined ? { fx } : {}),
    preview,
  };
}

export type ValidatedFeluccaDocument = ValidatedPatch | ValidatedPattern;

export function parseFeluccaDocument(
  input: unknown,
  registry: EngineRegistry,
): ValidatedFeluccaDocument {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new FeluccaError('E_SCHEMA', 'Document root must be a JSON object', {
      pointer: '/',
      received: input,
    });
  }

  const schemaId = (input as Record<string, unknown>).schema;
  if (schemaId === 'felucca/patch@1') {
    return parsePatchDocument(input, registry);
  }
  if (schemaId === 'felucca/pattern@1') {
    return parsePatternDocument(input, registry);
  }

  throw new FeluccaError(
    'E_SCHEMA',
    `Unsupported or missing schema: "${String(schemaId)}" (expected "felucca/patch@1" or "felucca/pattern@1")`,
    {
      pointer: '/schema',
      received: schemaId,
    },
  );
}
