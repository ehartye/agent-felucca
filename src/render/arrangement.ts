// Compile an arrangement (a beeps/score@1 score on felucca's parts) to felucca's frame-stamped sequence, and
// write that same sequence for the browser live host (felucca/live-score@1). The CLI render and the browser play
// one compiled stream, so the live performance is sample-identical to the render.
import type { ValidatedArrangement } from '../schema/arrangement.ts';
import { SAMPLE_RATE } from '../wasm/host.ts';
import { fxCommand, wasmTrackCommands, type WasmCommand } from './render.ts';
import {
  buildTrackBaselineParams,
  estimateEffectiveTailSec,
  sortEvents,
  type CompiledSequence,
  type CompiledTrackConfig,
  type SequenceEvent,
  type SequenceOptions,
} from './sequence.ts';

export const LIVE_SCORE_SCHEMA = 'felucca/live-score@1';
export const MAX_VOICES_PER_PART = 8;

interface PlannedNote {
  part: number;
  note: number;
  vel: number;
  start: number;
  end: number;
}

function partConfigs(arr: ValidatedArrangement): CompiledTrackConfig[] {
  return arr.parts.map((p) => ({
    name: p.name,
    engine: p.engine,
    engineMeta: p.engineMeta,
    resolvedPreset: p.resolvedPreset,
    resolvedParams: p.resolvedParams,
    amp: p.amp,
    filterType: p.filterType,
    fenv: p.fenv,
    mono: p.mono,
    gainDb: p.gainDb,
    pan: p.pan,
    ...(p.lfo !== undefined ? { lfo: p.lfo } : {}),
    ...(p.sends !== undefined ? { sends: p.sends } : {}),
  }));
}

/** The notes each part plays, in frames, after retrigger handling. */
function planNotes(arr: ValidatedArrangement, sampleRate: number, bodyFrames: number): PlannedNote[] {
  const framesPerBeat = (60 / arr.bpm) * sampleRate;
  const mapping = new Map<string, { part: number; note?: number; transpose: number; gate: number }>();
  arr.parts.forEach((p, part) => {
    for (const t of p.tracks) mapping.set(t.track, { part, note: t.note, transpose: p.transpose + t.transpose, gate: p.gate });
  });
  const notes: PlannedNote[] = [];
  for (let loop = 0; loop < arr.loops; loop++) {
    const offset = loop * arr.score.lengthBeats;
    for (const e of arr.score.events) {
      const m = mapping.get(e.track);
      if (!m) continue;
      const pitch = m.note !== undefined ? m.note : (e.sounding ?? e.written ?? 0) + m.transpose;
      const note = Math.max(0, Math.min(127, Math.round(pitch)));
      const beats = e.beats ?? m.gate;
      const start = Math.min(bodyFrames - 1, Math.max(0, Math.round((offset + e.beat) * framesPerBeat)));
      const end = Math.min(bodyFrames, Math.max(start + 1, Math.round((offset + e.beat + beats) * framesPerBeat)));
      notes.push({ part: m.part, note, vel: Math.max(1, Math.min(127, Math.round(e.vel * 127))), start, end });
    }
  }
  // One voice per note number per part: a note struck again ends the one still sounding, and two strikes at
  // the same frame merge (felucca's note-off releases a note number, not a particular strike).
  notes.sort((a, b) => a.part - b.part || a.note - b.note || a.start - b.start);
  const out: PlannedNote[] = [];
  for (const n of notes) {
    const prev = out[out.length - 1];
    if (prev && prev.part === n.part && prev.note === n.note) {
      if (n.start === prev.start) {
        prev.vel = Math.max(prev.vel, n.vel);
        prev.end = Math.max(prev.end, n.end);
        continue;
      }
      if (n.start < prev.end) prev.end = n.start;
    }
    out.push({ ...n });
  }
  return out;
}

