// SPDX-License-Identifier: MIT
// Pure Node 24 static GitHub Pages showcase builder for agent-felucca.
// Renders real 48 kHz WAVs directly from repo recipes via runtime/wasm/felucca.wasm + custom JS engine.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineRegistry } from '../src/engine/registry.ts';
import { loadJsEngine } from '../src/engine-sdk/loader.ts';
import { verifyJsEngine } from '../src/engine-sdk/verify.ts';
import { renderFileToWav } from '../src/render/render.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const DEFAULT_SITE_DIST = join(REPO_ROOT, 'site', 'dist');

const CUSTOM_ENGINE_REL = 'examples/showcase/crystal-marimba.engine.mjs';

const PATTERN_ENTRIES = [
  {
    id: 'synth-quartet',
    title: 'Synth Quartet',
    description: 'Four built-in WASM engines layered with swing and filter-cutoff parameter locks: ANALOG acid bass, PHASE bells, TRIO arp lead, and WHEEL flute chords.',
    recipeRel: 'examples/synth-quartet.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/synth-quartet.pattern.json --out quartet.wav --manifest',
  },
  {
    id: 'midnight-acid',
    title: 'Midnight Acid 303',
    description: 'Resonant ANALOG SAW/SYNC step locks paired with TRIO sub bass, PHASE wire stabs, and NOISE META/LFSR step-locked percussion.',
    recipeRel: 'examples/showcase/midnight-acid.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/midnight-acid.pattern.json --out midnight-acid.wav --manifest',
  },
  {
    id: 'pocket-chiptune',
    title: 'Pocket Chiptune',
    description: '8-bit LOFI pulse lead and wave bass driven by TRIO chip choir chords and NOISE arcade percussion at 134 BPM.',
    recipeRel: 'examples/showcase/pocket-chiptune.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/pocket-chiptune.pattern.json --out pocket-chiptune.wav --manifest',
  },
  {
    id: 'cathedral-tonewheel',
    title: 'Cathedral Tonewheel',
    description: 'WHEEL gospel rotary chords with SLOW-to-FAST speed locks, JAZZ PERC lead, PHASE resonant chime, and ANALOG sub bass.',
    recipeRel: 'examples/showcase/cathedral-tonewheel.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/cathedral-tonewheel.pattern.json --out cathedral-tonewheel.wav --manifest',
  },
  {
    id: 'neon-groovebox',
    title: 'Neon Groovebox 909',
    description: 'Full 4-track groovebox: DRUM Club 909 beat with hi-hat choke, FM6 DX slap bass, tempo-synced LFO ANALOG acid lead, and PHASE chords into stereo delay & reverb.',
    recipeRel: 'examples/showcase/neon-groovebox.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/neon-groovebox.pattern.json --out neon-groovebox.wav --manifest',
  },
  {
    id: 'silk-road-resonator',
    title: 'Silk Road Resonator',
    description: 'Modal groovebox showcase: plucked PHYS Koto waveguide, warm WHEEL reed harmonium with vibrato LFO, FM6 Glass Bells, and DRUM Electro percussion in hall reverb.',
    recipeRel: 'examples/showcase/silk-road-resonator.pattern.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/silk-road-resonator.pattern.json --out silk-road-resonator.wav --manifest',
  },
  {
    id: 'crystal-marimba',
    title: 'Crystal Marimba + WASM Trio',
    description: 'Zero-C-compiler custom Float32 JS engine (crystal-marimba) mixed natively alongside compiled WASM ANALOG sub bass and WHEEL flute.',
    recipeRel: 'examples/showcase/crystal-marimba.pattern.json',
    engineRel: CUSTOM_ENGINE_REL,
    customEngine: 'crystal-marimba',
    cliCommand:
      'node scripts/felucca.mjs render examples/showcase/crystal-marimba.pattern.json --engine examples/showcase/crystal-marimba.engine.mjs --out crystal-marimba.wav --manifest',
  },
];

