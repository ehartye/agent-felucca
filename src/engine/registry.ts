import { readFileSync } from 'node:fs';
import { FeluccaError } from '../errors.ts';
import {
  DEFAULT_WASM_PATH,
  SAMPLE_RATE,
  WasmSynthHost,
  type WasmHostOptions,
} from '../wasm/host.ts';
import {
  P_INDEX,
  type EngineMeta,
  type FeluccaJsEngine,
  type ParamDesc,
  type PresetDesc,
} from './types.ts';

export interface EngineRegistryOptions extends WasmHostOptions {
  jsEngines?: readonly FeluccaJsEngine[];
}

interface ParamMetaQueryHost {
  setEngine(part: number, engineIndex: number): void;
  loadPreset(part: number, presetIndex: number): void;
  setParam(part: number, paramIndex: number, value: number): void;
  getPartParamMeta(part: number): ParamDesc[];
}

const UTF8_DECODER = new TextDecoder('utf-8');

function createSyncMetaQueryHost(): ParamMetaQueryHost {
  const bytes = readFileSync(DEFAULT_WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(mod, {});
  const exports = instance.exports as unknown as {
    memory: WebAssembly.Memory;
    fl_init(sampleRate: number): number;
    fl_set_engine(part: number, engineIdx: number): void;
    fl_load_preset(part: number, presetIdx: number): void;
    fl_set_param(part: number, paramIdx: number, value: number): void;
    fl_part_param_meta_json(part: number): number;
    fl_part_param_meta_len(): number;
  };
  exports.fl_init(SAMPLE_RATE);

  return {
    setEngine(part: number, engineIndex: number) {
      exports.fl_set_engine(part, engineIndex);
    },
    loadPreset(part: number, presetIndex: number) {
      exports.fl_load_preset(part, presetIndex);
    },
    setParam(part: number, paramIndex: number, value: number) {
      exports.fl_set_param(part, paramIndex | 0, Math.round(value) | 0);
    },
    getPartParamMeta(part: number): ParamDesc[] {
      const ptr = exports.fl_part_param_meta_json(part) >>> 0;
      const len = exports.fl_part_param_meta_len() >>> 0;
      const view = new Uint8Array(exports.memory.buffer, ptr, len);
      return JSON.parse(UTF8_DECODER.decode(view)) as ParamDesc[];
    },
  };
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function tryResolveModeValue(desc: ParamDesc, raw: number | string): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < desc.min || raw > desc.max) {
      return undefined;
    }
    if (desc.fmt === 'enum' && !Number.isInteger(raw)) {
      return undefined;
    }
    return raw;
  }
  if (desc.fmt === 'enum' && desc.names && desc.names.length > 0) {
    const target = normalizeKey(raw);
    const idx = desc.names.findIndex((n) => normalizeKey(n) === target);
    if (idx >= 0) {
      const value = desc.min + idx;
      if (value >= desc.min && value <= desc.max) {
        return value;
      }
    }
  }
  return undefined;
}

function findParamEntry(
  params: Record<string, number | string> | undefined,
  slotIndex: number,
  desc: ParamDesc,
): number | string | undefined {
  if (!params) {
    return undefined;
  }
  const slotAlias = `e${slotIndex}`;
  const labelKey = normalizeKey(desc.label);
  let matched: number | string | undefined;
  for (const [key, value] of Object.entries(params)) {
    const norm = normalizeKey(key);
    if (norm === labelKey || norm === slotAlias) {
      matched = value;
    }
  }
  return matched;
}

function resolveSlotEntry(
  baseParams: Record<string, number | string> | undefined,
  overrideParams: Record<string, number | string> | undefined,
  slotIndex: number,
  desc: ParamDesc,
): number | string | undefined {
  const fromOverride = findParamEntry(overrideParams, slotIndex, desc);
  if (fromOverride !== undefined) {
    return fromOverride;
  }
  return findParamEntry(baseParams, slotIndex, desc);
}

