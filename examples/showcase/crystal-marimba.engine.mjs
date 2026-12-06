// SPDX-License-Identifier: MIT
// Custom Float32 synthesizer engine for agent-felucca: Crystal Marimba (crystal-marimba)

const TWO_PI = Math.PI * 2;
const MAX_VOICES = 8;

const P_ATK = 0;
const P_DEC = 1;
const P_SUS = 2;
const P_REL = 3;
const P_MONO = 6;
const P_E0 = 7;

const PARAMS = [
  { index: 7, label: 'BAR', fmt: 'enum', min: 0, max: 2, def: 0, names: ['WOOD', 'GLASS', 'TUBE'] },
  { index: 8, label: 'MALLET', fmt: 'pct', min: 0, max: 100, def: 62 },
  { index: 9, label: 'OVERTONE', fmt: 'pct', min: 0, max: 100, def: 48 },
  { index: 10, label: 'RESONATE', fmt: 'pct', min: 10, max: 100, def: 65 },
  { index: 11, label: 'SHIMMER', fmt: 'pct', min: 0, max: 100, def: 32 },
  { index: 12, label: 'WARMTH', fmt: 'cutoff', min: 16, max: 127, def: 92 },
  { index: 13, label: 'SPREAD', fmt: 'pct', min: 0, max: 100, def: 64 },
  { index: 14, label: 'DETUNE', fmt: 'bipct', min: -30, max: 30, def: 6 },
];

const PRESETS = [
  {
    index: 0,
    name: 'ROSEWOOD',
    params: [0, 62, 48, 65, 22, 86, 58, 4],
    env: [0, 58, 8, 44],
    fenv: 10,
    mono: false,
  },
  {
    index: 1,
    name: 'CRYSTAL',
    params: [1, 78, 72, 82, 54, 114, 74, 9],
    env: [0, 74, 16, 62],
    fenv: 18,
    mono: false,
  },
  {
    index: 2,
    name: 'BALAFON',
    params: [2, 70, 58, 52, 36, 94, 52, -7],
    env: [0, 48, 6, 36],
    fenv: 12,
    mono: false,
  },
];

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function envSeconds(val, minSec, maxSec) {
  const norm = clamp(val, 0, 127) / 127;
  return minSec + norm * norm * norm * (maxSec - minSec);
}

