import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Command } from 'commander';
import { collectRepeatable, createCliRegistry, type CliIo } from '../cli.ts';
import { MAX_DC_OFFSET } from '../engine-sdk/verify.ts';
import { FeluccaError } from '../errors.ts';
import { renderDocument } from '../render/render.ts';

interface CheckCommandOptions {
  engine: string[];
  enginesDir?: string;
}

export function registerCheckCommand(program: Command, io: CliIo): void {
  program
    .command('check <file>')
    .description(
      'Validate schema and render in memory to verify finiteness, non-silence, peak, RMS, and DC offset without writing a WAV (--engine/--engines-dir execute trusted local JS/TS modules in-process)',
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
    .action(async (file: string, opts: CheckCommandOptions) => {
      const resolvedIn = resolve(file);
      let rawText: string;
      try {
        rawText = readFileSync(resolvedIn, 'utf8');
      } catch (err) {
        throw new FeluccaError('E_NOT_FOUND', `Cannot read input document: ${file}`, {
          received: file,
          cause: err,
        });
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch (err) {
        throw new FeluccaError(
          'E_SCHEMA',
          `Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`,
          { pointer: '/', cause: err },
        );
      }

      const registry = await createCliRegistry({
        engine: opts.engine,
        enginesDir: opts.enginesDir,
      });

      const rendered = renderDocument(parsedJson, registry, { baseDir: dirname(resolvedIn) });
      const { metrics } = rendered;

      if (!metrics.nonSilent) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `Rendered output for ${file} is silent (rmsDb=${metrics.rmsDb}, samplePeakDb=${metrics.samplePeakDb})`,
          {
            received: { rmsDb: metrics.rmsDb, samplePeakDb: metrics.samplePeakDb },
            hint: 'Check track steps, gainDb, amp envelope, and engine filter settings.',
          },
        );
      }

      if (metrics.clippedSamples > 0) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `Rendered output for ${file} clipped (${metrics.clippedSamples} samples >= 1.0)`,
          { received: { clippedSamples: metrics.clippedSamples, samplePeakDb: metrics.samplePeakDb } },
        );
      }

      if (Math.abs(metrics.dcOffset) >= MAX_DC_OFFSET) {
        throw new FeluccaError(
          'E_DSP_VERIFY',
          `Rendered output for ${file} has excessive DC offset (${metrics.dcOffset})`,
          { received: { dcOffset: metrics.dcOffset } },
        );
      }

      io.emit({
        ok: true,
        inputPath: resolvedIn,
        document: rendered.document,
        finite: true,
        ...metrics,
        ...(rendered.arrangement ? { arrangement: rendered.arrangement } : {}),
      });
    });
}