const SPOTLIGHT_ENTRIES = [
  {
    id: 'spot-analog',
    title: 'ANALOG · Sync Lead',
    description: 'PolyBLEP virtual analog oscillator with hard-sync mode, resonant SVF filter envelope, and drive.',
    recipeRel: 'examples/showcase/spot-analog.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-analog.patch.json --out spot-analog.wav',
  },
  {
    id: 'spot-phase',
    title: 'PHASE · Resonant PD Bell',
    description: 'Casio CZ-inspired phase distortion synthesis with resonant saw waveform and wavefolder.',
    recipeRel: 'examples/showcase/spot-phase.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-phase.patch.json --out spot-phase.wav',
  },
  {
    id: 'spot-lofi',
    title: 'LOFI · 4-Bit Chip Arp',
    description: 'Retro 4-bit/8-bit wavetable & pulse chiptune voice with built-in minor arpeggiator.',
    recipeRel: 'examples/showcase/spot-lofi.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-lofi.patch.json --out spot-lofi.wav',
  },
  {
    id: 'spot-trio',
    title: 'TRIO · 3-Osc Hard Sync',
    description: 'Three-oscillator detuned interval stack with hard sync and multimode filter.',
    recipeRel: 'examples/showcase/spot-trio.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-trio.patch.json --out spot-trio.wav',
  },
  {
    id: 'spot-wheel',
    title: 'WHEEL · Tonewheel Rotary',
    description: 'Drawbar tonewheel organ with harmonic percussion, key click, overdrive, and rotary speaker.',
    recipeRel: 'examples/showcase/spot-wheel.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-wheel.patch.json --out spot-wheel.wav',
  },
  {
    id: 'spot-noise',
    title: 'NOISE · Metallic Resonator',
    description: 'Clocked metallic noise generator with key-tracked resonant filter for percussion and textures.',
    recipeRel: 'examples/showcase/spot-noise.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-noise.patch.json --out spot-noise.wav',
  },
  {
    id: 'spot-fm6',
    title: 'FM6 · Electric Piano Chorus',
    description: 'Clean-room 6-operator phase-modulation synth with subtle pitch vibrato LFO and stereo chorus/reverb sends.',
    recipeRel: 'examples/showcase/spot-fm6.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-fm6.patch.json --out spot-fm6.wav',
  },
  {
    id: 'spot-phys',
    title: 'PHYS · Plucked Koto Waveguide',
    description: 'Waveguide & modal physical modeling synth with pick-position comb, dispersion stiffness, and resonant body.',
    recipeRel: 'examples/showcase/spot-phys.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-phys.patch.json --out spot-phys.wav',
  },
  {
    id: 'spot-drum',
    title: 'DRUM · Club 909 Choke Groove',
    description: '8-voice synthesized drum kit using named drum note aliases with automatic closed/open hi-hat choke.',
    recipeRel: 'examples/showcase/spot-drum.patch.json',
    cliCommand: 'node scripts/felucca.mjs render examples/showcase/spot-drum.patch.json --out spot-drum.wav',
  },
];

/**
 * @param {string} filePath
 */
function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Compute downsampled peak waveform bins from a 44-byte stereo PCM16 RIFF/WAVE file.
 * @param {string} wavPath
 * @param {number} bins
 */
function computePcm16Peaks(wavPath, bins = 120) {
  const buf = readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error(`Invalid WAV file: ${wavPath}`);
  }
  const channels = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  if (bits !== 16 || channels < 1) {
    throw new Error(`Expected PCM16 WAV for peak extraction, got ${bits}-bit ${channels}ch`);
  }
  const dataBytes = buf.readUInt32LE(40);
  const frameStride = channels * 2;
  const totalFrames = Math.floor(Math.min(dataBytes, buf.length - 44) / frameStride);
  const peaks = [];
  let maxPeak = 1e-6;

  for (let b = 0; b < bins; b++) {
    const start = Math.floor((b / bins) * totalFrames);
    const end = Math.max(start + 1, Math.floor(((b + 1) / bins) * totalFrames));
    let binMax = 0;
    for (let f = start; f < end && f < totalFrames; f++) {
      const off = 44 + f * frameStride;
      for (let c = 0; c < channels; c++) {
        const s = Math.abs(buf.readInt16LE(off + c * 2)) / 32768;
        if (s > binMax) binMax = s;
      }
    }
    if (binMax > maxPeak) maxPeak = binMax;
    peaks.push(binMax);
  }

  return peaks.map((p) => Number((p / maxPeak).toFixed(4)));
}

/**
 * @param {string} outDir
 */
