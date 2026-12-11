import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import type { CliIo } from '../cli.ts';
import { VERSION } from '../cli.ts';
import { ERROR_REGISTRY, FeluccaError } from '../errors.ts';
import { DEFAULT_WASM_PATH, SAMPLE_RATE, WasmSynthHost } from '../wasm/host.ts';

const CAPABILITY_COMMANDS = [
  {
    name: 'capabilities',
    description: 'Print CLI version, schemas, audio defaults, built-in engines, WASM sha256, commands, and error codes',
  },
  {
    name: 'engines',
    description: 'List all available engines or inspect one engine descriptor and factory presets',
  },
  {
    name: 'render',
    description: 'Render a felucca/patch@1, felucca/pattern@1 or felucca/arrangement@1 JSON file to a canonical 48 kHz stereo WAV',
  },
  {
    name: 'check',
    description: 'Validate schema and render in memory to verify finiteness, non-silence, peak, RMS, and DC offset',
  },
  {
    name: 'live-score',
    description: 'Compile a felucca/arrangement@1 file to felucca/live-score@1 for the browser live host',
  },
  {
    name: 'engine new',
    description: 'Scaffold a new dynamic MIT Float32 JS/TS custom engine and starter patch',
  },
  {
    name: 'engine check',
    description: 'Load and DSP-verify a trusted local custom JS/TS engine module in-process',
  },
  {
    name: 'preview',
    description: 'Start a plain-HTTP LAN <audio> preview server for rendered 48 kHz WAV files',
  },
] as const;

export function registerCapabilitiesCommand(program: Command, io: CliIo): void {
  program
    .command('capabilities')
    .description('Print supported schemas, built-in engines, WASM digest, commands, and error codes')
    .action(async () => {
      let wasmBytes: Buffer;
      try {
        wasmBytes = readFileSync(DEFAULT_WASM_PATH);
      } catch (err) {
        throw new FeluccaError('E_WASM', `Failed to read WASM binary at ${DEFAULT_WASM_PATH}`, {
          cause: err,
          hint: 'Verify runtime/wasm/felucca.wasm exists or reinstall the managed runtime.',
        });
      }

      const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');
      const host = await WasmSynthHost.create({ wasmBytes });
      const engines = host.getEngines().map((eng) => ({
        id: eng.id,
        name: eng.name,
        kind: eng.kind,
        poly: eng.poly,
        paramCount: eng.params.length,
        presetCount: eng.presets.length,
      }));

      io.emit({
        name: 'agent-felucca',
        version: VERSION,
        schemas: ['felucca/patch@1', 'felucca/pattern@1', 'felucca/arrangement@1'],
        sampleRate: SAMPLE_RATE,
        channels: 2,
        formats: ['float32', 'pcm16'],
        wasmSha256,
        engines,
        commands: CAPABILITY_COMMANDS,
        errorCodes: Object.keys(ERROR_REGISTRY),
      });
    });
}
