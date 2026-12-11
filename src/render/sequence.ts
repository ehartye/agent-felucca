import { P_INDEX, type EngineMeta, type PresetDesc } from '../engine/types.ts';
import type {
  AmpConfig,
  FilterType,
  ResolvedParam,
  ValidatedFx,
  ValidatedLfo,
  ValidatedPatch,
  ValidatedSends,
} from '../schema/patch.ts';
import type { ValidatedPattern, ValidatedTrack } from '../schema/pattern.ts';
import { SAMPLE_RATE } from '../wasm/host.ts';

export type SequenceEvent =
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 0;
      readonly type: 'noteOff';
      readonly note: number;
    }
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 1;
      readonly type: 'param';
      readonly paramIndex: number;
      readonly value: number;
    }
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 2;
      readonly type: 'noteOn';
      readonly note: number;
      readonly velocity: number;
    }
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 3;
      readonly type: 'allNotesOff';
    }
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 1;
      readonly type: 'mix';
      readonly gainQ15: number;
      readonly panQ15: number;
    }
  | {
      readonly frame: number;
      readonly trackIndex: number;
      readonly order: 1;
      readonly type: 'send';
      readonly chorusQ15: number;
      readonly delayQ15: number;
      readonly reverbQ15: number;
    };

export interface CompiledTrackConfig {
  readonly name: string;
  readonly engine: string;
  readonly engineMeta: EngineMeta;
  readonly resolvedPreset?: PresetDesc;
  readonly resolvedParams: readonly ResolvedParam[];
  readonly amp?: AmpConfig;
  readonly filterType?: FilterType;
  readonly fenv?: number;
  readonly mono?: boolean;
  readonly gainDb: number;
  readonly pan: number;
  readonly lfo?: ValidatedLfo;
  readonly sends?: ValidatedSends;
}

export interface CompiledSequence {
  readonly sampleRate: number;
  readonly bodyFrames: number;
  readonly tailFrames: number;
  readonly totalFrames: number;
  readonly fx?: ValidatedFx;
  readonly tracks: readonly CompiledTrackConfig[];
  readonly events: readonly SequenceEvent[];
}

export interface SequenceOptions {
  sampleRate?: number;
  tailSec?: number;
}

function estimateReleaseTailSec(tracks: readonly CompiledTrackConfig[]): number {
  let maxRel = 40;
  for (const track of tracks) {
    const presetRel = track.resolvedPreset?.env[3] ?? 40;
    const rel = track.amp?.release ?? presetRel;
    if (rel > maxRel) {
      maxRel = rel;
    }
  }
  const relTicks = 1 + Math.floor((maxRel * maxRel * maxRel) / 1024);
  const rawSec = ((relTicks * 32) / SAMPLE_RATE) * 1.5 + 0.15;
  return Math.max(0.25, Math.min(2.5, rawSec));
}

export function estimateEffectiveTailSec(
  tracks: readonly CompiledTrackConfig[],
  fx: ValidatedFx | undefined,
): number {
  const baseTailSec = estimateReleaseTailSec(tracks);
  const hasChorus = tracks.some((t) => (t.sends?.chorus ?? 0) > 0);
  const hasDelay = tracks.some((t) => (t.sends?.delay ?? 0) > 0);
  const hasReverb = tracks.some((t) => (t.sends?.reverb ?? 0) > 0);
  if (!hasChorus && !hasDelay && !hasReverb) {
    return baseTailSec;
  }

  const chorusTailSec = hasChorus ? 0.35 : 0;
  const delaySec = fx?.delaySec ?? 0.375;
  const delayFeedback = fx?.delayFeedback ?? 45;
  const delayTailSec = hasDelay
    ? Math.max(0.8, delaySec * (2 + Math.round(delayFeedback / 20)))
    : 0;
  const reverbSize = fx?.reverbSize ?? 60;
  const reverbTailSec = hasReverb ? 1.2 + (reverbSize / 100) * 1.6 : 0;

  return Math.min(4.0, Math.max(baseTailSec, chorusTailSec, delayTailSec, reverbTailSec));
}

