// SPDX-License-Identifier: MIT
// Custom Float32 synthesizer engine for agent-felucca: {{TITLE}} ({{ID}})

/**
 * @typedef {'int'|'pct'|'bipct'|'time'|'lfohz'|'cutoff'|'db'|'semi'|'enum'|'bpm'|'note'|'onoff'|'oct'|'steps'} ParamFormat
 *
 * @typedef {object} ParamDesc
 * @property {number} index
 * @property {string} label
 * @property {ParamFormat} fmt
 * @property {number} min
 * @property {number} max
 * @property {number} def
 * @property {readonly string[]} [names]
 * @property {string} [unit]
 *
 * @typedef {object} PresetDesc
 * @property {number} index
 * @property {string} name
 * @property {readonly number[]} params
 * @property {readonly [number, number, number, number]} env
 * @property {number} fenv
 * @property {boolean} mono
 *
 * @typedef {object} JsEnginePart
 * @property {() => void} reset
 * @property {(index: number, value: number) => void} setParam
 * @property {(semitones: number) => void} [setPitchBend]
 * @property {(note: number, vel: number) => void} noteOn
 * @property {(note: number) => void} noteOff
 * @property {() => void} allNotesOff
 * @property {(outL: Float32Array, outR: Float32Array, n: number) => void} render
 *
 * @typedef {object} FeluccaJsEngine
 * @property {string} id
 * @property {string} name
 * @property {readonly ParamDesc[]} params
 * @property {readonly PresetDesc[]} presets
 * @property {(sampleRate: number) => JsEnginePart} createPart
 */

const TWO_PI = Math.PI * 2;
const MAX_VOICES = 8;

const P_ATK = 0;
const P_DEC = 1;
const P_SUS = 2;
const P_REL = 3;
const P_FENV = 5;
const P_MONO = 6;
const P_E0 = 7;

/** @type {readonly ParamDesc[]} */
const PARAMS = [
  { index: 7, label: 'RATIO', fmt: 'int', min: 1, max: 16, def: 7 },
  { index: 8, label: 'INDEX', fmt: 'pct', min: 0, max: 100, def: 55 },
  { index: 9, label: 'MDEC', fmt: 'pct', min: 5, max: 100, def: 45 },
  { index: 10, label: 'BODY', fmt: 'pct', min: 0, max: 100, def: 35 },
  { index: 11, label: 'TONE', fmt: 'cutoff', min: 10, max: 127, def: 96 },
  { index: 12, label: 'DETUNE', fmt: 'bipct', min: -50, max: 50, def: 8 },
  { index: 13, label: 'WIDTH', fmt: 'pct', min: 0, max: 100, def: 60 },
  {
    index: 14,
    label: 'MODE',
    fmt: 'enum',
    min: 0,
    max: 2,
    def: 0,
    names: ['BELL', 'CHIME', 'EP'],
  },
];

/** @type {readonly PresetDesc[]} */
const PRESETS = [
  {
    index: 0,
    name: 'GLASS BELL',
    params: [7, 55, 45, 35, 96, 8, 60, 0],
    env: [2, 68, 24, 56],
    fenv: 16,
    mono: false,
  },
  {
    index: 1,
    name: 'WARM TINE',
    params: [4, 32, 65, 65, 78, 12, 50, 2],
    env: [4, 74, 48, 44],
    fenv: 8,
    mono: false,
  },
];

/**
 * Clamp a number to [lo, hi].
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 * @returns {number}
 */
function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Convert a 0..127 envelope parameter to seconds using a smooth cubic curve.
 * @param {number} val
 * @param {number} minSec
 * @param {number} maxSec
 * @returns {number}
 */
function envSeconds(val, minSec, maxSec) {
  const norm = clamp(val, 0, 127) / 127;
  return minSec + norm * norm * norm * (maxSec - minSec);
}

/**
 * Create an isolated synthesizer part instance for the given sample rate.
 * All mutable DSP state lives strictly inside this closure for bit-exact determinism.
 * @param {number} sampleRate
 * @returns {JsEnginePart}
 */