export function compileArrangementSequence(arr: ValidatedArrangement, options: SequenceOptions = {}): CompiledSequence {
  const sampleRate = options.sampleRate ?? SAMPLE_RATE;
  const tracks = partConfigs(arr);
  const bodyFrames = Math.max(1, Math.round(arr.score.lengthBeats * arr.loops * (60 / arr.bpm) * sampleRate));
  const events: SequenceEvent[] = [];
  for (const n of planNotes(arr, sampleRate, bodyFrames)) {
    events.push({ frame: n.start, trackIndex: n.part, order: 2, type: 'noteOn', note: n.note, velocity: n.vel });
    events.push({ frame: n.end, trackIndex: n.part, order: 0, type: 'noteOff', note: n.note });
  }
  events.push(...mixMoveEvents(arr, tracks, sampleRate, bodyFrames));
  tracks.forEach((_, trackIndex) => events.push({ frame: bodyFrames, trackIndex, order: 3, type: 'allNotesOff' }));
  const tailSec = options.tailSec ?? estimateEffectiveTailSec(tracks, arr.fx);
  const tailFrames = Math.max(0, Math.round(tailSec * sampleRate));
  return {
    sampleRate,
    bodyFrames,
    tailFrames,
    totalFrames: bodyFrames + tailFrames,
    ...(arr.fx !== undefined ? { fx: arr.fx } : {}),
    tracks,
    events: sortEvents(events),
  };
}

// ---- Score mix moves ------------------------------------------------------------------------------------------
// beeps moves a track's gain (dB), pan, lowpass cutoff (Hz) and reverb/delay sends (dB) per section, at once or
// ramped. felucca performs the change relative to the beeps track's own baseline, on the part's own settings:
// gain and pan as offsets, sends scaled by the dB change, cutoff moved along the part's cutoff parameter by octaves.

/** Felucca-Engines cutoff parameters span 30 Hz .. 16 kHz exponentially over 0..127 (tools/gen_engine_tables.py). */
const CUTOFF_UNITS_PER_OCTAVE = 127 / Math.log2(16000 / 30);
/** Ramps are stepped this often; felucca applies part gain without smoothing, so steps stay small. */
const RAMP_STEP_FRAMES = 256;
/** A change the score makes at once still ramps this long, so it does not click. */
const JUMP_FRAMES = 480;
const SEND_OFF_DB = -60;

interface MixValues {
  gainDb: number;
  pan: number;
  cutoff: number;
  reverb: number;
  delay: number;
}

interface ScoreMixPoint {
  beat: number;
  endBeat: number;
  ramp?: boolean;
  gainDb?: number;
  pan?: number;
  cutoff?: number;
  sends?: { reverb?: number; delay?: number };
}

const q15 = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 32767);

/** Score tracks of each part whose mix moves felucca performs, and the parts it had to skip (recorded on arr.ignored by the parser's caller). */
export function partMixSources(arr: ValidatedArrangement): { part: number; track: string }[] {
  const mix: Record<string, readonly ScoreMixPoint[]> = arr.score.mix ?? {};
  const out: { part: number; track: string }[] = [];
  arr.parts.forEach((p, part) => {
    const moving = p.tracks.filter((t) => (mix[t.track] ?? []).length > 0);
    if (!moving.length) return;
    const first = JSON.stringify(mix[moving[0].track]);
    const same = moving.length === p.tracks.length && moving.every((t) => JSON.stringify(mix[t.track]) === first);
    if (p.tracks.length === 1 || same) out.push({ part, track: moving[0].track });
  });
  return out;
}

