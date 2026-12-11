// SPDX-License-Identifier: MIT
// The hand-written felucca-live.d.ts declares exactly what felucca-live.js exports.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'runtime', 'browser');

it('declares every runtime export of felucca-live.js and nothing else', async () => {
  const live = await import('../../runtime/browser/felucca-live.js');
  const dts = readFileSync(join(DIR, 'felucca-live.d.ts'), 'utf8');
  const declared = [...dts.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
  expect([...new Set(declared)].sort()).toEqual(Object.keys(live).sort());
  for (const [name, value] of Object.entries(live)) {
    const kind = new RegExp(`^export function ${name}\\b`, 'm').test(dts) ? 'function' : 'object';
    expect(typeof value === 'function' ? 'function' : 'object', name).toBe(kind);
  }
});
