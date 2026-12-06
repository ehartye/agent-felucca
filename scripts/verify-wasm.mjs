#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { P_INDEX, SOFT_CLIP_CEILING } from '../src/engine/types.ts';
import { DEFAULT_WASM_PATH, SAMPLE_RATE, WasmSynthHost } from '../src/wasm/host.ts';
import { exitCodeForError, FeluccaError, formatErrorJson } from '../src/errors.ts';

const PHRASE_FRAMES = 28800; // 0.6s at 48 kHz

function renderPhrase(host, engineIndex, presetIndex) {
  host.reset();
  host.setEngine(0, engineIndex);
  host.loadPreset(0, presetIndex);
  host.setPartMix(0, 32767, 0);

  const left = new Float32Array(PHRASE_FRAMES);
  const right = new Float32Array(PHRASE_FRAMES);

  host.noteOn(0, 48, 110);
  host.renderInto(left, right, 4800, 0);

  host.noteOn(0, 60, 100);
  host.renderInto(left, right, 4800, 4800);

  host.noteOn(0, 67, 90);
  host.renderInto(left, right, 9600, 9600);

  host.allNotesOff(0);
  host.renderInto(left, right, 9600, 19200);

  let peak = 0;
  for (let i = 0; i < PHRASE_FRAMES; i++) {
    const l = left[i];
    const r = right[i];
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw new FeluccaError(
        'E_DSP_VERIFY',
        `Non-finite sample at frame ${i} for engine=${engineIndex} preset=${presetIndex}`,
      );
    }
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  if (peak > SOFT_CLIP_CEILING + 1e-6) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `Peak ${peak} exceeded -1.0 dBFS ceiling (${SOFT_CLIP_CEILING}) for engine=${engineIndex} preset=${presetIndex}`,
    );
  }
  if (peak <= 1e-4) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `Silent output (peak=${peak}) for engine=${engineIndex} preset=${presetIndex}`,
    );
  }

  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return { sha256: hash.digest('hex'), peak };
}

function verifyDrumChoke(host, drumIdx) {
  host.reset();
  host.setEngine(0, drumIdx);
  host.loadPreset(0, 0);
  host.setParam(0, P_INDEX.E6, 115); // long HATDC
  host.noteOn(0, 46, 124); // OHH
  host.render(2400);
  const unchoked = host.render(7200);
  let unchokedRms = 0;
  for (let i = 2400; i < 7200; i++) {
    unchokedRms += unchoked.left[i] * unchoked.left[i];
  }
  unchokedRms = Math.sqrt(unchokedRms / 4800);

  host.reset();
  host.setEngine(0, drumIdx);
  host.loadPreset(0, 0);
  host.setParam(0, P_INDEX.E6, 115);
  host.noteOn(0, 46, 124); // OHH
  host.render(2400);
  host.noteOn(0, 42, 1); // quiet CHH chokes active OHH
  const choked = host.render(7200);
  let chokedRms = 0;
  for (let i = 2400; i < 7200; i++) {
    chokedRms += choked.left[i] * choked.left[i];
  }
  chokedRms = Math.sqrt(chokedRms / 4800);

  if (!(unchokedRms > 0.008) || !(chokedRms < unchokedRms * 0.08) || !(chokedRms < 1e-3)) {
    throw new FeluccaError(
      'E_DSP_VERIFY',
      `DRUM CHH->OHH choke check failed (unchokedRms=${unchokedRms}, chokedRms=${chokedRms})`,
    );
  }
}

