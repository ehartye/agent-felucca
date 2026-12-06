---
name: felucca-setup
description: Install, check, and repair the managed agent-felucca runtime (Node 24 dependencies and standalone felucca.wasm verification) outside the plugin cache.
when_to_use: Use before the first felucca command in a session, after updating the agent-felucca plugin, or when a felucca skill reports "Managed CLI ... is missing", "rerun felucca-setup", or a managed runtime version/drift mismatch.
---

# agent-felucca setup

The plugin cache is a bare checkout without `node_modules`. Setup copies the runtime files into `~/.agent-felucca/releases/<version-hash-platform>` (or `AGENT_FELUCCA_HOME`), installs locked production dependencies (`npm ci --omit=dev`), verifies that `runtime/wasm/felucca.wasm` instantiates with zero imports in Node 24, and writes `managed-install.json`. **Zero Docker, C compiler, Chromium, or FFmpeg is required.**

Resolve `<absolute-plugin-root>` from this file: two directories above `skills/felucca-setup/`. Use the absolute path. Commands below write `felucca` for `node "<absolute-plugin-root>/scripts/run-managed.js"`.

## Steps

1. Check readiness:
   ```sh
   node "<absolute-plugin-root>/scripts/setup.js" --check --json
   ```
2. If `ok` is `false`, install or repair the managed runtime:
   ```sh
   node "<absolute-plugin-root>/scripts/setup.js" --json
   ```
   Never run `npm install` inside the plugin cache directory. Stop and report the error if installation fails.
3. Re-run `--check --json` and require `ok: true`, `dependencies: true`, and `wasm: true`. Report `cliVersion` and `runtimeRoot`.
4. Smoke test the verified launcher:
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" capabilities
   ```
   Confirm `version`, `sampleRate: 48000`, and all 9 built-in engines (`ANALOG`, `PHASE`, `LOFI`, `TRIO`, `WHEEL`, `NOISE`, `FM6`, `PHYS`, `DRUM`).

## Where things live

- `~/.agent-felucca/` (overridable via `AGENT_FELUCCA_HOME`):
  - `releases/<key>/`: verified managed CLI releases with `managed-install.json` receipts.
  - `server.json`: persistent access token used by `felucca preview` when `--no-token` is not passed.

## Done bar

`node "<absolute-plugin-root>/scripts/setup.js" --check --json` exits `0` with `ok: true`, and `node "<absolute-plugin-root>/scripts/run-managed.js" capabilities` exits `0` with valid JSON. If LAN devices cannot open `felucca preview` links, tell the user their firewall must allow inbound connections to Node on the preview port (default `47401`) instead of modifying firewall rules yourself.
