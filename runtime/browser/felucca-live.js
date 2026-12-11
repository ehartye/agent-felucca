// SPDX-License-Identifier: MIT
// felucca live: play felucca.wasm in the browser in real time from an AudioWorklet.
//
//   import { startFelucca, DRUM } from 'https://ehartye.github.io/agent-felucca/live/felucca-live.js';
//   const live = await startFelucca();                 // call from a click or key press
//   live.voice(0, 'fm6', 'GLASS BELL', { reverb: 0.3 });
//   live.note(0, 72, 100, 0.4);                        // part, MIDI note, velocity, seconds
//   live.onNote(({ part, note, time }) => flash(note)); // fires when the note reaches the speakers
//   requestAnimationFrame(function frame() { live.pump(); requestAnimationFrame(frame); });
//
// Four parts, nine engines and their presets, LFO, chorus/delay/reverb, all from the same felucca.wasm the CLI
// renders with. Commands are sample-accurate; startStepClock() schedules musical steps ahead of time.

export const SAMPLE_RATE = 48000;
export const PARTS = 4;
/** Global parameter slots; engine parameters start at E0 (see `engines[i].params`). */
export const P = Object.freeze({ ATK: 0, DEC: 1, SUS: 2, REL: 3, FTYPE: 4, FENV: 5, MONO: 6, E0: 7 });
/** DRUM engine note numbers, the same aliases felucca patterns accept. */
export const DRUM = Object.freeze({ kick: 36, snare: 38, clap: 39, chh: 42, ltom: 45, ohh: 46, htom: 50, perc: 56 });
export const LFO_WAVES = Object.freeze({ sine: 0, tri: 1, saw: 2, sqr: 3, sh: 4 });
export const LFO_TARGETS = Object.freeze({ pitch: 1, cutoff: 2, amp: 3, pan: 4, e0: 5, e1: 6, e2: 7, e3: 8, e4: 9, e5: 10, e6: 11, e7: 12 });

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/** @type {WeakMap<BaseAudioContext, Promise<void>>} */
const workletLoads = new WeakMap();
const q15 = (x) => Math.round(clamp(x, 0, 1) * 32767);
const MAX_DELAY_SAMPLES = 96000;

// Command builders: the same integer scaling felucca's CLI renderer uses for patterns (src/render/render.ts),
// so a part set up live sounds like the same part in a felucca/pattern@1 file. tests/live checks the parity.
// Fractions here are the pattern's 0..100 values divided by 100.

/** Part mix: gain in dB, pan -1..1. */
export function mixCommand(frame, part, gainDb = 0, pan = 0) {
  return [frame, 'mix', part, clamp(Math.round(32767 * 10 ** (gainDb / 20)), 0, 131072), clamp(Math.round(pan * 32767), -32767, 32767)];
}

/** Effect sends 0..1 (pattern `sends` / 100). */
export function sendCommand(frame, part, chorus = 0, delay = 0, reverb = 0) {
  return [frame, 'send', part, q15(chorus), q15(delay), q15(reverb)];
}

/** LFO: wave sine|tri|saw|sqr|sh, rateHz 0.05..40, depth -127..127, target pitch|cutoff|amp|pan|e0..e7. */
export function lfoCommand(frame, part, { wave = 'sine', rateHz = 4, depth = 0, target = 'pitch' } = {}) {
  const dest = LFO_TARGETS[target];
  if (dest === undefined) throw new Error(`Unknown LFO target "${target}" (${Object.keys(LFO_TARGETS).join(', ')})`);
  if (!(wave in LFO_WAVES)) throw new Error(`Unknown LFO wave "${wave}" (${Object.keys(LFO_WAVES).join(', ')})`);
  return [
    frame,
    'lfo',
    part,
    LFO_WAVES[wave],
    clamp(Math.round(rateHz * 1000), 50, 40000),
    clamp(Math.round(depth * 256), -32512, 32512),
    depth === 0 ? 0 : dest,
  ];
}

/** Shared effects: delay time in ms, feedback 0..0.9, reverb size and damping 0..1 (pattern `fx` / 100). */
export function fxCommand(frame, { delayMs = 375, feedback = 0.4, size = 0.6, damp = 0.4 } = {}) {
  return [
    frame,
    'fx',
    clamp(Math.round((delayMs / 1000) * SAMPLE_RATE), 480, MAX_DELAY_SAMPLES),
    clamp(Math.round(feedback * 32768), 0, 29491),
    clamp(Math.round(size * 32767), 0, 32767),
    clamp(Math.round(damp * 32767), 0, 32767),
  ];
}

