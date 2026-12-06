import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { measureAudio, type AudioMetrics } from '../audio/measure.ts';
import { assertFiniteStereoSamples, encodeWav, type WavFormat } from '../audio/wav.ts';
import type { EngineRegistry } from '../engine/registry.ts';
import {
  P_INDEX,
  PART_HEADROOM,
  type JsEnginePart,
  type ParamDesc,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import {
  FILTER_TYPE_INDEX,
  INTEGER_PARAM_FORMATS,
  parseFeluccaDocument,
  VALIDATED_DOC_BRAND,
  type ValidatedFeluccaDocument,
  type ValidatedLfo,
} from '../schema/patch.ts';
import {
  BLOCK_SIZE,
  LFO_DEST_INDEX,
  LFO_WAVE_INDEX,
  MAX_DELAY_SAMPLES,
  SAMPLE_RATE,
} from '../wasm/host.ts';
import {
  compilePatchSequence,
  compilePatternSequence,
  type CompiledTrackConfig,
} from './sequence.ts';

export interface RenderOptions {
  format?: WavFormat;
  tailSec?: number;
}

export interface RenderDocumentSummary {
  schema: 'felucca/patch@1' | 'felucca/pattern@1';
  name: string;
  engines: string[];
  presets: (string | null)[];
  tracks: number;
  bpm?: number;
}

export interface RenderResult {
  left: Float32Array;
  right: Float32Array;
  wav: Buffer;
  metrics: AudioMetrics;
  document: RenderDocumentSummary;
}

export interface RenderFileOptions extends RenderOptions {
  manifest?: boolean;
}

export interface RenderFileResult {
  inputPath: string;
  outPath: string;
  manifestPath?: string;
  metrics: AudioMetrics;
  document: RenderDocumentSummary;
}

interface JsLfoRuntimeState {
  readonly config: ValidatedLfo;
  readonly incBlock: number;
  phase: number;
  rng: number;
  shReady: boolean;
  shVal: number;
  currentVal: number;
  blockRem: number;
}

interface ActiveWasmTrack {
  readonly kind: 'wasm';
  readonly partIndex: number;
}

interface ActiveJsTrack {
  readonly kind: 'js';
  readonly part: JsEnginePart;
  readonly baseParams: Map<number, number>;
  readonly baseGain: number;
  readonly pan: number;
  readonly gainL: number;
  readonly gainR: number;
  readonly chorusSend: number;
  readonly delaySend: number;
  readonly reverbSend: number;
  readonly lfoState: JsLfoRuntimeState | null;
}

type ActiveTrackBinding = ActiveWasmTrack | ActiveJsTrack;

function nextJsShValue(state: JsLfoRuntimeState): number {
  let x = state.rng >>> 0;
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  state.rng = x >>> 0 || 1;
  return (state.rng >>> 9) / 4194304 - 1;
}

function stepJsLfoBlock(state: JsLfoRuntimeState): number {
  const ph = state.phase;
  let val = 0;
  switch (state.config.wave) {
    case 'sine':
      val = Math.sin(2 * Math.PI * ph);
      break;
    case 'tri':
      val = ph < 0.25 ? 4 * ph : ph < 0.75 ? 2 - 4 * ph : 4 * ph - 4;
      break;
    case 'saw':
      val = 1 - 2 * ph;
      break;
    case 'sqr':
      val = ph < 0.5 ? 1 : -1;
      break;
    case 'sh':
      if (!state.shReady) {
        state.shVal = nextJsShValue(state);
        state.shReady = true;
      }
      val = state.shVal;
      break;
  }

  let nextPh = ph + state.incBlock;
  while (nextPh >= 1) {
    nextPh -= 1;
    if (state.config.wave === 'sh') {
      state.shVal = nextJsShValue(state);
      state.shReady = true;
    }
  }
  state.phase = nextPh;
  state.currentVal = val;
  return val;
}

function clampModulatedParam(desc: ParamDesc, baseVal: number, modUnits: number): number {
  const raw = INTEGER_PARAM_FORMATS.has(desc.fmt)
    ? Math.round(baseVal + modUnits)
    : baseVal + modUnits;
  return Math.max(desc.min, Math.min(desc.max, raw));
}

function isValidatedDocument(input: unknown): input is ValidatedFeluccaDocument {
  return (
    input !== null &&
    typeof input === 'object' &&
    VALIDATED_DOC_BRAND in input &&
    (input as Record<symbol, unknown>)[VALIDATED_DOC_BRAND] === true
  );
}

function configureWasmTrack(
  registry: EngineRegistry,
  partIndex: number,
  track: CompiledTrackConfig,
): ActiveWasmTrack {
  const host = registry.wasmHost;
  host.setEngine(partIndex, track.engineMeta.engineIndex!);

  if (track.resolvedPreset) {
    host.loadPreset(partIndex, track.resolvedPreset.index);
  }

  if (track.amp) {
    if (track.amp.attack !== undefined) host.setParam(partIndex, P_INDEX.ATK, track.amp.attack);
    if (track.amp.decay !== undefined) host.setParam(partIndex, P_INDEX.DEC, track.amp.decay);
    if (track.amp.sustain !== undefined) host.setParam(partIndex, P_INDEX.SUS, track.amp.sustain);
    if (track.amp.release !== undefined) host.setParam(partIndex, P_INDEX.REL, track.amp.release);
  }
  if (track.filterType !== undefined) {
    host.setParam(partIndex, P_INDEX.FTYPE, FILTER_TYPE_INDEX[track.filterType]);
  }
  if (track.fenv !== undefined) {
    host.setParam(partIndex, P_INDEX.FENV, track.fenv);
  }
  if (track.mono !== undefined) {
    host.setParam(partIndex, P_INDEX.MONO, track.mono ? 1 : 0);
  }
  for (const param of track.resolvedParams) {
    host.setParam(partIndex, param.index, param.value);
  }

  const gainQ15 = Math.max(0, Math.min(131072, Math.round(32767 * 10 ** (track.gainDb / 20))));
  const panQ15 = Math.max(-32767, Math.min(32767, Math.round(track.pan * 32767)));
  host.setPartMix(partIndex, gainQ15, panQ15);

  if (track.lfo && track.lfo.depth !== 0) {
    const waveIdx = LFO_WAVE_INDEX[track.lfo.wave];
    const rateMilliHz = Math.max(50, Math.min(40000, Math.round(track.lfo.rateHz * 1000)));
    const depthQ8 = Math.max(-32512, Math.min(32512, Math.round(track.lfo.depth * 256)));
    let destIdx: number;
    switch (track.lfo.destination.kind) {
      case 'pitch':
        destIdx = LFO_DEST_INDEX.pitch;
        break;
      case 'cutoff':
        destIdx = LFO_DEST_INDEX.cutoff;
        break;
      case 'amp':
        destIdx = LFO_DEST_INDEX.amp;
        break;
      case 'pan':
        destIdx = LFO_DEST_INDEX.pan;
        break;
      case 'param':
        destIdx = LFO_DEST_INDEX.e0 + track.lfo.destination.slotIndex;
        break;
    }
    host.setPartLfo(partIndex, waveIdx, rateMilliHz, depthQ8, destIdx, true);
  }

  if (track.sends) {
    const chorusQ15 = Math.max(0, Math.min(32767, Math.round((track.sends.chorus / 100) * 32767)));
    const delayQ15 = Math.max(0, Math.min(32767, Math.round((track.sends.delay / 100) * 32767)));
    const reverbQ15 = Math.max(0, Math.min(32767, Math.round((track.sends.reverb / 100) * 32767)));
    if (chorusQ15 > 0 || delayQ15 > 0 || reverbQ15 > 0) {
      host.setPartFx(partIndex, chorusQ15, delayQ15, reverbQ15);
    }
  }

  return { kind: 'wasm', partIndex };
}

function configureJsTrack(
  registry: EngineRegistry,
  trackIndex: number,
  track: CompiledTrackConfig,
  sampleRate: number,
): ActiveJsTrack {
  const jsEngine = registry.getJsEngine(track.engine);
  if (!jsEngine) {
    throw new FeluccaError('E_NOT_FOUND', `JS engine implementation missing for "${track.engine}"`, {
      received: track.engine,
    });
  }

  const part = jsEngine.createPart(sampleRate);
  part.reset();

  const baseParams = new Map<number, number>();
  const setAndRecord = (index: number, value: number): void => {
    baseParams.set(index, value);
    part.setParam(index, value);
  };

  for (const desc of jsEngine.params) {
    setAndRecord(desc.index, desc.def);
  }
  if (track.resolvedPreset) {
    setAndRecord(P_INDEX.ATK, track.resolvedPreset.env[0]);
    setAndRecord(P_INDEX.DEC, track.resolvedPreset.env[1]);
    setAndRecord(P_INDEX.SUS, track.resolvedPreset.env[2]);
    setAndRecord(P_INDEX.REL, track.resolvedPreset.env[3]);
    setAndRecord(P_INDEX.FENV, track.resolvedPreset.fenv);
    setAndRecord(P_INDEX.MONO, track.resolvedPreset.mono ? 1 : 0);
    for (let k = 0; k < track.resolvedPreset.params.length; k++) {
      const desc = jsEngine.params[k];
      if (desc) {
        setAndRecord(desc.index, track.resolvedPreset.params[k]);
      }
    }
  }
  if (track.amp) {
    if (track.amp.attack !== undefined) setAndRecord(P_INDEX.ATK, track.amp.attack);
    if (track.amp.decay !== undefined) setAndRecord(P_INDEX.DEC, track.amp.decay);
    if (track.amp.sustain !== undefined) setAndRecord(P_INDEX.SUS, track.amp.sustain);
    if (track.amp.release !== undefined) setAndRecord(P_INDEX.REL, track.amp.release);
  }
  if (track.filterType !== undefined) {
    setAndRecord(P_INDEX.FTYPE, FILTER_TYPE_INDEX[track.filterType]);
  }
  if (track.fenv !== undefined) {
    setAndRecord(P_INDEX.FENV, track.fenv);
  }
  if (track.mono !== undefined) {
    setAndRecord(P_INDEX.MONO, track.mono ? 1 : 0);
  }
  for (const param of track.resolvedParams) {
    setAndRecord(param.index, param.value);
  }

  const baseGain = 10 ** (track.gainDb / 20) * PART_HEADROOM;
  const pan = track.pan;
  const gainL = baseGain * (pan <= 0 ? 1 : 1 - pan);
  const gainR = baseGain * (pan >= 0 ? 1 : 1 + pan);

  const chorusSend = Math.max(0, Math.min(1, (track.sends?.chorus ?? 0) / 100));
  const delaySend = Math.max(0, Math.min(1, (track.sends?.delay ?? 0) / 100));
  const reverbSend = Math.max(0, Math.min(1, (track.sends?.reverb ?? 0) / 100));

  let lfoState: JsLfoRuntimeState | null = null;
  if (track.lfo && track.lfo.depth !== 0) {
    const rateMilliHz = Math.max(50, Math.min(40000, Math.round(track.lfo.rateHz * 1000)));
    const seed = (0x51f00d01 + trackIndex * 0x9e3779b9) >>> 0 || 1;
    lfoState = {
      config: track.lfo,
      incBlock: rateMilliHz * 0.001 * (BLOCK_SIZE / sampleRate),
      phase: 0,
      rng: seed,
      shReady: false,
      shVal: 0,
      currentVal: 0,
      blockRem: 0,
    };
  }

  return {
    kind: 'js',
    part,
    baseParams,
    baseGain,
    pan,
    gainL,
    gainR,
    chorusSend,
    delaySend,
    reverbSend,
    lfoState,
  };
}

function pathsConflict(a: string, b: string): boolean {
  const resA = resolve(a);
  const resB = resolve(b);
  const normA = process.platform === 'win32' ? resA.toLowerCase() : resA;
  const normB = process.platform === 'win32' ? resB.toLowerCase() : resB;
  if (normA === normB) {
    return true;
  }
  if (existsSync(resA) && existsSync(resB)) {
    try {
      const realA = realpathSync(resA);
      const realB = realpathSync(resB);
      return process.platform === 'win32'
        ? realA.toLowerCase() === realB.toLowerCase()
        : realA === realB;
    } catch {
      return false;
    }
  }
  return false;
}

export function renderDocument(
  docInput: unknown,
  registry: EngineRegistry,
  options: RenderOptions = {},
): RenderResult {
  const validated = isValidatedDocument(docInput)
    ? docInput
    : parseFeluccaDocument(docInput, registry);

  const sequence =
    validated.schema === 'felucca/patch@1'
      ? compilePatchSequence(validated, { tailSec: options.tailSec })
      : compilePatternSequence(validated, { tailSec: options.tailSec });

  const hasJs = sequence.tracks.some((t) => t.engineMeta.kind === 'js');

  registry.wasmHost.reset();

  if (sequence.fx) {
    const delaySamples = Math.max(
      480,
      Math.min(MAX_DELAY_SAMPLES, Math.round(sequence.fx.delaySec * sequence.sampleRate)),
    );
    const delayFbQ15 = Math.max(
      0,
      Math.min(29491, Math.round((sequence.fx.delayFeedback / 100) * 32768)),
    );
    const reverbSizeQ15 = Math.max(
      0,
      Math.min(32767, Math.round((sequence.fx.reverbSize / 100) * 32767)),
    );
    const reverbDampQ15 = Math.max(
      0,
      Math.min(32767, Math.round((sequence.fx.reverbDamp / 100) * 32767)),
    );
    registry.wasmHost.setFxParams(delaySamples, delayFbQ15, reverbSizeQ15, reverbDampQ15);
  }

  let nextWasmPart = 0;
  const bindings: ActiveTrackBinding[] = sequence.tracks.map((track, trackIndex) => {
    if (track.engineMeta.kind === 'wasm') {
      return configureWasmTrack(registry, nextWasmPart++, track);
    }
    return configureJsTrack(registry, trackIndex, track, sequence.sampleRate);
  });

  const jsBindings = bindings.filter((b): b is ActiveJsTrack => b.kind === 'js');
  const hasJsChorus = jsBindings.some((b) => b.chorusSend > 0);
  const hasJsDelay = jsBindings.some((b) => b.delaySend > 0);
  const hasJsReverb = jsBindings.some((b) => b.reverbSend > 0);

  const outL = new Float32Array(sequence.totalFrames);
  const outR = new Float32Array(sequence.totalFrames);

  let scratchL = new Float32Array(0);
  let scratchR = new Float32Array(0);
  let extDryL = new Float32Array(0);
  let extDryR = new Float32Array(0);
  let extChoL = new Float32Array(0);
  let extChoR = new Float32Array(0);
  let extDlyL = new Float32Array(0);
  let extDlyR = new Float32Array(0);
  let extRevL = new Float32Array(0);
  let extRevR = new Float32Array(0);

  const ensureJsBuffers = (n: number) => {
    if (scratchL.length < n) {
      scratchL = new Float32Array(n);
      scratchR = new Float32Array(n);
    }
    if (extDryL.length < n) {
      extDryL = new Float32Array(n);
      extDryR = new Float32Array(n);
    }
    if (hasJsChorus && extChoL.length < n) {
      extChoL = new Float32Array(n);
      extChoR = new Float32Array(n);
    }
    if (hasJsDelay && extDlyL.length < n) {
      extDlyL = new Float32Array(n);
      extDlyR = new Float32Array(n);
    }
    if (hasJsReverb && extRevL.length < n) {
      extRevL = new Float32Array(n);
      extRevR = new Float32Array(n);
    }
  };

  const accumulateJsSlice = (
    jsTrack: ActiveJsTrack,
    spanStart: number,
    localOffset: number,
    sliceFrames: number,
    gainL: number,
    gainR: number,
  ) => {
    scratchL.fill(0, 0, sliceFrames);
    scratchR.fill(0, 0, sliceFrames);
    jsTrack.part.render(scratchL, scratchR, sliceFrames);
    const choSend = jsTrack.chorusSend;
    const dlySend = jsTrack.delaySend;
    const revSend = jsTrack.reverbSend;
    for (let i = 0; i < sliceFrames; i++) {
      const sl = scratchL[i];
      const sr = scratchR[i];
      if (!Number.isFinite(sl) || !Number.isFinite(sr)) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `Custom JS engine produced non-finite sample at frame ${spanStart + localOffset + i} (L=${sl}, R=${sr})`,
          { received: { frame: spanStart + localOffset + i, left: sl, right: sr } },
        );
      }
      const dryL = sl * gainL;
      const dryR = sr * gainR;
      const idx = localOffset + i;
      extDryL[idx] += dryL;
      extDryR[idx] += dryR;
      if (choSend > 0) {
        extChoL[idx] += dryL * choSend;
        extChoR[idx] += dryR * choSend;
      }
      if (dlySend > 0) {
        extDlyL[idx] += dryL * dlySend;
        extDlyR[idx] += dryR * dlySend;
      }
      if (revSend > 0) {
        extRevL[idx] += dryL * revSend;
        extRevR[idx] += dryR * revSend;
      }
    }
  };

  const renderSpan = (start: number, frames: number) => {
    if (frames <= 0) {
      return;
    }
    if (!hasJs) {
      registry.wasmHost.renderInto(outL, outR, frames, start);
      return;
    }

    ensureJsBuffers(frames);
    extDryL.fill(0, 0, frames);
    extDryR.fill(0, 0, frames);
    if (hasJsChorus) {
      extChoL.fill(0, 0, frames);
      extChoR.fill(0, 0, frames);
    }
    if (hasJsDelay) {
      extDlyL.fill(0, 0, frames);
      extDlyR.fill(0, 0, frames);
    }
    if (hasJsReverb) {
      extRevL.fill(0, 0, frames);
      extRevR.fill(0, 0, frames);
    }

    for (const jsTrack of jsBindings) {
      const lfoState = jsTrack.lfoState;
      if (!lfoState) {
        accumulateJsSlice(jsTrack, start, 0, frames, jsTrack.gainL, jsTrack.gainR);
        continue;
      }

      let localOffset = 0;
      let remaining = frames;
      const lfoDepth = lfoState.config.depth;
      const dest = lfoState.config.destination;

      while (remaining > 0) {
        if (lfoState.blockRem === 0) {
          stepJsLfoBlock(lfoState);
          lfoState.blockRem = BLOCK_SIZE;
        }
        const sliceFrames = Math.min(remaining, lfoState.blockRem);
        const lfoVal = lfoState.currentVal;
        const modUnits = lfoVal * lfoDepth;

        let sliceGainL = jsTrack.gainL;
        let sliceGainR = jsTrack.gainR;
        let restoreParamIdx: number | undefined;
        let restoreParamVal = 0;

        switch (dest.kind) {
          case 'pitch':
            jsTrack.part.setPitchBend?.(modUnits);
            break;
          case 'cutoff': {
            const desc = dest.jsParam!;
            const baseVal = jsTrack.baseParams.get(desc.index) ?? desc.def;
            restoreParamIdx = desc.index;
            restoreParamVal = baseVal;
            jsTrack.part.setParam(desc.index, clampModulatedParam(desc, baseVal, modUnits));
            break;
          }
          case 'param': {
            const desc = dest.param;
            const baseVal = jsTrack.baseParams.get(desc.index) ?? desc.def;
            restoreParamIdx = desc.index;
            restoreParamVal = baseVal;
            jsTrack.part.setParam(desc.index, clampModulatedParam(desc, baseVal, modUnits));
            break;
          }
          case 'amp': {
            const depthAbs = Math.max(0, Math.min(1, Math.abs(lfoDepth) / 127));
            const pol = lfoDepth >= 0 ? lfoVal : -lfoVal;
            const trem = 1 - depthAbs * (0.5 - 0.5 * pol);
            sliceGainL *= trem;
            sliceGainR *= trem;
            break;
          }
          case 'pan': {
            const effPan = Math.max(-1, Math.min(1, jsTrack.pan + modUnits / 127));
            sliceGainL = jsTrack.baseGain * (effPan <= 0 ? 1 : 1 - effPan);
            sliceGainR = jsTrack.baseGain * (effPan >= 0 ? 1 : 1 + effPan);
            break;
          }
        }

        accumulateJsSlice(jsTrack, start, localOffset, sliceFrames, sliceGainL, sliceGainR);

        if (restoreParamIdx !== undefined) {
          jsTrack.part.setParam(restoreParamIdx, restoreParamVal);
        }

        localOffset += sliceFrames;
        remaining -= sliceFrames;
        lfoState.blockRem -= sliceFrames;
      }
    }

    registry.wasmHost.renderIntoWithExternalMix(
      outL,
      outR,
      frames,
      {
        dryL: extDryL,
        dryR: extDryR,
        ...(hasJsChorus ? { chorusL: extChoL, chorusR: extChoR } : {}),
        ...(hasJsDelay ? { delayL: extDlyL, delayR: extDlyR } : {}),
        ...(hasJsReverb ? { reverbL: extRevL, reverbR: extRevR } : {}),
      },
      start,
      0,
    );
  };

  let cursor = 0;
  for (const event of sequence.events) {
    if (event.frame > cursor) {
      renderSpan(cursor, event.frame - cursor);
      cursor = event.frame;
    }
    const binding = bindings[event.trackIndex];
    if (binding.kind === 'wasm') {
      switch (event.type) {
        case 'param':
          registry.wasmHost.setParam(binding.partIndex, event.paramIndex, event.value);
          break;
        case 'noteOn':
          registry.wasmHost.noteOn(binding.partIndex, event.note, event.velocity);
          break;
        case 'noteOff':
          registry.wasmHost.noteOff(binding.partIndex, event.note);
          break;
        case 'allNotesOff':
          registry.wasmHost.allNotesOff(binding.partIndex);
          break;
      }
    } else {
      switch (event.type) {
        case 'param':
          binding.baseParams.set(event.paramIndex, event.value);
          binding.part.setParam(event.paramIndex, event.value);
          break;
        case 'noteOn':
          binding.part.noteOn(event.note, event.velocity);
          break;
        case 'noteOff':
          binding.part.noteOff(event.note);
          break;
        case 'allNotesOff':
          binding.part.allNotesOff();
          break;
      }
    }
  }

  if (cursor < sequence.totalFrames) {
    renderSpan(cursor, sequence.totalFrames - cursor);
  }

  assertFiniteStereoSamples(outL, outR);

  const format: WavFormat = options.format ?? 'float32';
  const wav = encodeWav(outL, outR, { format, sampleRate: sequence.sampleRate });
  const metrics = measureAudio(outL, outR, {
    format,
    sampleRate: sequence.sampleRate,
    wavBuffer: wav,
  });

  const document: RenderDocumentSummary = {
    schema: validated.schema,
    name: validated.name,
    engines: sequence.tracks.map((t) => t.engine),
    presets: sequence.tracks.map((t) => t.resolvedPreset?.name ?? null),
    tracks: sequence.tracks.length,
    ...(validated.schema === 'felucca/pattern@1'
      ? { bpm: validated.bpm }
      : validated.preview?.bpm !== undefined
        ? { bpm: validated.preview.bpm }
        : {}),
  };

  return { left: outL, right: outR, wav, metrics, document };
}

