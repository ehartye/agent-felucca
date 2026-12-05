import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..');
const SELF_PATH = 'tests/plugin-content-hygiene.test.ts';
const SKIP_FILES = new Set(['package-lock.json', SELF_PATH]);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|wav|ogg|opus|mp3|flac|mp4|webm|woff2?|ttf|otf|zip|gz|pdf|wasm|glb)$/i;

const DENY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Windows user home path', /[a-z]:[\\/]+users[\\/]/i],
  ['Git Bash user home path', /\/[a-z]\/users\//i],
  ['macOS user home path', /\/Users\/[a-z0-9._-]+/],
  ['Linux user home path', /\/home\/[a-z0-9._-]+/],
  ['Local Unity install path', /(?:Program Files[\\/]+Unity|Unity[\\/]+Hub[\\/]+Editor)/i],
  ['Local Visual Studio install path', /Program Files(?:\s*\(x86\))?[\\/]+Microsoft Visual Studio/i],
  ['Wiki vault path', /\.wiki-master-vault/i],
  ['Wiki authored path', /wiki[\\/]authored[\\/]/i],
  ['GPL-3 SPDX header', /SPDX-License-Identifier:\s*GPL-3/i],
  ['GNU General Public License full text', /GNU General Public License/i],
  ['Misspelled plugin name (double-l)', /\b(?:agent-)?felluca\b/i],
];

function findPatternHits(text: string): string[] {
  return DENY_PATTERNS.filter(([, re]) => re.test(text)).map(([label]) => label);
}

function isBinaryFile(relPath: string): boolean {
  if (BINARY_EXT.test(relPath)) {
    return true;
  }
  const fd = openSync(join(REPO_ROOT, relPath), 'r');
  try {
    const buf = Buffer.alloc(8000);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

function listWorkspaceFiles(): string[] {
  const result = new Set<string>();

  try {
    const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const rel of tracked.split('\0')) {
      if (rel && !SKIP_FILES.has(rel)) {
        result.add(rel);
      }
    }
    return [...result].sort();
  } catch {
    // Fallback walk if executed outside a git checkout (e.g., extracted tarball).
  }

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        const rel = relative(REPO_ROOT, join(dir, entry.name)).replaceAll('\\', '/');
        if (!SKIP_FILES.has(rel)) {
          result.add(rel);
        }
      }
    }
  }
  walk(REPO_ROOT);
  return [...result].sort();
}

describe('plugin content hygiene deny-list', () => {
  it('detects prohibited paths, GPL-3 headers, and misspelled plugin names', () => {
    const winHome = ['C:', 'Users', 'alice', 'project'].join('\\');
    const unixHome = ['', 'Users', 'alice', 'project'].join('/');
    const linuxHome = ['', 'home', 'alice', 'project'].join('/');
    const vsPath = ['Program Files', 'Microsoft Visual Studio', '2022'].join('\\');
    const unityPath = ['Program Files', 'Unity', 'Hub', 'Editor'].join('\\');
    const wikiVault = '.wiki-master-' + 'vault';
    const wikiAuthored = ['wiki', 'authored', 'demo'].join('/');
    const gplSpdx = 'SPDX-License-Identifier: ' + 'GPL-3.0-only';
    const gplText = 'GNU General ' + 'Public License v3';
    const typo = 'agent-' + 'fell' + 'uca';

    expect(findPatternHits(winHome)).toContain('Windows user home path');
    expect(findPatternHits(unixHome)).toContain('macOS user home path');
    expect(findPatternHits(linuxHome)).toContain('Linux user home path');
    expect(findPatternHits(vsPath)).toContain('Local Visual Studio install path');
    expect(findPatternHits(unityPath)).toContain('Local Unity install path');
    expect(findPatternHits(wikiVault)).toContain('Wiki vault path');
    expect(findPatternHits(wikiAuthored)).toContain('Wiki authored path');
    expect(findPatternHits(gplSpdx)).toContain('GPL-3 SPDX header');
    expect(findPatternHits(gplText)).toContain('GNU General Public License full text');
    expect(findPatternHits(typo)).toContain('Misspelled plugin name (double-l)');
  });

  it('does not false-positive on upstream MIT prose clarification or valid plugin identifiers', () => {
    expect(
      findPatternHits(
        'The firmware built from them is GPL-3.0-only as a whole; the files of this repository stay MIT.',
      ),
    ).toEqual([]);
    expect(findPatternHits('https://github.com/ehartye/agent-felucca')).toEqual([]);
    expect(findPatternHits('~/.agent-felucca/releases/0.1.0')).toEqual([]);
  });
});

describe('plugin repository content hygiene', () => {
  const files = listWorkspaceFiles();

  it('scans a non-empty set of repository files', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('contains no prohibited paths, GPL-3 headers, or typos in file names', () => {
    const hits = files.flatMap((rel) =>
      findPatternHits(rel).map((label) => `${rel} [${label}] (filename)`),
    );
    expect(hits).toEqual([]);
  });

  it('contains no prohibited paths, GPL-3 headers, or typos in any text file', () => {
    const hits: string[] = [];
    for (const rel of files) {
      if (isBinaryFile(rel)) {
        continue;
      }
      const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const matched = findPatternHits(lines[i]);
        for (const label of matched) {
          hits.push(`${rel}:${i + 1} [${label}] ${lines[i].trim().slice(0, 120)}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
