/** @lane merge */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EngineRegistry } from '../../src/engine/registry.ts';
import type { FeluccaJsEngine } from '../../src/engine/types.ts';
import { FeluccaError } from '../../src/errors.ts';
import {
  parseFeluccaDocument,
  parseNoteValue,
  parsePatchDocument,
} from '../../src/schema/patch.ts';
import { parsePatternDocument } from '../../src/schema/pattern.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function makeTestJsEngine(id = 'test-sine', name = 'TEST_SINE'): FeluccaJsEngine {
  return {
    id,
    name,
    params: [
      { index: 7, label: 'TONE', fmt: 'pct', min: 0, max: 127, def: 64 },
      { index: 8, label: 'MODE', fmt: 'enum', min: 0, max: 1, def: 0, names: ['PURE', 'WARM'] },
    ],
    presets: [
      { index: 0, name: 'INIT', params: [64, 0], env: [2, 40, 90, 30], fenv: 0, mono: false },
    ],
    createPart: () => ({
      reset() {},
      setParam() {},
      noteOn() {},
      noteOff() {},
      allNotesOff() {},
      render() {},
    }),
  };
}

function captureFeluccaError(fn: () => unknown): FeluccaError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FeluccaError);
    return err as FeluccaError;
  }
  throw new Error('Expected function to throw FeluccaError');
}

describe('EngineRegistry', () => {
  it('lists all 6 built-in WASM engines and performs case-insensitive lookups', async () => {
    const registry = await EngineRegistry.create();
    const engines = registry.listEngines();
    expect(engines).toHaveLength(6);
    expect(engines.map((e) => e.id)).toEqual(['analog', 'phase', 'lofi', 'trio', 'wheel', 'noise']);

    expect(registry.getEngine('ANALOG').id).toBe('analog');
    expect(registry.getEngine('analog').name).toBe('ANALOG');
    expect(registry.getEngine('WhEeL').id).toBe('wheel');
  });

  it('registers custom JS engines, rejects duplicate IDs with E_CONFLICT, and rejects unknown engines with E_NOT_FOUND', async () => {
    const registry = await EngineRegistry.create();
    const meta = registry.registerJsEngine(makeTestJsEngine('glass-bell', 'GLASS_BELL'));
    expect(meta.kind).toBe('js');
    expect(registry.listEngines()).toHaveLength(7);
    expect(registry.getEngine('GLASS_BELL').id).toBe('glass-bell');

    const dupBuiltIn = captureFeluccaError(() =>
      registry.registerJsEngine(makeTestJsEngine('ANALOG', 'CUSTOM_ANALOG')),
    );
    expect(dupBuiltIn.code).toBe('E_CONFLICT');

    const dupCustom = captureFeluccaError(() =>
      registry.registerJsEngine(makeTestJsEngine('glass-bell', 'OTHER')),
    );
    expect(dupCustom.code).toBe('E_CONFLICT');

    const missing = captureFeluccaError(() => registry.getEngine('does-not-exist'));
    expect(missing.code).toBe('E_NOT_FOUND');
  });

  it('resolves mode-dependent dynamic params for ANALOG and LOFI', async () => {
    const registry = await EngineRegistry.create();

    const analogSync = registry.resolveDynamicParams('analog', { WAVE: 'SYNC' });
    expect(analogSync[1].label).toBe('SYNC');

    const analogSub = registry.resolveDynamicParams('analog', { E0: 6 });
    expect(analogSub[2].label).toBe('SUB');

    const lofiStepWram = registry.resolveDynamicParams('lofi', { CHIP: 'STEP', WAVE: 'WRAM' });
    expect(lofiStepWram[2].label).toBe('WAV#');
    expect(lofiStepWram[2].fmt).toBe('int');
    expect(lofiStepWram[2].min).toBe(0);
    expect(lofiStepWram[2].max).toBe(127);
    expect(lofiStepWram[3].label).toBe('DCY');
    expect(lofiStepWram[3].fmt).toBe('int');
  });

  it('isolates resolveDynamicParams from active wasmHost part 0 state', async () => {
    const registry = await EngineRegistry.create();
    const analogIdx = registry.getEngine('analog').engineIndex!;

    const renderWithOptionalMetaQuery = (queryMeta: boolean) => {
      registry.wasmHost.reset();
      registry.wasmHost.setEngine(0, analogIdx);
      registry.wasmHost.loadPreset(0, 0);
      registry.wasmHost.noteOn(0, 60, 110);
      const firstHalf = registry.wasmHost.render(1024);
      if (queryMeta) {
        const meta = registry.resolveDynamicParams('lofi', { CHIP: 'STEP', WAVE: 'WRAM' });
        expect(meta[2].label).toBe('WAV#');
      }
      const secondHalf = registry.wasmHost.render(1024);
      return { firstHalf, secondHalf };
    };

    const baseline = renderWithOptionalMetaQuery(false);
    const withQuery = renderWithOptionalMetaQuery(true);

    expect(Array.from(withQuery.firstHalf.left)).toEqual(Array.from(baseline.firstHalf.left));
    expect(Array.from(withQuery.secondHalf.left)).toEqual(Array.from(baseline.secondHalf.left));
    expect(Array.from(withQuery.secondHalf.right)).toEqual(Array.from(baseline.secondHalf.right));
  });
});

