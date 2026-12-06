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

  runExtendedContractChecks(engine, casesToRun);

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

function applyVerifyCaseParams(
  engine: FeluccaJsEngine,
  part: ReturnType<FeluccaJsEngine['createPart']>,
  verifyCase: VerifyCase,
): void {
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
}

function runExtendedContractChecks(
  engine: FeluccaJsEngine,
  casesToRun: readonly VerifyCase[],
): void {
  const defaultCase = casesToRun[0];

  // 1. Additive accumulation check (+= vs = overwrite)
  {
    const ACCUM_LEN = 64;
    const IDLE_OFFSET_L = 0.125;
    const IDLE_OFFSET_R = -0.125;
    const idlePart = engine.createPart(VERIFY_SAMPLE_RATE);
    applyVerifyCaseParams(engine, idlePart, defaultCase);
    const idleL = new Float32Array(ACCUM_LEN).fill(IDLE_OFFSET_L);
    const idleR = new Float32Array(ACCUM_LEN).fill(IDLE_OFFSET_R);
    try {
      idlePart.render(idleL, idleR, ACCUM_LEN);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "accumulation" failed for engine "${engine.id}": idle render() threw ${msg}`,
        { pointer: '/createPart/render', cause: err },
      );
    }
    for (let i = 0; i < ACCUM_LEN; i++) {
      if (
        !Number.isFinite(idleL[i]) ||
        !Number.isFinite(idleR[i]) ||
        Math.abs(idleL[i] - IDLE_OFFSET_L) > 1e-3 ||
        Math.abs(idleR[i] - IDLE_OFFSET_R) > 1e-3
      ) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "accumulation" failed for engine "${engine.id}": render() overwrote pre-filled buffer at frame ${i} while idle (expected += onto ${IDLE_OFFSET_L}/${IDLE_OFFSET_R}, got L=${idleL[i]}, R=${idleR[i]}).`,
          {
            pointer: '/createPart/render',
            received: { check: 'accumulation', frame: i, left: idleL[i], right: idleR[i] },
            hint: 'Accumulate into outL[i] += sampleL and outR[i] += sampleR instead of overwriting with =.',
          },
        );
      }
    }

    const ACTIVE_OFFSET_L = 0.25;
    const ACTIVE_OFFSET_R = -0.25;
    const partZero = engine.createPart(VERIFY_SAMPLE_RATE);
    const partOff = engine.createPart(VERIFY_SAMPLE_RATE);
    applyVerifyCaseParams(engine, partZero, defaultCase);
    applyVerifyCaseParams(engine, partOff, defaultCase);
    partZero.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);
    partOff.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);

    const zeroL = new Float32Array(ACCUM_LEN);
    const zeroR = new Float32Array(ACCUM_LEN);
    const offL = new Float32Array(ACCUM_LEN).fill(ACTIVE_OFFSET_L);
    const offR = new Float32Array(ACCUM_LEN).fill(ACTIVE_OFFSET_R);
    partZero.render(zeroL, zeroR, ACCUM_LEN);
    partOff.render(offL, offR, ACCUM_LEN);

    for (let i = 0; i < ACCUM_LEN; i++) {
      const diffL = offL[i] - zeroL[i];
      const diffR = offR[i] - zeroR[i];
      if (
        !Number.isFinite(diffL) ||
        !Number.isFinite(diffR) ||
        Math.abs(diffL - ACTIVE_OFFSET_L) > 1e-3 ||
        Math.abs(diffR - ACTIVE_OFFSET_R) > 1e-3
      ) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "accumulation" failed for engine "${engine.id}": active render() overwrote pre-filled buffer at frame ${i} instead of accumulating with +=.`,
          {
            pointer: '/createPart/render',
            received: { check: 'accumulation', frame: i, diffL, diffR },
            hint: 'Use outL[i] += sampleL and outR[i] += sampleR so multiple tracks/voices sum cleanly.',
          },
        );
      }
    }
  }

  // 2. Bounds canary past odd block size n = 137 on Float32Array(200)
  {
    const BUF_LEN = 200;
    const ODD_N = 137;
    const CANARY = 12345.0;
    const canaryPart = engine.createPart(VERIFY_SAMPLE_RATE);
    applyVerifyCaseParams(engine, canaryPart, defaultCase);
    canaryPart.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);

    const bufL = new Float32Array(BUF_LEN);
    const bufR = new Float32Array(BUF_LEN);
    bufL.fill(CANARY, ODD_N);
    bufR.fill(CANARY, ODD_N);

    try {
      canaryPart.render(bufL, bufR, ODD_N);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "bounds" failed for engine "${engine.id}": render(outL, outR, ${ODD_N}) threw ${msg}`,
        { pointer: '/createPart/render', cause: err },
      );
    }

    for (let i = 0; i < ODD_N; i++) {
      if (!Number.isFinite(bufL[i]) || !Number.isFinite(bufR[i])) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "bounds" failed for engine "${engine.id}": non-finite sample at frame ${i} for odd block size n=${ODD_N}.`,
          { pointer: '/createPart/render' },
        );
      }
    }
    for (let i = ODD_N; i < BUF_LEN; i++) {
      if (bufL[i] !== CANARY || bufR[i] !== CANARY) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "bounds" (canary) failed for engine "${engine.id}": render(outL, outR, ${ODD_N}) modified buffer at index ${i} >= n (L=${bufL[i]}, R=${bufR[i]}).`,
          {
            pointer: '/createPart/render',
            received: { check: 'bounds', index: i, n: ODD_N, left: bufL[i], right: bufR[i] },
            hint: 'Loop strictly over 0 .. n - 1 rather than outL.length.',
          },
        );
      }
    }
  }

  // 3. allNotesOff() silence recovery across default and presets (0.2s gate + 2.5s decay, final 0.1s < -60 dBFS)
  {
    const GATE_FRAMES = 9600; // 0.2 s
    const DECAY_FRAMES = 120000; // 2.5 s
    const TAIL_WINDOW = 4800; // final 0.1 s
    const blockL = new Float32Array(VERIFY_BLOCK_SIZE);
    const blockR = new Float32Array(VERIFY_BLOCK_SIZE);

    for (const verifyCase of casesToRun) {
      const part = engine.createPart(VERIFY_SAMPLE_RATE);
      applyVerifyCaseParams(engine, part, verifyCase);
      part.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);

      let remGate = GATE_FRAMES;
      while (remGate > 0) {
        const chunk = Math.min(remGate, VERIFY_BLOCK_SIZE);
        blockL.fill(0, 0, chunk);
        blockR.fill(0, 0, chunk);
        part.render(blockL, blockR, chunk);
        remGate -= chunk;
      }

      try {
        part.allNotesOff();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "allNotesOff" failed for engine "${engine.id}" (${verifyCase.caseName}): allNotesOff() threw ${msg}`,
          { pointer: '/createPart/allNotesOff', cause: err },
        );
      }

      let cursor = 0;
      let tailSumSq = 0;
      const tailStart = DECAY_FRAMES - TAIL_WINDOW;
      while (cursor < DECAY_FRAMES) {
        const chunk = Math.min(DECAY_FRAMES - cursor, VERIFY_BLOCK_SIZE);
        blockL.fill(0, 0, chunk);
        blockR.fill(0, 0, chunk);
        part.render(blockL, blockR, chunk);
        for (let i = 0; i < chunk; i++) {
          const sl = blockL[i];
          const sr = blockR[i];
          if (!Number.isFinite(sl) || !Number.isFinite(sr)) {
            throw new FeluccaError(
              'E_DSP_VERIFY',
              `DSP check "allNotesOff" failed for engine "${engine.id}" (${verifyCase.caseName}): non-finite sample during release at frame ${cursor + i}.`,
              { pointer: '/createPart/allNotesOff' },
            );
          }
          if (cursor + i >= tailStart) {
            const hl = sl * PART_HEADROOM;
            const hr = sr * PART_HEADROOM;
            tailSumSq += hl * hl + hr * hr;
          }
        }
        cursor += chunk;
      }

      const tailRmsLinear = Math.sqrt(tailSumSq / (TAIL_WINDOW * 2));
      const tailRmsDb =
        tailRmsLinear > 0 ? 20 * Math.log10(tailRmsLinear) : Number.NEGATIVE_INFINITY;
      if (tailRmsDb >= MIN_RMS_DB) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `DSP check "allNotesOff" (silence recovery) failed for engine "${engine.id}" (${verifyCase.caseName}): final 0.1s RMS after 2.5s decay is ${tailRmsDb.toFixed(2)} dBFS >= ${MIN_RMS_DB} dBFS.`,
          {
            pointer: '/createPart/allNotesOff',
            received: { check: 'allNotesOff', case: verifyCase.caseName, tailRmsDb },
            hint: 'Ensure allNotesOff() transitions all active voices to release/idle so audio decays to silence.',
          },
        );
      }
    }
  }

  // 4. Polyphony & >8-voice stealing stability (4-note chord + 6 stolen notes over 0.5s with P_MONO = 0)
  {
    const POLY_TOTAL_FRAMES = 24000; // 0.5 s
    const HALF_FRAMES = 12000; // 0.25 s
    const CHORD_NOTES = [60, 64, 67, 71];
    const STEAL_NOTES = [48, 52, 55, 72, 76, 79];

    const renderPolyOrMono = (polyMode: boolean): { left: Float32Array; right: Float32Array; rawHash: string } => {
      const part = engine.createPart(VERIFY_SAMPLE_RATE);
      applyVerifyCaseParams(engine, part, defaultCase);
      part.setParam(P_INDEX.MONO, polyMode ? 0 : 1);

      const left = new Float32Array(POLY_TOTAL_FRAMES);
      const right = new Float32Array(POLY_TOTAL_FRAMES);
      const blockL = new Float32Array(VERIFY_BLOCK_SIZE);
      const blockR = new Float32Array(VERIFY_BLOCK_SIZE);

      const stepSpan = (start: number, count: number): void => {
        let rem = count;
        let pos = start;
        while (rem > 0) {
          const chunk = Math.min(rem, VERIFY_BLOCK_SIZE);
          blockL.fill(0, 0, chunk);
          blockR.fill(0, 0, chunk);
          part.render(blockL, blockR, chunk);
          for (let i = 0; i < chunk; i++) {
            const rawL = blockL[i];
            const rawR = blockR[i];
            if (!Number.isFinite(rawL) || !Number.isFinite(rawR)) {
              throw new FeluccaError(
                'E_DSP_VERIFY',
                `DSP check "polyphony" failed for engine "${engine.id}": non-finite sample during voice-stealing stress at frame ${pos + i}.`,
                { pointer: '/createPart/noteOn' },
              );
            }
            left[pos + i] = Math.fround(rawL * PART_HEADROOM);
            right[pos + i] = Math.fround(rawR * PART_HEADROOM);
          }
          pos += chunk;
          rem -= chunk;
        }
      };

      if (polyMode) {
        for (const n of CHORD_NOTES) {
          part.noteOn(n, VERIFY_VELOCITY);
        }
        stepSpan(0, HALF_FRAMES);
        for (const n of STEAL_NOTES) {
          part.noteOn(n, VERIFY_VELOCITY);
        }
        stepSpan(HALF_FRAMES, POLY_TOTAL_FRAMES - HALF_FRAMES);
      } else {
        part.noteOn(VERIFY_NOTE, VERIFY_VELOCITY);
        stepSpan(0, POLY_TOTAL_FRAMES);
      }

      const rawHash = hashStereoFloat32(left, right);
      softClipBuffer(left, POLY_TOTAL_FRAMES);
      softClipBuffer(right, POLY_TOTAL_FRAMES);
      return { left, right, rawHash };
    };

    let polyOut: { left: Float32Array; right: Float32Array; rawHash: string };
    let monoOut: { left: Float32Array; right: Float32Array; rawHash: string };
    try {
      polyOut = renderPolyOrMono(true);
      monoOut = renderPolyOrMono(false);
    } catch (err) {
      if (err instanceof FeluccaError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "polyphony" (voice stealing) failed for engine "${engine.id}": threw ${msg}`,
        {
          pointer: '/createPart/noteOn',
          cause: err,
          hint: 'Bound voice allocation to MAX_VOICES (e.g. 8) and steal oldest/quietest voice instead of overflowing.',
        },
      );
    }

    let polySumSq = 0;
    let polyPeak = 0;
    for (let i = 0; i < POLY_TOTAL_FRAMES; i++) {
      const l = polyOut.left[i];
      const r = polyOut.right[i];
      polySumSq += l * l + r * r;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > polyPeak) polyPeak = al;
      if (ar > polyPeak) polyPeak = ar;
    }
    const polyRmsLinear = Math.sqrt(polySumSq / (POLY_TOTAL_FRAMES * 2));
    const polyRmsDb = polyRmsLinear > 0 ? 20 * Math.log10(polyRmsLinear) : Number.NEGATIVE_INFINITY;
    const polyPeakDb = polyPeak > 0 ? 20 * Math.log10(polyPeak) : Number.NEGATIVE_INFINITY;

    if (!(polyRmsDb > MIN_RMS_DB) || polyPeakDb > MAX_PEAK_DB) {
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "polyphony" failed for engine "${engine.id}": polyphonic chord/steal output out of bounds (rmsDb=${polyRmsDb}, peakDb=${polyPeakDb}).`,
        { pointer: '/createPart/noteOn' },
      );
    }

    if (polyOut.rawHash === monoOut.rawHash) {
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `DSP check "polyphony" failed for engine "${engine.id}": 10-note polyphonic chord + voice-stealing sequence produced identical output to single-note mono.`,
        {
          pointer: '/createPart/noteOn',
          hint: 'Ensure noteOn(note, vel) honors note pitch and P_MONO=0 allocates/steals voices cleanly.',
        },
      );
    }
  }
}
