/** @lane merge */
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadJsEngine, loadJsEnginesFromDir, validateJsEngine } from '../../src/engine-sdk/loader.ts';
import { RESERVED_BUILTIN_ENGINE_IDS, scaffoldJsEngine } from '../../src/engine-sdk/scaffold.ts';
import { MAX_PEAK_DB, verifyJsEngine } from '../../src/engine-sdk/verify.ts';
import { FeluccaError } from '../../src/errors.ts';
import { WasmSynthHost } from '../../src/wasm/host.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const tempDirs: string[] = [];

function makeTempDir(prefix = 'felucca-sdk-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function expectFeluccaError(
  fn: () => unknown | Promise<unknown>,
  expectedCodes: readonly string[],
): Promise<FeluccaError> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(FeluccaError);
  const fe = caught as FeluccaError;
  expect(expectedCodes).toContain(fe.code);
  return fe;
}

function writeEngineModule(dir: string, filename: string, source: string): string {
  const filePath = join(dir, filename);
  writeFileSync(filePath, source, 'utf8');
  return filePath;
}

describe('scaffoldJsEngine', () => {
  it('writes MIT engine module and felucca/patch@1 starter without unresolved placeholders', () => {
    const dir = makeTempDir();
    const res = scaffoldJsEngine('test-bell', dir);

    expect(res.id).toBe('test-bell');
    expect(res.name.length).toBeGreaterThan(0);
    expect(res.enginePath).toBe(join(dir, 'test-bell.engine.mjs'));
    expect(res.patchPath).toBe(join(dir, 'test-bell.patch.json'));

    const engineSrc = readFileSync(res.enginePath, 'utf8');
    expect(engineSrc).toContain('SPDX-License-Identifier: MIT');
    expect(engineSrc).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    expect(engineSrc).not.toMatch(/GPL-3\.0/i);

    const patchRaw = readFileSync(res.patchPath, 'utf8');
    expect(patchRaw).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    const patch = JSON.parse(patchRaw) as Record<string, unknown>;
    expect(patch.schema).toBe('felucca/patch@1');
    expect(patch.engine).toBe('test-bell');
    expect(typeof patch.name).toBe('string');
  });

  it('refuses overwriting existing files without force: true and allows force: true', async () => {
    const dir = makeTempDir();
    const first = scaffoldJsEngine('test-bell', dir);

    const err = await expectFeluccaError(() => scaffoldJsEngine('test-bell', dir), ['E_CONFLICT']);
    expect(err.message).toMatch(/exists|overwrite|conflict/i);

    writeFileSync(first.enginePath, '// sentinel\n', 'utf8');
    const second = scaffoldJsEngine('test-bell', dir, { force: true });
    expect(second.enginePath).toBe(first.enginePath);
    expect(readFileSync(second.enginePath, 'utf8')).toContain('SPDX-License-Identifier: MIT');
  });

  it('rejects invalid engine slugs with E_USAGE or E_SCHEMA', async () => {
    const dir = makeTempDir();
    const badSlugs = [
      '',
      'a',
      'Test-Bell',
      '1bell',
      'bad_slug',
      'bad slug',
      '../escape',
      'a-very-long-engine-slug-name-exceeding-limit',
    ];

    for (const slug of badSlugs) {
      await expectFeluccaError(() => scaffoldJsEngine(slug, dir), ['E_USAGE', 'E_SCHEMA']);
    }
  });

  it('rejects reserved built-in WASM engine IDs with E_CONFLICT (case-insensitive)', async () => {
    const dir = makeTempDir();
    expect(Array.from(RESERVED_BUILTIN_ENGINE_IDS).sort()).toEqual([
      'analog',
      'drum',
      'fm6',
      'lofi',
      'noise',
      'phase',
      'phys',
      'trio',
      'wheel',
    ]);

    for (const slug of ['analog', 'noise', 'PHASE', 'ANALOG', 'fm6', 'phys', 'DRUM']) {
      const err = await expectFeluccaError(() => scaffoldJsEngine(slug, dir), ['E_CONFLICT']);
      expect(err.pointer).toBe('/slug');
      expect(err.message.toLowerCase()).toContain(slug.toLowerCase());
    }
  });

  it('keeps RESERVED_BUILTIN_ENGINE_IDS synchronized with WasmSynthHost built-in IDs and names', async () => {
    const host = await WasmSynthHost.create();
    const builtInEngines = host.getEngines();
    const wasmIds = new Set(builtInEngines.map((e) => e.id));

    expect(RESERVED_BUILTIN_ENGINE_IDS).toEqual(wasmIds);
    for (const eng of builtInEngines) {
      expect(RESERVED_BUILTIN_ENGINE_IDS.has(eng.name.toLowerCase())).toBe(true);
    }
  });
});