export class EngineRegistry {
  readonly wasmHost: WasmSynthHost;
  private metaQueryHost: ParamMetaQueryHost | null;
  private readonly orderedEngines: EngineMeta[] = [];
  private readonly enginesByKey = new Map<string, EngineMeta>();
  private readonly jsEnginesById = new Map<string, FeluccaJsEngine>();

  constructor(
    wasmHost: WasmSynthHost,
    jsEngines: readonly FeluccaJsEngine[] = [],
    metaQueryHost?: ParamMetaQueryHost,
  ) {
    this.wasmHost = wasmHost;
    this.metaQueryHost = metaQueryHost ?? null;
    for (const meta of wasmHost.getEngines()) {
      this.orderedEngines.push(meta);
      this.enginesByKey.set(normalizeKey(meta.id), meta);
      this.enginesByKey.set(normalizeKey(meta.name), meta);
    }
    for (const engine of jsEngines) {
      this.registerJsEngine(engine);
    }
  }

  static async create(options: EngineRegistryOptions = {}): Promise<EngineRegistry> {
    const hostOpts: WasmHostOptions = {
      wasmPath: options.wasmPath,
      wasmBytes: options.wasmBytes,
    };
    const [host, metaHost] = await Promise.all([
      WasmSynthHost.create(hostOpts),
      WasmSynthHost.create(hostOpts),
    ]);
    return new EngineRegistry(host, options.jsEngines ?? [], metaHost);
  }

  private getMetaQueryHost(): ParamMetaQueryHost {
    if (!this.metaQueryHost) {
      this.metaQueryHost = createSyncMetaQueryHost();
    }
    return this.metaQueryHost;
  }

  registerJsEngine(engine: FeluccaJsEngine): EngineMeta {
    const idKey = normalizeKey(engine.id);
    const nameKey = normalizeKey(engine.name);
    if (!idKey || !nameKey) {
      throw new FeluccaError('E_SCHEMA', 'Custom engine must define non-empty id and name', {
        received: { id: engine.id, name: engine.name },
      });
    }
    if (this.enginesByKey.has(idKey)) {
      throw new FeluccaError('E_CONFLICT', `Duplicate engine id: "${engine.id}"`, {
        received: engine.id,
        hint: 'Choose a unique engine id that does not collide with built-in or loaded engines.',
      });
    }
    if (this.enginesByKey.has(nameKey)) {
      throw new FeluccaError('E_CONFLICT', `Duplicate engine name: "${engine.name}"`, {
        received: engine.name,
        hint: 'Choose a unique engine name that does not collide with built-in or loaded engines.',
      });
    }

    const meta: EngineMeta = {
      id: engine.id,
      name: engine.name,
      kind: 'js',
      poly: 8,
      params: engine.params.map((p) => ({ ...p, ...(p.names ? { names: [...p.names] } : {}) })),
      presets: engine.presets.map((pr) => ({
        ...pr,
        params: [...pr.params],
        env: [pr.env[0], pr.env[1], pr.env[2], pr.env[3]],
      })),
    };

    this.orderedEngines.push(meta);
    this.enginesByKey.set(idKey, meta);
    this.enginesByKey.set(nameKey, meta);
    this.jsEnginesById.set(idKey, engine);
    return meta;
  }

  listEngines(): EngineMeta[] {
    return [...this.orderedEngines];
  }

  hasEngine(idOrName: string): boolean {
    return this.enginesByKey.has(normalizeKey(idOrName));
  }

  getEngine(idOrName: string, pointer?: string): EngineMeta {
    const found = this.enginesByKey.get(normalizeKey(idOrName));
    if (!found) {
      const available = this.orderedEngines.map((e) => e.id).join(', ');
      throw new FeluccaError('E_NOT_FOUND', `Unknown engine: "${idOrName}"`, {
        pointer,
        received: idOrName,
        hint: `Available engines: ${available}`,
      });
    }
    return found;
  }

