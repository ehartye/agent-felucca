import type { Command } from 'commander';
import { collectRepeatable, createCliRegistry, type CliIo } from '../cli.ts';

interface EnginesOptions {
  engine: string[];
  enginesDir?: string;
}

export function registerEnginesCommand(program: Command, io: CliIo): void {
  program
    .command('engines [id]')
    .description(
      'List all synth engines or inspect one engine by id/name (--engine and --engines-dir execute trusted local JS/TS modules in-process)',
    )
    .option(
      '--engine <file>',
      'load a trusted local custom JS/TS engine module in-process (repeatable)',
      collectRepeatable,
      [],
    )
    .option(
      '--engines-dir <dir>',
      'load all trusted local custom JS/TS engine modules from a directory in-process',
    )
    .action(async (id: string | undefined, opts: EnginesOptions) => {
      const registry = await createCliRegistry({
        engine: opts.engine,
        enginesDir: opts.enginesDir,
      });

      if (id !== undefined) {
        const meta = registry.getEngine(id);
        io.emit(meta);
        return;
      }

      const engines = registry.listEngines();
      io.emit({
        count: engines.length,
        engines,
      });
    });
}
