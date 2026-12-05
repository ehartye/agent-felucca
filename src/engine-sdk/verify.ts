import { createHash } from 'node:crypto';
import {
  P_INDEX,
  PART_HEADROOM,
  softClipBuffer,
  type FeluccaJsEngine,
  type PresetDesc,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import { loadJsEngine, validateJsEngine } from './loader.ts';

export const VERIFY_SAMPLE_RATE = 48000;
export const VERIFY_NOTE = 60;
export const VERIFY_VELOCITY = 100;
export const VERIFY_GATE_FRAMES = 24000; // 0.5 s at 48 kHz
export const VERIFY_RELEASE_FRAMES = 14400; // 0.3 s at 48 kHz
export const VERIFY_TOTAL_FRAMES = VERIFY_GATE_FRAMES + VERIFY_RELEASE_FRAMES;
export const VERIFY_BLOCK_SIZE = 256;

export const MIN_RMS_DB = -60;
export const MAX_PEAK_DB = -1.0;
export const MAX_DC_OFFSET = 0.05;

export interface PresetVerifyResult {
  readonly caseName: string;
  readonly presetIndex: number | null;
  readonly presetName: string | null;
  readonly frames: number;
  readonly sampleRate: number;
  readonly rmsDb: number;
  readonly peakDb: number;
  readonly dcOffset: number;
  readonly dcOffsetL: number;
  readonly dcOffsetR: number;
  readonly sha256: string;
  readonly deterministic: boolean;
  readonly finite: boolean;
  readonly passed: boolean;
}

export interface VerifyJsEngineReport {
  readonly ok: true;
  readonly id: string;
  readonly name: string;
  readonly sampleRate: number;
  readonly framesPerCase: number;
  readonly paramCount: number;
  readonly presetCount: number;
  readonly cases: readonly PresetVerifyResult[];
}

interface VerifyCase {
  readonly caseName: string;
  readonly presetIndex: number | null;
  readonly presetName: string | null;
  readonly preset: PresetDesc | null;
  readonly pointer: string;
}

interface RenderRunOutput {
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly sha256: string;
}

function hashStereoFloat32(left: Float32Array, right: Float32Array): string {
  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return hash.digest('hex');
}

function renderSingleRun(
  engine: FeluccaJsEngine,
  verifyCase: VerifyCase,
  runLabel: 'A' | 'B',
): RenderRunOutput {
  let part: ReturnType<FeluccaJsEngine['createPart']>;
  try {
    part = engine.createPart(VERIFY_SAMPLE_RATE);
    part.reset();
    if (verifyCase.preset === null) {
      for (const param of engine.params) {
        part.setParam(param.index, param.def);
      }
    } else {
      const preset = verifyCase.preset;
      part.setParam(P_INDEX.ATK, preset.env[0]);
      part.setParam(P_INDEX.DEC, preset.env[1]);
      part.setParam(P_INDEX.SUS, preset.env[2]);
      part.setParam(P_INDEX.REL, preset.env[3]);
      part.setParam(P_INDEX.FENV, preset.fenv);
      part.setParam(P_INDEX.MONO, preset.mono ? 1 : 0);
      for (let k = 0; k < engine.params.length; k++) {
        part.setParam(engine.params[k].index, preset.params[k]);
      }
    }
  } catch (err) {
    if (err instanceof FeluccaError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "runtime" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): setup threw ${msg}`,
      { pointer: verifyCase.pointer, cause: err },
    );
  }

  const left = new Float32Array(VERIFY_TOTAL_FRAMES);
  const right = new Float32Array(VERIFY_TOTAL_FRAMES);
  const blockL = new Float32Array(VERIFY_BLOCK_SIZE);
  const blockR = new Float32Array(VERIFY_BLOCK_SIZE);

  const renderSpan = (startFrame: number, totalFrames: number): void => {
    let remaining = totalFrames;
    let cursor = startFrame;
    while (remaining > 0) {
      const chunk = Math.min(remaining, VERIFY_BLOCK_SIZE);
      blockL.fill(0, 0, chunk);
      blockR.fill(0, 0, chunk);
      try {
        part.render(blockL, blockR, chunk);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "runtime" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): render() threw ${msg}`,
          { pointer: verifyCase.pointer, cause: err },
        );
      }

      // Check raw engine output finiteness BEFORE master soft-clipper, because
      // softClipSample maps NaN -> 0 and +/-Infinity -> +/-ceiling.
      for (let i = 0; i < chunk; i++) {
        const rawL = blockL[i];
        const rawR = blockR[i];
        if (!Number.isFinite(rawL)) {
          const valLabel = Number.isNaN(rawL) ? 'NaN' : String(rawL);
          throw new FeluccaError(
            'E_DSP_VERIFY',
            `DSP check "finite" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): left sample at frame ${cursor + i} is ${valLabel}.`,
            {
              pointer: verifyCase.pointer,
              received: { check: 'finite', case: verifyCase.caseName, frame: cursor + i, channel: 'L', value: valLabel },
            },
          );
        }
        if (!Number.isFinite(rawR)) {
          const valLabel = Number.isNaN(rawR) ? 'NaN' : String(rawR);
          throw new FeluccaError(
            'E_DSP_VERIFY',
            `DSP check "finite" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): right sample at frame ${cursor + i} is ${valLabel}.`,
            {
              pointer: verifyCase.pointer,
              received: { check: 'finite', case: verifyCase.caseName, frame: cursor + i, channel: 'R', value: valLabel },
            },
          );
        }
        left[cursor + i] = Math.fround(rawL * PART_HEADROOM);
        right[cursor + i] = Math.fround(rawR * PART_HEADROOM);
      }

      cursor += chunk;
      remaining -= chunk;
    }
  };

  try {
    part.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "runtime" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): noteOn() threw ${msg}`,
      { pointer: verifyCase.pointer, cause: err },
    );
  }
  renderSpan(0, VERIFY_GATE_FRAMES);

  try {
    part.noteOff(VERIFY_NOTE);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "runtime" failed for engine "${engine.id}" (${verifyCase.caseName}, run ${runLabel}): noteOff() threw ${msg}`,
      { pointer: verifyCase.pointer, cause: err },
    );
  }
  renderSpan(VERIFY_GATE_FRAMES, VERIFY_RELEASE_FRAMES);

  softClipBuffer(left, VERIFY_TOTAL_FRAMES);
  softClipBuffer(right, VERIFY_TOTAL_FRAMES);

  return {
    left,
    right,
    sha256: hashStereoFloat32(left, right),
  };
}

