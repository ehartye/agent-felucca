// SPDX-License-Identifier: MIT
// Arrangements: a beeps/score@1 score performed on felucca's parts, rendered by the CLI and played live.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { EngineRegistry } from '../../src/engine/registry.ts';
import { loadJsEngine } from '../../src/engine-sdk/loader.ts';
import { compileArrangementSequence, liveScore } from '../../src/render/arrangement.ts';
import { renderDocument } from '../../src/render/render.ts';
import { parseArrangementDocument } from '../../src/schema/arrangement.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCORES = join(ROOT, 'examples', 'scores');
const fullScore = JSON.parse(readFileSync(join(SCORES, 'lightsail.score.json'), 'utf8'));
const example = JSON.parse(readFileSync(join(SCORES, 'lightsail.arrangement.json'), 'utf8'));

/** A window of the real score, re-based to beat 0, so renders stay short. "lift" (128-160) plays every part. */
function slice(from: number, to: number) {
  const events = fullScore.events
    .filter((e: { beat: number }) => e.beat >= from && e.beat < to)
    .map((e: { beat: number }) => ({ ...e, beat: e.beat - from }));
  // Mix moves in the window, re-based; the last earlier move becomes the window's starting state.
  const mix = Object.fromEntries(Object.entries(fullScore.mix as Record<string, { beat: number; endBeat: number }[]>).map(([t, pts]) => {
    const before = pts.filter((p) => p.beat < from).at(-1);
    const inside = pts.filter((p) => p.beat >= from && p.beat < to).map((p) => ({ ...p, beat: p.beat - from, endBeat: p.endBeat - from }));
    return [t, [...(before ? [{ ...before, beat: 0, endBeat: 0, ramp: false }] : []), ...inside]];
  }));
  return { ...fullScore, lengthBeats: to - from, events, mix };
}
const LIFT = slice(128, 160);
const arrangement = (over: Record<string, unknown> = {}) => ({ ...example, score: LIFT, ...over });

type Processor = { port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown) => void }; process: (i: unknown[], o: Float32Array[][]) => boolean };
let processorClass: (new () => Processor) | null = null;
/** The real worklet processor class, registered once for this file. */
async function workletProcessor(): Promise<new () => Processor> {
  if (processorClass) return processorClass;
  const g = globalThis as unknown as Record<string, unknown>;
  g.AudioWorkletProcessor = class { port = { onmessage: null, postMessage: () => {} }; };
  g.registerProcessor = (_: string, cls: new () => Processor) => { processorClass = cls; };
  await import('../../runtime/browser/felucca-live-worklet.js');
  return processorClass!;
}

let registry: EngineRegistry;
beforeAll(async () => {
  registry = await EngineRegistry.create();
});

