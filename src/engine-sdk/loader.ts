import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type {
  EngineMeta,
  FeluccaJsEngine,
  JsEnginePart,
  ParamDesc,
  ParamFormat,
  PresetDesc,
} from '../engine/types.ts';
import { FeluccaError } from '../errors.ts';
import { ENGINE_SLUG_PATTERN, RESERVED_BUILTIN_ENGINE_IDS } from './scaffold.ts';

const PARAM_FORMATS = [
  'int',
  'pct',
  'bipct',
  'time',
  'lfohz',
  'cutoff',
  'db',
  'semi',
  'enum',
  'bpm',
  'note',
  'onoff',
  'oct',
  'steps',
] as const satisfies readonly ParamFormat[];

const REQUIRED_PART_METHODS = [
  'reset',
  'setParam',
  'noteOn',
  'noteOff',
  'allNotesOff',
  'render',
] as const satisfies readonly (keyof JsEnginePart)[];

const ENGINE_MODULE_FILE_RE = /\.(?:mjs|js|mts|ts)$/i;
const PROBE_SAMPLE_RATE = 48000;

const paramDescSchema = z.object({
  index: z.number().int().min(0),
  label: z.string().trim().min(1),
  fmt: z.enum(PARAM_FORMATS),
  min: z.number().finite(),
  max: z.number().finite(),
  def: z.number().finite(),
  names: z.array(z.string().min(1)).optional(),
  unit: z.string().optional(),
});

const presetDescSchema = z.object({
  index: z.number().int().min(0),
  name: z.string().trim().min(1),
  params: z.array(z.number().finite()),
  env: z.tuple([
    z.number().finite().min(0).max(127),
    z.number().finite().min(0).max(127),
    z.number().finite().min(0).max(127),
    z.number().finite().min(0).max(127),
  ]),
  fenv: z.number().finite(),
  mono: z.boolean(),
});

const engineStaticSchema = z.object({
  id: z
    .string()
    .regex(
      ENGINE_SLUG_PATTERN,
      `Engine id must match ${ENGINE_SLUG_PATTERN.source} (lowercase kebab-case, 2-24 chars).`,
    ),
  name: z.string().trim().min(1),
  params: z.array(paramDescSchema),
  presets: z.array(presetDescSchema),
});

function escapeJsonPointerSegment(seg: string): string {
  return seg.replaceAll('~', '~0').replaceAll('/', '~1');
}

function toJsonPointer(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return '/';
  }
  return '/' + path.map((seg) => escapeJsonPointerSegment(String(seg))).join('/');
}

function describeSource(sourceLabel?: string): string {
  return sourceLabel ? ` (${sourceLabel})` : '';
}

function assertPartContract(
  part: unknown,
  engineId: string,
  sourceLabel?: string,
): asserts part is JsEnginePart {
  if (typeof part !== 'object' || part === null) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Custom engine "${engineId}"${describeSource(sourceLabel)} createPart(${PROBE_SAMPLE_RATE}) must return an object implementing JsEnginePart.`,
      {
        pointer: '/createPart',
        received: part === null ? null : typeof part,
      },
    );
  }

  const record = part as Record<string, unknown>;
  for (const method of REQUIRED_PART_METHODS) {
    if (typeof record[method] !== 'function') {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${engineId}"${describeSource(sourceLabel)} part is missing required method "${method}".`,
        {
          pointer: `/createPart/${method}`,
          received: typeof record[method],
          hint: `Ensure createPart(sampleRate) returns an object implementing ${REQUIRED_PART_METHODS.join(', ')}.`,
        },
      );
    }
  }

  if (record.setPitchBend !== undefined && typeof record.setPitchBend !== 'function') {
    throw new FeluccaError(
      'E_SCHEMA',
      `Custom engine "${engineId}"${describeSource(sourceLabel)} optional part.setPitchBend must be a function when defined.`,
      {
        pointer: '/createPart/setPitchBend',
        received: typeof record.setPitchBend,
        hint: 'Implement setPitchBend(semitones) as a function or omit it.',
      },
    );
  }
}