/** Engine list from felucca.wasm's metadata JSON: index, id, name, params ({ index, label, fmt, min, max, names? }), presets. */
export function parseEngineMeta(meta) {
  return (Array.isArray(meta) ? meta : meta.engines ?? []).map((e, i) => ({
    index: Number(e.engineIndex ?? e.index ?? i),
    id: String(e.id ?? e.name).toLowerCase(),
    name: String(e.name),
    params: (e.params ?? []).map((p) => ({
      index: Number(p.index),
      label: String(p.label),
      fmt: p.fmt,
      min: Number(p.min ?? 0),
      max: Number(p.max ?? 127),
      ...(p.names ? { names: [...p.names] } : {}),
    })),
    presets: (e.presets ?? []).map((p) => String(p.name ?? p)),
  }));
}

/**
 * Start the live synth. Browsers allow audio only after a user gesture, so call this from a click or key handler.
 * Several feluccas can share one AudioContext (pass `context`): each is a complete four-part felucca with its own
 * output, summed at `destination` (default: the context's speakers).
 * @param {{ wasmUrl?: string | URL, workletUrl?: string | URL, muted?: boolean, latencyHint?: AudioContextLatencyCategory,
 *   context?: AudioContext, destination?: AudioNode }} [opts]
 */
export async function startFelucca(opts = {}) {
  const wasmUrl = opts.wasmUrl ?? new URL('../wasm/felucca.wasm', import.meta.url);
  const workletUrl = opts.workletUrl ?? new URL('./felucca-live-worklet.js', import.meta.url);
  const ownsContext = !opts.context;
  const ctx = opts.context ?? new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: opts.latencyHint ?? 'interactive' });
  if (ctx.sampleRate !== SAMPLE_RATE) {
    if (ownsContext) await ctx.close();
    throw new Error(`The browser opened audio at ${ctx.sampleRate} Hz; felucca live needs ${SAMPLE_RATE} Hz.`);
  }
  // registerProcessor throws on a second registration of the same name, so load the worklet once per context.
  if (!workletLoads.has(ctx)) workletLoads.set(ctx, ctx.audioWorklet.addModule(workletUrl));
  const [bytes] = await Promise.all([
    fetch(wasmUrl).then((r) => {
      if (!r.ok) throw new Error(`Could not load ${wasmUrl} (HTTP ${r.status})`);
      return r.arrayBuffer();
    }),
    workletLoads.get(ctx),
  ]);
  const node = new AudioWorkletNode(ctx, 'felucca-live', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.55;
  const output = ctx.createGain();
  // The analyser listens before the output gain, so a muted synth still drives pictures.
  node.connect(analyser);
  node.connect(output);
  output.connect(opts.destination ?? ctx.destination);
  output.gain.value = opts.muted ? 0 : 1;

  const pending = [];
  const listeners = new Set();
  let stats = null;
  let failure = null;
  const meta = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('felucca live did not start within 10 s')), 10000);
    node.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'ready') {
        clearTimeout(timer);
        resolve(JSON.parse(new TextDecoder().decode(m.meta)));
      } else if (m.type === 'notes') {
        for (const n of m.notes) pending.push(n);
      } else if (m.type === 'stats') {
        stats = m;
      } else if (m.type === 'error') {
        failure = new Error(`felucca live: ${m.message}`);
        clearTimeout(timer);
        reject(failure);
      }
    };
    node.port.postMessage({ type: 'init', bytes }, [bytes]);
  });
  if (ctx.state !== 'running') await ctx.resume();

  const engines = parseEngineMeta(meta);
  const partEngine = new Array(PARTS).fill(0);
  const frameOf = (sec) => Math.round(sec * SAMPLE_RATE);
  const at = (sec) => (sec === undefined || sec === null ? -1 : frameOf(sec));

  const live = {
    ctx,
    node,
    analyser,
    output,
    engines,
    sampleRate: SAMPLE_RATE,
    /** About once a second: { blocks, renderMs, peak, frame }; renderMs is time spent rendering that second. */
    get stats() {
      return stats;
    },
    get error() {
      return failure;
    },
    /** Audio time now, in seconds (AudioContext.currentTime). */
    now() {
      return ctx.currentTime;
    },
    /** Send raw commands: [[frame, op, ...args]] (see felucca-live-worklet.js). */
    send(cmds) {
      node.port.postMessage({ type: 'cmds', cmds });
    },
    /**
     * Give a part an engine and preset by name, plus mix and effect sends (0..1).
     * @param {number} part 0..3
     * @param {string} engineId analog | phase | lofi | trio | wheel | noise | fm6 | phys | drum
     * @param {string} presetName for example 'GLASS BELL'
     */
    voice(part, engineId, presetName, { gainDb = 0, pan = 0, chorus = 0, delay = 0, reverb = 0, atSec } = {}) {
      const eng = engines.find((e) => e.id === String(engineId).toLowerCase());
      if (!eng) throw new Error(`felucca has no engine "${engineId}" (${engines.map((e) => e.id).join(', ')})`);
      const preset = eng.presets.indexOf(presetName);
      if (preset < 0) throw new Error(`${eng.name} has no preset "${presetName}" (${eng.presets.join(', ')})`);
      partEngine[part] = eng.index;
      const f = at(atSec);
      live.send([
        [f, 'engine', part, eng.index],
        [f, 'preset', part, preset],
        mixCommand(f, part, gainDb, pan),
        sendCommand(f, part, chorus, delay, reverb),
      ]);
    },
    /** Set a parameter by index (P.*) or by the part's engine parameter label, e.g. 'CUT' (see engines[i].params). */
    param(part, which, value, atSec) {
      let index = which;
      if (typeof which === 'string') {
        const p = engines[partEngine[part]].params.find((x) => x.label.toUpperCase() === which.toUpperCase());
        if (!p) throw new Error(`${engines[partEngine[part]].name} has no parameter "${which}"`);
        index = p.index;
      }
      live.send([[at(atSec), 'param', part, index, Math.round(value)]]);
    },
    /** Part mix: gain in dB, pan -1..1. */
    mix(part, gainDb = 0, pan = 0, atSec) {
      live.send([mixCommand(at(atSec), part, gainDb, pan)]);
    },
    /** LFO: wave sine|tri|saw|sqr|sh, rateHz 0.05..40, depth -127..127, target pitch|cutoff|amp|pan|e0..e7. */
    lfo(part, { wave = 'sine', rateHz = 4, depth = 0, target = 'pitch' } = {}, atSec) {
      live.send([lfoCommand(at(atSec), part, { wave, rateHz, depth, target })]);
    },
    /** Shared effects: delay time (ms), feedback 0..0.9, reverb size and damping (0..1). */
    fx(settings = {}, atSec) {
      live.send([fxCommand(at(atSec), settings)]);
    },
    /** Play a note: start at atSec (audio seconds; default as soon as possible) for dur seconds. */
    note(part, note, vel = 100, dur = 0.25, atSec) {
      const start = atSec === undefined || atSec === null ? frameOf(ctx.currentTime + 0.01) : frameOf(atSec);
      live.send([
        [start, 'on', part, note | 0, clamp(vel | 0, 1, 127)],
        [start + Math.max(32, frameOf(dur)), 'off', part, note | 0],
      ]);
    },
    noteOn(part, note, vel = 100, atSec) {
      live.send([[at(atSec), 'on', part, note | 0, clamp(vel | 0, 1, 127)]]);
    },
    noteOff(part, note, atSec) {
      live.send([[at(atSec), 'off', part, note | 0]]);
    },
    /** Silence every part now. */
    panic() {
      live.send([[-1, 'panic']]);
    },
    setMuted(muted) {
      output.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, 0.02);
    },
    /** fn({ part, note, vel, time }) runs from pump() when a note reaches the speakers. */
    onNote(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Call once per animation frame: delivers notes now being heard (output latency included). */
    pump() {
      const heard = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
      while (pending.length && pending[0][0] / SAMPLE_RATE <= heard) {
        const [frame, part, note, vel] = pending.shift();
        for (const fn of listeners) fn({ part, note, vel, time: frame / SAMPLE_RATE });
      }
    },
    /** Drop queued commands not yet played (all parts, or the listed ones), e.g. before switching tracks. */
    flush(parts) {
      node.port.postMessage({ type: 'flush', ...(parts ? { parts } : {}) });
      if (!parts) pending.length = 0;
    },
    /** Stop this felucca; closes the AudioContext only if startFelucca created it. */
    async close() {
      live.flush();
      live.panic();
      node.disconnect();
      output.disconnect();
      if (ownsContext) await ctx.close();
    },
  };
  return live;
}