function mixMoveEvents(
  arr: ValidatedArrangement,
  configs: readonly CompiledTrackConfig[],
  sampleRate: number,
  bodyFrames: number,
): SequenceEvent[] {
  const mix: Record<string, readonly ScoreMixPoint[]> = arr.score.mix ?? {};
  const scoreTracks = arr.score.tracks ?? {};
  const framesPerBeat = (60 / arr.bpm) * sampleRate;
  const events: SequenceEvent[] = [];

  for (const { part, track } of partMixSources(arr)) {
    const p = arr.parts[part];
    const t = scoreTracks[track] ?? {};
    const base: MixValues = {
      gainDb: t.gainDb ?? 0,
      pan: t.pan ?? 0,
      cutoff: t.cutoff ?? 20000,
      reverb: t.sends?.reverb ?? SEND_OFF_DB,
      delay: t.sends?.delay ?? SEND_OFF_DB,
    };
    const cutoffParam = p.engineMeta.params.find((d) => d.fmt === 'cutoff');
    const baseline = buildTrackBaselineParams(configs[part]);
    const cutoffBase = cutoffParam ? baseline.get(cutoffParam.index) ?? cutoffParam.def : 0;
    const chorusQ15 = q15((p.sends?.chorus ?? 0) / 100);
    const send = (kind: 'reverb' | 'delay', db: number) => {
      const own = (p.sends?.[kind] ?? 0) / 100;
      if (db <= SEND_OFF_DB) return 0;
      // A send the arrangement already uses follows the score's change in dB; one it does not use takes the score's level.
      return own > 0 && base[kind] > SEND_OFF_DB ? own * 10 ** ((db - base[kind]) / 20) : 10 ** (db / 20);
    };
    const emit = (frame: number, v: MixValues, prev: MixValues | null) => {
      const gainQ15 = Math.max(0, Math.min(131072, Math.round(32767 * 10 ** ((p.gainDb + v.gainDb - base.gainDb) / 20))));
      const panQ15 = Math.max(-32767, Math.min(32767, Math.round(Math.max(-1, Math.min(1, p.pan + v.pan - base.pan)) * 32767)));
      if (!prev || prev.gainDb !== v.gainDb || prev.pan !== v.pan) events.push({ frame, trackIndex: part, order: 1, type: 'mix', gainQ15, panQ15 });
      if (!prev || prev.reverb !== v.reverb || prev.delay !== v.delay) {
        events.push({ frame, trackIndex: part, order: 1, type: 'send', chorusQ15, delayQ15: q15(send('delay', v.delay)), reverbQ15: q15(send('reverb', v.reverb)) });
      }
      if (cutoffParam && (!prev || prev.cutoff !== v.cutoff)) {
        const value = Math.round(cutoffBase + CUTOFF_UNITS_PER_OCTAVE * Math.log2(Math.max(20, v.cutoff) / Math.max(20, base.cutoff)));
        events.push({ frame, trackIndex: part, order: 1, type: 'param', paramIndex: cutoffParam.index, value: Math.max(cutoffParam.min, Math.min(cutoffParam.max, value)) });
      }
    };
    const lerp = (a: MixValues, b: MixValues, k: number): MixValues => ({
      gainDb: a.gainDb + (b.gainDb - a.gainDb) * k,
      pan: a.pan + (b.pan - a.pan) * k,
      cutoff: a.cutoff * (b.cutoff / a.cutoff) ** k,
      reverb: a.reverb + (b.reverb - a.reverb) * k,
      delay: a.delay + (b.delay - a.delay) * k,
    });

    for (let loop = 0; loop < arr.loops; loop++) {
      const offset = loop * arr.score.lengthBeats * framesPerBeat;
      // Each pass starts from the track's baseline, as a fresh render would (and a looping player wraps to it).
      let state: MixValues = { ...base };
      emit(Math.round(offset), state, null);
      for (const pt of mix[track]) {
        const target: MixValues = {
          gainDb: pt.gainDb ?? state.gainDb,
          pan: pt.pan ?? state.pan,
          cutoff: pt.cutoff ?? state.cutoff,
          reverb: pt.sends?.reverb ?? state.reverb,
          delay: pt.sends?.delay ?? state.delay,
        };
        const start = Math.round(offset + pt.beat * framesPerBeat);
        const end = pt.ramp ? Math.round(offset + pt.endBeat * framesPerBeat) : start + JUMP_FRAMES;
        const steps = Math.max(1, Math.ceil((end - start) / RAMP_STEP_FRAMES));
        let prev = state;
        for (let i = 1; i <= steps; i++) {
          const frame = Math.min(bodyFrames, start + Math.round(((end - start) * i) / steps));
          const v = i === steps ? target : lerp(state, target, i / steps);
          emit(frame, v, prev);
          prev = v;
        }
        state = target;
      }
    }
  }
  return events;
}