export function validateJsEngine(candidate: unknown, sourceLabel?: string): FeluccaJsEngine {
  if (typeof candidate !== 'object' || candidate === null) {
    throw new FeluccaError(
      'E_SCHEMA',
      `Custom engine module${describeSource(sourceLabel)} must export a FeluccaJsEngine object as default or named \`engine\`.`,
      {
        pointer: '/',
        received: candidate === null ? null : typeof candidate,
      },
    );
  }

  const rawRecord = candidate as Record<string, unknown>;
  if (typeof rawRecord.id === 'string') {
    const normalizedId = rawRecord.id.trim().toLowerCase();
    if (RESERVED_BUILTIN_ENGINE_IDS.has(normalizedId)) {
      throw new FeluccaError(
        'E_CONFLICT',
        `Custom engine id "${rawRecord.id}"${describeSource(sourceLabel)} conflicts with built-in WASM engine "${normalizedId}".`,
        {
          pointer: '/id',
          received: rawRecord.id,
          hint: 'Choose a distinct custom engine id that does not collide with built-in engines (analog, phase, lofi, trio, wheel, noise, fm6, phys, drum).',
        },
      );
    }
  }

  const parsed = engineStaticSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const pointer = toJsonPointer(first ? first.path : []);
    const detail = first ? first.message : 'Invalid custom engine metadata';
    throw new FeluccaError(
      'E_SCHEMA',
      `Invalid custom engine metadata${describeSource(sourceLabel)} at ${pointer}: ${detail}`,
      {
        pointer,
        hint: 'Export { id, name, params, presets, createPart } matching FeluccaJsEngine.',
      },
    );
  }

  const { id, name, params, presets } = parsed.data;

  const normalizedName = name.trim().toLowerCase();
  if (RESERVED_BUILTIN_ENGINE_IDS.has(normalizedName)) {
    throw new FeluccaError(
      'E_CONFLICT',
      `Custom engine name "${name}"${describeSource(sourceLabel)} conflicts with built-in WASM engine "${normalizedName}".`,
      {
        pointer: '/name',
        received: name,
        hint: 'Choose a distinct custom engine name that does not collide with built-in engines (analog, phase, lofi, trio, wheel, noise, fm6, phys, drum).',
      },
    );
  }

  // Validate per-parameter invariants and uniqueness
  const seenLabels = new Map<string, number>();
  const seenIndices = new Map<number, number>();
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (param.min > param.max) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} parameter "${param.label}" has min (${param.min}) > max (${param.max}).`,
        {
          pointer: `/params/${i}/max`,
          received: { min: param.min, max: param.max },
        },
      );
    }
    if (param.def < param.min || param.def > param.max) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} parameter "${param.label}" default (${param.def}) is outside [${param.min}, ${param.max}].`,
        {
          pointer: `/params/${i}/def`,
          received: param.def,
        },
      );
    }
    if (param.fmt === 'enum' && param.names !== undefined && param.names.length === 0) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} enum parameter "${param.label}" has empty names array.`,
        {
          pointer: `/params/${i}/names`,
          received: param.names,
        },
      );
    }

    const labelKey = param.label.trim().toLowerCase();
    const prevLabelIdx = seenLabels.get(labelKey);
    if (prevLabelIdx !== undefined) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} has duplicate parameter label "${param.label}" at /params/${i}/label (first seen at /params/${prevLabelIdx}/label).`,
        {
          pointer: `/params/${i}/label`,
          received: param.label,
        },
      );
    }
    seenLabels.set(labelKey, i);

    const prevIndexPos = seenIndices.get(param.index);
    if (prevIndexPos !== undefined) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} has duplicate parameter index ${param.index} at /params/${i}/index (first seen at /params/${prevIndexPos}/index).`,
        {
          pointer: `/params/${i}/index`,
          received: param.index,
        },
      );
    }
    seenIndices.set(param.index, i);
  }

  // Validate presets against declared parameters
  const seenPresetNames = new Map<string, number>();
  const seenPresetIndices = new Map<number, number>();
  for (let pi = 0; pi < presets.length; pi++) {
    const preset = presets[pi];
    const presetNameKey = preset.name.trim().toLowerCase();
    const prevNameIdx = seenPresetNames.get(presetNameKey);
    if (prevNameIdx !== undefined) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} has duplicate preset name "${preset.name}" at /presets/${pi}/name.`,
        {
          pointer: `/presets/${pi}/name`,
          received: preset.name,
        },
      );
    }
    seenPresetNames.set(presetNameKey, pi);

    const prevPresetIdxPos = seenPresetIndices.get(preset.index);
    if (prevPresetIdxPos !== undefined) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} has duplicate preset index ${preset.index} at /presets/${pi}/index.`,
        {
          pointer: `/presets/${pi}/index`,
          received: preset.index,
        },
      );
    }
    seenPresetIndices.set(preset.index, pi);

    if (preset.params.length !== params.length) {
      throw new FeluccaError(
        'E_SCHEMA',
        `Custom engine "${id}"${describeSource(sourceLabel)} preset "${preset.name}" declares ${preset.params.length} param values, expected ${params.length}.`,
        {
          pointer: `/presets/${pi}/params`,
          received: preset.params.length,
        },
      );
    }

    for (let k = 0; k < preset.params.length; k++) {
      const val = preset.params[k];
      const desc = params[k];
      if (val < desc.min || val > desc.max) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Custom engine "${id}"${describeSource(sourceLabel)} preset "${preset.name}" value ${val} for "${desc.label}" is outside [${desc.min}, ${desc.max}].`,
          {
            pointer: `/presets/${pi}/params/${k}`,
            received: val,
          },
        );
      }
    }
  }

  // Validate createPart factory and probe part contract
  if (typeof rawRecord.createPart !== 'function') {
    throw new FeluccaError(
      'E_SCHEMA',
      `Custom engine "${id}"${describeSource(sourceLabel)} is missing required function "createPart".`,
      {
        pointer: '/createPart',
        received: typeof rawRecord.createPart,
      },
    );
  }

  const createPartFn = rawRecord.createPart as (sampleRate: number) => unknown;
  let probedPart: unknown;
  try {
    probedPart = createPartFn(PROBE_SAMPLE_RATE);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new FeluccaError(
      'E_SCHEMA',
      `Custom engine "${id}"${describeSource(sourceLabel)} createPart(${PROBE_SAMPLE_RATE}) threw during validation: ${msg}`,
      {
        pointer: '/createPart',
        cause: err,
      },
    );
  }
  assertPartContract(probedPart, id, sourceLabel);

  return {
    id,
    name,
    params: params as readonly ParamDesc[],
    presets: presets as readonly PresetDesc[],
    createPart: createPartFn as (sampleRate: number) => JsEnginePart,
  };
}

