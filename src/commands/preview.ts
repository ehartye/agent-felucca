import type { Command } from 'commander';
import type { CliIo } from '../cli.ts';
import { FeluccaError } from '../errors.ts';
import { startPreviewServer } from '../preview/server.ts';

interface PreviewCommandOptions {
  host?: string;
  port?: string;
  token?: string | boolean;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new FeluccaError('E_USAGE', `Invalid --port value "${raw}" (expected integer 0..65535)`, {
      received: raw,
    });
  }
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new FeluccaError('E_USAGE', `Port ${port} out of range 0..65535`, {
      received: port,
    });
  }
  return port;
}

export function registerPreviewCommand(program: Command, io: CliIo): void {
  let sawToken = false;
  let sawNoToken = false;

  const cmd = program
    .command('preview <targets...>')
    .description('Start a plain-HTTP LAN <audio> preview server for rendered 48 kHz WAV files')
    .option('--host <addr>', 'bind address (default: 0.0.0.0)')
    .option('--port <n>', 'TCP port (default: 47401; use 0 for ephemeral)')
    .option(
      '--token <tok>',
      'explicit access token instead of persistent server.json token',
      (value: string) => {
        sawToken = true;
        return value;
      },
    )
    .option('--no-token', 'disable token authentication (for local tests only)')
    .action(async (targets: string[], opts: PreviewCommandOptions) => {
      const hasTokenFlag = sawToken;
      const hasNoTokenFlag = sawNoToken;
      sawToken = false;
      sawNoToken = false;

      if (hasTokenFlag && hasNoTokenFlag) {
        throw new FeluccaError('E_USAGE', 'Cannot specify both --token and --no-token.', {
          hint: 'Pass either --token <tok>, --no-token, or neither to use the persistent server.json token.',
        });
      }

      const port = parsePort(opts.port);
      const noToken = opts.token === false;
      const explicitToken = typeof opts.token === 'string' ? opts.token : undefined;

      const handle = await startPreviewServer({
        targets,
        host: opts.host,
        port,
        token: explicitToken,
        noToken,
      });

      io.emit({
        url: handle.url,
        lanUrls: handle.lanUrls,
        host: handle.host,
        port: handle.port,
        tokenEnabled: handle.token !== null,
        ...(handle.tokenFile ? { tokenFile: handle.tokenFile } : {}),
        trackCount: handle.trackCount,
        tracks: handle.tracks,
      });

      await new Promise<void>((resolveStop) => {
        let stopping = false;
        const shutdown = () => {
          if (stopping) return;
          stopping = true;
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
          process.off('disconnect', shutdown);
          void handle.close().finally(() => {
            resolveStop();
          });
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        process.on('disconnect', shutdown);
      });
    });

  cmd.on('option:no-token', () => {
    sawNoToken = true;
  });
}
