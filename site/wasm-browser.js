// SPDX-License-Identifier: MIT
// Lightweight browser wrapper around standalone runtime/wasm/felucca.wasm (0 imports, 48 kHz)

/**
 * @typedef {object} BrowserWasmExports
 * @property {WebAssembly.Memory} memory
 * @property {(sampleRate: number) => number} fl_init
 * @property {() => void} fl_reset
 * @property {() => number} fl_sample_rate
 * @property {() => number} fl_engine_meta_json
 * @property {() => number} fl_engine_meta_len
 * @property {(part: number) => number} fl_part_param_meta_json
 * @property {() => number} fl_part_param_meta_len
 * @property {(part: number, engineIdx: number) => void} fl_set_engine
 * @property {(part: number, presetIdx: number) => void} fl_load_preset
 * @property {(part: number, paramIdx: number, value: number) => void} fl_set_param
 * @property {(part: number, gainQ15: number, panQ15: number) => void} fl_set_part_mix
 * @property {(part: number, wave: number, rateMilliHz: number, depthQ8: number, dest: number, resetPhase: number) => void} fl_set_part_lfo
 * @property {(part: number, chorusQ15: number, delayQ15: number, reverbQ15: number) => void} fl_set_part_fx
 * @property {(delaySamples: number, delayFbQ15: number, reverbSizeQ15: number, reverbDampQ15: number) => void} fl_set_fx_params
 * @property {(part: number, note: number, vel: number) => void} fl_note_on
 * @property {(part: number, note: number) => void} fl_note_off
 * @property {(nFrames: number) => number} fl_render
 * @property {() => number} fl_out_l
 * @property {() => number} fl_out_r
 *
 * @typedef {object} BrowserLfoState
 * @property {number} wave
 * @property {number} rateHz
 * @property {number} depth
 * @property {number} dest
 *
 * @typedef {object} BrowserSendsState
 * @property {number} [chorus]
 * @property {number} [delay]
 * @property {number} [reverb]
 *
 * @typedef {object} BrowserFxParamsState
 * @property {number} [delayTimeMs]
 * @property {number} [delayFeedback]
 * @property {number} [reverbSize]
 * @property {number} [reverbDamp]
 *
 * @typedef {object} BrowserParamDesc
 * @property {number} index
 * @property {string} label
 * @property {string} fmt
 * @property {number} min
 * @property {number} max
 * @property {number} def
 * @property {string[] | undefined} [names]
 * @property {string | undefined} [unit]
 *
 * @typedef {object} BrowserPresetDesc
 * @property {number} index
 * @property {string} name
 * @property {number[]} params
 * @property {number[]} env
 * @property {number} fenv
 * @property {boolean} mono
 *
 * @typedef {object} BrowserEngineMeta
 * @property {number} index
 * @property {string} id
 * @property {string} name
 * @property {number} poly
 * @property {BrowserParamDesc[]} params
 * @property {BrowserPresetDesc[]} presets
 *
 * @typedef {object} BrowserLabState
 * @property {number} engineIndex
 * @property {string} [engineId]
 * @property {string} [engineName]
 * @property {number} presetIndex
 * @property {string | null} [presetName]
 * @property {number[]} params
 * @property {{ attack: number, decay: number, sustain: number, release: number }} amp
 * @property {number} [filterTypeIndex]
 * @property {number} fenv
 * @property {boolean} mono
 * @property {number} [gainDb]
 * @property {BrowserLfoState} [lfo]
 * @property {BrowserSendsState} [sends]
 * @property {BrowserFxParamsState} [fx]
 *
 * @typedef {object} LabOptionLike
 * @property {string | null} textContent
 *
 * @typedef {object} LabSelectLike
 * @property {ArrayLike<LabOptionLike>} options
 *
 * @typedef {object} LabDomElementLike
 * @property {string} [id]
 * @property {string} [className]
 * @property {string} [htmlFor]
 * @property {string} [type]
 * @property {string} [min]
 * @property {string} [max]
 * @property {string} [step]
 * @property {string} [value]
 * @property {string | null} [textContent]
 * @property {string} innerHTML
 * @property {{ readonly length: number }} children
 * @property {(...nodes: any[]) => void} append
 * @property {(type: string, listener: () => void) => void} addEventListener
 *
 * @typedef {object} LabParamDomRefs
 * @property {{ createElement: (tagName: string) => any }} doc
 * @property {LabDomElementLike} paramGrid
 * @property {LabSelectLike | null} [lfoTargetSelect]
 */

