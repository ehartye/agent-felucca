import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..');

function readJson(relPath: string): Record<string, unknown> {
  const fullPath = join(REPO_ROOT, relPath);
  expect(existsSync(fullPath), `Missing required release file: ${relPath}`).toBe(true);
  return JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
}

describe('release consistency', () => {
  it('maintains exact 0.2.0 version, MIT license, and description parity across manifests and lockfile', () => {
    const pkg = readJson('package.json');
    const lock = readJson('package-lock.json');
    const plugin = readJson('.claude-plugin/plugin.json');
    const marketplace = readJson('.claude-plugin/marketplace.json');

    expect(pkg.name).toBe('agent-felucca');
    expect(pkg.version).toBe('0.3.0');
    expect(pkg.license).toBe('MIT');
    expect(typeof pkg.description).toBe('string');
    expect((pkg.description as string).trim().length).toBeGreaterThan(20);

    // package-lock.json root and packages[""]
    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    const packages = lock.packages as Record<string, Record<string, unknown>>;
    expect(packages['']?.name).toBe(pkg.name);
    expect(packages['']?.version).toBe(pkg.version);
    expect(packages['']?.license).toBe('MIT');

    // .claude-plugin/plugin.json
    expect(plugin.name).toBe(pkg.name);
    expect(plugin.version).toBe(pkg.version);
    expect(plugin.license).toBe('MIT');
    expect(plugin.description).toBe(pkg.description);
    expect(plugin.author).toEqual({ name: 'ehartye' });
    expect(plugin.repository).toBe('https://github.com/ehartye/agent-felucca');

    // .claude-plugin/marketplace.json
    expect(marketplace.name).toBe(pkg.name);
    expect(marketplace.owner).toEqual({ name: 'ehartye' });
    const plugins = marketplace.plugins as Array<Record<string, unknown>>;
    expect(Array.isArray(plugins)).toBe(true);
    expect(plugins).toHaveLength(1);
    expect(plugins[0].name).toBe(pkg.name);
    expect(plugins[0].version).toBe(pkg.version);
    expect(plugins[0].license).toBe('MIT');
    expect(plugins[0].description).toBe(pkg.description);
    expect(plugins[0].source).toBe('./');
  });

  it('documents the current version in README.md under "## What changed in 0.2.0"', () => {
    const readmePath = join(REPO_ROOT, 'README.md');
    expect(existsSync(readmePath), 'Missing README.md').toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    expect(readme).toMatch(/^## What changed in 0\.2\.0$/m);
  });

  it('ships all three yoda-compliant agent skills pointing at scripts/run-managed.js', () => {
    for (const skillName of ['felucca-setup', 'felucca-synth', 'felucca-engine']) {
      const skillPath = join(REPO_ROOT, 'skills', skillName, 'SKILL.md');
      expect(existsSync(skillPath), `Missing skill: ${skillName}`).toBe(true);
      const raw = readFileSync(skillPath, 'utf8');
      expect(raw.startsWith('---\n') || raw.startsWith('---\r\n')).toBe(true);
      expect(raw).toMatch(new RegExp(`^name:\\s*${skillName}\\s*$`, 'm'));
      expect(raw).toMatch(/^description:\s*.+$/m);
      expect(raw).toMatch(/^when_to_use:\s*.+$/m);
      expect(raw).toContain('scripts/run-managed.js');
      // Guard against Claude Code positional argument substitution in SKILL.md
      expect(raw).not.toMatch(/\$[0-9]|\$ARGUMENTS/);
    }
  });
});