function measureAndCheckCase(
  engine: FeluccaJsEngine,
  verifyCase: VerifyCase,
): PresetVerifyResult {
  const runA = renderSingleRun(engine, verifyCase, 'A');
  const runB = renderSingleRun(engine, verifyCase, 'B');

  let sumSq = 0;
  let sumL = 0;
  let sumR = 0;
  let peakLinear = 0;

  for (let i = 0; i < VERIFY_TOTAL_FRAMES; i++) {
    const l = runA.left[i];
    const r = runA.right[i];
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "finite" failed for engine "${engine.id}" (${verifyCase.caseName}): post-clip sample at frame ${i} is non-finite (L=${l}, R=${r}).`,
        { pointer: verifyCase.pointer },
      );
    }
    sumL += l;
    sumR += r;
    sumSq += l * l + r * r;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peakLinear) peakLinear = al;
    if (ar > peakLinear) peakLinear = ar;
  }

  const rmsLinear = Math.sqrt(sumSq / (VERIFY_TOTAL_FRAMES * 2));
  const rmsDb = rmsLinear > 0 ? 20 * Math.log10(rmsLinear) : Number.NEGATIVE_INFINITY;
  const peakDb = peakLinear > 0 ? 20 * Math.log10(peakLinear) : Number.NEGATIVE_INFINITY;
  const dcOffsetL = sumL / VERIFY_TOTAL_FRAMES;
  const dcOffsetR = sumR / VERIFY_TOTAL_FRAMES;
  const dcOffset = Math.abs(dcOffsetL) >= Math.abs(dcOffsetR) ? dcOffsetL : dcOffsetR;
  const deterministic = runA.sha256 === runB.sha256;

  if (!(rmsDb > MIN_RMS_DB)) {
    const rmsStr = Number.isFinite(rmsDb) ? `${rmsDb.toFixed(2)} dBFS` : '-Infinity dBFS';
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "rms" (silence) failed for engine "${engine.id}" (${verifyCase.caseName}): measured RMS ${rmsStr} <= ${MIN_RMS_DB} dBFS.`,
      {
        pointer: verifyCase.pointer,
        received: { check: 'rms', case: verifyCase.caseName, rmsDb: Number.isFinite(rmsDb) ? rmsDb : null },
        hint: 'Ensure noteOn(60, 100) produces audible stereo output in render(outL, outR, n).',
      },
    );
  }

  if (peakDb > MAX_PEAK_DB) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "peak" failed for engine "${engine.id}" (${verifyCase.caseName}): measured peak ${peakDb.toFixed(3)} dBFS > ${MAX_PEAK_DB.toFixed(1)} dBFS.`,
      {
        pointer: verifyCase.pointer,
        received: { check: 'peak', case: verifyCase.caseName, peakDb },
      },
    );
  }

  if (Math.abs(dcOffset) >= MAX_DC_OFFSET) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "dc" failed for engine "${engine.id}" (${verifyCase.caseName}): measured |dc| = ${Math.abs(dcOffset).toFixed(5)} (L=${dcOffsetL.toFixed(5)}, R=${dcOffsetR.toFixed(5)}) >= ${MAX_DC_OFFSET}.`,
      {
        pointer: verifyCase.pointer,
        received: { check: 'dc', case: verifyCase.caseName, dcOffset, dcOffsetL, dcOffsetR },
        hint: 'Ensure oscillators are zero-centered or apply a DC blocker.',
      },
    );
  }

  if (!deterministic) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DSP check "determinism" failed for engine "${engine.id}" (${verifyCase.caseName}): fresh createPart(${VERIFY_SAMPLE_RATE}) instances produced different SHA-256 digests (${runA.sha256} vs ${runB.sha256}).`,
      {
        pointer: verifyCase.pointer,
        received: { check: 'determinism', case: verifyCase.caseName, sha256A: runA.sha256, sha256B: runB.sha256 },
        hint: 'Remove Math.random() and move all mutable synth state inside createPart(sampleRate).',
      },
    );
  }

  return {
    caseName: verifyCase.caseName,
    presetIndex: verifyCase.presetIndex,
    presetName: verifyCase.presetName,
    frames: VERIFY_TOTAL_FRAMES,
    sampleRate: VERIFY_SAMPLE_RATE,
    rmsDb: Number(rmsDb.toFixed(4)),
    peakDb: Number(peakDb.toFixed(4)),
    dcOffset: Number(dcOffset.toFixed(6)),
    dcOffsetL: Number(dcOffsetL.toFixed(6)),
    dcOffsetR: Number(dcOffsetR.toFixed(6)),
    sha256: runA.sha256,
    deterministic: true,
    finite: true,
    passed: true,
  };
}

export async function verifyJsEngine(
  filePathOrEngine: string | FeluccaJsEngine,
): Promise<VerifyJsEngineReport> {
  const engine =
    typeof filePathOrEngine === 'string'
      ? await loadJsEngine(filePathOrEngine)
      : validateJsEngine(filePathOrEngine);

  const casesToRun: VerifyCase[] = [
    {
      caseName: 'default',
      presetIndex: null,
      presetName: null,
      preset: null,
      pointer: '/params',
    },
    ...engine.presets.map((preset, idx): VerifyCase => ({
      caseName: `preset[${preset.index}]:${preset.name}`,
      presetIndex: preset.index,
      presetName: preset.name,
      preset,
      pointer: `/presets/${idx}`,
    })),
  ];

  const results: PresetVerifyResult[] = [];
  for (const verifyCase of casesToRun) {
    results.push(measureAndCheckCase(engine, verifyCase));
  }

  return {
    ok: true,
    id: engine.id,
    name: engine.name,
    sampleRate: VERIFY_SAMPLE_RATE,
    framesPerCase: VERIFY_TOTAL_FRAMES,
    paramCount: engine.params.length,
    presetCount: engine.presets.length,
    cases: results,
  };
}