async function main() {
  const wasmPath = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : DEFAULT_WASM_PATH;
  const wasmBytes = readFileSync(wasmPath);

  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new FeluccaError(
      'E_WASM',
      `Expected 0 WASM imports, found ${imports.length}`,
    );
  }

  const hostA = await WasmSynthHost.create({ wasmBytes });
  const hostB = hostA.clone();

  if (hostA.sampleRate !== SAMPLE_RATE) {
    throw new FeluccaError('E_WASM', `Expected sample rate ${SAMPLE_RATE}, got ${hostA.sampleRate}`);
  }
  if (hostA.engineCount !== 9) {
    throw new FeluccaError('E_WASM', `Expected 9 engines, got ${hostA.engineCount}`);
  }

  const engines = hostA.getEngines();
  const expectedNames = ['ANALOG', 'PHASE', 'LOFI', 'TRIO', 'WHEEL', 'NOISE', 'FM6', 'PHYS', 'DRUM'];
  const actualNames = engines.map((e) => e.name);
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new FeluccaError(
      'E_WASM',
      `Unexpected engine list: ${actualNames.join(', ')}`,
    );
  }

  // Verify dynamic metadata changes via fl_part_param_meta_json across ANALOG, LOFI, NOISE, PHYS
  hostA.reset();
  hostA.setEngine(0, 0); // ANALOG
  hostA.setParam(0, P_INDEX.E0, 5); // SYNC
  const analogSyncMeta = hostA.getPartParamMeta(0);
  if (analogSyncMeta[1]?.label !== 'SYNC') {
    throw new FeluccaError('E_WASM', 'Dynamic metadata failed for ANALOG SYNC mode');
  }

  hostA.setEngine(0, 2); // LOFI
  hostA.setParam(0, P_INDEX.E0, 4); // STEP
  hostA.setParam(0, P_INDEX.E1, 4); // WRAM
  const lofiDynamicMeta = hostA.getPartParamMeta(0);
  if (lofiDynamicMeta[2]?.label !== 'WAV#' || lofiDynamicMeta[3]?.label !== 'DCY') {
    throw new FeluccaError('E_WASM', 'Dynamic metadata failed for LOFI STEP/WRAM mode');
  }

  hostA.setEngine(0, 5); // NOISE
  hostA.setParam(0, P_INDEX.E0, 2); // LFSR
  const noiseDynamicMeta = hostA.getPartParamMeta(0);
  if (noiseDynamicMeta[5]?.label !== 'LEN' || noiseDynamicMeta[7]?.label !== 'CLK') {
    throw new FeluccaError('E_WASM', 'Dynamic metadata failed for NOISE LFSR mode');
  }

  hostA.setEngine(0, 7); // PHYS
  const expectedPhysLabels = ['STIFF', 'PRESS', 'INHRM', 'COUPLE'];
  for (let mode = 0; mode < 4; mode++) {
    hostA.setParam(0, P_INDEX.E0, mode);
    const physMeta = hostA.getPartParamMeta(0);
    if (
      physMeta[1]?.label !== expectedPhysLabels[mode] ||
      physMeta[1]?.min !== 0 ||
      physMeta[1]?.max !== 127
    ) {
      throw new FeluccaError('E_WASM', `Dynamic metadata failed for PHYS mode ${mode}`);
    }
  }

  // Verify every preset twice across two isolated instances
  const presets = [];
  let maxPeak = 0;
  for (let ei = 0; ei < engines.length; ei++) {
    const eng = engines[ei];
    for (let pi = 0; pi < eng.presets.length; pi++) {
      const runA = renderPhrase(hostA, ei, pi);
      const runB = renderPhrase(hostB, ei, pi);
      if (runA.sha256 !== runB.sha256) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `Non-deterministic render for ${eng.id}/${pi} (${eng.presets[pi].name})`,
        );
      }
      if (runA.peak > maxPeak) {
        maxPeak = runA.peak;
      }
      presets.push({
        engine: eng.id,
        presetIndex: pi,
        presetName: eng.presets[pi].name,
        sha256: runA.sha256,
        peak: Number(runA.peak.toFixed(6)),
      });
    }
  }

  if (presets.length !== 54) {
    throw new FeluccaError('E_WASM', `Expected 54 presets, got ${presets.length}`);
  }

  // Verify WHEEL determinism across consecutive fl_reset calls on same host
  const wheelFirst = renderPhrase(hostA, 4, 2);
  const wheelSecond = renderPhrase(hostA, 4, 2);
  if (wheelFirst.sha256 !== wheelSecond.sha256) {
    throw new FeluccaError('E_DSP_VERIFY', 'WHEEL state leaked across fl_reset()');
  }

  // Verify DRUM CHH -> OHH choke
  verifyDrumChoke(hostA, 8);

  process.stdout.write(
    JSON.stringify({
      ok: true,
      wasmPath,
      bytes: wasmBytes.byteLength,
      imports: imports.length,
      sampleRate: hostA.sampleRate,
      engineCount: hostA.engineCount,
      engines: actualNames,
      presetCount: presets.length,
      maxPeak: Number(maxPeak.toFixed(6)),
      maxPeakDb: Number((20 * Math.log10(maxPeak)).toFixed(3)),
      ceilingDb: -1.0,
      dynamicMetadataVerified: true,
      wheelResetVerified: true,
      drumChokeVerified: true,
    }) + '\n',
  );
}

main().catch((err) => {
  process.stderr.write(`${formatErrorJson(err)}\n`);
  process.exit(exitCodeForError(err));
});