function createPart(sampleRate) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;

  let atk = 2;
  let dec = 68;
  let sus = 28;
  let rel = 52;
  let fenv = 12;
  let mono = false;
  let pitchBendSemis = 0;

  const p = [7, 55, 45, 35, 96, 8, 60, 0];
  let ageCounter = 0;

  const voices = Array.from({ length: MAX_VOICES }, () => ({
    active: false,
    stage: 0, // 0=idle, 1=attack, 2=decay, 3=release
    note: 60,
    vel: 1,
    age: 0,
    freq: 261.625565,
    carPhaseL: 0,
    carPhaseR: 0,
    modPhase: 0,
    env: 0,
    modEnv: 0,
    lpL: 0,
    lpR: 0,
  }));

  function resetState() {
    atk = 2;
    dec = 68;
    sus = 28;
    rel = 52;
    fenv = 12;
    mono = false;
    pitchBendSemis = 0;
    for (let i = 0; i < PARAMS.length; i++) {
      p[i] = PARAMS[i].def;
    }
    ageCounter = 0;
    for (const v of voices) {
      v.active = false;
      v.stage = 0;
      v.env = 0;
      v.modEnv = 0;
      v.carPhaseL = 0;
      v.carPhaseR = 0;
      v.modPhase = 0;
      v.lpL = 0;
      v.lpR = 0;
    }
  }

  /**
   * Allocate or steal a voice for the given MIDI note.
   * @param {number} note
   */
  function allocateVoice(note) {
    if (mono) {
      return voices[0];
    }
    for (const v of voices) {
      if (v.active && v.note === note) {
        return v;
      }
    }
    for (const v of voices) {
      if (!v.active) {
        return v;
      }
    }
    let oldest = voices[0];
    for (let i = 1; i < voices.length; i++) {
      if (voices[i].age < oldest.age) {
        oldest = voices[i];
      }
    }
    return oldest;
  }

  return {
    reset() {
      resetState();
    },

    setParam(index, value) {
      if (!Number.isFinite(value)) return;
      switch (index) {
        case P_ATK:
          atk = clamp(value, 0, 127);
          break;
        case P_DEC:
          dec = clamp(value, 0, 127);
          break;
        case P_SUS:
          sus = clamp(value, 0, 127);
          break;
        case P_REL:
          rel = clamp(value, 0, 127);
          break;
        case P_FENV:
          fenv = clamp(value, -64, 63);
          break;
        case P_MONO:
          mono = value >= 0.5;
          break;
        default: {
          const slot = index - P_E0;
          if (slot >= 0 && slot < PARAMS.length) {
            const desc = PARAMS[slot];
            p[slot] = clamp(value, desc.min, desc.max);
          }
          break;
        }
      }
    },

    setPitchBend(semitones) {
      if (!Number.isFinite(semitones)) return;
      pitchBendSemis = clamp(semitones, -127, 127);
    },

    noteOn(note, vel) {
      const clampedNote = clamp(Math.round(note), 0, 127);
      const clampedVel = clamp(vel, 0, 127);
      if (clampedVel <= 0) {
        this.noteOff(clampedNote);
        return;
      }
      const v = allocateVoice(clampedNote);
      v.active = true;
      v.stage = 1;
      v.note = clampedNote;
      v.vel = clampedVel / 127;
      v.age = ++ageCounter;
      v.freq = 440 * Math.pow(2, (clampedNote - 69) / 12);
      v.carPhaseL = 0;
      v.carPhaseR = 0;
      v.modPhase = 0;
      v.env = 0;
      v.modEnv = 1;
      v.lpL = 0;
      v.lpR = 0;
    },

    noteOff(note) {
      const target = clamp(Math.round(note), 0, 127);
      for (const v of voices) {
        if (v.active && v.note === target && v.stage !== 3) {
          v.stage = 3;
        }
      }
    },

    allNotesOff() {
      for (const v of voices) {
        if (v.active && v.stage !== 3) {
          v.stage = 3;
        }
      }
    },

    render(outL, outR, n) {
      const count = Math.min(n, outL.length, outR.length);
      if (count <= 0) return;

      const ratio = 0.5 * p[0]; // 0.5..8.0 harmonic/inharmonic FM ratios
      const fmIndex = (p[1] / 100) * 4.2;
      const modDecaySec = 0.04 + ((105 - p[2]) / 100) * 1.4;
      const modDecayCoeff = Math.exp(-1 / (modDecaySec * sr));
      const bodyMix = p[3] / 100;
      const baseTone = p[4];
      const detuneRatio = Math.pow(2, (p[5] * 0.25) / 1200);
      const width = p[6] / 100;
      const mode = Math.round(p[7]);

      const atkStep = 1 / (envSeconds(atk, 0.0015, 1.5) * sr);
      const decCoeff = 1 - Math.exp(-4.6 / (envSeconds(dec, 0.03, 3.0) * sr));
      const susLevel = sus / 127;
      const relCoeff = 1 - Math.exp(-4.6 / (envSeconds(rel, 0.02, 2.5) * sr));
      const pitchMul = pitchBendSemis === 0 ? 1 : Math.pow(2, pitchBendSemis / 12);

      for (const v of voices) {
        if (!v.active) continue;

        const bentFreq = pitchBendSemis === 0 ? v.freq : clamp(v.freq * pitchMul, 1, sr * 0.45);
        const baseInc = (TWO_PI * bentFreq) / sr;
        const incL = baseInc * detuneRatio;
        const incR = baseInc / detuneRatio;
        const modInc = baseInc * (mode === 1 ? ratio + 0.5 : ratio);

        for (let i = 0; i < count; i++) {
          // Envelope progression
          if (v.stage === 1) {
            v.env += atkStep;
            if (v.env >= 1) {
              v.env = 1;
              v.stage = 2;
            }
          } else if (v.stage === 2) {
            v.env += (susLevel - v.env) * decCoeff;
          } else if (v.stage === 3) {
            v.env -= v.env * relCoeff;
            if (v.env < 1e-4) {
              v.env = 0;
              v.stage = 0;
              v.active = false;
              break;
            }
          }

          v.modEnv *= modDecayCoeff;
          const indexNow = fmIndex * (0.18 + 0.82 * v.modEnv);
          const mod = Math.sin(v.modPhase) * indexNow;

          let rawL = Math.sin(v.carPhaseL + mod);
          let rawR = Math.sin(v.carPhaseR + mod);

          if (mode === 1) {
            // CHIME: subtle odd harmonic shimmer
            rawL = rawL * 0.82 + Math.sin(v.carPhaseL * 3) * 0.18 * v.modEnv;
            rawR = rawR * 0.82 + Math.sin(v.carPhaseR * 3) * 0.18 * v.modEnv;
          } else if (mode === 2) {
            // EP: gentle odd soft-shaping for warm electric-piano tine
            rawL = Math.tanh(rawL * 1.25) * 0.88;
            rawR = Math.tanh(rawR * 1.25) * 0.88;
          }

          // Blend fundamental body sine for low-end warmth
          const fundL = Math.sin(v.carPhaseL);
          const fundR = Math.sin(v.carPhaseR);
          const sigL = rawL * (1 - bodyMix * 0.55) + fundL * (bodyMix * 0.55);
          const sigR = rawR * (1 - bodyMix * 0.55) + fundR * (bodyMix * 0.55);

          // One-pole lowpass tone filter modulated by FENV
          const cutParam = clamp(baseTone + fenv * v.env, 10, 127);
          const cutoffHz = 120 * Math.pow(2, (cutParam / 127) * 7.2);
          const alpha = clamp((TWO_PI * cutoffHz) / (TWO_PI * cutoffHz + sr), 0.002, 0.99);
          v.lpL += alpha * (sigL - v.lpL);
          v.lpR += alpha * (sigR - v.lpR);

          // Stereo width blend
          const mid = 0.5 * (v.lpL + v.lpR);
          const side = 0.5 * (v.lpL - v.lpR) * width;
          const gain = v.env * v.vel * 0.72;

          outL[i] += Math.fround((mid + side) * gain);
          outR[i] += Math.fround((mid - side) * gain);

          v.carPhaseL = (v.carPhaseL + incL) % TWO_PI;
          v.carPhaseR = (v.carPhaseR + incR) % TWO_PI;
          v.modPhase = (v.modPhase + modInc) % TWO_PI;
        }
      }
    },
  };
}

/** @type {FeluccaJsEngine} */
export const engine = {
  id: '{{ID}}',
  name: '{{NAME}}',
  params: PARAMS,
  presets: PRESETS,
  createPart,
};

export default engine;
