#!/usr/bin/env node
// Skill launcher: run the verified managed agent-felucca CLI matching this plugin, never PATH or checkout.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRuntime } from './managed-runtime.js';

function emitLauncherError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    typeof error?.code === 'string' && error.code.startsWith('E_') ? error.code : 'E_INTERNAL';
  process.stderr.write(
    `${JSON.stringify({
      error: {
        code,
        category: 'internal',
        retryable: false,
        message,
      },
    })}\n`,
  );
  process.exitCode = 1;
}

try {
  const source = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const runtime = resolveRuntime(source);

  const child = spawn(process.execPath, [runtime.cli, ...args], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: process.env,
    windowsHide: true,
  });

  const signals =
    process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

  const forwardSignal = (sig) => {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill(sig);
      } catch {
        // Ignore ESRCH if child already exited.
      }
    }
  };

  for (const sig of signals) {
    process.on(sig, forwardSignal);
  }

  let settled = false;
  const cleanup = () => {
    for (const sig of signals) {
      process.off(sig, forwardSignal);
    }
  };

  await new Promise((resolveDone) => {
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      emitLauncherError(error);
      resolveDone();
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      process.exitCode = code ?? (signal ? 128 : 1);
      resolveDone();
    });
  });
} catch (error) {
  emitLauncherError(error);
}