/**
 * A step clock that schedules ahead of the audio (the Web Audio "two clocks" pattern): onStep(step, timeSec)
 * runs early for every step, so notes sent with that time land exactly on the grid however busy the page is.
 * @param {ReturnType<typeof startFelucca> extends Promise<infer L> ? L : never} live
 * @param {{ bpm?: number, stepsPerBeat?: number, swing?: number, lookaheadSec?: number, onStep: (step: number, timeSec: number) => void }} opts
 */
export function startStepClock(live, { bpm = 120, stepsPerBeat = 4, swing = 0, lookaheadSec = 0.12, onStep }) {
  let tempo = bpm;
  let step = 0;
  let origin = live.ctx.currentTime + 0.06;
  let stepTime = origin;
  let running = true;
  const tick = () => {
    if (!running) return;
    const now = live.ctx.currentTime;
    const horizon = now + lookaheadSec;
    while (stepTime < horizon) {
      const swingOffset = step % 2 === 1 ? swing * 0.5 * (60 / tempo / stepsPerBeat) : 0;
      // Timers stall in a hidden tab while the audio clock runs on: skip steps already past instead of
      // playing them all at once on return.
      if (stepTime + swingOffset >= now) onStep(step, stepTime + swingOffset);
      step++;
      stepTime += 60 / tempo / stepsPerBeat;
    }
  };
  const timer = setInterval(tick, 25);
  tick();
  return {
    get step() {
      return step;
    },
    get bpm() {
      return tempo;
    },
    setBpm(next) {
      tempo = clamp(next, 30, 300);
    },
    stop() {
      running = false;
      clearInterval(timer);
    },
    restart() {
      step = 0;
      origin = live.ctx.currentTime + 0.06;
      stepTime = origin;
    },
  };
}

