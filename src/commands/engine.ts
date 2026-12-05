import type { Command } from 'commander';
import type { CliIo } from '../cli.ts';
import { scaffoldJsEngine } from '../engine-sdk/scaffold.ts';
import { verifyJsEngine } from '../engine-sdk/verify.ts';

interface EngineNewOptions {
  dir: string;
  force?: boolean;
}

export function registerEngineCommands(program: Command, io: CliIo): void {
  const engineCmd = program
    .command('engine')
    .description(
      'Author and verify dynamic MIT Float32 JS/TS custom synth engines (Note: `engine check` and `--engine` execute local JS/TS modules in-process — use only with trusted local files)',
    );

  engineCmd
    .command('new <name>')
    .description('Scaffold a new dynamic MIT Float32 JS/TS custom engine and starter patch')
    .option('--dir <path>', 'target directory for scaffolded files', '.')
    .option('--force', 'overwrite existing scaffold files if present', false)
    .action((name: string, opts: EngineNewOptions) => {
      const result = scaffoldJsEngine(name, opts.dir, { force: Boolean(opts.force) });
      io.emit({
        ok: true,
        id: result.id,
        name: result.name,
        enginePath: result.enginePath,
        patchPath: result.patchPath,
      });
    });

  engineCmd
    .command('check <file>')
    .description(
      'Load and DSP-verify a custom JS/TS engine module (executes local JS/TS code in-process — use only with trusted local files)',
    )
    .action(async (file: string) => {
      const report = await verifyJsEngine(file);
      io.emit(report);
    });
}