export const SAMPLE_RATE = 48000;
export const P_INDEX = Object.freeze({
  ATK: 0,
  DEC: 1,
  SUS: 2,
  REL: 3,
  FTYPE: 4,
  FENV: 5,
  MONO: 6,
  E0: 7,
});

const MAX_CHUNK = 1024;
const UTF8_DECODER = new TextDecoder('utf-8');

/**
 * Load and instantiate standalone felucca.wasm in the browser.
 * @param {string} [wasmUrl]
 */
export async function loadBrowserWasmHost(wasmUrl = './wasm/felucca.wasm') {
  /** @type {WebAssembly.Instance} */
  let instance;
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${wasmUrl} (HTTP ${response.status})`);
  }

  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      const result = await WebAssembly.instantiateStreaming(response.clone(), {});
      instance = result.instance;
    } catch {
      const bytes = await response.arrayBuffer();
      const result = await WebAssembly.instantiate(bytes, {});
      instance = result.instance;
    }
  } else {
    const bytes = await response.arrayBuffer();
    const result = await WebAssembly.instantiate(bytes, {});
    instance = result.instance;
  }

  const ex = /** @type {BrowserWasmExports} */ (/** @type {unknown} */ (instance.exports));
  const initRate = ex.fl_init(SAMPLE_RATE);
  const sampleRate = ex.fl_sample_rate();
  if (initRate !== SAMPLE_RATE || sampleRate !== SAMPLE_RATE) {
    throw new Error(`Unexpected WASM sample rate: ${sampleRate}`);
  }

  /**
   * @param {number} ptr
   * @param {number} len
   */
  function readUtf8(ptr, len) {
    const uPtr = ptr >>> 0;
    const uLen = len >>> 0;
    if (!uPtr || uLen <= 0) return '';
    return UTF8_DECODER.decode(new Uint8Array(ex.memory.buffer, uPtr, uLen));
  }

  const rawMeta = JSON.parse(readUtf8(ex.fl_engine_meta_json(), ex.fl_engine_meta_len()));
  /** @type {Array<Record<string, any>>} */
  const rawEngines = Array.isArray(rawMeta) ? rawMeta : rawMeta.engines ?? [];
  const engines = rawEngines.map((eng, engIdx) => ({
    index: Number(eng.index ?? engIdx),
    id: String(eng.id ?? eng.name).toLowerCase(),
    name: String(eng.name),
    poly: Number(eng.poly ?? 8),
    params: /** @type {Array<Record<string, any>>} */ (eng.params ?? []).map((p, idx) => ({
      index: Number(p.index ?? P_INDEX.E0 + idx),
      label: String(p.label ?? `E${idx}`),
      fmt: String(p.fmt ?? 'int'),
      min: Number(p.min ?? 0),
      max: Number(p.max ?? 127),
      def: Number(p.def ?? 0),
      names: Array.isArray(p.names) ? p.names.map(String) : undefined,
      unit: p.unit ? String(p.unit) : undefined,
    })),
    presets: /** @type {Array<Record<string, any>>} */ (eng.presets ?? []).map((pr, idx) => ({
      index: Number(pr.index ?? idx),
      name: String(pr.name),
      params: Array.isArray(pr.params) ? pr.params.map(Number) : [0, 0, 0, 0, 0, 0, 0, 0],
      env: Array.isArray(pr.env) ? pr.env.map(Number) : [2, 48, 64, 32],
      fenv: Number(pr.fenv ?? 0),
      mono: Boolean(pr.mono),
    })),
  }));

  /**
   * @param {BrowserLabState} state
   */
  function configurePart0(state) {
    ex.fl_reset();
    ex.fl_set_engine(0, state.engineIndex);
    if (typeof state.presetIndex === 'number' && state.presetIndex >= 0) {
      ex.fl_load_preset(0, state.presetIndex);
    }
    ex.fl_set_param(0, P_INDEX.ATK, state.amp.attack);
    ex.fl_set_param(0, P_INDEX.DEC, state.amp.decay);
    ex.fl_set_param(0, P_INDEX.SUS, state.amp.sustain);
    ex.fl_set_param(0, P_INDEX.REL, state.amp.release);
    ex.fl_set_param(0, P_INDEX.FTYPE, state.filterTypeIndex ?? 0);
    ex.fl_set_param(0, P_INDEX.FENV, state.fenv);
    ex.fl_set_param(0, P_INDEX.MONO, state.mono ? 1 : 0);
    for (let i = 0; i < 8; i++) {
      ex.fl_set_param(0, P_INDEX.E0 + i, state.params[i]);
    }
    const gainQ15 = Math.max(0, Math.min(131072, Math.round(32767 * Math.pow(10, (state.gainDb ?? 2) / 20))));
    ex.fl_set_part_mix(0, gainQ15, 0);

    if (state.lfo && state.lfo.dest > 0 && state.lfo.depth !== 0) {
      const wave = Math.max(0, Math.min(4, Math.round(state.lfo.wave)));
      const rateMilliHz = Math.max(50, Math.min(40000, Math.round((state.lfo.rateHz || 4) * 1000)));
      const depthQ8 = Math.max(-32512, Math.min(32512, Math.round(state.lfo.depth * 256)));
      const dest = Math.max(0, Math.min(12, Math.round(state.lfo.dest)));
      if (depthQ8 !== 0) {
        ex.fl_set_part_lfo(0, wave, rateMilliHz, depthQ8, dest, 1);
      }
    }

    if (state.fx) {
      const delaySamples = Math.max(
        480,
        Math.min(96000, Math.round(((state.fx.delayTimeMs ?? 375) / 1000) * SAMPLE_RATE)),
      );
      const delayFbQ15 = Math.max(
        0,
        Math.min(29491, Math.round(((state.fx.delayFeedback ?? 45) / 100) * 32768)),
      );
      const reverbSizeQ15 = Math.max(
        0,
        Math.min(32767, Math.round(((state.fx.reverbSize ?? 60) / 100) * 32767)),
      );
      const reverbDampQ15 = Math.max(
        0,
        Math.min(32767, Math.round(((state.fx.reverbDamp ?? 40) / 100) * 32767)),
      );
      ex.fl_set_fx_params(delaySamples, delayFbQ15, reverbSizeQ15, reverbDampQ15);
    }

    if (state.sends) {
      const chorusQ15 = Math.max(0, Math.min(32767, Math.round(((state.sends.chorus ?? 0) / 100) * 32767)));
      const delayQ15 = Math.max(0, Math.min(32767, Math.round(((state.sends.delay ?? 0) / 100) * 32767)));
      const reverbQ15 = Math.max(0, Math.min(32767, Math.round(((state.sends.reverb ?? 0) / 100) * 32767)));
      if (chorusQ15 > 0 || delayQ15 > 0 || reverbQ15 > 0) {
        ex.fl_set_part_fx(0, chorusQ15, delayQ15, reverbQ15);
      }
    }
  }

  /**
   * @param {BrowserLabState} state
   */
  function getDynamicParams(state) {
    configurePart0(state);
    const ptr = ex.fl_part_param_meta_json(0);
    const len = ex.fl_part_param_meta_len();
    const parsed = JSON.parse(readUtf8(ptr, len));
    /** @type {Array<Record<string, any>>} */
    const list = Array.isArray(parsed) ? parsed : parsed.params ?? [];
    return list.map((p, idx) => ({
      index: Number(p.index ?? P_INDEX.E0 + idx),
      label: String(p.label ?? `E${idx}`),
      fmt: String(p.fmt ?? 'int'),
      min: Number(p.min ?? 0),
      max: Number(p.max ?? 127),
      def: Number(p.def ?? 0),
      names: Array.isArray(p.names) ? p.names.map(String) : undefined,
      unit: p.unit ? String(p.unit) : undefined,
    }));
  }

  /**
   * Render a list of note events offline through felucca.wasm into stereo Float32Arrays.
   * @param {BrowserLabState} state
   * @param {Array<{ frame: number, type: 'on'|'off', note: number, vel?: number }>} events
   * @param {number} totalFrames
   */
  function renderEvents(state, events, totalFrames) {
    configurePart0(state);
    const sorted = [...events].sort((a, b) => a.frame - b.frame || (a.type === 'off' ? -1 : 1));
    const frames = Math.max(256, Math.min(SAMPLE_RATE * 12, Math.round(totalFrames)));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);

    let cursor = 0;
    let evIdx = 0;

    while (cursor < frames) {
      while (evIdx < sorted.length && sorted[evIdx].frame <= cursor) {
        const ev = sorted[evIdx++];
        if (ev.type === 'on') {
          ex.fl_note_on(0, ev.note, ev.vel ?? 108);
        } else {
          ex.fl_note_off(0, ev.note);
        }
      }

      const nextFrame = evIdx < sorted.length ? Math.min(frames, sorted[evIdx].frame) : frames;
      let remain = Math.max(1, nextFrame - cursor);

      while (remain > 0 && cursor < frames) {
        const chunk = Math.min(MAX_CHUNK, remain, frames - cursor);
        const rendered = ex.fl_render(chunk);
        const outL = new Float32Array(ex.memory.buffer, ex.fl_out_l() >>> 0, rendered);
        const outR = new Float32Array(ex.memory.buffer, ex.fl_out_r() >>> 0, rendered);
        left.set(outL, cursor);
        right.set(outR, cursor);
        cursor += rendered;
        remain -= rendered;
      }
    }

    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < frames; i++) {
      const aL = Math.abs(left[i]);
      const aR = Math.abs(right[i]);
      if (aL > peak) peak = aL;
      if (aR > peak) peak = aR;
      sumSq += left[i] * left[i] + right[i] * right[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, frames * 2));
    const peakDb = peak > 1e-12 ? 20 * Math.log10(peak) : -120;
    const rmsDb = rms > 1e-12 ? 20 * Math.log10(rms) : -120;

    return { left, right, sampleRate: SAMPLE_RATE, frames, peakDb, rmsDb };
  }

  return {
    sampleRate,
    engines,
    getDynamicParams,
    renderEvents,
  };
}

export const FILTER_TYPES = Object.freeze(['lp', 'bp', 'hp']);
export const LFO_WAVES = Object.freeze([
  { id: 'sine', label: 'SIN' },
  { id: 'tri', label: 'TRI' },
  { id: 'saw', label: 'SAW' },
  { id: 'sqr', label: 'SQR' },
  { id: 'sh', label: 'S&H' },
]);
/** @type {Readonly<Record<string, number>>} */
export const LFO_SYNC_DIVISORS = Object.freeze({
  '1/1': 240,
  '1/2': 120,
  '1/4': 60,
  '1/8': 30,
  '1/16': 15,
  '1/4t': 40,
  '1/8t': 20,
  '1/16t': 10,
});
/** @type {Readonly<Record<string, number>>} */
export const DELAY_SYNC_BEATS = Object.freeze({
  '1/4': 1,
  '3/16': 0.75,
  '1/8': 0.5,
  '1/16': 0.25,
});

/**
 * Create a fresh Patch Lab state initialized from an engine and factory preset index.
 * @param {{ engines: BrowserEngineMeta[] }} wasmHost
 * @param {number} engineIndex
 * @param {number} [presetIndex]
 */
export function createLabState(wasmHost, engineIndex, presetIndex = 0) {
  const eng = wasmHost.engines[engineIndex];
  const preset = eng.presets[presetIndex] ?? eng.presets[0];
  return {
    engineIndex: eng.index,
    engineId: eng.id,
    engineName: eng.name,
    presetIndex: preset ? preset.index : -1,
    presetName: preset ? preset.name : null,
    params: preset ? [...preset.params] : eng.params.map((p) => p.def),
    amp: {
      attack: preset ? preset.env[0] : 2,
      decay: preset ? preset.env[1] : 48,
      sustain: preset ? preset.env[2] : 64,
      release: preset ? preset.env[3] : 32,
    },
    filterTypeIndex: 0,
    fenv: preset ? preset.fenv : 0,
    mono: preset ? Boolean(preset.mono) : false,
    gainDb: 2,
    lfo: {
      wave: 0,
      rateHz: 4.5,
      depth: 0,
      dest: 0,
    },
    sends: {
      chorus: 0,
      delay: 0,
      reverb: 0,
    },
    fx: /** @type {BrowserFxParamsState | undefined} */ (undefined),
  };
}

/**
 * Format a raw parameter value using its dynamic C descriptor.
 * @param {BrowserParamDesc} desc
 * @param {number} rawVal
 */
export function formatLabParamValue(desc, rawVal) {
  if (desc.fmt === 'enum' && Array.isArray(desc.names)) {
    const idx = Math.round(rawVal) - desc.min;
    if (idx >= 0 && idx < desc.names.length) return desc.names[idx];
  }
  if (desc.unit) return `${rawVal} ${desc.unit}`;
  if (desc.fmt === 'semi') return rawVal > 0 ? `+${rawVal} st` : `${rawVal} st`;
  return String(rawVal);
}

/**
 * Serialize current Patch Lab state and dynamic parameter descriptors into a valid felucca/patch@1 object.
 * @param {BrowserLabState} labState
 * @param {BrowserParamDesc[]} dynamicParams
 */
export function buildLabPatchDocument(labState, dynamicParams) {
  /** @type {Record<string, number | string>} */
  const paramsObj = {};
  for (let i = 0; i < dynamicParams.length && i < 8; i++) {
    const desc = dynamicParams[i];
    const val = labState.params[i];
    if (desc.fmt === 'enum' && Array.isArray(desc.names)) {
      const idx = Math.round(val) - desc.min;
      paramsObj[desc.label] = idx >= 0 && idx < desc.names.length ? desc.names[idx] : val;
    } else {
      paramsObj[desc.label] = val;
    }
  }

  const engineName = labState.engineName ?? 'ANALOG';
  /** @type {Record<string, any>} */
  const doc = {
    schema: 'felucca/patch@1',
    name: `${engineName} — ${labState.presetName || 'Custom Lab'}`,
    engine: engineName,
  };
  if (labState.presetName) {
    doc.preset = labState.presetName;
  }
  doc.params = paramsObj;
  doc.amp = { ...labState.amp };
  doc.filterType = FILTER_TYPES[labState.filterTypeIndex ?? 0] ?? 'lp';
  doc.fenv = labState.fenv;
  doc.mono = labState.mono;
  doc.gainDb = labState.gainDb ?? 2;
  if (labState.lfo && labState.lfo.dest > 0 && labState.lfo.depth !== 0) {
    let target = 'cutoff';
    if (labState.lfo.dest === 1) target = 'pitch';
    else if (labState.lfo.dest === 2) target = 'cutoff';
    else if (labState.lfo.dest === 3) target = 'amp';
    else if (labState.lfo.dest === 4) target = 'pan';
    else if (labState.lfo.dest >= 5) {
      const slot = labState.lfo.dest - 5;
      target = dynamicParams[slot]?.label ?? `e${slot}`;
    }
    doc.lfo = {
      wave: LFO_WAVES[labState.lfo.wave]?.id ?? 'sine',
      rateHz: Number(labState.lfo.rateHz.toFixed(2)),
      depth: Number(labState.lfo.depth.toFixed(2)),
      target,
    };
  }
  if (
    labState.sends &&
    ((labState.sends.chorus ?? 0) > 0 ||
      (labState.sends.delay ?? 0) > 0 ||
      (labState.sends.reverb ?? 0) > 0)
  ) {
    /** @type {Record<string, number>} */
    const sendsObj = {};
    if ((labState.sends.chorus ?? 0) > 0) sendsObj.chorus = labState.sends.chorus ?? 0;
    if ((labState.sends.delay ?? 0) > 0) sendsObj.delay = labState.sends.delay ?? 0;
    if ((labState.sends.reverb ?? 0) > 0) sendsObj.reverb = labState.sends.reverb ?? 0;
    doc.sends = sendsObj;
  }
  if (labState.fx) {
    doc.fx = { ...labState.fx };
  }
  doc.preview = {
    notes:
      labState.engineId === 'drum'
        ? ['kick', 'chh', 'snare', 'ohh', 'chh', 'kick', 'clap', 'chh']
        : ['C4', 'E4', 'G4', 'B4'],
    bpm: 120,
  };
  return doc;
}

/**
 * Apply a felucca/patch@1 recipe onto an initialized BrowserLabState using 3-pass dynamic
 * parameter resolution (slot 0 -> refresh -> slot 1 -> refresh -> slots 2..7), matching
 * EngineRegistry.resolveDynamicParams() for multi-slot mode dependencies like LOFI WAVE=WRAM -> WAV#.
 * @param {{ getDynamicParams: (state: BrowserLabState) => BrowserParamDesc[] }} wasmHost
 * @param {BrowserLabState} labState
 * @param {Record<string, any>} recipe
 */
export function applyRecipeToLabState(wasmHost, labState, recipe) {
  if (recipe.amp && typeof recipe.amp === 'object') {
    if (typeof recipe.amp.attack === 'number') labState.amp.attack = recipe.amp.attack;
    if (typeof recipe.amp.decay === 'number') labState.amp.decay = recipe.amp.decay;
    if (typeof recipe.amp.sustain === 'number') labState.amp.sustain = recipe.amp.sustain;
    if (typeof recipe.amp.release === 'number') labState.amp.release = recipe.amp.release;
  }
  if (typeof recipe.fenv === 'number') labState.fenv = recipe.fenv;
  if (typeof recipe.mono === 'boolean') labState.mono = recipe.mono;
  if (typeof recipe.gainDb === 'number') {
    labState.gainDb = Math.max(-18, Math.min(12, Math.round(recipe.gainDb)));
  }
  if (typeof recipe.filterType === 'string') {
    const fIdx = FILTER_TYPES.indexOf(recipe.filterType.toLowerCase());
    if (fIdx >= 0) labState.filterTypeIndex = fIdx;
  }

  if (recipe.params && typeof recipe.params === 'object') {
    // Pass 0 applies E0; Pass 1 refreshes & applies E1; Pass 2 refreshes & applies E2..E7
    for (let pass = 0; pass < 3; pass++) {
      const dyn = wasmHost.getDynamicParams(labState);
      for (const [k, raw] of Object.entries(recipe.params)) {
        const slot = dyn.findIndex(
          (d, i) => d.label.toLowerCase() === k.toLowerCase() || `e${i}` === k.toLowerCase(),
        );
        if (slot < 0) continue;
        if (pass === 0 && slot !== 0) continue;
        if (pass === 1 && slot !== 1) continue;
        if (pass === 2 && slot < 2) continue;
        const desc = dyn[slot];
        if (typeof raw === 'string' && Array.isArray(desc.names)) {
          const enumIdx = desc.names.findIndex((n) => n.toLowerCase() === raw.toLowerCase());
          if (enumIdx >= 0) labState.params[slot] = desc.min + enumIdx;
        } else if (typeof raw === 'number' && Number.isFinite(raw)) {
          labState.params[slot] = Math.round(raw);
        }
      }
    }
  }

  const recipeBpm = typeof recipe.preview?.bpm === 'number' ? recipe.preview.bpm : 120;
  if (!labState.lfo) {
    labState.lfo = { wave: 0, rateHz: 4.5, depth: 0, dest: 0 };
  }
  if (!labState.sends) {
    labState.sends = { chorus: 0, delay: 0, reverb: 0 };
  }

  if (recipe.lfo && typeof recipe.lfo === 'object') {
    const waveIdx = LFO_WAVES.findIndex((w) => w.id === String(recipe.lfo.wave ?? 'sine').toLowerCase());
    labState.lfo.wave = waveIdx >= 0 ? waveIdx : 0;
    const syncKey = typeof recipe.lfo.sync === 'string' ? recipe.lfo.sync : '';
    if (typeof recipe.lfo.rateHz === 'number' && Number.isFinite(recipe.lfo.rateHz)) {
      labState.lfo.rateHz = Math.max(0.05, Math.min(40, recipe.lfo.rateHz));
    } else if (syncKey && LFO_SYNC_DIVISORS[syncKey]) {
      labState.lfo.rateHz = Math.max(0.05, Math.min(40, recipeBpm / LFO_SYNC_DIVISORS[syncKey]));
    }
    labState.lfo.depth =
      typeof recipe.lfo.depth === 'number' && Number.isFinite(recipe.lfo.depth)
        ? Math.max(-127, Math.min(127, recipe.lfo.depth))
        : 0;
    const rawTarget = String(recipe.lfo.target ?? '').trim().toLowerCase();
    const dyn = wasmHost.getDynamicParams(labState);
    if (rawTarget === 'pitch') labState.lfo.dest = 1;
    else if (rawTarget === 'cutoff') labState.lfo.dest = 2;
    else if (rawTarget === 'amp') labState.lfo.dest = 3;
    else if (rawTarget === 'pan') labState.lfo.dest = 4;
    else {
      const slotMatch = /^e([0-7])$/.exec(rawTarget);
      if (slotMatch) {
        labState.lfo.dest = 5 + Number(slotMatch[1]);
      } else {
        const slotIdx = dyn.findIndex((d) => d.label.toLowerCase() === rawTarget);
        labState.lfo.dest = slotIdx >= 0 ? 5 + slotIdx : 0;
      }
    }
  }

  if (recipe.sends && typeof recipe.sends === 'object') {
    labState.sends.chorus =
      typeof recipe.sends.chorus === 'number'
        ? Math.max(0, Math.min(100, Math.round(recipe.sends.chorus)))
        : 0;
    labState.sends.delay =
      typeof recipe.sends.delay === 'number'
        ? Math.max(0, Math.min(100, Math.round(recipe.sends.delay)))
        : 0;
    labState.sends.reverb =
      typeof recipe.sends.reverb === 'number'
        ? Math.max(0, Math.min(100, Math.round(recipe.sends.reverb)))
        : 0;
  }

  if (recipe.fx && typeof recipe.fx === 'object') {
    /** @type {BrowserFxParamsState} */
    const fxObj = {};
    const delaySyncKey = typeof recipe.fx.delaySync === 'string' ? recipe.fx.delaySync : '';
    if (typeof recipe.fx.delayTimeMs === 'number') {
      fxObj.delayTimeMs = Math.max(10, Math.min(2000, Math.round(recipe.fx.delayTimeMs)));
    } else if (delaySyncKey && DELAY_SYNC_BEATS[delaySyncKey]) {
      fxObj.delayTimeMs = Math.max(
        10,
        Math.min(2000, Math.round((60 / recipeBpm) * DELAY_SYNC_BEATS[delaySyncKey] * 1000)),
      );
    }
    if (typeof recipe.fx.delayFeedback === 'number') fxObj.delayFeedback = recipe.fx.delayFeedback;
    if (typeof recipe.fx.reverbSize === 'number') fxObj.reverbSize = recipe.fx.reverbSize;
    if (typeof recipe.fx.reverbDamp === 'number') fxObj.reverbDamp = recipe.fx.reverbDamp;
    labState.fx = Object.keys(fxObj).length > 0 ? fxObj : undefined;
  }
}

/**
 * @typedef {object} ParamGridBinding
 * @property {Array<{ labelEl: any, badgeEl: any, inputEl: any, minHintEl: any, maxHintEl: any }>} cells
 * @property {LabParamDomRefs} dom
 * @property {{ getDynamicParams: (state: BrowserLabState) => BrowserParamDesc[] }} host
 * @property {BrowserLabState} state
 * @property {((dynamicParams: BrowserParamDesc[]) => void) | undefined} onUpdate
 * @property {BrowserParamDesc[]} dynamicParams
 */

/** @type {WeakMap<object, ParamGridBinding>} */
const PARAM_GRID_BINDINGS = new WeakMap();

/**
 * Synchronize the 8 dynamic parameter sliders (#lab-param-0..7) and LFO target E0..E7 option
 * labels in place without destroying active <input type="range"> elements during drag or
 * keyboard ArrowLeft/ArrowRight navigation.
 *
 * @param {LabParamDomRefs} dom
 * @param {{ getDynamicParams: (state: BrowserLabState) => BrowserParamDesc[] }} wasmHost
 * @param {BrowserLabState} labState
 * @param {(dynamicParams: BrowserParamDesc[]) => void} [onUpdate]
 */
export function syncLabParamGrid(dom, wasmHost, labState, onUpdate) {
  const dynamicParams = wasmHost.getDynamicParams(labState);
  for (let i = 0; i < dynamicParams.length && i < 8; i++) {
    const d = dynamicParams[i];
    if (labState.params[i] < d.min) labState.params[i] = d.min;
    if (labState.params[i] > d.max) labState.params[i] = d.max;
  }

  const { doc, paramGrid } = dom;
  let binding = PARAM_GRID_BINDINGS.get(paramGrid);

  if (!binding || paramGrid.children.length !== dynamicParams.length || binding.cells.length !== dynamicParams.length) {
    paramGrid.innerHTML = '';
    /** @type {ParamGridBinding} */
    const nextBinding = {
      cells: [],
      dom,
      host: wasmHost,
      state: labState,
      onUpdate,
      dynamicParams,
    };

    dynamicParams.forEach((_desc, slot) => {
      const cell = doc.createElement('div');
      cell.className = 'param-cell';

      const top = doc.createElement('div');
      top.className = 'param-top';

      const labelEl = doc.createElement('label');
      labelEl.className = 'param-label';
      labelEl.htmlFor = `lab-param-${slot}`;

      const badgeEl = doc.createElement('span');
      badgeEl.className = 'param-val';

      top.append(labelEl, badgeEl);

      const inputEl = doc.createElement('input');
      inputEl.type = 'range';
      inputEl.id = `lab-param-${slot}`;
      inputEl.step = '1';

      inputEl.addEventListener('input', () => {
        const nextVal = Number(inputEl.value);
        nextBinding.state.params[slot] = nextVal;
        // Mode slots (E0 across ANALOG/LOFI/NOISE/PHYS, E1 across LOFI/NOISE) can rename/rescale other slots
        if (slot === 0 || slot === 1) {
          const refreshed = syncLabParamGrid(
            nextBinding.dom,
            nextBinding.host,
            nextBinding.state,
            nextBinding.onUpdate,
          );
          nextBinding.onUpdate?.(refreshed);
        } else {
          const curDesc = nextBinding.dynamicParams[slot];
          if (curDesc) {
            badgeEl.textContent = formatLabParamValue(curDesc, nextVal);
          }
          nextBinding.onUpdate?.(nextBinding.dynamicParams);
        }
      });

      const hints = doc.createElement('div');
      hints.className = 'param-range-hint';
      const minHintEl = doc.createElement('span');
      const maxHintEl = doc.createElement('span');
      hints.append(minHintEl, maxHintEl);

      cell.append(top, inputEl, hints);
      paramGrid.append(cell);
      nextBinding.cells.push({ labelEl, badgeEl, inputEl, minHintEl, maxHintEl });
    });

    binding = nextBinding;
    PARAM_GRID_BINDINGS.set(paramGrid, binding);
  } else {
    binding.dom = dom;
    binding.host = wasmHost;
    binding.state = labState;
    binding.onUpdate = onUpdate;
    binding.dynamicParams = dynamicParams;
  }

  for (let slot = 0; slot < dynamicParams.length; slot++) {
    const desc = dynamicParams[slot];
    const refs = binding.cells[slot];
    const val = labState.params[slot];
    const minStr = String(desc.min);
    const maxStr = String(desc.max);
    const valStr = String(val);

    refs.labelEl.textContent = `E${slot} · ${desc.label}`;
    if (refs.inputEl.min !== minStr) refs.inputEl.min = minStr;
    if (refs.inputEl.max !== maxStr) refs.inputEl.max = maxStr;
    if (refs.inputEl.value !== valStr) refs.inputEl.value = valStr;
    refs.badgeEl.textContent = formatLabParamValue(desc, val);
    refs.minHintEl.textContent = desc.fmt === 'enum' && desc.names?.[0] ? desc.names[0] : minStr;
    refs.maxHintEl.textContent =
      desc.fmt === 'enum' && desc.names?.length ? desc.names[desc.names.length - 1] : maxStr;
  }

  const targetSelect = dom.lfoTargetSelect;
  if (targetSelect && targetSelect.options) {
    for (let slot = 0; slot < dynamicParams.length; slot++) {
      const opt = targetSelect.options[5 + slot];
      if (opt) {
        opt.textContent = `E${slot} · ${dynamicParams[slot].label}`;
      }
    }
  }

  return dynamicParams;
}

/**
 * Encode stereo Float32Arrays as a canonical 44-byte 48 kHz 32-bit IEEE float RIFF/WAVE Blob.
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {number} [sampleRate]
 */
export function encodeFloat32WavBlob(left, right, sampleRate = SAMPLE_RATE) {
  const frames = left.length;
  const dataBytes = frames * 2 * 4;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE float
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2 * 4, true);
  view.setUint16(32, 8, true);
  view.setUint16(34, 32, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < frames; i++) {
    view.setFloat32(offset, left[i], true);
    view.setFloat32(offset + 4, right[i], true);
    offset += 8;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {string} str
 */
function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}