  getJsEngine(idOrName: string): FeluccaJsEngine | undefined {
    const meta = this.enginesByKey.get(normalizeKey(idOrName));
    if (!meta || meta.kind !== 'js') {
      return undefined;
    }
    return this.jsEnginesById.get(normalizeKey(meta.id));
  }

  resolvePreset(engineIdOrName: string, preset: number | string, pointer?: string): PresetDesc {
    const meta = this.getEngine(engineIdOrName, pointer);
    if (typeof preset === 'number') {
      if (!Number.isInteger(preset) || preset < 0 || preset >= meta.presets.length) {
        throw new FeluccaError(
          'E_NOT_FOUND',
          `Preset index ${preset} out of range for engine ${meta.name} (0..${Math.max(0, meta.presets.length - 1)})`,
          {
            pointer,
            received: preset,
            hint: `Engine ${meta.name} defines ${meta.presets.length} presets.`,
          },
        );
      }
      return meta.presets[preset];
    }

    const target = normalizeKey(preset);
    const found = meta.presets.find((p) => normalizeKey(p.name) === target);
    if (!found) {
      const names = meta.presets.map((p) => p.name).join(', ');
      throw new FeluccaError(
        'E_NOT_FOUND',
        `Unknown preset "${preset}" for engine ${meta.name}`,
        {
          pointer,
          received: preset,
          hint: names ? `Available presets for ${meta.name}: ${names}` : `Engine ${meta.name} has no presets.`,
        },
      );
    }
    return found;
  }

  resolveDynamicParams(
    engineIdOrName: string,
    params?: Record<string, number | string> | readonly number[],
    preset?: number | string,
    overrideParams?: Record<string, number | string>,
  ): ParamDesc[] {
    const meta = this.getEngine(engineIdOrName);
    if (meta.kind === 'js' || meta.engineIndex === undefined) {
      return [...meta.params];
    }

    const queryHost = this.getMetaQueryHost();
    queryHost.setEngine(0, meta.engineIndex);
    if (preset !== undefined) {
      const resolvedPreset = this.resolvePreset(meta.id, preset);
      queryHost.loadPreset(0, resolvedPreset.index);
    }

    if (Array.isArray(params)) {
      const count = Math.min(8, params.length);
      for (let k = 0; k < count; k++) {
        const val = params[k];
        if (typeof val === 'number' && Number.isFinite(val)) {
          queryHost.setParam(0, P_INDEX.E0 + k, val);
        }
      }
      if (!overrideParams) {
        return queryHost.getPartParamMeta(0);
      }
    }

    const baseRecord =
      params && !Array.isArray(params) && typeof params === 'object'
        ? (params as Record<string, number | string>)
        : undefined;

    if (baseRecord || overrideParams) {
      // Apply E0 first so E0-dependent descriptors (ANALOG, LOFI, NOISE) update immediately.
      const slot0Desc = meta.params[0];
      if (slot0Desc) {
        const raw0 = resolveSlotEntry(baseRecord, overrideParams, 0, slot0Desc);
        if (raw0 !== undefined) {
          const resolved0 = tryResolveModeValue(slot0Desc, raw0);
          if (resolved0 !== undefined) {
            queryHost.setParam(0, P_INDEX.E0, resolved0);
          }
        }
      }

      // Refresh descriptors after E0 and apply E1..E7 in order (LOFI depends on E0 and E1).
      let current = queryHost.getPartParamMeta(0);
      for (let k = 1; k < current.length; k++) {
        const rawK = resolveSlotEntry(baseRecord, overrideParams, k, current[k]);
        if (rawK !== undefined) {
          const resolvedK = tryResolveModeValue(current[k], rawK);
          if (resolvedK !== undefined) {
            queryHost.setParam(0, P_INDEX.E0 + k, resolvedK);
            if (k === 1) {
              current = queryHost.getPartParamMeta(0);
            }
          }
        }
      }
    }

    return queryHost.getPartParamMeta(0);
  }
}
