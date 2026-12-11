import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import { EngineRegistry } from './engine/registry.ts';
import type { FeluccaJsEngine } from './engine/types.ts';
import { loadJsEngine, loadJsEnginesFromDir } from './engine-sdk/loader.ts';
import {
  FeluccaError,
  exitCodeForError,
  formatErrorJson,
  toFeluccaError,
} from './errors.ts';
import { registerCapabilitiesCommand } from './commands/capabilities.ts';
import { registerCheckCommand } from './commands/check.ts';
import { registerEngineCommands } from './commands/engine.ts';
import { registerEnginesCommand } from './commands/engines.ts';
import { registerPreviewCommand } from './commands/preview.ts';
import { registerRenderCommand } from './commands/render.ts';
import { registerLiveScoreCommand } from './commands/live-score.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

export const VERSION: string = (
  JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;

export interface CliIo {
  emit(value: unknown): void;
}

export interface CustomEngineLoadOptions {
  engine?: readonly string[];
  enginesDir?: string;
}

export function collectRepeatable(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export async function createCliRegistry(
  options: CustomEngineLoadOptions = {},
): Promise<EngineRegistry> {
  const jsEngines: FeluccaJsEngine[] = [];
  for (const file of options.engine ?? []) {
    jsEngines.push(await loadJsEngine(file));
  }
  if (options.enginesDir !== undefined) {
    const dirEngines = await loadJsEnginesFromDir(options.enginesDir);
    jsEngines.push(...dirEngines);
  }
  return EngineRegistry.create({ jsEngines });
}

export function buildProgram(io: CliIo): Command {
  const program = new Command('felucca')
    .description(
      'MIT-licensed C/WASM multi-engine synthesizer, dynamic JS/TS engine SDK, and LAN WAV preview CLI',
    )
    .version(VERSION)
    .option('--pretty', 'indent JSON output on stdout')
    .exitOverride()
    .configureOutput({
      writeErr: () => {},
      writeOut: (str) => process.stdout.write(str),
    });

  registerCapabilitiesCommand(program, io);
  registerEnginesCommand(program, io);
  registerRenderCommand(program, io);
  registerCheckCommand(program, io);
  registerLiveScoreCommand(program, io);
  registerEngineCommands(program, io);
  registerPreviewCommand(program, io);

  return program;
}

export async function main(argv: string[]): Promise<void> {
  let program: Command | undefined;
  const io: CliIo = {
    emit(value: unknown): void {
      const pretty = Boolean(program?.opts().pretty);
      process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`);
    },
  };

  program = buildProgram(io);

  try {
    await program.parseAsync(argv);
  } catch (err: unknown) {
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') {
        return;
      }
      const message =
        err.code === 'commander.help'
          ? 'Missing subcommand. Run `felucca --help` for available commands.'
          : err.message.replace(/^error:\s*/i, '');
      const usageErr = new FeluccaError('E_USAGE', message);
      process.stderr.write(`${formatErrorJson(usageErr)}\n`);
      process.exitCode = 2;
      return;
    }

    const fe = toFeluccaError(err);
    process.stderr.write(`${formatErrorJson(fe)}\n`);
    process.exitCode = exitCodeForError(fe);
  }
}
