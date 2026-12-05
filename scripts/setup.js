#!/usr/bin/env node
// Install or check the managed agent-felucca runtime outside the plugin cache.
// Usage: node scripts/setup.js [--check] [--json] [--link | --no-link]
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectInstallation, installRuntime } from './managed-runtime.js';

const source = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_FLAGS = new Set(['--check', '--json', '--link', '--no-link']);

try {
  const args = process.argv.slice(2);
  if (args.some((arg) => !ALLOWED_FLAGS.has(arg))) {
    throw new Error('Usage: node scripts/setup.js [--check] [--json] [--link | --no-link]');
  }
  if (args.includes('--link') && args.includes('--no-link')) {
    throw new Error('Cannot pass both --link and --no-link');
  }
  const checkOnly = args.includes('--check');
  const jsonCompact = args.includes('--json');
  const linkOpt = args.includes('--link')
    ? true
    : args.includes('--no-link')
      ? false
      : undefined;

  let linkWarning;
  if (!checkOnly) {
    const installed = installRuntime(source, linkOpt !== undefined ? { link: linkOpt } : {});
    linkWarning = installed.linkWarning;
  }
  const report = inspectInstallation(source);
  if (linkWarning) {
    report.linkWarning = linkWarning;
  }
  report.node = process.versions.node;
  console.log(JSON.stringify(report, null, jsonCompact ? undefined : 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, errors: [error.message] }));
  }
  process.exitCode = 1;
}
