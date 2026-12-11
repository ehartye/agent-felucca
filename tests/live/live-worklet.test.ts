// SPDX-License-Identifier: MIT
// Runs the browser live host's AudioWorklet processor in Node against the real felucca.wasm.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { DRUM_NOTE_ALIASES } from '../../src/schema/shared.ts';
import { LFO_DEST_INDEX, LFO_WAVE_INDEX, WasmSynthHost } from '../../src/wasm/host.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

interface Msg {
  type: string;
  [k: string]: unknown;
}
interface Processor {
  port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: (m: Msg) => void };
  process(inputs: unknown[], outputs: Float32Array[][]): boolean;
}

let Proc: new () => Processor;
const g = globalThis as unknown as Record<string, unknown>;

beforeAll(async () => {
  g.AudioWorkletProcessor = class {
    port: Processor['port'];
    constructor() {
      this.port = { onmessage: null, postMessage: () => {} };
    }
  };
  g.registerProcessor = (_name: string, cls: new () => Processor) => {
    Proc = cls;
  };
  g.currentFrame = 0;
  await import('../../runtime/browser/felucca-live-worklet.js');
});

async function boot() {
  const proc = new Proc();
  const msgs: Msg[] = [];
  proc.port.postMessage = (m: Msg) => msgs.push(m);
  const bytes = readFileSync(join(ROOT, 'runtime', 'wasm', 'felucca.wasm'));
  proc.port.onmessage!({ data: { type: 'init', bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } });
  for (let i = 0; i < 50 && !msgs.some((m) => m.type === 'ready' || m.type === 'error'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const send = (cmds: unknown[][]) => proc.port.onmessage!({ data: { type: 'cmds', cmds } });
  const block = (frame: number) => {
    g.currentFrame = frame;
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    proc.process([], [[L, R]]);
    return { L, R };
  };
  return { proc, msgs, send, block };
}

describe('felucca live AudioWorklet host', () => {
  it('starts from raw wasm bytes and reports engine metadata', async () => {
    const { msgs } = await boot();
    const ready = msgs.find((m) => m.type === 'ready');
    expect(msgs.find((m) => m.type === 'error')).toBeUndefined();
    expect(ready).toBeDefined();
    const meta = JSON.parse(new TextDecoder().decode(ready!.meta as Uint8Array));
    const ids = (Array.isArray(meta) ? meta : meta.engines).map((e: { id?: string; name: string }) => String(e.id ?? e.name).toLowerCase());
    expect(ids).toEqual(['analog', 'phase', 'lofi', 'trio', 'wheel', 'noise', 'fm6', 'phys', 'drum']);
  });

  it('renders sample-for-sample what the CLI host renders, with a note starting inside a block', async () => {
    const { msgs, send, block } = await boot();
    send([
      [-1, 'engine', 0, 6],
      [-1, 'preset', 0, 3],
      [1000, 'on', 0, 72, 110],
      [3000, 'off', 0, 72],
    ]);
    const live = new Float32Array(4096);
    for (let f = 0; f < 4096; f += 128) live.set(block(f).L, f);

    // The same commands through the Node host the CLI renders with.
    const host = await WasmSynthHost.create();
    host.setEngine(0, 6);
    host.loadPreset(0, 3);
    const L = new Float32Array(4096);
    const R = new Float32Array(4096);
    host.renderInto(L, R, 1000, 0);
    host.noteOn(0, 72, 110);
    host.renderInto(L, R, 2000, 1000);
    host.noteOff(0, 72);
    host.renderInto(L, R, 1096, 3000);

    let maxDiff = 0;
    for (let i = 0; i < 4096; i++) maxDiff = Math.max(maxDiff, Math.abs(live[i] - L[i]));
    expect(maxDiff).toBe(0);
    expect(live.subarray(0, 1000).every((v) => v === 0)).toBe(true);
    expect(Math.max(...live.subarray(1000, 3000).map(Math.abs))).toBeGreaterThan(0.01);
    const notes = msgs.filter((m) => m.type === 'notes').flatMap((m) => m.notes as number[][]);
    expect(notes).toEqual([[1000, 0, 72, 110]]);
  });

  it('drives all four parts, including DRUM, without errors', async () => {
    const { msgs, send, block } = await boot();
    send([
      [-1, 'engine', 0, 0], [-1, 'engine', 1, 4], [-1, 'engine', 2, 7], [-1, 'engine', 3, 8],
      [-1, 'fx', 18000, 12000, 20000, 12000],
      [-1, 'send', 1, 8000, 8000, 16000],
      [-1, 'lfo', 0, 0, 5000, 64 * 256, 2],
      [0, 'on', 0, 48, 100], [0, 'on', 1, 60, 100], [0, 'on', 2, 64, 100], [0, 'on', 3, 36, 120],
    ]);
    let peak = 0;
    for (let f = 0; f < 128 * 120; f += 128) {
      const { L, R } = block(f);
      for (let i = 0; i < 128; i++) {
        expect(Number.isFinite(L[i]) && Number.isFinite(R[i])).toBe(true);
        peak = Math.max(peak, Math.abs(L[i]));
      }
    }
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThanOrEqual(1);
    expect(msgs.filter((m) => m.type === 'notes').flatMap((m) => m.notes as unknown[]).length).toBe(4);
    expect(msgs.some((m) => m.type === 'error')).toBe(false);
  });

  it('keeps the browser constants in step with the CLI', async () => {
    const live = await import('../../runtime/browser/felucca-live.js');
    expect(live.LFO_WAVES).toEqual(LFO_WAVE_INDEX);
    const { none: _none, ...targets } = LFO_DEST_INDEX as Record<string, number>;
    expect(live.LFO_TARGETS).toEqual(targets);
    for (const [name, note] of Object.entries(live.DRUM)) expect(DRUM_NOTE_ALIASES[name]).toBe(note);
  });
});

describe('felucca live command scaling matches the CLI renderer', () => {
  it('sends the same mix, LFO, sends and fx integers the CLI sends for a felucca/pattern@1 file', async () => {
    const { renderDocument } = await import('../../src/render/render.ts');
    const { EngineRegistry } = await import('../../src/engine/registry.ts');
    const live = await import('../../runtime/browser/felucca-live.js');
    const registry = await EngineRegistry.create();
    const calls: Record<string, number[][]> = { mix: [], lfo: [], send: [], fx: [] };
    const host = registry.wasmHost as unknown as Record<string, (...a: number[]) => void>;
    for (const [method, key] of [['setPartMix', 'mix'], ['setPartLfo', 'lfo'], ['setPartFx', 'send'], ['setFxParams', 'fx']] as const) {
      const orig = host[method].bind(host);
      host[method] = (...args: number[]) => {
        calls[key].push(args);
        orig(...args);
      };
    }
    const tracks = [
      { engine: 'ANALOG', gainDb: -4.5, pan: -0.35, lfo: { wave: 'tri', rateHz: 5.3, depth: 37.5, target: 'cutoff' }, sends: { chorus: 33, delay: 17, reverb: 71 } },
      { engine: 'FM6', gainDb: 3, pan: 0.8, lfo: { wave: 'sh', rateHz: 0.07, depth: -127, target: 'pan' }, sends: { chorus: 100, delay: 1, reverb: 0.5 } },
      { engine: 'PHYS', gainDb: -30, pan: 0, lfo: { wave: 'sine', rateHz: 39.9, depth: 0.25, target: 'pitch' }, sends: { chorus: 0, delay: 90, reverb: 12 } },
    ];
    const fx = { delayTimeMs: 433, delayFeedback: 87, reverbSize: 64, reverbDamp: 29 };
    renderDocument(
      {
        schema: 'felucca/pattern@1',
        name: 'parity',
        bpm: 120,
        fx,
        tracks: Object.fromEntries(tracks.map((t, i) => [`t${i}`, { ...t, steps: [{ note: 60 }] }])),
      },
      registry,
    );
    const expected = {
      mix: tracks.map((t, i) => live.mixCommand(0, i, t.gainDb, t.pan).slice(2)),
      lfo: tracks.map((t, i) => [...live.lfoCommand(0, i, t.lfo as import('../../runtime/browser/felucca-live.js').LfoSettings).slice(2), 1]),
      send: tracks.map((t, i) => live.sendCommand(0, i, t.sends.chorus / 100, t.sends.delay / 100, t.sends.reverb / 100).slice(2)),
      fx: [live.fxCommand(0, { delayMs: fx.delayTimeMs, feedback: fx.delayFeedback / 100, size: fx.reverbSize / 100, damp: fx.reverbDamp / 100 }).slice(2)],
    };
    expect(calls.mix).toEqual(expected.mix);
    expect(calls.lfo.map((c) => c.map(Number))).toEqual(expected.lfo);
    expect(calls.send).toEqual(expected.send);
    expect(calls.fx).toEqual(expected.fx);
  });

  it('lists engine parameters with their real indexes and labels for param()', async () => {
    const live = await import('../../runtime/browser/felucca-live.js');
    const ex = (await WebAssembly.instantiate(readFileSync(join(ROOT, 'runtime', 'wasm', 'felucca.wasm')), {})).instance.exports as Record<string, (...a: number[]) => number> & { memory: WebAssembly.Memory };
    ex.fl_init(48000);
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ex.fl_engine_meta_json() >>> 0, ex.fl_engine_meta_len() >>> 0)));
    const engines = live.parseEngineMeta(meta);
    expect(engines.map((e: { index: number }) => e.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const analog = engines[0];
    const cut = analog.params.find((p: { label: string }) => p.label === 'CUT');
    expect(cut).toMatchObject({ index: 11, min: 0, max: 127 });
    expect(analog.params[0]).toMatchObject({ index: live.P.E0, label: 'WAVE', names: ['SAW', 'SQR', 'TRI', 'SIN', 'PWM', 'SYNC', 'SUB'] });
    expect(engines[6].presets).toContain('GLASS BELL');
    expect(engines[8].presets).toContain('CLUB 909');
  });
});
