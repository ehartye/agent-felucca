import { z } from 'zod';
import type { EngineRegistry } from '../engine/registry.ts';
import type { EngineMeta, ParamDesc, PresetDesc } from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import {
  ampSchema,
  escapeJsonPointerSegment,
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

export const stepSchema = z
  .strictObject({
    note: noteInputSchema.optional(),
    notes: z.array(noteInputSchema).min(1).max(8).optional(),
    vel: z.number().int().min(1).max(127).optional(),
    gate: z.number().finite().gt(0).max(16).optional(),
    accent: z.boolean().optional(),
    locks: paramsRecordSchema.optional(),
  })
  .superRefine((step, ctx) => {
    if (step.note !== undefined && step.notes !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['notes'],
        message: 'Step cannot specify both "note" and "notes"',
      });
    }
    if (step.note === undefined && step.notes === undefined && step.locks === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Step object must define "note", "notes", or "locks" (use null for a rest)',
      });
    }
  });

export const trackSchema = z.strictObject({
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
  steps: z.array(z.union([z.null(), stepSchema])).min(1).max(64),
});

export const patternSchema = z.strictObject({
  schema: z.literal('felucca/pattern@1'),
  name: z.string().min(1).max(120),
  bpm: z.number().finite().min(30).max(240),
  stepsPerBeat: z.number().int().min(1).max(16).optional(),
  swing: z.number().finite().min(0).max(0.75).optional(),
  bars: z.number().int().min(1).max(16).optional(),
  loops: z.number().int().min(1).max(32).optional(),
  fx: fxSchema.optional(),
  tracks: z
    .record(z.string().min(1), trackSchema)
    .superRefine((tracks, ctx) => {
      const count = Object.keys(tracks).length;
      if (count < 1 || count > 4) {
        ctx.addIssue({
          code: 'custom',
          message: `Pattern must define between 1 and 4 tracks (got ${count})`,
        });
      }
    }),
});

export type PatternInput = z.infer<typeof patternSchema>;

export interface ValidatedStep {
  readonly notes: readonly number[];
  readonly vel: number;
  readonly gate: number;
  readonly accent: boolean;
  readonly resolvedLocks: readonly ResolvedParam[];
}

export interface ValidatedTrack {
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
  readonly steps: readonly (ValidatedStep | null)[];
}

export interface ValidatedPattern {
  readonly [VALIDATED_DOC_BRAND]: true;
  readonly schema: 'felucca/pattern@1';
  readonly name: string;
  readonly bpm: number;
  readonly stepsPerBeat: number;
  readonly swing: number;
  readonly bars?: number;
  readonly loops: number;
  readonly fx?: ValidatedFx;
  readonly tracks: Record<string, ValidatedTrack>;
}

export function parsePatternDocument(input: unknown, registry: EngineRegistry): ValidatedPattern {
  const result = patternSchema.safeParse(input);
  if (!result.success) {
    throw zodErrorToFeluccaError(result.error, input);
  }

  const data = result.data;
  const trackEntries = Object.entries(data.tracks);
  if (trackEntries.length < 1 || trackEntries.length > 4) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Pattern must define between 1 and 4 tracks (got ${trackEntries.length})`,
      { pointer: '/tracks', received: trackEntries.length },
    );
  }

  const validatedTracks: Record<string, ValidatedTrack> = {};

  for (const [trackName, track] of trackEntries) {
    const trackPtr = `/tracks/${escapeJsonPointerSegment(trackName)}`;
    const engineMeta = registry.getEngine(track.engine, `${trackPtr}/engine`);
    const resolvedPreset =
      track.preset !== undefined
        ? registry.resolvePreset(engineMeta.id, track.preset, `${trackPtr}/preset`)
        : undefined;
    const dynamicParamDescs = registry.resolveDynamicParams(
      engineMeta.id,
      track.params,
      track.preset,
    );
    const resolvedParams = validateAndResolveParams(
      engineMeta,
      dynamicParamDescs,
      track.params,
      `${trackPtr}/params`,
    );
    const lfo = validateAndResolveLfo(
      engineMeta,
      dynamicParamDescs,
      track.lfo,
      data.bpm,
      registry,
      `${trackPtr}/lfo`,
    );
    const sends = resolveSendsConfig(track.sends);

    const validatedSteps: (ValidatedStep | null)[] = track.steps.map((step, stepIdx) => {
      if (step === null) {
        return null;
      }
      const stepPtr = `${trackPtr}/steps/${stepIdx}`;
      const notes: number[] = [];
      if (step.note !== undefined) {
        notes.push(parseNoteValue(step.note, `${stepPtr}/note`));
      } else if (step.notes !== undefined) {
        for (let ni = 0; ni < step.notes.length; ni++) {
          notes.push(parseNoteValue(step.notes[ni], `${stepPtr}/notes/${ni}`));
        }
      }

      let resolvedLocks: ResolvedParam[] = [];
      if (step.locks) {
        const lockDescs = registry.resolveDynamicParams(
          engineMeta.id,
          track.params,
          track.preset,
          step.locks,
        );
        resolvedLocks = validateAndResolveParams(
          engineMeta,
          lockDescs,
          step.locks,
          `${stepPtr}/locks`,
        );
      }

      return {
        notes,
        vel: step.vel ?? 100,
        gate: step.gate ?? 0.85,
        accent: step.accent ?? false,
        resolvedLocks,
      };
    });

    validatedTracks[trackName] = {
      name: trackName,
      engine: engineMeta.id,
      engineMeta,
      preset: track.preset,
      resolvedPreset,
      params: track.params,
      resolvedParams,
      dynamicParamDescs,
      amp: track.amp,
      filterType: track.filterType,
      fenv: track.fenv,
      mono: track.mono,
      gainDb: track.gainDb ?? 0,
      pan: track.pan ?? 0,
      ...(lfo !== undefined ? { lfo } : {}),
      ...(sends !== undefined ? { sends } : {}),
      steps: validatedSteps,
    };
  }

  const fx = resolveFxConfig(data.fx, data.bpm, '/fx');

  return {
    [VALIDATED_DOC_BRAND]: true,
    schema: 'felucca/pattern@1',
    name: data.name,
    bpm: data.bpm,
    stepsPerBeat: data.stepsPerBeat ?? 4,
    swing: data.swing ?? 0,
    bars: data.bars,
    loops: data.loops ?? 1,
    ...(fx !== undefined ? { fx } : {}),
    tracks: validatedTracks,
  };
}