function assertGuardedOutputDir(outDir) {
  const absOut = resolve(outDir);
  if (absOut === REPO_ROOT || absOut === resolve(REPO_ROOT, 'site')) {
    throw new Error(`Refusing to overwrite protected directory: ${absOut}`);
  }
  if (existsSync(absOut)) {
    const st = lstatSync(absOut);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write into symlinked output directory: ${absOut}`);
    }
  }
  return absOut;
}

/**
 * Build the static GitHub Pages showcase into outDir.
 * @param {{ outDir?: string }} [options]
 */
export async function buildSite(options = {}) {
  const outDir = assertGuardedOutputDir(options.outDir ?? DEFAULT_SITE_DIST);

  // Recreate clean output structure
  rmSync(outDir, { recursive: true, force: true });
  const mediaDir = join(outDir, 'media');
  const recipesDir = join(outDir, 'recipes');
  const wasmDir = join(outDir, 'wasm');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(recipesDir, { recursive: true });
  mkdirSync(wasmDir, { recursive: true });

  // Verify custom showcase JS engine before rendering
  const customEngineAbs = join(REPO_ROOT, CUSTOM_ENGINE_REL);
  const customVerify = await verifyJsEngine(customEngineAbs);
  if (!customVerify.ok) {
    throw new Error(`Custom showcase engine failed DSP verification: ${CUSTOM_ENGINE_REL}`);
  }

  // Copy static assets, WASM binary, license, and .nojekyll
  for (const staticName of ['index.html', 'style.css', 'app.js', 'wasm-browser.js']) {
    copyFileSync(join(REPO_ROOT, 'site', staticName), join(outDir, staticName));
  }
  const srcWasmPath = join(REPO_ROOT, 'runtime', 'wasm', 'felucca.wasm');
  const dstWasmPath = join(wasmDir, 'felucca.wasm');
  copyFileSync(srcWasmPath, dstWasmPath);
  copyFileSync(join(REPO_ROOT, 'LICENSE'), join(outDir, 'LICENSE'));
  writeFileSync(join(outDir, '.nojekyll'), '', 'utf8');

  // Live browser host: real-time felucca.wasm from an AudioWorklet, plus its keyboard demo page.
  const liveDir = join(outDir, 'live');
  mkdirSync(liveDir, { recursive: true });
  for (const liveName of ['felucca-live.js', 'felucca-live.d.ts', 'felucca-live-worklet.js', 'index.html']) {
    copyFileSync(join(REPO_ROOT, 'runtime', 'browser', liveName), join(liveDir, liveName));
  }

  // Copy custom engine source module for visitor download
  const customEngineFilename = basename(customEngineAbs);
  copyFileSync(customEngineAbs, join(recipesDir, customEngineFilename));

  // Shared registry with 9 WASM engines + crystal-marimba
  const registry = await EngineRegistry.create();
  const customEngine = await loadJsEngine(customEngineAbs);
  registry.registerJsEngine(customEngine);

  /**
   * @param {ReadonlyArray<{ id: string, title: string, description: string, recipeRel: string, engineRel?: string, customEngine?: string, cliCommand: string }>} entries
   */
  async function renderCollection(entries) {
    const items = [];
    for (const entry of entries) {
      const recipeAbs = join(REPO_ROOT, entry.recipeRel);
      const recipeFilename = basename(recipeAbs);
      const dstRecipePath = join(recipesDir, recipeFilename);
      copyFileSync(recipeAbs, dstRecipePath);

      const wavFilename = `${entry.id}.wav`;
      const wavAbs = join(mediaDir, wavFilename);

      const rendered = renderFileToWav(recipeAbs, wavAbs, registry, {
        format: 'pcm16',
        manifest: false,
      });

      if (!rendered.metrics.nonSilent || rendered.metrics.clippedSamples > 0 || rendered.metrics.samplePeakDb > -1.0) {
        throw new Error(
          `Showcase render QA failed for ${entry.id}: peak=${rendered.metrics.samplePeakDb}, clipped=${rendered.metrics.clippedSamples}, nonSilent=${rendered.metrics.nonSilent}`,
        );
      }

      const peaks = computePcm16Peaks(wavAbs, 120);
      const uniqueEngines = [...new Set(rendered.document.engines)];
      const uniquePresets = [...new Set(rendered.document.presets.filter(Boolean))];

      items.push({
        id: entry.id,
        title: entry.title,
        description: entry.description,
        schema: rendered.document.schema,
        engines: uniqueEngines,
        presets: uniquePresets,
        customEngine: entry.customEngine ?? null,
        bpm: rendered.document.bpm,
        tracks: rendered.document.tracks,
        durationSec: rendered.metrics.durationSec,
        sampleRate: rendered.metrics.sampleRate,
        channels: rendered.metrics.channels,
        format: rendered.metrics.format,
        samplePeakDb: rendered.metrics.samplePeakDb,
        rmsDb: rendered.metrics.rmsDb,
        audioUrl: `./media/${wavFilename}`,
        audioSha256: rendered.metrics.sha256,
        recipeUrl: `./recipes/${recipeFilename}`,
        recipeSha256: sha256File(dstRecipePath),
        engineModuleUrl: entry.engineRel ? `./recipes/${customEngineFilename}` : null,
        cliCommand: entry.cliCommand,
        peaks,
      });
    }
    return items;
  }

  const patterns = await renderCollection(PATTERN_ENTRIES);
  const spotlights = await renderCollection(SPOTLIGHT_ENTRIES);

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const catalog = {
    name: pkg.name,
    version: pkg.version,
    wasmUrl: './wasm/felucca.wasm',
    wasmSha256: sha256File(dstWasmPath),
    wasmBytes: lstatSync(dstWasmPath).size,
    patterns,
    spotlights,
  };

  writeFileSync(join(outDir, 'catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');

  const check = verifySiteDist(outDir);
  if (!check.ok) {
    throw new Error(`Static site verification failed:\n- ${check.errors.join('\n- ')}`);
  }

  return { outDir, catalog, check };
}

/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const SENSITIVE_PATTERNS = [
  ['Windows user home path', /[a-z]:[\\/]+users[\\/]/i],
  ['macOS user home path', /\/Users\/[a-z0-9._-]+/],
  ['Linux user home path', /\/home\/[a-z0-9._-]+/],
  ['GPL-3 SPDX header', /SPDX-License-Identifier:\s*GPL-3/i],
];

/**
 * Verify built static site output: required files, WASM identity, relative links, zero host paths.
 * @param {string} outDir
 */
export function verifySiteDist(outDir) {
  const errors = [];
  const absOut = resolve(outDir);

  for (const req of ['.nojekyll', 'LICENSE', 'index.html', 'style.css', 'app.js', 'wasm-browser.js', 'catalog.json', 'wasm/felucca.wasm', 'live/felucca-live.js', 'live/felucca-live-worklet.js', 'live/index.html']) {
    if (!existsSync(join(absOut, req))) {
      errors.push(`Missing required file: ${req}`);
    }
  }

  // Verify WASM binary matches runtime/wasm/felucca.wasm byte-for-byte
  const srcWasm = join(REPO_ROOT, 'runtime', 'wasm', 'felucca.wasm');
  const dstWasm = join(absOut, 'wasm', 'felucca.wasm');
  if (existsSync(srcWasm) && existsSync(dstWasm)) {
    if (sha256File(srcWasm) !== sha256File(dstWasm)) {
      errors.push('site/dist/wasm/felucca.wasm SHA-256 differs from runtime/wasm/felucca.wasm');
    }
  }

  // Verify catalog URLs resolve strictly inside outDir as relative ./ paths
  const catalogPath = join(absOut, 'catalog.json');
  if (existsSync(catalogPath)) {
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    const allItems = [...(catalog.patterns ?? []), ...(catalog.spotlights ?? [])];
    for (const item of allItems) {
      for (const field of ['audioUrl', 'recipeUrl', 'engineModuleUrl']) {
        const val = item[field];
        if (!val) continue;
        if (!val.startsWith('./') || val.includes('..')) {
          errors.push(`Non-relative URL in catalog (${item.id}.${field}): ${val}`);
          continue;
        }
        const resolved = join(absOut, val.slice(2));
        if (!existsSync(resolved)) {
          errors.push(`Broken catalog asset (${item.id}.${field}): ${val}`);
        }
      }
    }
  }

  // Verify index.html uses no external stylesheet/script/font URLs
  const htmlPath = join(absOut, 'index.html');
  if (existsSync(htmlPath)) {
    const html = readFileSync(htmlPath, 'utf8');
    const externalAssetMatches = html.match(/<(?:script|link)[^>]+(?:src|href)="https?:\/\//gi) ?? [];
    for (const hit of externalAssetMatches) {
      errors.push(`External script/stylesheet URL forbidden in index.html: ${hit}`);
    }
  }

  // Walk every text file in outDir and ensure no host/machine paths leaked (including JSON-escaped backslashes)
  /**
   * @param {string} dir
   */
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        errors.push(`Symlink forbidden in Pages artifact: ${full}`);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (/\.(wav|wasm|png|ico)$/i.test(entry.name)) continue;
      const raw = readFileSync(full, 'utf8');
      const normalized = raw.replace(/\\\\/g, '\\');
      for (const [label, re] of SENSITIVE_PATTERNS) {
        if (re.test(normalized)) {
          errors.push(`Hygiene violation (${label}) in ${entry.name}`);
        }
      }
    }
  }

  if (existsSync(absOut)) {
    walk(absOut);
  }

  return { ok: errors.length === 0, errors };
}

// CLI entrypoint
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : DEFAULT_SITE_DIST;
  const result = await buildSite({ outDir });
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      outDir: result.outDir,
      wasmBytes: result.catalog.wasmBytes,
      wasmSha256: result.catalog.wasmSha256,
      patterns: result.catalog.patterns.length,
      spotlights: result.catalog.spotlights.length,
    })}\n`,
  );
}