/**
 * Play a felucca/live-score@1 file (written by `felucca live-score <arrangement> --out <file>`): the arrangement's
 * setup, then its compiled events, frame for frame what `felucca render` renders. Events are sent a little ahead
 * of the audio; events whose time passed while the page was hidden are skipped, not played late.
 * @param {Awaited<ReturnType<typeof startFelucca>>} live
 * @param {any} score a parsed felucca/live-score@1 document
 * @param {{ loop?: boolean, atSec?: number, lookaheadSec?: number, onSection?: (s: { name: string, beat: number }) => void }} [opts]
 */
export function playScore(live, score, opts = {}) {
  if (!score || score.schema !== 'felucca/live-score@1') throw new Error('playScore needs a felucca/live-score@1 document');
  if (score.sampleRate !== SAMPLE_RATE) throw new Error(`live score was compiled at ${score.sampleRate} Hz, not ${SAMPLE_RATE}`);
  const loop = opts.loop ?? score.loop;
  const lookahead = Math.round((opts.lookaheadSec ?? 0.25) * SAMPLE_RATE);
  const framesPerBeat = (60 / score.bpm) * SAMPLE_RATE;
  const startFrame = Math.round((opts.atSec ?? live.ctx.currentTime + 0.05) * SAMPLE_RATE);
  // Setup is queued first at the start frame: the worklet keeps send order for equal frames, so it applies
  // before the first notes, in the order the CLI applies it.
  live.send(score.setup.map((c) => [startFrame, ...c]));
  let base = startFrame;
  let index = 0;
  let running = true;
  let sectionIndex = -1;
  const sections = score.sections ?? [];
  const pump = () => {
    if (!running) return;
    const now = Math.round(live.ctx.currentTime * SAMPLE_RATE);
    const horizon = now + lookahead;
    const batch = [];
    while (running) {
      if (index >= score.events.length) {
        if (!loop) break;
        base += score.bodyFrames;
        index = 0;
        continue;
      }
      const ev = score.events[index];
      // At a loop seam, the closing all-notes-off would cut notes the next pass starts on the same frame.
      if (loop && ev[1] === 'alloff') {
        index++;
        continue;
      }
      const frame = base + ev[0];
      if (frame > horizon) break;
      if (frame >= now) batch.push([frame, ...ev.slice(1)]);
      index++;
    }
    if (batch.length) live.send(batch);
    if (opts.onSection && sections.length) {
      const beat = (((now - startFrame) / framesPerBeat) % (score.lengthBeats * score.loops) + score.lengthBeats * score.loops) % (score.lengthBeats * score.loops);
      let current = -1;
      for (let i = 0; i < sections.length; i++) if (beat % score.lengthBeats >= sections[i].beat) current = i;
      if (current !== sectionIndex && current >= 0) {
        sectionIndex = current;
        opts.onSection({ name: sections[current].name, beat: sections[current].beat });
      }
    }
  };
  const timer = setInterval(pump, 25);
  pump();
  return {
    /** Beats since the score started (within the current pass when looping). */
    get beat() {
      const b = (live.ctx.currentTime * SAMPLE_RATE - startFrame) / framesPerBeat;
      return loop ? ((b % (score.lengthBeats * score.loops)) + score.lengthBeats * score.loops) % (score.lengthBeats * score.loops) : b;
    },
    /** The harmony span sounding now ({ chord, root, tones, bass }), or null. */
    get harmony() {
      if (!score.harmony) return null;
      const b = this.beat % score.lengthBeats;
      return score.harmony.find((h) => b >= h.beat && b < h.beat + h.beats) ?? null;
    },
    /** Stop: drop what is queued for this score's parts and release their notes. */
    stop() {
      running = false;
      clearInterval(timer);
      const parts = score.parts.map((p) => p.part);
      live.flush(parts);
      live.send(parts.map((p) => [-1, 'alloff', p]));
    },
  };
}
