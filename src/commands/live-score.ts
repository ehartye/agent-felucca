import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import type { Command } from 'commander';
import { createCliRegistry, type CliIo } from '../cli.ts';
import { FeluccaError } from '../errors.ts';
import { arrangementVoices, liveScore } from '../render/arrangement.ts';
import { parseArrangementDocument } from '../schema/arrangement.ts';

export function registerLiveScoreCommand(program: Command, io: CliIo): void {
  program
    .command('live-score <arrangement>')
    .description(
      'Compile a felucca/arrangement@1 file to felucca/live-score@1 for the browser live host (playScore): the same events `felucca render` renders',
    )
    .requiredOption('--out <path>', 'output JSON path')
    .action(async (file: string, opts: { out: string }) => {
      const resolvedIn = resolve(file);
      const resolvedOut = resolve(opts.out);
      if (extname(resolvedOut).toLowerCase() !== '.json') {
        throw new FeluccaError('E_USAGE', `--out must end in .json: ${opts.out}`, { received: opts.out });
      }
      if (resolvedOut === resolvedIn) {
        throw new FeluccaError('E_CONFLICT', `--out would overwrite the arrangement: ${opts.out}`, { received: opts.out });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(resolvedIn, 'utf8'));
      } catch (err) {
        throw new FeluccaError('E_NOT_FOUND', `Cannot read arrangement: ${file}`, { received: file, cause: err });
      }
      const registry = await createCliRegistry({ engine: [] });
      const arr = parseArrangementDocument(parsed, registry, { baseDir: dirname(resolvedIn) });
      const score = liveScore(arr);
      mkdirSync(dirname(resolvedOut), { recursive: true });
      writeFileSync(resolvedOut, `${JSON.stringify(score)}\n`, 'utf8');
      io.emit({
        ok: true,
        inputPath: resolvedIn,
        outPath: resolvedOut,
        events: score.events.length,
        bodyFrames: score.bodyFrames,
        voices: arrangementVoices(arr),
        unmapped: score.unmapped,
        ignored: score.ignored,
      });
    });
}