export function renderFileToWav(
  inputPath: string,
  outPath: string,
  registry: EngineRegistry,
  options: RenderFileOptions = {},
): RenderFileResult {
  const resolvedIn = resolve(inputPath);
  const resolvedOut = resolve(outPath);
  const manifestPath = options.manifest ? `${resolvedOut}.json` : undefined;

  if (pathsConflict(resolvedIn, resolvedOut)) {
    throw new FeluccaError(
      'E_CONFLICT',
      `Output WAV path conflicts with input document path: ${outPath}`,
      { received: outPath, hint: 'Choose an output path different from the input JSON file.' },
    );
  }
  if (manifestPath && pathsConflict(resolvedIn, manifestPath)) {
    throw new FeluccaError(
      'E_CONFLICT',
      `Manifest sidecar path conflicts with input document path: ${manifestPath}`,
      { received: manifestPath, hint: 'Choose an output path whose .json sidecar does not overwrite the input file.' },
    );
  }

  let rawText: string;
  try {
    rawText = readFileSync(resolvedIn, 'utf8');
  } catch (err) {
    throw new FeluccaError('E_NOT_FOUND', `Cannot read input document: ${inputPath}`, {
      received: inputPath,
      cause: err,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Invalid JSON in ${inputPath}: ${err instanceof Error ? err.message : String(err)}`,
      { pointer: '/', cause: err },
    );
  }

  // Validate and render fully in memory before creating directories or writing files.
  const rendered = renderDocument(parsedJson, registry, options);

  mkdirSync(dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, rendered.wav);

  if (manifestPath) {
    const sidecar = {
      schema: 'felucca/render-manifest@1',
      name: rendered.document.name,
      documentSchema: rendered.document.schema,
      engines: rendered.document.engines,
      presets: rendered.document.presets,
      tracks: rendered.document.tracks,
      ...(rendered.document.bpm !== undefined ? { bpm: rendered.document.bpm } : {}),
      ...rendered.metrics,
    };
    writeFileSync(manifestPath, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
  }

  return {
    inputPath: resolvedIn,
    outPath: resolvedOut,
    ...(manifestPath ? { manifestPath } : {}),
    metrics: rendered.metrics,
    document: rendered.document,
  };
}