describe('loadJsEngine and loadJsEnginesFromDir', () => {
  it('loads and validates the scaffolded engine module with 8 params and >= 2 presets', async () => {
    const dir = makeTempDir();
    const { enginePath } = scaffoldJsEngine('test-bell', dir);

    const engine = await loadJsEngine(enginePath);
    expect(engine.id).toBe('test-bell');
    expect(engine.params).toHaveLength(8);
    expect(engine.presets.length).toBeGreaterThanOrEqual(2);
    expect(typeof engine.createPart).toBe('function');

    const part = engine.createPart(48000);
    expect(typeof part.render).toBe('function');
  });

  it('supports named `engine` export without a default export', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'named-sine.engine.mjs',
      `
export const engine = {
  id: 'named-sine',
  name: 'NAMED-SINE',
  params: [
    { index: 7, label: 'GAIN', fmt: 'pct', min: 0, max: 100, def: 80 },
  ],
  presets: [
    { index: 0, name: 'PURE', params: [80], env: [2, 40, 100, 30], fenv: 0, mono: false },
  ],
  createPart(sampleRate) {
    let phase = 0;
    let freq = 261.63;
    let active = false;
    return {
      reset() { phase = 0; active = false; },
      setParam() {},
      noteOn(note) { freq = 440 * Math.pow(2, (note - 69) / 12); active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) return;
        const inc = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};
`,
    );

    const loaded = await loadJsEngine(filePath);
    expect(loaded.id).toBe('named-sine');
    expect(loaded.name).toBe('NAMED-SINE');
  });

  it('loads all engine modules from a directory while ignoring non-module files and rejecting duplicate IDs', async () => {
    const dir = makeTempDir();
    scaffoldJsEngine('alpha-bell', dir);
    scaffoldJsEngine('beta-bell', dir);

    const engines = await loadJsEnginesFromDir(dir);
    expect(engines.map((e) => e.id)).toEqual(['alpha-bell', 'beta-bell']);

    // Duplicate ID in the same directory must fail with E_CONFLICT
    writeEngineModule(
      dir,
      'gamma-dup.engine.mjs',
      readFileSync(join(dir, 'alpha-bell.engine.mjs'), 'utf8'),
    );
    await expectFeluccaError(() => loadJsEnginesFromDir(dir), ['E_CONFLICT']);
  });

  it('throws E_NOT_FOUND for nonexistent files and directories', async () => {
    const dir = makeTempDir();
    await expectFeluccaError(() => loadJsEngine(join(dir, 'missing.engine.mjs')), ['E_NOT_FOUND']);
    await expectFeluccaError(() => loadJsEnginesFromDir(join(dir, 'missing-dir')), ['E_NOT_FOUND']);
  });

  it('rejects invalid engine exports with E_SCHEMA and a JSON pointer', async () => {
    const dir = makeTempDir();

    const validPartBlock = `
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    };
  }`;

    // 1. Missing id
    const missingIdPath = writeEngineModule(
      dir,
      'missing-id.engine.mjs',
      `export default { name: 'NO-ID', params: [], presets: [], ${validPartBlock} };`,
    );
    const errMissingId = await expectFeluccaError(() => loadJsEngine(missingIdPath), ['E_SCHEMA']);
    expect(errMissingId.pointer).toBe('/id');

    // 2. Missing name
    const missingNamePath = writeEngineModule(
      dir,
      'missing-name.engine.mjs',
      `export default { id: 'no-name', params: [], presets: [], ${validPartBlock} };`,
    );
    const errMissingName = await expectFeluccaError(() => loadJsEngine(missingNamePath), [
      'E_SCHEMA',
    ]);
    expect(errMissingName.pointer).toBe('/name');

    // 3. Duplicate param labels
    const dupLabelPath = writeEngineModule(
      dir,
      'dup-label.engine.mjs',
      `export default {
  id: 'dup-label',
  name: 'DUP-LABEL',
  params: [
    { index: 7, label: 'TONE', fmt: 'pct', min: 0, max: 100, def: 50 },
    { index: 8, label: 'TONE', fmt: 'pct', min: 0, max: 100, def: 25 },
  ],
  presets: [],
  ${validPartBlock}
};`,
    );
    const errDupLabel = await expectFeluccaError(() => loadJsEngine(dupLabelPath), ['E_SCHEMA']);
    expect(errDupLabel.pointer).toBe('/params/1/label');

    // 4. def outside min..max
    const badDefPath = writeEngineModule(
      dir,
      'bad-def.engine.mjs',
      `export default {
  id: 'bad-def',
  name: 'BAD-DEF',
  params: [
    { index: 7, label: 'LEVEL', fmt: 'pct', min: 10, max: 90, def: 120 },
  ],
  presets: [],
  ${validPartBlock}
};`,
    );
    const errBadDef = await expectFeluccaError(() => loadJsEngine(badDefPath), ['E_SCHEMA']);
    expect(errBadDef.pointer).toBe('/params/0/def');

    // 5. Missing createPart
    const missingCreatePartPath = writeEngineModule(
      dir,
      'missing-create.engine.mjs',
      `export default {
  id: 'missing-create',
  name: 'MISSING-CREATE',
  params: [],
  presets: [],
};`,
    );
    const errMissingCreate = await expectFeluccaError(
      () => loadJsEngine(missingCreatePartPath),
      ['E_SCHEMA'],
    );
    expect(errMissingCreate.pointer).toBe('/createPart');

    // 6. Missing render on part returned by createPart
    const missingRenderPath = writeEngineModule(
      dir,
      'missing-render.engine.mjs',
      `export default {
  id: 'missing-render',
  name: 'MISSING-RENDER',
  params: [],
  presets: [],
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
    };
  },
};`,
    );
    const errMissingRender = await expectFeluccaError(
      () => loadJsEngine(missingRenderPath),
      ['E_SCHEMA'],
    );
    expect(errMissingRender.pointer).toContain('render');
  });

  it('[F14] reuses cached ESM module via content SHA-256 when unmodified and reloads when content changes', async () => {
    const dir = makeTempDir();
    const { enginePath } = scaffoldJsEngine('reload-me', dir);
    const first = await loadJsEngine(enginePath);
    expect(first.name).toBe('RELOAD-ME');

    // Bump mtime without changing content -> SHA-256 query key stays identical, reusing ESM module
    const future = new Date(Date.now() + 60_000);
    utimesSync(enginePath, future, future);
    const sameContent = await loadJsEngine(enginePath);
    expect(sameContent.createPart).toBe(first.createPart);

    const updated = readFileSync(enginePath, 'utf8').replace("'RELOAD-ME'", "'RELOAD-V2'");
    writeFileSync(enginePath, updated, 'utf8');
    const second = await loadJsEngine(enginePath);
    expect(second.name).toBe('RELOAD-V2');
    expect(second.createPart).not.toBe(first.createPart);
  });

  it('validates optional part.setPitchBend as a function and supports pitch bend in template and showcase engines', async () => {
    const badPitchBendErr = await expectFeluccaError(
      () =>
        validateJsEngine({
          id: 'bad-bend',
          name: 'BAD-BEND',
          params: [],
          presets: [],
          createPart() {
            return {
              reset() {},
              setParam() {},
              setPitchBend: 'not-a-function',
              noteOn() {},
              noteOff() {},
              allNotesOff() {},
              render() {},
            };
          },
        }),
      ['E_SCHEMA'],
    );
    expect(badPitchBendErr.pointer).toBe('/createPart/setPitchBend');

    const dir = makeTempDir();
    const { enginePath } = scaffoldJsEngine('bend-bell', dir);
    const templateEngine = await loadJsEngine(enginePath);
    const marimbaEngine = await loadJsEngine(
      resolve(REPO_ROOT, 'examples/showcase/crystal-marimba.engine.mjs'),
    );

    for (const eng of [templateEngine, marimbaEngine]) {
      const partA = eng.createPart(48000);
      const partB = eng.createPart(48000);
      expect(typeof partA.setPitchBend).toBe('function');

      partA.reset();
      partB.reset();
      partB.setPitchBend!(7);
      partA.noteOn(60, 100);
      partB.noteOn(60, 100);
      const aL = new Float32Array(512);
      const aR = new Float32Array(512);
      const bL = new Float32Array(512);
      const bR = new Float32Array(512);
      partA.render(aL, aR, 512);
      partB.render(bL, bR, 512);
      expect(Array.from(bL)).not.toEqual(Array.from(aL));

      // reset() must restore pitchBend back to 0 semitones
      partB.reset();
      partA.reset();
      partA.noteOn(60, 100);
      partB.noteOn(60, 100);
      aL.fill(0);
      aR.fill(0);
      bL.fill(0);
      bR.fill(0);
      partA.render(aL, aR, 512);
      partB.render(bL, bR, 512);
      expect(Array.from(bL)).toEqual(Array.from(aL));
    }
  });

  it('rejects reserved built-in WASM engine IDs in loadJsEngine and validateJsEngine with E_CONFLICT', async () => {
    const dir = makeTempDir();
    const validPartBlock = `
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    };
  }`;

    for (const reservedId of ['analog', 'noise', 'PHASE']) {
      const filePath = writeEngineModule(
        dir,
        `reserved-${reservedId.toLowerCase()}.engine.mjs`,
        `export default { id: '${reservedId}', name: 'CUSTOM', params: [], presets: [], ${validPartBlock} };`,
      );
      const err = await expectFeluccaError(() => loadJsEngine(filePath), ['E_CONFLICT']);
      expect(err.pointer).toBe('/id');
      expect(err.message.toLowerCase()).toContain(reservedId.toLowerCase());
    }

    const directErr = await expectFeluccaError(
      () =>
        validateJsEngine({
          id: 'wheel',
          name: 'CUSTOM-WHEEL',
          params: [],
          presets: [],
          createPart() {
            return {
              reset() {},
              setParam() {},
              noteOn() {},
              noteOff() {},
              allNotesOff() {},
              render() {},
            };
          },
        }),
      ['E_CONFLICT'],
    );
    expect(directErr.pointer).toBe('/id');
    expect(directErr.message.toLowerCase()).toContain('wheel');
  });

  it('rejects custom engine names colliding with built-in WASM engines with E_CONFLICT at /name', async () => {
    const dir = makeTempDir();
    const validPartBlock = `
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    };
  }`;

    const filePath = writeEngineModule(
      dir,
      'my-bell.engine.mjs',
      `export default { id: 'my-bell', name: 'ANALOG', params: [], presets: [], ${validPartBlock} };`,
    );
    const loadErr = await expectFeluccaError(() => loadJsEngine(filePath), ['E_CONFLICT']);
    expect(loadErr.pointer).toBe('/name');
    expect(loadErr.message.toLowerCase()).toContain('analog');

    const directErr = await expectFeluccaError(
      () =>
        validateJsEngine({
          id: 'my-noise',
          name: '  noise  ',
          params: [],
          presets: [],
          createPart() {
            return {
              reset() {},
              setParam() {},
              noteOn() {},
              noteOff() {},
              allNotesOff() {},
              render() {},
            };
          },
        }),
      ['E_CONFLICT'],
    );
    expect(directErr.pointer).toBe('/name');
    expect(directErr.message.toLowerCase()).toContain('noise');
  });

  it('rejects duplicate custom engine names across files in loadJsEnginesFromDir with E_CONFLICT', async () => {
    const dir = makeTempDir();
    const validPartBlock = `
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    };
  }`;

    writeEngineModule(
      dir,
      'bell-a.engine.mjs',
      `export default { id: 'bell-a', name: 'Shared Bell', params: [], presets: [], ${validPartBlock} };`,
    );
    writeEngineModule(
      dir,
      'bell-b.engine.mjs',
      `export default { id: 'bell-b', name: 'shared bell', params: [], presets: [], ${validPartBlock} };`,
    );

    const err = await expectFeluccaError(() => loadJsEnginesFromDir(dir), ['E_CONFLICT']);
    expect(err.pointer).toBe('/name');
    expect(err.message.toLowerCase()).toContain('shared bell');
  });
});

