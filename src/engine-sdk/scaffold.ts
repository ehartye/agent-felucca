import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeluccaError } from '../errors.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = resolve(__dirname, '../../templates/custom-engine');
const ENGINE_TEMPLATE_PATH = resolve(TEMPLATE_DIR, 'engine.template.mjs');
const PATCH_TEMPLATE_PATH = resolve(TEMPLATE_DIR, 'patch.template.json');

/** Valid slug format for custom JS/TS synthesizer engines: lowercase kebab-case, 2..24 chars. */
export const ENGINE_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;

/** Built-in WASM engine IDs reserved by the core synth registry (case-insensitive). */
export const RESERVED_BUILTIN_ENGINE_IDS: ReadonlySet<string> = new Set([
  'analog',
  'phase',
  'lofi',
  'trio',
  'wheel',
  'noise',
  'fm6',
  'phys',
  'drum',
]);

export interface ScaffoldJsEngineOptions {
  readonly force?: boolean;
}

export interface ScaffoldJsEngineResult {
  readonly enginePath: string;
  readonly patchPath: string;
  readonly id: string;
  readonly name: string;
}

function toDisplayName(slug: string): string {
  return slug.toUpperCase();
}

function toTitleCase(slug: string): string {
  return slug
    .split('-')
    .filter((seg) => seg.length > 0)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join(' ');
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.replaceAll(`{{${key}}}`, value);
  }
  const unresolved = out.match(/\{\{[A-Z0-9_]+\}\}/);
  if (unresolved) {
    throw new FeluccaError(
      'E_INTERNAL',
      `Unresolved template placeholder ${unresolved[0]} while scaffolding custom engine`,
    );
  }
  return out;
}

export function scaffoldJsEngine(
  slug: string,
  dir: string,
  options: ScaffoldJsEngineOptions = {},
): ScaffoldJsEngineResult {
  if (typeof slug === 'string') {
    const normalized = slug.trim().toLowerCase();
    if (RESERVED_BUILTIN_ENGINE_IDS.has(normalized)) {
      throw new FeluccaError(
        'E_CONFLICT',
        `Engine slug "${slug}" conflicts with built-in WASM engine "${normalized}".`,
        {
          pointer: '/slug',
          received: slug,
          hint: 'Choose a distinct custom engine slug that does not collide with built-in engines (analog, phase, lofi, trio, wheel, noise, fm6, phys, drum).',
        },
      );
    }
  }

  if (typeof slug !== 'string' || !ENGINE_SLUG_PATTERN.test(slug)) {
    throw new FeluccaError(
      'E_USAGE',
      `Invalid engine slug "${String(slug)}": must match ${ENGINE_SLUG_PATTERN.source} (2-24 lowercase alphanumeric or hyphen chars, starting with a letter).`,
      {
        pointer: '/slug',
        received: slug,
        hint: 'Use a lowercase kebab-case slug such as "test-bell" or "fm-chime".',
      },
    );
  }

  if (typeof dir !== 'string' || dir.trim().length === 0) {
    throw new FeluccaError('E_USAGE', 'Target directory must be a non-empty path.', {
      pointer: '/dir',
      received: dir,
    });
  }

  const targetDir = resolve(dir);
  const enginePath = resolve(targetDir, `${slug}.engine.mjs`);
  const patchPath = resolve(targetDir, `${slug}.patch.json`);

  if (!options.force) {
    if (existsSync(enginePath)) {
      throw new FeluccaError('E_CONFLICT', `Refusing to overwrite existing engine file: ${enginePath}`, {
        received: enginePath,
        hint: 'Pass --force (or { force: true }) to overwrite existing scaffold files.',
      });
    }
    if (existsSync(patchPath)) {
      throw new FeluccaError('E_CONFLICT', `Refusing to overwrite existing patch file: ${patchPath}`, {
        received: patchPath,
        hint: 'Pass --force (or { force: true }) to overwrite existing scaffold files.',
      });
    }
  }

  let engineTemplate: string;
  let patchTemplate: string;
  try {
    engineTemplate = readFileSync(ENGINE_TEMPLATE_PATH, 'utf8');
    patchTemplate = readFileSync(PATCH_TEMPLATE_PATH, 'utf8');
  } catch (err) {
    throw new FeluccaError(
      'E_INTERNAL',
      `Failed to read custom-engine templates from ${TEMPLATE_DIR}`,
      { cause: err },
    );
  }

  const name = toDisplayName(slug);
  const title = toTitleCase(slug);
  const vars: Record<string, string> = {
    ID: slug,
    NAME: name,
    TITLE: title,
  };

  const engineSource = renderTemplate(engineTemplate, vars);
  const patchSource = renderTemplate(patchTemplate, vars);

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(enginePath, engineSource, 'utf8');
  writeFileSync(patchPath, patchSource, 'utf8');

  return {
    enginePath,
    patchPath,
    id: slug,
    name,
  };
}
