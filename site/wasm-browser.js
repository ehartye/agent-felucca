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
 * @typedef {object} BrowserLabState
 * @property {number} engineIndex
 * @property {number} presetIndex
 * @property {number[]} params
 * @property {{ attack: number, decay: number, sustain: number, release: number }} amp
 * @property {number} [filterTypeIndex]
 * @property {number} fenv
 * @property {boolean} mono
 * @property {number} [gainDb]
 * @property {BrowserLfoState} [lfo]
 * @property {BrowserSendsState} [sends]
 * @property {BrowserFxParamsState} [fx]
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
