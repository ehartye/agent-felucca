---
name: felucca-engine
description: Scaffold, author, DSP-verify, and load dynamic MIT Float32 JS/TS custom synthesizer engines for agent-felucca with zero Docker or C compiler required.
when_to_use: Use when inventing or editing a custom synth engine for agent-felucca, running felucca engine new or felucca engine check, debugging E_DSP_VERIFY failures (NaN, silence, clipping, DC offset, nondeterminism), or loading custom engines with --engine or --engines-dir.
---

# agent-felucca custom engine SDK

Create and verify new MIT Float32 JS/TS synthesizer engines in Node 24 — zero Docker and zero C compiler required.

Resolve `<absolute-plugin-root>` from this file (two directories above `skills/felucca-engine/`). Always invoke the verified launcher:

```sh
node "<absolute-plugin-root>/scripts/run-managed.js" <command>
```

If the launcher reports a missing or drifted runtime, run the `felucca-setup` skill first.

## Security boundary (trusted local modules only)

`engine check`, `--engine <file>`, and `--engines-dir <dir>` dynamically `import()` and execute local JS/TS modules **in-process**. Run them only on trusted local engine files you authored or reviewed — never on untrusted third-party scripts.

## Workflow

1. **Scaffold a new engine and starter patch:**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" engine new <slug> --dir <output-dir>
   ```
   - `<slug>` must be lowercase kebab-case (`^[a-z][a-z0-9-]{1,23}$`).
   - Writes `<slug>.engine.mjs` and `<slug>.patch.json` (pass `--force` to overwrite).

2. **Edit `<slug>.engine.mjs` following the `FeluccaJsEngine` contract:**
   - Export `default` (or named `engine`): `{ id, name, params, presets, createPart(sampleRate) }`.
   - `params`: unique `index` and `label`, valid `min <= def <= max`; preset `params.length` must equal `params.length`.
   - `createPart(sampleRate)` returns `{ reset(), setParam(index, value), noteOn(note, vel), noteOff(note), allNotesOff(), render(outL, outR, n) }`.
   - Keep **all mutable DSP state inside `createPart(sampleRate)`** and avoid `Math.random()` so fresh instances render bit-identically.
   - `render(outL, outR, n)` adds stereo Float32 samples into `outL`/`outR` (headroom `0.25` and the master soft-clipper are applied by the host).

3. **Run automated DSP verification:**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" engine check <output-dir>/<slug>.engine.mjs
   ```
   Tests default parameters plus every declared preset across two fresh `createPart(48000)` instances and fails with `E_DSP_VERIFY` on:
   - Any `NaN` or `Infinity` sample before soft-clipping.
   - Silence (`RMS <= -60 dBFS`).
   - Peak above `-1.0 dBFS`.
   - Excessive DC offset (`|dc| >= 0.05`).
   - Nondeterminism (mismatched SHA-256 across the two runs).

4. **Inspect and render with the custom engine:**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" engines <slug> --engine <output-dir>/<slug>.engine.mjs
   node "<absolute-plugin-root>/scripts/run-managed.js" render <output-dir>/<slug>.patch.json --engine <output-dir>/<slug>.engine.mjs --out <output-dir>/<slug>.wav --manifest
   ```
   Use `--engines-dir <dir>` to load a folder of custom engines at once.

## Done bar

`felucca engine check` exits `0` with `ok: true` and `deterministic: true` for every case, and `felucca render --engine <file>` exits `0` producing a finite, non-silent 48 kHz stereo WAV.
