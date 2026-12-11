// felucca/arrangement@1: perform a score written elsewhere (agent-beeps' beeps/score@1) on felucca's four parts.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

/** The parts of beeps/score@1 felucca reads; other fields are carried through untouched. */
export const scoreSchema = z.looseObject({
  schema: z.literal('beeps/score@1'),
  song: z.string().min(1),
  bpm: z.number().finite().min(20).max(400),
  meter: z.number().int().min(1).max(16),
  lengthBeats: z.number().finite().positive(),
  loop: z.boolean().optional(),
  sections: z.array(z.looseObject({ name: z.string(), beat: z.number(), endBeat: z.number() })).optional(),
  harmony: z.array(z.looseObject({})).optional(),
  key: z.looseObject({}).optional(),
  /** Units as beeps writes them: dB for gainDb and sends, Hz for cutoff, -1..1 for pan; beats for time. */
  mix: z
    .record(
      z.string(),
      z.array(
        z.looseObject({
          beat: z.number().finite(),
          endBeat: z.number().finite(),
          ramp: z.boolean().optional(),
          gainDb: z.number().finite().optional(),
          pan: z.number().finite().min(-1).max(1).optional(),
          cutoff: z.number().finite().positive().optional(),
          sends: z.looseObject({ reverb: z.number().finite().optional(), delay: z.number().finite().optional() }).optional(),
        }),
      ),
    )
    .optional(),
  tracks: z
    .record(
      z.string(),
      z.looseObject({
        gainDb: z.number().finite().optional(),
        pan: z.number().finite().optional(),
        cutoff: z.number().finite().positive().nullable().optional(),
        sends: z.looseObject({ reverb: z.number().finite().optional(), delay: z.number().finite().optional() }).optional(),
      }),
    )
    .optional(),
  omitted: z.array(z.string()).optional(),
  events: z.array(
    z.looseObject({
      track: z.string().min(1),
      beat: z.number().finite().min(0),
      beats: z.number().finite().min(0).nullable(),
      written: z.number().int().min(0).max(127).nullable(),
      sounding: z.number().finite().nullable(),
      vel: z.number().finite().min(0).max(1),
    }),
  ),
});
export type ScoreDocument = z.infer<typeof scoreSchema>;

const trackRefSchema = z.union([
  z.string().min(1),
  z.strictObject({
    track: z.string().min(1),
    note: noteInputSchema.optional(),
    transpose: z.number().int().min(-48).max(48).optional(),
  }),
]);

export const arrangementPartSchema = z.strictObject({
  tracks: z.array(trackRefSchema).min(1),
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
  transpose: z.number().int().min(-48).max(48).optional(),
  gate: z.number().finite().min(0.01).max(16).optional(),
});

export const arrangementSchema = z.strictObject({
  schema: z.literal('felucca/arrangement@1'),
  name: z.string().min(1).max(120),
  score: z.union([z.string().min(1), z.looseObject({})]),
  loops: z.number().int().min(1).max(32).optional(),
  fx: fxSchema.optional(),
  parts: z.record(z.string().min(1), arrangementPartSchema),
});

export interface TrackMapping {
  readonly track: string;
  /** Fixed note for every event of this track (drum hits), else the score's sounding or written pitch. */
  readonly note?: number;
  readonly transpose: number;
}

export interface ValidatedArrangementPart {
  readonly name: string;
  readonly engine: string;
  readonly engineMeta: EngineMeta;
  readonly resolvedPreset?: PresetDesc;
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
  readonly transpose: number;
  /** Beats held by a note the score leaves to the instrument (a one-shot hit). */
  readonly gate: number;
  readonly tracks: readonly TrackMapping[];
}

