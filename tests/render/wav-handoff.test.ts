/** @lane merge */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWavHeader } from '../../src/audio/wav.ts';
import { EngineRegistry } from '../../src/engine/registry.ts';
import { renderFileToWav } from '../../src/render/render.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const QUARTET_PATH = resolve(REPO_ROOT, 'examples/synth-quartet.pattern.json');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('48 kHz RIFF/WAVE binary contract and agent-beeps handoff', () => {
  it('produces exact 44-byte RIFF/WAVE headers for float32 and pcm16 with bit-exact repeat renders', async () => {
    const registry = await EngineRegistry.create();
    const dir = makeTempDir('felucca-wav-contract-');

    const f32A = join(dir, 'quartet-a.wav');
    const f32B = join(dir, 'quartet-b.wav');
    const p16Path = join(dir, 'quartet-16.wav');

    const resA = renderFileToWav(QUARTET_PATH, f32A, registry, { format: 'float32' });
    const resB = renderFileToWav(QUARTET_PATH, f32B, registry, { format: 'float32' });
    const res16 = renderFileToWav(QUARTET_PATH, p16Path, registry, { format: 'pcm16' });

    const bufA = readFileSync(f32A);
    const bufB = readFileSync(f32B);
    const buf16 = readFileSync(p16Path);

    // Bit-exact repeat renders
    expect(Buffer.compare(bufA, bufB)).toBe(0);
    expect(resA.metrics.sha256).toBe(resB.metrics.sha256);

    // Exact 44-byte RIFF/WAVE header for float32 (format=3, 48000 Hz, 2 ch, 32-bit)
    expect(bufA.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bufA.readUInt32LE(4)).toBe(bufA.length - 8);
    expect(bufA.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bufA.toString('ascii', 12, 16)).toBe('fmt ');
    expect(bufA.readUInt32LE(16)).toBe(16);
    expect(bufA.readUInt16LE(20)).toBe(3);
    expect(bufA.readUInt16LE(22)).toBe(2);
    expect(bufA.readUInt32LE(24)).toBe(48000);
    expect(bufA.readUInt32LE(28)).toBe(48000 * 2 * 4);
    expect(bufA.readUInt16LE(32)).toBe(8);
    expect(bufA.readUInt16LE(34)).toBe(32);
    expect(bufA.toString('ascii', 36, 40)).toBe('data');
    expect(bufA.readUInt32LE(40)).toBe(bufA.length - 44);

    // Verify every float32 sample is finite
    const sampleCount = (bufA.length - 44) / 4;
    expect(sampleCount).toBe(resA.metrics.frames * 2);
    for (let i = 0; i < sampleCount; i++) {
      const s = bufA.readFloatLE(44 + i * 4);
      expect(Number.isFinite(s)).toBe(true);
    }

    // Exact 44-byte RIFF/WAVE header for pcm16 (format=1, 48000 Hz, 2 ch, 16-bit)
    const h16 = parseWavHeader(buf16);
    expect(h16.audioFormat).toBe(1);
    expect(h16.channels).toBe(2);
    expect(h16.sampleRate).toBe(48000);
    expect(h16.bitsPerSample).toBe(16);
    expect(h16.dataOffset).toBe(44);
    expect(h16.dataBytes).toBe(res16.metrics.frames * 2 * 2);
  });

  it('passes native zero-ffmpeg beeps analyze handoff when FELUCCA_BEEPS_CLI is configured', async () => {
    const beepsCli = process.env.FELUCCA_BEEPS_CLI;
    if (!beepsCli) {
      return;
    }

    const registry = await EngineRegistry.create();
    const dir = makeTempDir('felucca-beeps-handoff-');
    const wavPath = join(dir, 'quartet.wav');
    renderFileToWav(QUARTET_PATH, wavPath, registry, { format: 'float32' });

    // Strip PATH so ffmpeg cannot be invoked; proves native beeps-wav decode
    const envWithoutPath: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(envWithoutPath)) {
      if (key.toLowerCase() === 'path') {
        envWithoutPath[key] = '';
      }
    }

    const child = spawnSync(process.execPath, [beepsCli, 'analyze', wavPath], {
      encoding: 'utf8',
      env: envWithoutPath,
      windowsHide: true,
    });

    expect(child.error).toBeUndefined();
    expect(child.status, `beeps analyze stderr: ${child.stderr}`).toBe(0);

    const parsed = JSON.parse(child.stdout) as {
      analyses: Array<{
        sampleRate: number;
        sourceSampleRate: number;
        channels: number;
        features: {
          integratedLufs: number;
          truePeakDb: number;
          clippedSamples: number;
        };
      }>;
    };

    expect(parsed.analyses).toHaveLength(1);
    const analysis = parsed.analyses[0];
    expect(analysis.sampleRate).toBe(48000);
    expect(analysis.sourceSampleRate).toBe(48000);
    expect(analysis.channels).toBe(2);
    expect(Number.isFinite(analysis.features.integratedLufs)).toBe(true);
    expect(analysis.features.truePeakDb).toBeLessThanOrEqual(-0.5);
    expect(analysis.features.clippedSamples).toBe(0);
  });
});