describe('Note parsing', () => {
  it('parses MIDI integers and note names accurately', () => {
    expect(parseNoteValue(60)).toBe(60);
    expect(parseNoteValue('C4')).toBe(60);
    expect(parseNoteValue('F#2')).toBe(42);
    expect(parseNoteValue('Bb3')).toBe(58);
    expect(parseNoteValue('C-1')).toBe(0);
    expect(parseNoteValue('G9')).toBe(127);
  });

  it('rejects out-of-range or malformed note values with E_SCHEMA', () => {
    expect(captureFeluccaError(() => parseNoteValue(128)).code).toBe('E_SCHEMA');
    expect(captureFeluccaError(() => parseNoteValue(-1)).code).toBe('E_SCHEMA');
    expect(captureFeluccaError(() => parseNoteValue('H4')).code).toBe('E_SCHEMA');
    expect(captureFeluccaError(() => parseNoteValue('A9')).code).toBe('E_SCHEMA');
  });
});

describe('felucca/patch@1 schema', () => {
  it('validates examples/analog-acid.patch.json and resolves engine params', async () => {
    const registry = await EngineRegistry.create();
    const raw = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'examples/analog-acid.patch.json'), 'utf8'),
    );
    const parsed = parsePatchDocument(raw, registry);
    expect(parsed.schema).toBe('felucca/patch@1');
    expect(parsed.engineMeta.id).toBe('analog');
    expect(parsed.resolvedPreset?.name).toBe('ACID');
    expect(parsed.resolvedParams.length).toBeGreaterThan(0);
    expect(parsed.preview?.notes.every((n) => Number.isInteger(n) && n >= 0 && n <= 127)).toBe(
      true,
    );
  });

  it('rejects unknown keys in examples/invalid-unknown-key.json with E_SCHEMA, pointer, and received', async () => {
    const registry = await EngineRegistry.create();
    const raw = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'examples/invalid-unknown-key.json'), 'utf8'),
    );
    const err = captureFeluccaError(() => parseFeluccaDocument(raw, registry));
    expect(err.code).toBe('E_SCHEMA');
    expect(err.pointer).toBeTruthy();
    expect(err.pointer?.startsWith('/')).toBe(true);
    expect(err.received).toBeDefined();
  });

  it('rejects unknown nested amp keys and out-of-range fields with JSON pointers', async () => {
    const registry = await EngineRegistry.create();
    const badAmp = captureFeluccaError(() =>
      parsePatchDocument(
        {
          schema: 'felucca/patch@1',
          name: 'Bad Amp',
          engine: 'ANALOG',
          amp: { attack: 4, hold: 10 },
        },
        registry,
      ),
    );
    expect(badAmp.code).toBe('E_SCHEMA');
    expect(badAmp.pointer).toBe('/amp/hold');
    expect(badAmp.received).toBe(10);

    const badFenv = captureFeluccaError(() =>
      parsePatchDocument(
        {
          schema: 'felucca/patch@1',
          name: 'Bad Fenv',
          engine: 'ANALOG',
          fenv: 99,
        },
        registry,
      ),
    );
    expect(badFenv.code).toBe('E_SCHEMA');
    expect(badFenv.pointer).toBe('/fenv');
    expect(badFenv.received).toBe(99);
  });

  it('validates LOFI fmt:int params with shorter display names arrays numerically (0..127) and rejects enum strings on int params', async () => {
    const registry = await EngineRegistry.create();

    // LOFI CHIP=STEP, WAVE=WRAM -> WAV# has fmt:"int", min:0, max:127, names.length=16
    const ok = parsePatchDocument(
      {
        schema: 'felucca/patch@1',
        name: 'Lofi Step High Int',
        engine: 'LOFI',
        params: {
          CHIP: 'STEP',
          WAVE: 'WRAM',
          'WAV#': 100, // > names.length (16), valid in 0..127!
          DCY: 96, // > names.length (32), valid in 0..127!
        },
      },
      registry,
    );
    const wavParam = ok.resolvedParams.find((p) => p.label === 'WAV#');
    expect(wavParam?.value).toBe(100);

    // String value on fmt:"int" param must fail with E_SCHEMA
    const stringOnInt = captureFeluccaError(() =>
      parsePatchDocument(
        {
          schema: 'felucca/patch@1',
          name: 'Lofi String On Int',
          engine: 'LOFI',
          params: {
            CHIP: 'STEP',
            WAVE: 'WRAM',
            'WAV#': 'SINE',
          },
        },
        registry,
      ),
    );
    expect(stringOnInt.code).toBe('E_SCHEMA');
    expect(stringOnInt.pointer).toBe('/params/WAV#');
    expect(stringOnInt.received).toBe('SINE');

    // Numeric value above max (128) must fail with E_SCHEMA
    const overMax = captureFeluccaError(() =>
      parsePatchDocument(
        {
          schema: 'felucca/patch@1',
          name: 'Lofi Over Max',
          engine: 'LOFI',
          params: {
            CHIP: 'STEP',
            WAVE: 'WRAM',
            'WAV#': 128,
          },
        },
        registry,
      ),
    );
    expect(overMax.code).toBe('E_SCHEMA');
    expect(overMax.pointer).toBe('/params/WAV#');
    expect(overMax.received).toBe(128);
  });

  it('rejects unknown engine and unknown preset with E_NOT_FOUND', async () => {
    const registry = await EngineRegistry.create();
    const badEngine = captureFeluccaError(() =>
      parsePatchDocument({ schema: 'felucca/patch@1', name: 'X', engine: 'NOPE' }, registry),
    );
    expect(badEngine.code).toBe('E_NOT_FOUND');

    const badPreset = captureFeluccaError(() =>
      parsePatchDocument(
        { schema: 'felucca/patch@1', name: 'X', engine: 'ANALOG', preset: 'NONEXISTENT' },
        registry,
      ),
    );
    expect(badPreset.code).toBe('E_NOT_FOUND');
  });

  it('validates mode-dependent dynamic param labels on ANALOG SYNC mode', async () => {
    const registry = await EngineRegistry.create();
    const ok = parsePatchDocument(
      {
        schema: 'felucca/patch@1',
        name: 'Sync Lead',
        engine: 'ANALOG',
        params: { WAVE: 'SYNC', SYNC: 88 },
      },
      registry,
    );
    expect(ok.resolvedParams.find((p) => p.label === 'SYNC')?.value).toBe(88);

    const wrongModeLabel = captureFeluccaError(() =>
      parsePatchDocument(
        {
          schema: 'felucca/patch@1',
          name: 'Bad Sync Label',
          engine: 'ANALOG',
          params: { WAVE: 'SAW', SYNC: 88 },
        },
        registry,
      ),
    );
    expect(wrongModeLabel.code).toBe('E_SCHEMA');
    expect(wrongModeLabel.pointer).toBe('/params/SYNC');
  });
});