describe('verifyJsEngine', () => {
  it('passes on scaffolded test-bell.engine.mjs with deterministic SHA-256 and valid DSP bounds', async () => {
    const dir = makeTempDir();
    const { enginePath } = scaffoldJsEngine('test-bell', dir);

    const report1 = await verifyJsEngine(enginePath);
    const report2 = await verifyJsEngine(enginePath);

    expect(report1.ok).toBe(true);
    expect(report1.id).toBe('test-bell');
    expect(report1.sampleRate).toBe(48000);
    expect(report1.framesPerCase).toBe(38400);
    expect(report1.cases.length).toBe(1 + report1.presetCount);
    expect(report1.presetCount).toBeGreaterThanOrEqual(2);

    for (let i = 0; i < report1.cases.length; i++) {
      const c1 = report1.cases[i];
      const c2 = report2.cases[i];
      expect(c1.passed).toBe(true);
      expect(c1.finite).toBe(true);
      expect(c1.deterministic).toBe(true);
      expect(c1.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(c1.sha256).toBe(c2.sha256);
      expect(c1.rmsDb).toBeGreaterThan(-60);
      expect(c1.peakDb).toBeLessThanOrEqual(-1.0);
      expect(Math.abs(c1.dcOffset)).toBeLessThan(0.05);
    }

    // Also verify passing an already-loaded FeluccaJsEngine object directly
    const loaded = await loadJsEngine(enginePath);
    const reportFromObj = await verifyJsEngine(loaded);
    expect(reportFromObj.cases.map((c) => c.sha256)).toEqual(report1.cases.map((c) => c.sha256));
  });

  it('passes on a loud saturating sine JS engine hitting the soft-clipper ceiling with peakDb <= -1.0', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'loud-sine.engine.mjs',
      `export default {
  id: 'loud-sine',
  name: 'LOUD-SINE',
  params: [{ index: 7, label: 'DRIVE', fmt: 'pct', min: 0, max: 100, def: 100 }],
  presets: [
    { index: 0, name: 'MAX DRIVE', params: [100], env: [0, 40, 127, 20], fenv: 0, mono: false },
  ],
  createPart(sampleRate) {
    let phase = 0;
    let freq = 261.625565;
    let active = false;
    return {
      reset() { phase = 0; freq = 261.625565; active = false; },
      setParam() {},
      noteOn(note) { freq = 440 * Math.pow(2, (note - 69) / 12); active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) return;
        const inc = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < n; i++) {
          // Amplitude 10.0 -> 2.5 after PART_HEADROOM (0.25), driving hard into soft-clipper saturation
          const s = Math.sin(phase) * 10.0;
          phase = (phase + inc) % (2 * Math.PI);
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );

    const report = await verifyJsEngine(filePath);
    expect(report.ok).toBe(true);
    expect(report.cases).toHaveLength(2);
    for (const c of report.cases) {
      expect(c.passed).toBe(true);
      expect(c.finite).toBe(true);
      expect(c.deterministic).toBe(true);
      expect(c.rmsDb).toBeGreaterThan(-60);
      expect(c.peakDb).toBeLessThanOrEqual(MAX_PEAK_DB);
      expect(c.peakDb).toBeGreaterThan(-1.01);
      expect(Math.abs(c.dcOffset)).toBeLessThan(0.05);
    }
  });

  it('fails with E_DSP_VERIFY when an engine emits NaN', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'nan-synth.engine.mjs',
      `export default {
  id: 'nan-synth',
  name: 'NAN-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    return {
      reset() { phase = 0; },
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render(outL, outR, n) {
        for (let i = 0; i < n; i++) {
          const s = i === 16 ? Number.NaN : Math.sin(phase) * 0.5;
          phase += (2 * Math.PI * 261.63) / sampleRate;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );

    const err = await expectFeluccaError(() => verifyJsEngine(filePath), ['E_DSP_VERIFY']);
    expect(err.message).toMatch(/finite|NaN/i);
  });

  it('fails with E_DSP_VERIFY when an engine emits Infinity', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'inf-synth.engine.mjs',
      `export default {
  id: 'inf-synth',
  name: 'INF-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    return {
      reset() { phase = 0; },
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render(outL, outR, n) {
        for (let i = 0; i < n; i++) {
          const s = i === 10 ? Number.POSITIVE_INFINITY : Math.sin(phase) * 0.5;
          phase += (2 * Math.PI * 261.63) / sampleRate;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );

    const err = await expectFeluccaError(() => verifyJsEngine(filePath), ['E_DSP_VERIFY']);
    expect(err.message).toMatch(/finite|Infinity/i);
  });

  it('fails with E_DSP_VERIFY when an engine is silent (rmsDb <= -60)', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'silent-synth.engine.mjs',
      `export default {
  id: 'silent-synth',
  name: 'SILENT-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart() {
    return {
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    };
  },
};`,
    );

    const err = await expectFeluccaError(() => verifyJsEngine(filePath), ['E_DSP_VERIFY']);
    expect(err.message).toMatch(/rms|silent/i);
  });

  it('fails with E_DSP_VERIFY when an engine has excessive DC offset (|dc| >= 0.05)', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'dc-synth.engine.mjs',
      `export default {
  id: 'dc-synth',
  name: 'DC-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    let active = false;
    return {
      reset() { phase = 0; active = false; },
      setParam() {},
      noteOn() { active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) return;
        const inc = (2 * Math.PI * 261.63) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = 0.8 + Math.sin(phase) * 0.2;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );

    const err = await expectFeluccaError(() => verifyJsEngine(filePath), ['E_DSP_VERIFY']);
    expect(err.message).toMatch(/dc/i);
  });

  it('fails with E_DSP_VERIFY when an engine is nondeterministic via Math.random() or leaked module state', async () => {
    const dir = makeTempDir();

    // Case A: Math.random()
    const randomPath = writeEngineModule(
      dir,
      'random-synth.engine.mjs',
      `export default {
  id: 'random-synth',
  name: 'RANDOM-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart() {
    let active = false;
    return {
      reset() { active = false; },
      setParam() {},
      noteOn() { active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) return;
        for (let i = 0; i < n; i++) {
          const s = (Math.random() * 2 - 1) * 0.5;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );
    const errRand = await expectFeluccaError(() => verifyJsEngine(randomPath), ['E_DSP_VERIFY']);
    expect(errRand.message).toMatch(/determin/i);

    // Case B: leaked module-level state across fresh createPart() instances
    const leakPath = writeEngineModule(
      dir,
      'leak-synth.engine.mjs',
      `let sharedCounter = 0;
export default {
  id: 'leak-synth',
  name: 'LEAK-SYNTH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 50 }],
  presets: [],
  createPart(sampleRate) {
    const instanceOffset = ++sharedCounter * 0.25;
    let phase = instanceOffset;
    let active = false;
    return {
      reset() { phase = instanceOffset; active = false; },
      setParam() {},
      noteOn() { active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) return;
        const inc = (2 * Math.PI * 261.63) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );
    const errLeak = await expectFeluccaError(() => verifyJsEngine(leakPath), ['E_DSP_VERIFY']);
    expect(errLeak.message).toMatch(/determin/i);
  });

  it('names the failing preset when default passes but a declared preset fails verification', async () => {
    const dir = makeTempDir();
    const filePath = writeEngineModule(
      dir,
      'bad-preset.engine.mjs',
      `export default {
  id: 'bad-preset',
  name: 'BAD-PRESET',
  params: [{ index: 7, label: 'MUTE', fmt: 'onoff', min: 0, max: 1, def: 0 }],
  presets: [
    { index: 0, name: 'LOUD', params: [0], env: [2, 40, 100, 30], fenv: 0, mono: false },
    { index: 1, name: 'BROKEN MUTE', params: [1], env: [2, 40, 100, 30], fenv: 0, mono: false },
  ],
  createPart(sampleRate) {
    let phase = 0;
    let muted = 0;
    let active = false;
    return {
      reset() { phase = 0; muted = 0; active = false; },
      setParam(idx, val) { if (idx === 7) muted = val; },
      noteOn() { active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active || muted) return;
        const inc = (2 * Math.PI * 261.63) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );

    const err = await expectFeluccaError(() => verifyJsEngine(filePath), ['E_DSP_VERIFY']);
    expect(err.message).toContain('BROKEN MUTE');
    expect(err.message).toMatch(/rms|silent/i);
  });

  it('passes extended F15 verification cleanly on examples/showcase/crystal-marimba.engine.mjs', async () => {
    const report = await verifyJsEngine(
      resolve(REPO_ROOT, 'examples/showcase/crystal-marimba.engine.mjs'),
    );
    expect(report.ok).toBe(true);
    expect(report.id).toBe('crystal-marimba');
    expect(report.cases.every((c) => c.passed)).toBe(true);
  });

  it('[F15] fails with E_DSP_VERIFY on "=" buffer overwrite, past-n canary write, stuck allNotesOff, or broken polyphony/voice-stealing', async () => {
    const dir = makeTempDir();

    // 1. Overwrites outL/outR with "=" instead of "+=" accumulation
    const overwritePath = writeEngineModule(
      dir,
      'overwrite.engine.mjs',
      `export default {
  id: 'overwrite-synth',
  name: 'OVERWRITE',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 80 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    let freq = 261.63;
    let active = false;
    return {
      reset() { phase = 0; active = false; },
      setParam() {},
      noteOn(note) { freq = 440 * Math.pow(2, (note - 69) / 12); active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR, n) {
        if (!active) {
          for (let i = 0; i < n; i++) { outL[i] = 0; outR[i] = 0; }
          return;
        }
        const inc = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] = s;
          outR[i] = s;
        }
      },
    };
  },
};`,
    );
    const errOverwrite = await expectFeluccaError(() => verifyJsEngine(overwritePath), ['E_DSP_VERIFY']);
    expect(errOverwrite.message).toMatch(/accumulat|overwrite/i);

    // 2. Writes past n into trailing buffer indices (outL.length instead of n)
    const canaryPath = writeEngineModule(
      dir,
      'canary-breaker.engine.mjs',
      `export default {
  id: 'canary-breaker',
  name: 'CANARY-BREAKER',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 80 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    let freq = 261.63;
    let active = false;
    return {
      reset() { phase = 0; active = false; },
      setParam() {},
      noteOn(note) { freq = 440 * Math.pow(2, (note - 69) / 12); active = true; },
      noteOff() { active = false; },
      allNotesOff() { active = false; },
      render(outL, outR) {
        if (!active) return;
        const inc = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < outL.length; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );
    const errCanary = await expectFeluccaError(() => verifyJsEngine(canaryPath), ['E_DSP_VERIFY']);
    expect(errCanary.message).toMatch(/bound|canary/i);

    // 3. Stuck voice ignoring allNotesOff() past 2.5s decay window
    const stuckPath = writeEngineModule(
      dir,
      'stuck-notes.engine.mjs',
      `export default {
  id: 'stuck-notes',
  name: 'STUCK-NOTES',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 80 }],
  presets: [],
  createPart(sampleRate) {
    let phase = 0;
    let freq = 261.63;
    let active = false;
    return {
      reset() { phase = 0; active = false; },
      setParam() {},
      noteOn(note) { freq = 440 * Math.pow(2, (note - 69) / 12); active = true; },
      noteOff() { active = false; },
      allNotesOff() { /* buggy no-op! */ },
      render(outL, outR, n) {
        if (!active) return;
        const inc = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < n; i++) {
          const s = Math.sin(phase) * 0.5;
          phase += inc;
          outL[i] += s;
          outR[i] += s;
        }
      },
    };
  },
};`,
    );
    const errStuck = await expectFeluccaError(() => verifyJsEngine(stuckPath), ['E_DSP_VERIFY']);
    expect(errStuck.message).toMatch(/allNotesOff|silence|decay/i);

    // 4. Voice-table overflow crash/NaN when >8 voices trigger voice stealing
    const stealCrashPath = writeEngineModule(
      dir,
      'steal-crash.engine.mjs',
      `export default {
  id: 'steal-crash',
  name: 'STEAL-CRASH',
  params: [{ index: 7, label: 'LVL', fmt: 'pct', min: 0, max: 100, def: 80 }],
  presets: [],
  createPart(sampleRate) {
    const voices = Array.from({ length: 8 }, () => ({ active: false, phase: 0, freq: 261.63 }));
    let count = 0;
    return {
      reset() {
        count = 0;
        for (const v of voices) { v.active = false; v.phase = 0; }
      },
      setParam() {},
      noteOn(note) {
        // Bug: unbounded index past 8 crashes on 9th note!
        const v = voices[count++];
        v.active = true;
        v.freq = 440 * Math.pow(2, (note - 69) / 12);
      },
      noteOff() { for (const v of voices) v.active = false; },
      allNotesOff() { for (const v of voices) v.active = false; },
      render(outL, outR, n) {
        for (const v of voices) {
          if (!v.active) continue;
          const inc = (2 * Math.PI * v.freq) / sampleRate;
          for (let i = 0; i < n; i++) {
            const s = Math.sin(v.phase) * 0.3;
            v.phase += inc;
            outL[i] += s;
            outR[i] += s;
          }
        }
      },
    };
  },
};`,
    );
    const errSteal = await expectFeluccaError(() => verifyJsEngine(stealCrashPath), ['E_DSP_VERIFY']);
    expect(errSteal.message).toMatch(/polyphon|steal/i);
  });
});