describe('felucca/arrangement@1', () => {
  it('maps a beeps kit onto one DRUM part and pitched tracks onto shared parts', () => {
    const arr = parseArrangementDocument(arrangement(), registry);
    expect(arr.parts.map((p) => p.name)).toEqual(['drums', 'bass', 'strings', 'bells']);
    expect(arr.bpm).toBe(110);
    const seq = compileArrangementSequence(arr);
    const drumNotes = new Set(seq.events.filter((e) => e.type === 'noteOn' && e.trackIndex === 0).map((e) => (e as { note: number }).note));
    expect(drumNotes).toEqual(new Set([36, 38, 42]));
    const firstBass = LIFT.events.find((e: { track: string }) => e.track === 'bass');
    const bassOn = seq.events.find((e) => e.type === 'noteOn' && e.trackIndex === 1) as { note: number; frame: number };
    expect(bassOn.note).toBe(Math.round(firstBass.sounding));
    expect(bassOn.frame).toBe(Math.round(firstBass.beat * (60 / 110) * 48000));
    expect(seq.bodyFrames).toBe(Math.round(32 * (60 / 110) * 48000));
    expect(arr.ignored.join(' ')).toMatch(/mix moves/);
  });

  it('ends a still-sounding note when the same note is struck again, and merges simultaneous strikes', () => {
    const score = {
      schema: 'beeps/score@1', song: 't', bpm: 120, meter: 4, lengthBeats: 8,
      events: [
        { track: 'a', beat: 0, beats: 4, written: 60, sounding: 60, vel: 0.5 },
        { track: 'a', beat: 1, beats: 1, written: 60, sounding: 60, vel: 0.5 },
        { track: 'b', beat: 1, beats: 2, written: 60, sounding: 60, vel: 0.9 },
        { track: 'hit', beat: 2, beats: null, written: null, sounding: null, vel: 1 },
      ],
    };
    const arr = parseArrangementDocument(
      { schema: 'felucca/arrangement@1', name: 't', score, parts: {
        keys: { tracks: ['a', 'b'], engine: 'FM6' },
        drums: { tracks: [{ track: 'hit', note: 'clap' }], engine: 'DRUM', gate: 0.5 },
      } },
      registry,
    );
    const fpb = 24000;
    const ev = compileArrangementSequence(arr).events.filter((e) => e.type !== 'allNotesOff').map((e) => [e.frame, e.type, e.trackIndex, (e as { note?: number }).note, (e as { velocity?: number }).velocity ?? null]);
    expect(ev).toEqual([
      [0, 'noteOn', 0, 60, 64],
      [fpb, 'noteOff', 0, 60, null],
      [fpb, 'noteOn', 0, 60, 114],
      [2 * fpb, 'noteOn', 1, 39, 127],
      [2.5 * fpb, 'noteOff', 1, 39, null],
      [3 * fpb, 'noteOff', 0, 60, null],
    ]);
  });

  it('rejects unknown and doubly mapped tracks, pitchless hits without a note, five parts and custom JS engines', async () => {
    const bad = (parts: Record<string, unknown>) => () => parseArrangementDocument(arrangement({ parts }), registry);
    expect(bad({ x: { tracks: ['nope'], engine: 'FM6' } })).toThrow(/no track "nope"/);
    expect(bad({ x: { tracks: ['bass'], engine: 'FM6' }, y: { tracks: ['bass'], engine: 'FM6' } })).toThrow(/already played by part "x"/);
    expect(bad({ x: { tracks: ['kick'], engine: 'DRUM' } })).toThrow(/pitchless hits; give it a note/);
    const five = Object.fromEntries(['strings', 'arp', 'lead', 'bell', 'bass'].map((t) => [t, { tracks: [t], engine: 'FM6' }]));
    expect(bad(five)).toThrow(/1 to 4 parts/);
    const withJs = await EngineRegistry.create();
    withJs.registerJsEngine(await loadJsEngine(join(ROOT, 'examples', 'showcase', 'crystal-marimba.engine.mjs')));
    const js = withJs.listEngines().find((e) => e.kind === 'js')!;
    expect(() => parseArrangementDocument(arrangement({ parts: { x: { tracks: ['bell'], engine: js.id } } }), withJs)).toThrow(/built-in WASM engines only/);
    expect(() => parseArrangementDocument({ ...example }, registry)).toThrow(/needs the arrangement file's directory/);
  });
});

describe('score mix moves', () => {
  const score = (mix: unknown, tracks: Record<string, unknown> = { pad: { gainDb: -10, pan: 0, cutoff: 2000, sends: {} } }) => ({
    schema: 'beeps/score@1', song: 'm', bpm: 120, meter: 4, lengthBeats: 16, tracks,
    events: [{ track: 'pad', beat: 0, beats: 16, written: 60, sounding: 60, vel: 0.8 }],
    mix: { pad: mix },
  });
  const moves = [
    { beat: 4, endBeat: 4, gainDb: -4, ramp: false },
    { beat: 8, endBeat: 12, gainDb: -16, cutoff: 500, sends: { reverb: -12 }, ramp: true },
  ];

  it('performs gain, cutoff and send moves relative to the part, ramping where the score ramps', () => {
    const arr = parseArrangementDocument({ schema: 'felucca/arrangement@1', name: 'm', score: score(moves), parts: {
      pad: { tracks: ['pad'], engine: 'ANALOG', preset: 'SOFT PAD', gainDb: -6, params: { CUT: 90 } },
    } }, registry);
    expect(arr.ignored).toEqual([]);
    const ev = compileArrangementSequence(arr).events;
    const fpb = 24000;
    const gainDb = (q: number) => 20 * Math.log10(q / 32767);
    const mixes = ev.filter((e) => e.type === 'mix') as { frame: number; gainQ15: number }[];
    expect(gainDb(mixes[0].gainQ15)).toBeCloseTo(-6, 2); // baseline: the part's own -6 dB
    const atJump = mixes.filter((m) => m.frame > 4 * fpb && m.frame <= 4 * fpb + 480);
    expect(gainDb(atJump.at(-1)!.gainQ15)).toBeCloseTo(-6 + 6, 2); // -10 -> -4 in the score is +6 dB on the part
    const ramp = mixes.filter((m) => m.frame > 8 * fpb && m.frame <= 12 * fpb);
    expect(ramp.length).toBeGreaterThan(100); // stepped every 256 frames over two seconds
    expect(gainDb(ramp.at(-1)!.gainQ15)).toBeCloseTo(-6 - 6, 2);
    for (let i = 1; i < ramp.length; i++) expect(ramp[i].gainQ15).toBeLessThanOrEqual(ramp[i - 1].gainQ15);
    const cut = ev.filter((e) => e.type === 'param' && e.paramIndex === 11) as { value: number }[];
    expect(cut[0].value).toBe(90);
    expect(cut.at(-1)!.value).toBe(Math.round(90 + (127 / Math.log2(16000 / 30)) * Math.log2(500 / 2000))); // two octaves down
    const sends = ev.filter((e) => e.type === 'send') as { reverbQ15: number }[];
    expect(sends[0].reverbQ15).toBe(0);
    expect(sends.at(-1)!.reverbQ15).toBe(Math.round(10 ** (-12 / 20) * 32767)); // the part had no reverb: the score's level
  });

  it('skips moves on a shared part whose tracks move differently, and says so', () => {
    const sc = score(moves, { pad: { gainDb: -10 }, other: { gainDb: -10 } });
    sc.events.push({ track: 'other', beat: 0, beats: 4, written: 64, sounding: 64, vel: 0.5 });
    const arr = parseArrangementDocument({ schema: 'felucca/arrangement@1', name: 'm', score: sc, parts: {
      both: { tracks: ['pad', 'other'], engine: 'FM6' },
    } }, registry);
    expect(arr.ignored.join(' ')).toMatch(/mix moves on pad: part "both" plays pad, other, whose moves differ/);
    expect(compileArrangementSequence(arr).events.some((e) => e.type === 'mix')).toBe(false);
  });
});

describe('playScore plays exactly what felucca render renders', () => {
  it.each([['lift', 128, 160], ['unfurl (a 32-beat filter and gain swell)', 32, 64]])('is sample-identical to the CLI render, setup and all: %s', async (_name, from, to) => {
    const arr = parseArrangementDocument(arrangement({ score: slice(from, to) }), registry);
    const rendered = renderDocument(arr, registry);
    const score = JSON.parse(JSON.stringify(liveScore(arr)));

    // playScore against a stand-in host that records what it sends; the long look-ahead sends everything at once.
    const { playScore } = await import('../../runtime/browser/felucca-live.js');
    const sent: unknown[][] = [];
    const fake = { ctx: { currentTime: 0 }, send: (c: unknown[][]) => sent.push(...c), flush: () => {} };
    const player = playScore(fake as never, score, { atSec: 0, loop: false, lookaheadSec: 10_000 });
    player.stop();
    const cmds = sent.filter((c) => c[0] !== -1);

    // The real worklet, fed those commands, renders the same samples.
    const g = globalThis as unknown as Record<string, unknown>;
    g.currentFrame = 0;
    const proc = new (await workletProcessor())();
    const msgs: { type: string }[] = [];
    proc.port.postMessage = (m: unknown) => msgs.push(m as { type: string });
    const bytes = readFileSync(join(ROOT, 'runtime', 'wasm', 'felucca.wasm'));
    proc.port.onmessage({ data: { type: 'init', bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } });
    for (let i = 0; i < 100 && !msgs.some((m) => m.type === 'ready'); i++) await new Promise((r) => setTimeout(r, 10));
    proc.port.onmessage({ data: { type: 'cmds', cmds } });
    const total = rendered.left.length;
    const L = new Float32Array(Math.ceil(total / 128) * 128);
    const R = new Float32Array(L.length);
    for (let f = 0; f < L.length; f += 128) {
      g.currentFrame = f;
      const l = new Float32Array(128);
      const r = new Float32Array(128);
      proc.process([], [[l, r]]);
      L.set(l, f);
      R.set(r, f);
    }
    let maxDiff = 0;
    for (let i = 0; i < total; i++) maxDiff = Math.max(maxDiff, Math.abs(L[i] - rendered.left[i]), Math.abs(R[i] - rendered.right[i]));
    expect(rendered.metrics.nonSilent).toBe(true);
    expect(cmds.length).toBe(score.setup.length + score.events.length);
    expect(score.events.some((e: unknown[]) => e[1] === 'mix')).toBe(true);
    expect(maxDiff).toBe(0);
  }, 60_000);

  it('skips events whose time passed while the page was hidden', async () => {
    const arr = parseArrangementDocument(arrangement(), registry);
    const score = JSON.parse(JSON.stringify(liveScore(arr)));
    const { playScore } = await import('../../runtime/browser/felucca-live.js');
    const sent: number[][] = [];
    const fake = { ctx: { currentTime: 5 }, send: (c: number[][]) => sent.push(...c), flush: () => {} };
    const player = playScore(fake as never, score, { atSec: 0, loop: false, lookaheadSec: 1 });
    player.stop();
    const late = sent.filter((c) => c[0] !== -1 && c[0] > 0 && c[0] < 5 * 48000);
    expect(late).toEqual([]);
    expect(sent.some((c) => c[0] >= 5 * 48000)).toBe(true);
  });
});

describe('felucca CLI on arrangements', () => {
  it('checks the example arrangement and writes its live score', () => {
    const dir = mkdtempSync(join(tmpdir(), 'felucca-arr-'));
    writeFileSync(join(dir, 'score.json'), JSON.stringify(slice(128, 144)));
    writeFileSync(join(dir, 'arr.json'), JSON.stringify({ ...example, score: './score.json' }));
    const cli = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'felucca.mjs'), ...args], { cwd: dir, encoding: 'utf8', windowsHide: true });
    const check = cli('check', 'arr.json');
    expect(check.status, check.stderr).toBe(0);
    const c = JSON.parse(check.stdout);
    expect(c.document.schema).toBe('felucca/arrangement@1');
    expect(c.arrangement.voices.map((v: { part: string }) => v.part)).toEqual(['drums', 'bass', 'strings', 'bells']);
    const out = join(dir, 'live', 'arr.live.json');
    const live = cli('live-score', 'arr.json', '--out', out);
    expect(live.status, live.stderr).toBe(0);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.schema).toBe('felucca/live-score@1');
    expect(doc.setup[0][0]).toBe('fx');
    expect(cli('live-score', 'arr.json', '--out', join(dir, 'x.txt')).status).not.toBe(0);
  }, 60_000);
});