describe('felucca/pattern@1 schema', () => {
  it('validates examples/synth-quartet.pattern.json with 4 tracks', async () => {
    const registry = await EngineRegistry.create();
    const raw = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'examples/synth-quartet.pattern.json'), 'utf8'),
    );
    const parsed = parsePatternDocument(raw, registry);
    expect(parsed.schema).toBe('felucca/pattern@1');
    expect(Object.keys(parsed.tracks)).toHaveLength(4);
    expect(parsed.bpm).toBeGreaterThanOrEqual(30);
    expect(parsed.bpm).toBeLessThanOrEqual(240);
  });

  it('enforces 1-4 tracks, max 64 steps, BPM 30..240, swing 0..0.75, and strict step lock validation', async () => {
    const registry = await EngineRegistry.create();

    // 0 tracks
    const zeroTracks = captureFeluccaError(() =>
      parsePatternDocument(
        { schema: 'felucca/pattern@1', name: 'Empty', bpm: 120, tracks: {} },
        registry,
      ),
    );
    expect(zeroTracks.code).toBe('E_SCHEMA');
    expect(zeroTracks.pointer).toBe('/tracks');

    // 5 tracks
    const fiveTracks = captureFeluccaError(() =>
      parsePatternDocument(
        {
          schema: 'felucca/pattern@1',
          name: 'Too Many',
          bpm: 120,
          tracks: {
            t1: { engine: 'ANALOG', steps: [{ note: 'C3' }] },
            t2: { engine: 'PHASE', steps: [{ note: 'E3' }] },
            t3: { engine: 'TRIO', steps: [{ note: 'G3' }] },
            t4: { engine: 'WHEEL', steps: [{ note: 'B3' }] },
            t5: { engine: 'LOFI', steps: [{ note: 'C4' }] },
          },
        },
        registry,
      ),
    );
    expect(fiveTracks.code).toBe('E_SCHEMA');
    expect(fiveTracks.pointer).toBe('/tracks');

    // 65 steps
    const tooManySteps = captureFeluccaError(() =>
      parsePatternDocument(
        {
          schema: 'felucca/pattern@1',
          name: 'Too Long',
          bpm: 120,
          tracks: {
            t1: { engine: 'ANALOG', steps: Array.from({ length: 65 }, () => null) },
          },
        },
        registry,
      ),
    );
    expect(tooManySteps.code).toBe('E_SCHEMA');
    expect(tooManySteps.pointer).toBe('/tracks/t1/steps');

    // Invalid step lock parameter
    const badLock = captureFeluccaError(() =>
      parsePatternDocument(
        {
          schema: 'felucca/pattern@1',
          name: 'Bad Lock',
          bpm: 120,
          tracks: {
            bass: {
              engine: 'ANALOG',
              steps: [{ note: 'C2', locks: { CUT: 999 } }],
            },
          },
        },
        registry,
      ),
    );
    expect(badLock.code).toBe('E_SCHEMA');
    expect(badLock.pointer).toBe('/tracks/bass/steps/0/locks/CUT');
    expect(badLock.received).toBe(999);
  });

  it('merges case-insensitive and E0-alias step locks over track.params when resolving mode-dependent params', async () => {
    const registry = await EngineRegistry.create();

    const parsedCase = parsePatternDocument(
      {
        schema: 'felucca/pattern@1',
        name: 'Case Insensitive Mode Lock',
        bpm: 120,
        tracks: {
          lead: {
            engine: 'ANALOG',
            params: { WAVE: 'SAW', DTN: 10 },
            steps: [{ note: 'C4', locks: { wave: 'SYNC', SYNC: 88 } }],
          },
        },
      },
      registry,
    );
    const caseLocks = parsedCase.tracks.lead.steps[0]!.resolvedLocks;
    expect(caseLocks.find((p) => p.label === 'WAVE')?.value).toBe(5);
    expect(caseLocks.find((p) => p.label === 'SYNC')?.value).toBe(88);

    const parsedAlias = parsePatternDocument(
      {
        schema: 'felucca/pattern@1',
        name: 'Slot Alias Mode Lock',
        bpm: 120,
        tracks: {
          lead: {
            engine: 'ANALOG',
            params: { WAVE: 'SAW', DTN: 10 },
            steps: [{ note: 'C4', locks: { E0: 5, SYNC: 88 } }],
          },
        },
      },
      registry,
    );
    const aliasLocks = parsedAlias.tracks.lead.steps[0]!.resolvedLocks;
    expect(aliasLocks.find((p) => p.label === 'WAVE')?.value).toBe(5);
    expect(aliasLocks.find((p) => p.label === 'SYNC')?.value).toBe(88);
  });
});