export interface ValidatedArrangement {
  readonly [VALIDATED_DOC_BRAND]: true;
  readonly schema: 'felucca/arrangement@1';
  readonly name: string;
  readonly bpm: number;
  readonly loops: number;
  readonly fx?: ValidatedFx;
  readonly score: ScoreDocument;
  readonly parts: readonly ValidatedArrangementPart[];
  /** Score tracks no part plays. */
  readonly unmapped: readonly string[];
  /** Score features felucca does not perform. */
  readonly ignored: readonly string[];
}

export interface ArrangementOptions {
  /** Directory a relative `score` path is read from (the arrangement file's directory). */
  readonly baseDir?: string;
}

function loadScore(raw: string | Record<string, unknown>, options: ArrangementOptions): unknown {
  if (typeof raw !== 'string') return raw;
  if (!options.baseDir) {
    throw new FeluccaError('E_USAGE', 'A score given as a path needs the arrangement file\'s directory to resolve it', {
      pointer: '/score',
      received: raw,
      hint: 'Render or check the arrangement from its file, or inline the score object.',
    });
  }
  const path = resolve(options.baseDir, raw);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new FeluccaError('E_NOT_FOUND', `Cannot read score: ${raw}`, { pointer: '/score', received: path, cause: err });
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new FeluccaError('E_SCHEMA', `Invalid JSON in score ${raw}: ${err instanceof Error ? err.message : String(err)}`, {
      pointer: '/score',
      cause: err,
    });
  }
}

