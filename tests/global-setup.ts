import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'felucca-test-run-'));
  const keys = ['TMPDIR', 'TMP', 'TEMP', 'AGENT_FELUCCA_HOME'] as const;
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys.slice(0, 3)) {
    process.env[key] = root;
  }
  const homeDir = join(root, 'home');
  mkdirSync(homeDir, { recursive: true });
  process.env.AGENT_FELUCCA_HOME = homeDir;

  return async () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } finally {
      keys.forEach((key, idx) => {
        if (previous[idx] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = previous[idx];
        }
      });
    }
  };
}