export function buildTrackBaselineParams(track: CompiledTrackConfig): Map<number, number> {
  const baseline = new Map<number, number>();
  for (const desc of track.engineMeta.params) {
    baseline.set(desc.index, desc.def);
  }
  if (track.resolvedPreset) {
    for (let k = 0; k < track.resolvedPreset.params.length; k++) {
      const desc = track.engineMeta.params[k];
      if (desc) {
        baseline.set(desc.index, track.resolvedPreset.params[k]);
      } else {
        baseline.set(P_INDEX.E0 + k, track.resolvedPreset.params[k]);
      }
    }
  }
  for (const param of track.resolvedParams) {
    baseline.set(param.index, param.value);
  }
  return baseline;
}

function eventTieBreakKey(ev: SequenceEvent): number {
  switch (ev.type) {
    case 'noteOff':
      return ev.note;
    case 'param':
      return ev.paramIndex;
    case 'noteOn':
      return ev.note;
    case 'allNotesOff':
    case 'mix':
    case 'send':
      return 0;
  }
}

export function sortEvents(events: SequenceEvent[]): SequenceEvent[] {
  return events.sort(
    (a, b) =>
      a.frame - b.frame ||
      a.order - b.order ||
      a.trackIndex - b.trackIndex ||
      eventTieBreakKey(a) - eventTieBreakKey(b),
  );
}

export function compilePatchSequence(
  patch: ValidatedPatch,
  options: SequenceOptions = {},
): CompiledSequence {
  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  const track: CompiledTrackConfig = {
    name: patch.name,
    engine: patch.engine,
    engineMeta: patch.engineMeta,
    resolvedPreset: patch.resolvedPreset,
    resolvedParams: patch.resolvedParams,
    amp: patch.amp,
    filterType: patch.filterType,
    fenv: patch.fenv,
    mono: patch.mono,
    gainDb: patch.gainDb,
    pan: patch.pan,
    ...(patch.lfo !== undefined ? { lfo: patch.lfo } : {}),
    ...(patch.sends !== undefined ? { sends: patch.sends } : {}),
  };

  const notes = patch.preview?.notes ?? [60];
  const bpm = patch.preview?.bpm ?? 120;
  const durationSec = patch.preview?.durationSec;

  const events: SequenceEvent[] = [];
  let bodyFrames: number;

  if (notes.length === 1) {
    const holdSec = durationSec !== undefined ? Math.max(0.05, durationSec * 0.75) : 0.6;
    bodyFrames = Math.max(1, Math.round(holdSec * sampleRate));
    events.push({ frame: 0, trackIndex: 0, order: 2, type: 'noteOn', note: notes[0], velocity: 100 });
    events.push({ frame: bodyFrames, trackIndex: 0, order: 0, type: 'noteOff', note: notes[0] });
  } else {
    const stepSec = durationSec !== undefined ? durationSec / notes.length : 60 / bpm / 2;
    const stepFrames = Math.max(1, stepSec * sampleRate);
    bodyFrames = Math.max(1, Math.round(notes.length * stepFrames));
    for (let i = 0; i < notes.length; i++) {
      const startFrame = Math.round(i * stepFrames);
      const endFrame = Math.min(
        bodyFrames,
        Math.max(startFrame + 1, Math.round(startFrame + 0.85 * stepFrames)),
      );
      events.push({
        frame: startFrame,
        trackIndex: 0,
        order: 2,
        type: 'noteOn',
        note: notes[i],
        velocity: 100,
      });
      events.push({ frame: endFrame, trackIndex: 0, order: 0, type: 'noteOff', note: notes[i] });
    }
  }

  events.push({ frame: bodyFrames, trackIndex: 0, order: 3, type: 'allNotesOff' });

  const tailSec = options.tailSec ?? estimateEffectiveTailSec([track], patch.fx);
  const tailFrames = Math.max(0, Math.round(tailSec * sampleRate));

  return {
    sampleRate,
    bodyFrames,
    tailFrames,
    totalFrames: bodyFrames + tailFrames,
    ...(patch.fx !== undefined ? { fx: patch.fx } : {}),
    tracks: [track],
    events: sortEvents(events),
  };
}

