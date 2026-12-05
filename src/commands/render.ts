import type { Command } from 'commander';
import type { WavFormat } from '../audio/wav.ts';
import { collectRepeatable, createCliRegistry, type CliIo } from '../cli.ts';
import { FeluccaError } from '../errors.ts';
import { renderFileToWav } from '../render/render.ts';

interface RenderCommandOptions {
  out: string;
  format: string;
  manifest?: boolean;
  engine: string[];
  enginesDir?: string;
}

function parseWavFormat(raw: string): WavFormat {
  if (raw === 'float32' || raw === 'pcm16') {
    return raw;
  }
  throw new FeluccaError(
    'E_USAGE',
    `Invalid --format value "${raw}" (expected "float32" or "pcm16")`,
    {
      received: raw,
      hint: 'Pass --format float32 (default) or --format pcm16.',
    },
  );
}

export function registerRenderCommand(program: Command, io: CliIo): void {
  program
    .command('render <file>')
    .description(
      'Render a felucca/patch@1 or felucca/pattern@1 JSON document to a 48 kHz stereo WAV (--engine/--engines-dir execute trusted local JS/TS modules in-process)',
    )
    .requiredOption('--out <wav>', 'destination WAV file path')
    .option('--format <format>', 'WAV sample format: float32 (default) or pcm16', 'float32')
    .option('--manifest', 'write an adjacent <out>.json render metadata sidecar', false)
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
    .action(async (file: string, opts: RenderCommandOptions) => {
      if (!opts.out || opts.out.trim().length === 0) {
        throw new FeluccaError('E_USAGE', '--out <wav> must be a non-empty file path', {
          received: opts.out,
        });
      }
      const format = parseWavFormat(opts.format);
      const registry = await createCliRegistry({
        engine: opts.engine,
        enginesDir: opts.enginesDir,
      });

      const result = renderFileToWav(file, opts.out, registry, {
        format,
        manifest: Boolean(opts.manifest),
      });

      io.emit({
        ok: true,
        inputPath: result.inputPath,
        outPath: result.outPath,
        ...(result.manifestPath ? { manifestPath: result.manifestPath } : {}),
        document: result.document,
        ...result.metrics,
      });
    });
}