export function toEngineMeta(engine: FeluccaJsEngine, poly = 8): EngineMeta {
  return {
    id: engine.id,
    name: engine.name,
    kind: 'js',
    poly,
    params: engine.params,
    presets: engine.presets,
  };
}

export async function loadJsEngine(filePath: string): Promise<FeluccaJsEngine> {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new FeluccaError('E_USAGE', 'Custom engine file path must be a non-empty string.', {
      pointer: '/filePath',
      received: filePath,
    });
  }

  const absPath = resolve(filePath);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(absPath);
  } catch (err) {
    throw new FeluccaError('E_NOT_FOUND', `Custom engine file not found: ${filePath}`, {
      received: filePath,
      cause: err,
    });
  }

  if (!stats.isFile()) {
    throw new FeluccaError('E_USAGE', `Expected a custom engine file, got non-file path: ${filePath}`, {
      received: filePath,
    });
  }

  let contentHash: string;
  try {
    const sourceBytes = readFileSync(absPath);
    contentHash = createHash('sha256').update(sourceBytes).digest('hex');
  } catch (err) {
    throw new FeluccaError('E_NOT_FOUND', `Failed to read custom engine file: ${filePath}`, {
      received: filePath,
      cause: err,
    });
  }

  const moduleUrl = `${pathToFileURL(absPath).href}?sha256=${contentHash}`;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(moduleUrl)) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new FeluccaError(
      'E_SCHEMA',
      `Failed to import custom engine module ${filePath}: ${msg}`,
      {
        pointer: '/',
        received: filePath,
        cause: err,
        hint: 'Check ES module syntax and ensure the engine has no unresolved imports.',
      },
    );
  }

  const exported = mod.default !== undefined ? mod.default : mod.engine;
  return validateJsEngine(exported, filePath);
}

export async function loadJsEnginesFromDir(dir: string): Promise<FeluccaJsEngine[]> {
  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new FeluccaError('E_USAGE', 'Custom engines directory path must be a non-empty string.', {
      pointer: '/dir',
      received: dir,
    });
  }

  const absDir = resolve(dir);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(absDir);
  } catch (err) {
    throw new FeluccaError('E_NOT_FOUND', `Custom engines directory not found: ${dir}`, {
      received: dir,
      cause: err,
    });
  }

  if (!stats.isDirectory()) {
    throw new FeluccaError('E_USAGE', `Expected a directory for custom engines, got: ${dir}`, {
      received: dir,
    });
  }

  const entries = readdirSync(absDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile()) return false;
      if (entry.name.startsWith('.')) return false;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.mts')) return false;
      return ENGINE_MODULE_FILE_RE.test(entry.name);
    })
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const engines: FeluccaJsEngine[] = [];
  const seenIds = new Map<string, string>();
  const seenNames = new Map<string, string>();
  for (const filename of entries) {
    const fullPath = resolve(absDir, filename);
    const engine = await loadJsEngine(fullPath);
    const prevFile = seenIds.get(engine.id);
    if (prevFile !== undefined) {
      throw new FeluccaError(
        'E_CONFLICT',
        `Duplicate custom engine id "${engine.id}" found in ${filename} (already loaded from ${prevFile}).`,
        {
          pointer: '/id',
          received: engine.id,
        },
      );
    }
    const nameKey = engine.name.trim().toLowerCase();
    const prevNameFile = seenNames.get(nameKey);
    if (prevNameFile !== undefined) {
      throw new FeluccaError(
        'E_CONFLICT',
        `Duplicate custom engine name "${engine.name}" found in ${filename} (already loaded from ${prevNameFile}).`,
        {
          pointer: '/name',
          received: engine.name,
        },
      );
    }
    seenIds.set(engine.id, filename);
    seenNames.set(nameKey, filename);
    engines.push(engine);
  }

  return engines;
}