export function compilePatternSequence(
  pattern: ValidatedPattern,
  options: SequenceOptions = {},
): CompiledSequence {
  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  const trackList: ValidatedTrack[] = Object.values(pattern.tracks);

  const compiledTracks: CompiledTrackConfig[] = trackList.map((t) => ({
    name: t.name,
    engine: t.engine,
    engineMeta: t.engineMeta,
    resolvedPreset: t.resolvedPreset,
    resolvedParams: t.resolvedParams,
    amp: t.amp,
    filterType: t.filterType,
    fenv: t.fenv,
    mono: t.mono,
    gainDb: t.gainDb,
    pan: t.pan,
    ...(t.lfo !== undefined ? { lfo: t.lfo } : {}),
    ...(t.sends !== undefined ? { sends: t.sends } : {}),
  }));

  const maxTrackSteps = trackList.reduce((acc, t) => Math.max(acc, t.steps.length), 1);
  const stepsPerLoop =
    pattern.bars !== undefined ? pattern.bars * 4 * pattern.stepsPerBeat : maxTrackSteps;
  const totalSteps = stepsPerLoop * pattern.loops;
  const stepFrames = (60 / pattern.bpm / pattern.stepsPerBeat) * sampleRate;
  const bodyFrames = Math.max(1, Math.round(totalSteps * stepFrames));

  const events: SequenceEvent[] = [];

  for (let trackIndex = 0; trackIndex < trackList.length; trackIndex++) {
    const track = trackList[trackIndex];
    const baseline = buildTrackBaselineParams(compiledTracks[trackIndex]);
    const activeLocks = new Set<number>();

    for (let loop = 0; loop < pattern.loops; loop++) {
      for (let stepInLoop = 0; stepInLoop < stepsPerLoop; stepInLoop++) {
        const step = track.steps[stepInLoop % track.steps.length];
        if (step === null) {
          continue;
        }

        const globalStep = loop * stepsPerLoop + stepInLoop;
        const swingOffset = globalStep % 2 === 1 ? pattern.swing * 0.5 * stepFrames : 0;
        const startFrame = Math.min(bodyFrames - 1, Math.max(0, Math.round(globalStep * stepFrames + swingOffset)));

        const lockedNow = new Map<number, number>();
        for (const lock of step.resolvedLocks) {
          lockedNow.set(lock.index, lock.value);
        }

        // Restore any previously locked parameter not overridden on this step.
        for (const prevIdx of Array.from(activeLocks)) {
          if (!lockedNow.has(prevIdx)) {
            const baseValue = baseline.get(prevIdx);
            if (baseValue !== undefined) {
              events.push({
                frame: startFrame,
                trackIndex,
                order: 1,
                type: 'param',
                paramIndex: prevIdx,
                value: baseValue,
              });
            }
            activeLocks.delete(prevIdx);
          }
        }

        // Apply locks for the current step before noteOn.
        for (const [paramIndex, value] of lockedNow.entries()) {
          events.push({
            frame: startFrame,
            trackIndex,
            order: 1,
            type: 'param',
            paramIndex,
            value,
          });
          activeLocks.add(paramIndex);
        }

        if (step.notes.length > 0) {
          const velocity = Math.max(
            1,
            Math.min(127, step.accent ? Math.round(step.vel * 1.25) : step.vel),
          );
          const endFrame = Math.min(
            bodyFrames,
            Math.max(startFrame + 1, Math.round(startFrame + step.gate * stepFrames)),
          );
          for (const note of step.notes) {
            events.push({
              frame: startFrame,
              trackIndex,
              order: 2,
              type: 'noteOn',
              note,
              velocity,
            });
            events.push({
              frame: endFrame,
              trackIndex,
              order: 0,
              type: 'noteOff',
              note,
            });
          }
        }
      }
    }

    events.push({ frame: bodyFrames, trackIndex, order: 3, type: 'allNotesOff' });
  }

  const tailSec = options.tailSec ?? estimateEffectiveTailSec(compiledTracks, pattern.fx);
  const tailFrames = Math.max(0, Math.round(tailSec * sampleRate));

  return {
    sampleRate,
    bodyFrames,
    tailFrames,
    totalFrames: bodyFrames + tailFrames,
    ...(pattern.fx !== undefined ? { fx: pattern.fx } : {}),
    tracks: compiledTracks,
    events: sortEvents(events),
  };
}
