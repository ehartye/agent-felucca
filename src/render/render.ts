import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { measureAudio, type AudioMetrics } from '../audio/measure.ts';
import { assertFiniteStereoSamples, encodeWav, type WavFormat } from '../audio/wav.ts';
import type { EngineRegistry } from '../engine/registry.ts';
import {
  P_INDEX,
  PART_HEADROOM,
  softClipBuffer,
  type JsEnginePart,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import {
  FILTER_TYPE_INDEX,
  parseFeluccaDocument,
  VALIDATED_DOC_BRAND,
  type ValidatedFeluccaDocument,
} from '../schema/patch.ts';
import { SAMPLE_RATE } from '../wasm/host.ts';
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

interface ActiveWasmTrack {
  readonly kind: 'wasm';
  readonly partIndex: number;
}

interface ActiveJsTrack {
  readonly kind: 'js';
  readonly part: JsEnginePart;
  readonly gainL: number;
  readonly gainR: number;
}

type ActiveTrackBinding = ActiveWasmTrack | ActiveJsTrack;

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

  return { kind: 'wasm', partIndex };
}

function configureJsTrack(registry: EngineRegistry, track: CompiledTrackConfig): ActiveJsTrack {
  const jsEngine = registry.getJsEngine(track.engine);
  if (!jsEngine) {
    throw new FeluccaError('E_NOT_FOUND', `JS engine implementation missing for "${track.engine}"`, {
      received: track.engine,
    });
  }

  const part = jsEngine.createPart(SAMPLE_RATE);
  part.reset();

  for (const desc of jsEngine.params) {
    part.setParam(desc.index, desc.def);
  }
  if (track.resolvedPreset) {
    part.setParam(P_INDEX.ATK, track.resolvedPreset.env[0]);
    part.setParam(P_INDEX.DEC, track.resolvedPreset.env[1]);
    part.setParam(P_INDEX.SUS, track.resolvedPreset.env[2]);
    part.setParam(P_INDEX.REL, track.resolvedPreset.env[3]);
    part.setParam(P_INDEX.FENV, track.resolvedPreset.fenv);
    part.setParam(P_INDEX.MONO, track.resolvedPreset.mono ? 1 : 0);
    for (let k = 0; k < track.resolvedPreset.params.length; k++) {
      const desc = jsEngine.params[k];
      if (desc) {
        part.setParam(desc.index, track.resolvedPreset.params[k]);
      }
    }
  }
  if (track.amp) {
    if (track.amp.attack !== undefined) part.setParam(P_INDEX.ATK, track.amp.attack);
    if (track.amp.decay !== undefined) part.setParam(P_INDEX.DEC, track.amp.decay);
    if (track.amp.sustain !== undefined) part.setParam(P_INDEX.SUS, track.amp.sustain);
    if (track.amp.release !== undefined) part.setParam(P_INDEX.REL, track.amp.release);
  }
  if (track.filterType !== undefined) {
    part.setParam(P_INDEX.FTYPE, FILTER_TYPE_INDEX[track.filterType]);
  }
  if (track.fenv !== undefined) {
    part.setParam(P_INDEX.FENV, track.fenv);
  }
  if (track.mono !== undefined) {
    part.setParam(P_INDEX.MONO, track.mono ? 1 : 0);
  }
  for (const param of track.resolvedParams) {
    part.setParam(param.index, param.value);
  }

  const gain = 10 ** (track.gainDb / 20) * PART_HEADROOM;
  const pan = track.pan;
  const gainL = gain * (pan <= 0 ? 1 : 1 - pan);
  const gainR = gain * (pan >= 0 ? 1 : 1 + pan);

  return { kind: 'js', part, gainL, gainR };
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

  const hasWasm = sequence.tracks.some((t) => t.engineMeta.kind === 'wasm');
  const hasJs = sequence.tracks.some((t) => t.engineMeta.kind === 'js');

  if (hasWasm) {
    registry.wasmHost.reset();
  }

  let nextWasmPart = 0;
  const bindings: ActiveTrackBinding[] = sequence.tracks.map((track) => {
    if (track.engineMeta.kind === 'wasm') {
      return configureWasmTrack(registry, nextWasmPart++, track);
    }
    return configureJsTrack(registry, track);
  });

  const jsBindings = bindings.filter((b): b is ActiveJsTrack => b.kind === 'js');

  const outL = new Float32Array(sequence.totalFrames);
  const outR = new Float32Array(sequence.totalFrames);

  let scratchL = new Float32Array(0);
  let scratchR = new Float32Array(0);
  const ensureScratch = (n: number) => {
    if (scratchL.length < n) {
      scratchL = new Float32Array(n);
      scratchR = new Float32Array(n);
    }
  };

  const renderSpan = (start: number, frames: number) => {
    if (frames <= 0) {
      return;
    }
    if (hasWasm) {
      registry.wasmHost.renderInto(outL, outR, frames, start);
    }
    if (hasJs) {
      ensureScratch(frames);
      for (const jsTrack of jsBindings) {
        scratchL.fill(0, 0, frames);
        scratchR.fill(0, 0, frames);
        jsTrack.part.render(scratchL, scratchR, frames);
        for (let i = 0; i < frames; i++) {
          const sl = scratchL[i];
          const sr = scratchR[i];
          if (!Number.isFinite(sl) || !Number.isFinite(sr)) {
            throw new FeluccaError(
              'E_DSP_VERIFY',
              `Custom JS engine produced non-finite sample at frame ${start + i} (L=${sl}, R=${sr})`,
              { received: { frame: start + i, left: sl, right: sr } },
            );
          }
          outL[start + i] += sl * jsTrack.gainL;
          outR[start + i] += sr * jsTrack.gainR;
        }
      }
    }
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

  if (hasJs) {
    softClipBuffer(outL, sequence.totalFrames);
    softClipBuffer(outR, sequence.totalFrames);
  }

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