export function parseArrangementDocument(
  input: unknown,
  registry: EngineRegistry,
  options: ArrangementOptions = {},
): ValidatedArrangement {
  const result = arrangementSchema.safeParse(input);
  if (!result.success) throw zodErrorToFeluccaError(result.error, input);
  const data = result.data;

  const scoreInput = loadScore(data.score as string | Record<string, unknown>, options);
  const scoreResult = scoreSchema.safeParse(scoreInput);
  if (!scoreResult.success) {
    const err = zodErrorToFeluccaError(scoreResult.error, scoreInput);
    throw new FeluccaError('E_SCHEMA', `Score: ${err.message}`, {
      pointer: `/score${err.pointer ?? ''}`,
      hint: 'felucca reads beeps/score@1, written by `beeps song score <name> --out <file>`.',
    });
  }
  const score = scoreResult.data;
  const bpm = score.bpm;

  const partEntries = Object.entries(data.parts);
  if (partEntries.length < 1 || partEntries.length > 4) {
    throw new FeluccaError('E_SCHEMA', `An arrangement plays on 1 to 4 parts (got ${partEntries.length})`, {
      pointer: '/parts',
      received: partEntries.length,
      hint: 'felucca has four parts; several score tracks can share one part (a drum kit on one DRUM part).',
    });
  }

  // A score lists every track under `tracks`; a hand-made one may only have events.
  const scoreTracks = new Set([...Object.keys(score.tracks ?? {}), ...score.events.map((e) => e.track)]);
  const scoreTrackList = [...scoreTracks];
  const owner = new Map<string, string>();
  const parts: ValidatedArrangementPart[] = [];

  for (const [partName, part] of partEntries) {
    const ptr = `/parts/${escapeJsonPointerSegment(partName)}`;
    const engineMeta = registry.getEngine(part.engine, `${ptr}/engine`);
    if (engineMeta.kind !== 'wasm') {
      throw new FeluccaError('E_SCHEMA', `Arrangements play the built-in WASM engines only ("${part.engine}" is a custom JS engine)`, {
        pointer: `${ptr}/engine`,
        received: part.engine,
        hint: 'The browser live host runs felucca.wasm; custom JS engines run in Node only.',
      });
    }
    const resolvedPreset =
      part.preset !== undefined ? registry.resolvePreset(engineMeta.id, part.preset, `${ptr}/preset`) : undefined;
    const dynamicParamDescs = registry.resolveDynamicParams(engineMeta.id, part.params, part.preset);
    const resolvedParams = validateAndResolveParams(engineMeta, dynamicParamDescs, part.params, `${ptr}/params`);
    const lfo = validateAndResolveLfo(engineMeta, dynamicParamDescs, part.lfo, bpm, registry, `${ptr}/lfo`);
    const sends = resolveSendsConfig(part.sends);

    const tracks: TrackMapping[] = part.tracks.map((ref, i) => {
      const refPtr = `${ptr}/tracks/${i}`;
      const name = typeof ref === 'string' ? ref : ref.track;
      if (!scoreTracks.has(name)) {
        throw new FeluccaError('E_SCHEMA', `The score has no track "${name}"`, {
          pointer: refPtr,
          received: name,
          hint: `Score tracks: ${scoreTrackList.join(', ') || '(none)'}`,
        });
      }
      const prev = owner.get(name);
      if (prev !== undefined) {
        throw new FeluccaError('E_SCHEMA', `Score track "${name}" is already played by part "${prev}"`, {
          pointer: refPtr,
          received: name,
        });
      }
      owner.set(name, partName);
      const note = typeof ref === 'string' || ref.note === undefined ? undefined : parseNoteValue(ref.note, `${refPtr}/note`);
      if (note === undefined && score.events.some((e) => e.track === name && e.sounding === null && e.written === null)) {
        throw new FeluccaError('E_SCHEMA', `Score track "${name}" has pitchless hits; give it a note to play`, {
          pointer: refPtr,
          received: name,
          hint: `For example { "track": "${name}", "note": "kick" } on a DRUM part.`,
        });
      }
      return { track: name, ...(note !== undefined ? { note } : {}), transpose: typeof ref === 'string' ? 0 : ref.transpose ?? 0 };
    });

    parts.push({
      name: partName,
      engine: engineMeta.id,
      engineMeta,
      resolvedPreset,
      resolvedParams,
      dynamicParamDescs,
      amp: part.amp,
      filterType: part.filterType,
      fenv: part.fenv,
      mono: part.mono,
      gainDb: part.gainDb ?? 0,
      pan: part.pan ?? 0,
      ...(lfo !== undefined ? { lfo } : {}),
      ...(sends !== undefined ? { sends } : {}),
      transpose: part.transpose ?? 0,
      gate: part.gate ?? 0.25,
      tracks,
    });
  }

  const ignored: string[] = [];
  // Mix moves are performed per part (src/render/arrangement.ts) when the part plays one moving track, or tracks
  // that all move alike; otherwise felucca cannot tell whose moves to follow.
  const mix = score.mix ?? {};
  for (const p of parts) {
    const moving = p.tracks.filter((t) => (mix[t.track] ?? []).length > 0).map((t) => t.track);
    if (!moving.length || p.tracks.length === 1) continue;
    const first = JSON.stringify(mix[moving[0]]);
    if (!(moving.length === p.tracks.length && moving.every((t) => JSON.stringify(mix[t]) === first))) {
      ignored.push(`mix moves on ${moving.join(', ')}: part "${p.name}" plays ${p.tracks.map((t) => t.track).join(', ')}, whose moves differ`);
    }
  }
  for (const p of parts) {
    if ((mix[p.tracks[0].track] ?? []).length && !p.engineMeta.params.some((d) => d.fmt === 'cutoff')) {
      ignored.push(`cutoff moves on part "${p.name}": ${p.engine} has no cutoff parameter`);
    }
  }
  if (score.events.some((e) => typeof e.pan === 'number' && e.pan !== 0)) ignored.push('per-note pan offsets (felucca pans per part)');
  for (const o of score.omitted ?? []) ignored.push(`omitted by the score: ${o}`);

  return {
    [VALIDATED_DOC_BRAND]: true,
    schema: 'felucca/arrangement@1',
    name: data.name,
    bpm,
    loops: data.loops ?? 1,
    ...(data.fx !== undefined ? { fx: resolveFxConfig(data.fx, bpm, '/fx') } : {}),
    score,
    parts,
    unmapped: scoreTrackList.filter((t) => !owner.has(t) && score.events.some((e) => e.track === t)),
    ignored,
  };
}