function createPart(sampleRate) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const invSr = 1 / sr;
  const p = new Float64Array(15);

  const voices = Array.from({ length: MAX_VOICES }, () => ({
    active: false,
    note: 60,
    vel: 0,
    age: 0,
    stage: 0,
    env: 0,
    ph1: 0,
    ph2: 0,
    ph3: 0,
    phLfo: 0,
    malletEnv: 0,
    overtoneEnv: 0,
    lpState: 0,
    panL: 0.7071,
    panR: 0.7071,
    freq: 261.6256,
  }));

  let ageCounter = 0;
  let pitchBendSemis = 0;

  function applyDefaults() {
    p[P_ATK] = 0;
    p[P_DEC] = 60;
    p[P_SUS] = 10;
    p[P_REL] = 48;
    p[P_MONO] = 0;
    for (let i = 0; i < PARAMS.length; i++) {
      p[P_E0 + i] = PARAMS[i].def;
    }
  }

  function reset() {
    applyDefaults();
    ageCounter = 0;
    pitchBendSemis = 0;
    for (const v of voices) {
      v.active = false;
      v.stage = 0;
      v.env = 0;
      v.ph1 = 0;
      v.ph2 = 0;
      v.ph3 = 0;
      v.phLfo = 0;
      v.malletEnv = 0;
      v.overtoneEnv = 0;
      v.lpState = 0;
    }
  }

  function setParam(index, value) {
    if (!Number.isInteger(index) || index < 0 || index >= 15 || !Number.isFinite(value)) return;
    if (index >= P_E0) {
      const desc = PARAMS[index - P_E0];
      p[index] = clamp(value, desc.min, desc.max);
    } else if (index === P_MONO) {
      p[index] = value ? 1 : 0;
    } else {
      p[index] = clamp(value, 0, 127);
    }
  }

  function setPitchBend(semitones) {
    if (!Number.isFinite(semitones)) return;
    pitchBendSemis = clamp(semitones, -127, 127);
  }

  function pickVoice() {
    if (p[P_MONO] >= 0.5) return voices[0];
    for (const v of voices) {
      if (!v.active) return v;
    }
    let best = voices[0];
    for (const v of voices) {
      if (v.stage === 3 && best.stage !== 3) {
        best = v;
      } else if (v.age < best.age) {
        best = v;
      }
    }
    return best;
  }

  function noteOn(note, vel) {
    const midi = clamp(Math.round(note), 0, 127);
    const vNorm = clamp(vel, 1, 127) / 127;
    const v = pickVoice();
    v.active = true;
    v.note = midi;
    v.vel = vNorm;
    v.age = ++ageCounter;
    v.stage = 1;
    v.env = 0.001;
    v.ph1 = 0;
    v.ph2 = 0;
    v.ph3 = 0;
    v.phLfo = (midi % 7) * 0.45;
    v.malletEnv = 1;
    v.overtoneEnv = 1;
    v.lpState = 0;
    v.freq = 440 * Math.pow(2, (midi - 69) / 12);

    const spread = clamp(p[P_E0 + 6], 0, 100) / 100;
    const pan = clamp(((midi - 60) / 24) * spread, -0.75, 0.75);
    const angle = (pan + 1) * 0.25 * Math.PI;
    v.panL = Math.cos(angle);
    v.panR = Math.sin(angle);
  }

  function noteOff(note) {
    const midi = Math.round(note);
    for (const v of voices) {
      if (v.active && v.note === midi && v.stage !== 3) {
        v.stage = 3;
      }
    }
  }

  function allNotesOff() {
    for (const v of voices) {
      if (v.active) v.stage = 3;
    }
  }

  function render(outL, outR, n) {
    const barMode = Math.round(p[P_E0]);
    const malletAmt = clamp(p[P_E0 + 1], 0, 100) / 100;
    const overtoneAmt = clamp(p[P_E0 + 2], 0, 100) / 100;
    const resonate = clamp(p[P_E0 + 3], 10, 100) / 100;
    const shimmer = clamp(p[P_E0 + 4], 0, 100) / 100;
    const warmth = clamp(p[P_E0 + 5], 16, 127) / 127;
    const detuneCents = clamp(p[P_E0 + 7], -30, 30);

    // Classic marimba/vibraphone/tube harmonic overtone ratios
    const ratio2 = barMode === 0 ? 4.0 : barMode === 1 ? 2.756 : 3.0;
    const ratio3 = barMode === 0 ? 9.2 : barMode === 1 ? 5.404 : 5.95;
    const detuneMul = Math.pow(2, detuneCents / 1200);

    const atkSec = envSeconds(p[P_ATK], 0.001, 0.25);
    const decSec = envSeconds(p[P_DEC], 0.06, 2.2) * (0.55 + resonate * 0.85);
    const susLvl = clamp(p[P_SUS], 0, 127) / 127;
    const relSec = envSeconds(p[P_REL], 0.04, 1.8) * (0.6 + resonate * 0.7);

    const atkStep = 1 / Math.max(1, atkSec * sr);
    const decCoeff = Math.exp(-3.6 * invSr / decSec);
    const relCoeff = Math.exp(-4.2 * invSr / relSec);
    const malletDecay = Math.exp(-invSr / 0.009);
    const overtoneDecay = Math.exp(-invSr / (0.045 + resonate * 0.22));
    const cutoffHz = 500 + warmth * warmth * 9500;
    const lpAlpha = 1 - Math.exp((-TWO_PI * cutoffHz) * invSr);
    const lfoInc = TWO_PI * (4.8 + shimmer * 2.2) * invSr;
    const pitchMul = pitchBendSemis === 0 ? 1 : Math.pow(2, pitchBendSemis / 12);

    for (let i = 0; i < n; i++) {
      let sumL = 0;
      let sumR = 0;

      for (let vi = 0; vi < MAX_VOICES; vi++) {
        const v = voices[vi];
        if (!v.active) continue;

        if (v.stage === 1) {
          v.env += atkStep;
          if (v.env >= 1) {
            v.env = 1;
            v.stage = 2;
          }
        } else if (v.stage === 2) {
          v.env = susLvl + (v.env - susLvl) * decCoeff;
          if (susLvl < 0.002 && v.env < 0.00025) {
            v.active = false;
            continue;
          }
        } else if (v.stage === 3) {
          v.env *= relCoeff;
          if (v.env < 0.0002) {
            v.active = false;
            continue;
          }
        }

        const vFreq = pitchBendSemis === 0 ? v.freq : clamp(v.freq * pitchMul, 1, sr * 0.45);
        v.ph1 += TWO_PI * vFreq * invSr;
        if (v.ph1 >= TWO_PI) v.ph1 -= TWO_PI;
        v.ph2 += TWO_PI * vFreq * ratio2 * detuneMul * invSr;
        if (v.ph2 >= TWO_PI) v.ph2 -= TWO_PI;
        v.ph3 += TWO_PI * vFreq * ratio3 * invSr;
        if (v.ph3 >= TWO_PI) v.ph3 -= TWO_PI;
        v.phLfo += lfoInc;
        if (v.phLfo >= TWO_PI) v.phLfo -= TWO_PI;

        const fundamental = Math.sin(v.ph1);
        const bar2 = Math.sin(v.ph2) * overtoneAmt * 0.42 * v.overtoneEnv;
        const bar3 = Math.sin(v.ph3) * malletAmt * 0.22 * v.malletEnv;
        const click = Math.sin(v.ph1 * 6.5) * malletAmt * 0.35 * v.malletEnv;

        v.malletEnv *= malletDecay;
        v.overtoneEnv *= overtoneDecay;

        const trem = 1 - shimmer * 0.16 * (0.5 - 0.5 * Math.sin(v.phLfo));
        const raw = (fundamental + bar2 + bar3 + click) * trem;
        v.lpState += lpAlpha * (raw - v.lpState);

        const sig = v.lpState * v.env * v.vel * 0.65;
        sumL += sig * v.panL;
        sumR += sig * v.panR;
      }

      outL[i] += sumL;
      outR[i] += sumR;
    }
  }

  reset();
  return { reset, setParam, setPitchBend, noteOn, noteOff, allNotesOff, render };
}

export const engine = {
  id: 'crystal-marimba',
  name: 'CRYSTAL MARIMBA',
  params: PARAMS,
  presets: PRESETS,
  createPart,
};

export default engine;
