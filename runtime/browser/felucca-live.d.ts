// SPDX-License-Identifier: MIT
// Types for felucca-live.js (hand-written beside the JavaScript; tests/live/live-types.test.ts keeps them honest).

export const SAMPLE_RATE: 48000;
export const PARTS: 4;
export const P: Readonly<{ ATK: 0; DEC: 1; SUS: 2; REL: 3; FTYPE: 4; FENV: 5; MONO: 6; E0: 7 }>;
export const DRUM: Readonly<{ kick: 36; snare: 38; clap: 39; chh: 42; ltom: 45; ohh: 46; htom: 50; perc: 56 }>;
export const LFO_WAVES: Readonly<{ sine: 0; tri: 1; saw: 2; sqr: 3; sh: 4 }>;
export const LFO_TARGETS: Readonly<{
  pitch: 1; cutoff: 2; amp: 3; pan: 4; e0: 5; e1: 6; e2: 7; e3: 8; e4: 9; e5: 10; e6: 11; e7: 12;
}>;

export type LfoWave = keyof typeof LFO_WAVES;
export type LfoTarget = keyof typeof LFO_TARGETS;
/** [frame, op, ...args]: frame is an absolute audio frame, or -1 for "now". */
export type Command = readonly [number, string, ...number[]];

export interface LfoSettings { wave?: LfoWave; rateHz?: number; depth?: number; target?: LfoTarget }
export interface FxSettings { delayMs?: number; feedback?: number; size?: number; damp?: number }

export function mixCommand(frame: number, part: number, gainDb?: number, pan?: number): Command;
export function sendCommand(frame: number, part: number, chorus?: number, delay?: number, reverb?: number): Command;
export function lfoCommand(frame: number, part: number, lfo?: LfoSettings): Command;
export function fxCommand(frame: number, fx?: FxSettings): Command;

export interface EngineParam { index: number; label: string; fmt?: string; min: number; max: number; names?: string[] }
export interface Engine { index: number; id: string; name: string; params: EngineParam[]; presets: string[] }
export function parseEngineMeta(meta: unknown): Engine[];

export interface HeardNote { part: number; note: number; vel: number; time: number }
export interface LiveStats { blocks: number; renderMs: number; peak: number; frame: number }

export interface StartOptions {
  wasmUrl?: string | URL;
  workletUrl?: string | URL;
  muted?: boolean;
  latencyHint?: AudioContextLatencyCategory;
  /** Share an AudioContext (48 kHz) with other feluccas or audio; it is not closed by `close()`. */
  context?: AudioContext;
  /** Where this felucca's output goes (default: the context's speakers). */
  destination?: AudioNode;
}

export interface VoiceOptions { gainDb?: number; pan?: number; chorus?: number; delay?: number; reverb?: number; atSec?: number }

export interface FeluccaLive {
  readonly ctx: AudioContext;
  readonly node: AudioWorkletNode;
  /** Listens before the output gain: a muted felucca still drives pictures. */
  readonly analyser: AnalyserNode;
  readonly output: GainNode;
  readonly engines: Engine[];
  readonly sampleRate: 48000;
  readonly stats: LiveStats | null;
  readonly error: Error | null;
  now(): number;
  send(cmds: readonly Command[]): void;
  voice(part: number, engineId: string, presetName: string, opts?: VoiceOptions): void;
  param(part: number, labelOrIndex: string | number, value: number, atSec?: number): void;
  mix(part: number, gainDb?: number, pan?: number, atSec?: number): void;
  lfo(part: number, lfo?: LfoSettings, atSec?: number): void;
  fx(fx?: FxSettings, atSec?: number): void;
  note(part: number, note: number, vel?: number, durSec?: number, atSec?: number): void;
  noteOn(part: number, note: number, vel?: number, atSec?: number): void;
  noteOff(part: number, note: number, atSec?: number): void;
  panic(): void;
  setMuted(muted: boolean): void;
  onNote(fn: (note: HeardNote) => void): () => boolean;
  pump(): void;
  flush(parts?: readonly number[]): void;
  close(): Promise<void>;
}

export function startFelucca(opts?: StartOptions): Promise<FeluccaLive>;

export interface StepClock {
  readonly step: number;
  readonly bpm: number;
  setBpm(bpm: number): void;
  stop(): void;
  restart(): void;
}
export function startStepClock(
  live: Pick<FeluccaLive, 'ctx'>,
  opts: { bpm?: number; stepsPerBeat?: number; swing?: number; lookaheadSec?: number; onStep: (step: number, timeSec: number) => void },
): StepClock;

export interface HarmonySpan { beat: number; beats: number; chord: string | null; root: number | null; tones: number[]; bass: number | null }
/** felucca/live-score@1, written by `felucca live-score <arrangement> --out <file>`. */
export interface LiveScore {
  schema: 'felucca/live-score@1';
  name: string;
  song: string;
  sampleRate: 48000;
  bpm: number;
  meter: number;
  lengthBeats: number;
  loops: number;
  loop: boolean;
  bodyFrames: number;
  totalFrames: number;
  sections?: { name: string; beat: number; endBeat: number }[];
  harmony?: HarmonySpan[];
  key?: { tonic: string; mode: 'major' | 'minor' };
  parts: { part: number; name: string; engine: string; preset: string | null; tracks: string[] }[];
  setup: (readonly [string, ...number[]])[];
  events: (readonly [number, string, ...number[]])[];
  unmapped: string[];
  ignored: string[];
}
export interface ScorePlayer {
  readonly beat: number;
  readonly harmony: HarmonySpan | null;
  stop(): void;
}
export function playScore(
  live: Pick<FeluccaLive, 'ctx' | 'send' | 'flush'>,
  score: LiveScore,
  opts?: { loop?: boolean; atSec?: number; lookaheadSec?: number; onSection?: (s: { name: string; beat: number }) => void },
): ScorePlayer;
