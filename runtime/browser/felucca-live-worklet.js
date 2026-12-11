// SPDX-License-Identifier: MIT
// AudioWorklet processor that runs felucca.wasm live: four parts, sample-accurate commands, notes reported
// back on the audio clock. Loaded by felucca-live.js; see that file for the public API.
//
// Messages in:  { type: 'init', bytes }         the felucca.wasm bytes (a compiled Module does not reach a
//                                               worklet in every browser, raw bytes always do)
//               { type: 'flush', parts? }       drop queued commands (all, or those for the listed parts)
//               { type: 'cmds', cmds }          [[frame, op, ...args]]; frame is an absolute audio frame
//                                               (the AudioContext's currentTime * 48000), or -1 for "now"
// Messages out: { type: 'ready', meta }         engine metadata JSON as UTF-8 bytes (TextDecoder does not
//                                               exist in AudioWorkletGlobalScope, so the main thread decodes)
//               { type: 'notes', notes }        [[frame, part, note, vel]] for every note that started
//               { type: 'stats', ... }          about once a second: render time, peak, frame
//               { type: 'error', message }

const OPS = {
  on: (ex, a, b, c) => ex.fl_note_on(a, b, c),
  off: (ex, a, b) => ex.fl_note_off(a, b),
  engine: (ex, a, b) => ex.fl_set_engine(a, b),
  preset: (ex, a, b) => ex.fl_load_preset(a, b),
  param: (ex, a, b, c) => ex.fl_set_param(a, b, c),
  mix: (ex, a, b, c) => ex.fl_set_part_mix(a, b, c),
  lfo: (ex, a, b, c, d, e) => ex.fl_set_part_lfo(a, b, c, d, e, 1),
  send: (ex, a, b, c, d) => ex.fl_set_part_fx(a, b, c, d),
  fx: (ex, a, b, c, d) => ex.fl_set_fx_params(a, b, c, d),
  alloff: (ex, a) => ex.fl_all_notes_off(a),
};

class FeluccaLiveProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ex = null;
    this.queue = [];
    this.notesOut = [];
    this.renderMs = 0;
    this.blocks = 0;
    this.peak = 0;
    this.port.onmessage = (e) => {
      this.onMessage(e.data).catch((err) => this.fail(err));
    };
    this.port.onmessageerror = () => this.fail(new Error('could not receive a message on the audio thread'));
  }

  fail(err) {
    this.port.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }

  async onMessage(msg) {
    if (msg.type === 'init') {
      const res = await WebAssembly.instantiate(msg.bytes, {});
      const ex = res.instance.exports;
      ex.fl_init(48000);
      if (ex.fl_sample_rate() !== 48000) throw new Error(`felucca.wasm runs at ${ex.fl_sample_rate()} Hz, not 48000`);
      const meta = new Uint8Array(ex.memory.buffer, ex.fl_engine_meta_json() >>> 0, ex.fl_engine_meta_len() >>> 0).slice();
      this.ex = ex;
      this.port.postMessage({ type: 'ready', meta, frame: currentFrame }, [meta.buffer]);
    } else if (msg.type === 'flush') {
      // Drop every queued command (a track switch), optionally only those for some parts.
      const parts = msg.parts;
      this.queue = parts ? this.queue.filter((c) => !(c[1] !== 'fx' && parts.includes(c[2]))) : [];
    } else if (msg.type === 'cmds') {
      for (const c of msg.cmds) this.queue.push(c);
      this.queue.sort((a, b) => a[0] - b[0]);
    }
  }

  apply(cmd, frame) {
    const op = cmd[1];
    if (op === 'panic') {
      for (let p = 0; p < 4; p++) for (let n = 0; n < 128; n++) this.ex.fl_note_off(p, n);
      return;
    }
    const fn = OPS[op];
    if (!fn) return;
    fn(this.ex, cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]);
    if (op === 'on') this.notesOut.push([frame, cmd[2], cmd[3], cmd[4]]);
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    const base = currentFrame;
    if (!this.ex) return true;
    const t0 = Date.now();
    let cursor = 0;
    while (cursor < n) {
      while (this.queue.length && this.queue[0][0] <= base + cursor) this.apply(this.queue.shift(), base + cursor);
      // Render up to the next command inside this block, so every command lands on its exact frame.
      const next = this.queue.length ? Math.min(n, Math.max(cursor + 1, this.queue[0][0] - base)) : n;
      const chunk = next - cursor;
      this.ex.fl_render(chunk);
      const buf = this.ex.memory.buffer;
      L.set(new Float32Array(buf, this.ex.fl_out_l() >>> 0, chunk), cursor);
      if (R !== L) R.set(new Float32Array(buf, this.ex.fl_out_r() >>> 0, chunk), cursor);
      cursor = next;
    }
    for (let i = 0; i < n; i++) {
      const v = L[i] < 0 ? -L[i] : L[i];
      if (v > this.peak) this.peak = v;
    }
    this.renderMs += Date.now() - t0;
    this.blocks++;
    if (this.notesOut.length) {
      this.port.postMessage({ type: 'notes', notes: this.notesOut });
      this.notesOut = [];
    }
    if (this.blocks % 375 === 0) {
      this.port.postMessage({ type: 'stats', blocks: this.blocks, renderMs: this.renderMs, peak: this.peak, frame: base + n });
      this.renderMs = 0;
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('felucca-live', FeluccaLiveProcessor);
