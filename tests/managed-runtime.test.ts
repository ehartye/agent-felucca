import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  describeSource,
  inspectInstallation,
  installRuntime,
  resolveRuntime,
} from '../scripts/managed-runtime.js';

const REPO_ROOT = join(import.meta.dirname, '..');
const EXPECTED_VERSION = (
  JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;
const SETUP_SCRIPT = join(REPO_ROOT, 'scripts', 'setup.js');
const LAUNCHER_SCRIPT = join(REPO_ROOT, 'scripts', 'run-managed.js');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

describe('managed runtime', () => {
  it('describes agent-felucca source with fingerprinted release key including binary wasm and templates', () => {
    const info = describeSource(REPO_ROOT);
    expect(info.name).toBe('agent-felucca');
    expect(info.version).toBe(EXPECTED_VERSION);
    expect(info.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(info.key).toBe(
      `${EXPECTED_VERSION}-${info.fingerprint.slice(0, 16)}-${process.platform}-${process.arch}-${process.versions.modules}`,
    );
    expect(info.files).toContain('runtime/wasm/felucca.wasm');
    expect(info.files).toContain('runtime/preview/index.html');
    expect(info.files).toContain('templates/custom-engine/engine.template.mjs');
    expect(info.files).toContain('.claude-plugin/plugin.json');
    expect(info.files).toContain('scripts/felucca.mjs');
  });

  it('fails closed when managed release is missing and points at felucca-setup', () => {
    const home = makeTempDir('felucca-missing-home-');
    expect(() => resolveRuntime(REPO_ROOT, { home })).toThrow(/felucca-setup/);

    const launcherRes = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'capabilities'], {
      cwd: REPO_ROOT,
      env: { ...process.env, AGENT_FELUCCA_HOME: home },
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(launcherRes.status).toBe(1);
    const parsedErr = JSON.parse(launcherRes.stderr.trim()) as {
      error: { code: string; message: string };
    };
    expect(parsedErr.error.code).toBeTruthy();
    expect(parsedErr.error.message).toMatch(/felucca-setup/);
  });

  it('refuses home inside source and source inside home', () => {
    expect(() =>
      installRuntime(REPO_ROOT, { home: join(REPO_ROOT, '.managed-bad') }),
    ).toThrow(/outside/i);
    expect(() =>
      installRuntime(REPO_ROOT, { home: join(REPO_ROOT, '..') }),
    ).toThrow(/outside/i);
  });

  it('installs cleanly in isolated AGENT_FELUCCA_HOME, passes check, runs capabilities, and fails closed on drift', () => {
    const home = makeTempDir('felucca-isolated-home-');
    const env = { ...process.env, AGENT_FELUCCA_HOME: home };

    const setupRes = spawnSync(process.execPath, [SETUP_SCRIPT, '--json'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    });
    expect(setupRes.status, setupRes.stderr).toBe(0);
    const setupReport = JSON.parse(setupRes.stdout) as {
      ok: boolean;
      pluginVersion: string;
      cliVersion: string;
      runtimeRoot: string;
      dependencies: boolean;
      wasm: boolean;
    };
    expect(setupReport.ok).toBe(true);
    expect(setupReport.pluginVersion).toBe(EXPECTED_VERSION);
    expect(setupReport.cliVersion).toBe(EXPECTED_VERSION);
    expect(setupReport.dependencies).toBe(true);
    expect(setupReport.wasm).toBe(true);
    expect(existsSync(join(setupReport.runtimeRoot, 'managed-install.json'))).toBe(true);

    const checkRes = spawnSync(process.execPath, [SETUP_SCRIPT, '--check', '--json'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(checkRes.status, checkRes.stderr).toBe(0);
    const checkReport = JSON.parse(checkRes.stdout) as { ok: boolean };
    expect(checkReport.ok).toBe(true);

    const capsRes = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'capabilities'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(capsRes.status, capsRes.stderr).toBe(0);
    const caps = JSON.parse(capsRes.stdout) as { version: string; sampleRate: number };
    expect(caps.version).toBe(EXPECTED_VERSION);
    expect(caps.sampleRate).toBe(48000);

    // Tamper a file inside the managed release -> must fail closed on both check and launcher!
    const targetFile = join(setupReport.runtimeRoot, 'scripts', 'felucca.mjs');
    writeFileSync(targetFile, `${readFileSync(targetFile, 'utf8')}\n// tampered\n`, 'utf8');

    const driftedInspect = inspectInstallation(REPO_ROOT, { home });
    expect(driftedInspect.ok).toBe(false);
    expect(driftedInspect.errors.join('\n')).toMatch(/modified|mismatch|drift/i);

    const driftedLaunch = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'capabilities'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(driftedLaunch.status).toBe(1);
    expect(driftedLaunch.stderr).toMatch(/modified|mismatch|drift/i);
  });

  it('propagates CLI exit codes (0, 2, 1) and shuts down long-running managed preview cleanly without orphaned listeners', async () => {
    const home = makeTempDir('felucca-signal-home-');
    const workDir = makeTempDir('felucca-signal-work-');
    const env = { ...process.env, AGENT_FELUCCA_HOME: home };

    const setupRes = spawnSync(process.execPath, [SETUP_SCRIPT, '--json'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120_000,
    });
    expect(setupRes.status, setupRes.stderr).toBe(0);

    // Exit code 0 (success)
    const okRes = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'capabilities'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(okRes.status, okRes.stderr).toBe(0);

    // Exit code 2 (usage error)
    const usageRes = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'not-a-valid-subcommand'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(usageRes.status).toBe(2);
    expect(JSON.parse(usageRes.stderr.trim()).error.code).toBe('E_USAGE');

    // Exit code 1 (domain error)
    const notFoundRes = spawnSync(process.execPath, [LAUNCHER_SCRIPT, 'engines', 'NO_SUCH_ENGINE'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(notFoundRes.status).toBe(1);
    expect(JSON.parse(notFoundRes.stderr.trim()).error.code).toBe('E_NOT_FOUND');

    // Render a WAV via managed launcher, then start long-running managed preview
    const wavPath = join(workDir, 'acid.wav');
    const renderRes = spawnSync(
      process.execPath,
      [
        LAUNCHER_SCRIPT,
        'render',
        join(REPO_ROOT, 'examples', 'analog-acid.patch.json'),
        '--out',
        wavPath,
      ],
      { cwd: REPO_ROOT, env, encoding: 'utf8', windowsHide: true },
    );
    expect(renderRes.status, renderRes.stderr).toBe(0);

    const launcher = spawn(
      process.execPath,
      [LAUNCHER_SCRIPT, 'preview', wavPath, '--host', '127.0.0.1', '--port', '0', '--no-token'],
      { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );

    let previewUrl = '';
    try {
      const firstLine = await new Promise<string>((resolveLine, rejectLine) => {
        let buf = '';
        const timer = setTimeout(() => rejectLine(new Error('Timed out waiting for managed preview JSON')), 10_000);
        launcher.stdout.setEncoding('utf8');
        launcher.stdout.on('data', (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            resolveLine(buf.slice(0, nl));
          }
        });
        launcher.once('exit', (code) => {
          clearTimeout(timer);
          rejectLine(new Error(`Managed preview exited early with code ${String(code)}`));
        });
      });

      const info = JSON.parse(firstLine) as { url: string; port: number };
      previewUrl = info.url;
      expect(info.port).toBeGreaterThan(0);

      const liveRes = await fetch(previewUrl);
      expect(liveRes.status).toBe(200);

      const exited = new Promise<void>((resolveExit) => {
        launcher.once('exit', () => resolveExit());
      });
      launcher.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<never>((_, rejectTimeout) =>
          setTimeout(() => rejectTimeout(new Error('Managed launcher did not exit after SIGTERM')), 5000),
        ),
      ]);

      // Wait briefly for child preview socket teardown and verify no orphaned listener remains
      let stillListening = true;
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          await fetch(previewUrl, { signal: AbortSignal.timeout(500) });
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          stillListening = false;
          break;
        }
      }
      expect(stillListening, `Orphaned preview server still listening at ${previewUrl}`).toBe(false);
    } finally {
      if (launcher.exitCode === null) {
        launcher.kill('SIGKILL');
      }
    }
  });

  it('[F20] auto-recovers stale setup.lock from a dead PID (ESRCH) while failing closed on live PID or empty lockfile', async () => {
    const home = makeTempDir('felucca-f20-lock-');
    const lockPath = join(home, 'setup.lock');

    // 1. Live PID (process.pid) must fail closed and leave setup.lock intact!
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, started: new Date().toISOString() }),
      'utf8',
    );
    expect(() =>
      installRuntime(REPO_ROOT, {
        home,
        npm: () => '',
        checkDependencies: () => {},
        link: false,
      }),
    ).toThrow(/Another setup may be running/);
    expect(existsSync(lockPath)).toBe(true);

    // 2. Fresh 0-byte lockfile must also fail closed and leave setup.lock intact!
    writeFileSync(lockPath, '', 'utf8');
    expect(() =>
      installRuntime(REPO_ROOT, {
        home,
        npm: () => '',
        checkDependencies: () => {},
        link: false,
      }),
    ).toThrow(/Another setup may be running/);
    expect(existsSync(lockPath)).toBe(true);

    // 3. Dead PID (short-lived child process that has exited -> ESRCH) must auto-recover!
    const deadPid = await new Promise<number>((resolvePid, rejectPid) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const pid = child.pid;
      if (!pid) {
        rejectPid(new Error('Failed to spawn short-lived child PID'));
        return;
      }
      child.on('exit', () => resolvePid(pid));
      child.on('error', rejectPid);
    });

    // Wait briefly in case OS PID table cleanup lags a few ms on Windows
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(deadPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        break;
      }
    }

    writeFileSync(
      lockPath,
      JSON.stringify({ pid: deadPid, started: '2026-01-01T00:00:00.000Z' }),
      'utf8',
    );

    const installed = installRuntime(REPO_ROOT, {
      home,
      npm: () => '',
      checkDependencies: () => {},
      link: false,
    });
    expect(existsSync(join(installed.root, 'managed-install.json'))).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });
});