/** Per part: notes played and the most notes held at once, against felucca's eight voices per part. */
export function arrangementVoices(arr: ValidatedArrangement, sampleRate = SAMPLE_RATE) {
  const bodyFrames = Math.max(1, Math.round(arr.score.lengthBeats * arr.loops * (60 / arr.bpm) * sampleRate));
  const notes = planNotes(arr, sampleRate, bodyFrames);
  return arr.parts.map((p, part) => {
    const mine = notes.filter((n) => n.part === part);
    const edges = mine.flatMap((n) => [[n.start, 1], [n.end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let held = 0;
    let peak = 0;
    for (const [, d] of edges) {
      held += d;
      peak = Math.max(peak, held);
    }
    return {
      part: p.name,
      engine: p.engine,
      tracks: p.tracks.map((t) => t.track),
      notes: mine.length,
      peakHeldNotes: peak,
      ...(peak > MAX_VOICES_PER_PART ? { warning: `${peak} notes held at once on a part with ${MAX_VOICES_PER_PART} voices: the oldest are stolen (release tails not counted)` } : {}),
    };
  });
}

type LiveEvent =
  | readonly [number, 'mix', number, number, number]
  | readonly [number, 'send', number, number, number, number]
  | readonly [number, 'on', number, number, number]
  | readonly [number, 'off', number, number]
  | readonly [number, 'param', number, number, number]
  | readonly [number, 'alloff', number];

/** The compiled arrangement as felucca/live-score@1 for `playScore` in runtime/browser/felucca-live.js. */
export function liveScore(arr: ValidatedArrangement) {
  const seq = compileArrangementSequence(arr);
  const setup: WasmCommand[] = [];
  const fx = fxCommand(seq.fx, seq.sampleRate);
  if (fx) setup.push(fx);
  seq.tracks.forEach((t, i) => setup.push(...wasmTrackCommands(i, t)));
  const events: LiveEvent[] = seq.events.map((e) => {
    switch (e.type) {
      case 'noteOn':
        return [e.frame, 'on', e.trackIndex, e.note, e.velocity] as const;
      case 'noteOff':
        return [e.frame, 'off', e.trackIndex, e.note] as const;
      case 'param':
        return [e.frame, 'param', e.trackIndex, e.paramIndex, e.value] as const;
      case 'allNotesOff':
        return [e.frame, 'alloff', e.trackIndex] as const;
      case 'mix':
        return [e.frame, 'mix', e.trackIndex, e.gainQ15, e.panQ15] as const;
      case 'send':
        return [e.frame, 'send', e.trackIndex, e.chorusQ15, e.delayQ15, e.reverbQ15] as const;
    }
  });
  const s = arr.score;
  return {
    schema: LIVE_SCORE_SCHEMA,
    name: arr.name,
    song: s.song,
    sampleRate: seq.sampleRate,
    bpm: arr.bpm,
    meter: s.meter,
    lengthBeats: s.lengthBeats,
    loops: arr.loops,
    loop: s.loop ?? false,
    bodyFrames: seq.bodyFrames,
    totalFrames: seq.totalFrames,
    ...(s.sections ? { sections: s.sections } : {}),
    ...(s.harmony ? { harmony: s.harmony } : {}),
    ...(s.key ? { key: s.key } : {}),
    parts: arr.parts.map((p, part) => ({ part, name: p.name, engine: p.engine, preset: p.resolvedPreset?.name ?? null, tracks: p.tracks.map((t) => t.track) })),
    setup,
    events,
    unmapped: arr.unmapped,
    ignored: arr.ignored,
  };
}
