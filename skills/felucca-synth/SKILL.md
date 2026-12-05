---
name: felucca-synth
description: Inspect Felucca synth engines, author strict JSON patches (felucca/patch@1) and 4-track synth patterns (felucca/pattern@1), verify and render canonical 48 kHz stereo WAVs, preview them on the LAN, and hand them off to agent-beeps.
when_to_use: Use when synthesizing bass, leads, chords, organs, chiptune, phase-distortion, or noise textures with agent-felucca, inspecting built-in engines (ANALOG, PHASE, LOFI, TRIO, WHEEL, NOISE), checking or rendering felucca JSON patches/patterns, serving WAV previews via felucca preview, or handing 48 kHz WAVs to agent-beeps.
---

# agent-felucca synthesis workflow

Resolve `<absolute-plugin-root>` from this file (two directories above `skills/felucca-synth/`). Always invoke the verified launcher — never run checkout scripts directly or rely on `PATH`:

```sh
node "<absolute-plugin-root>/scripts/run-managed.js" <command>
```

If the launcher reports a missing or drifted runtime, run the `felucca-setup` skill first.

> **Scope boundary:** `agent-felucca` v0.1 is a 6-engine synthesizer core (`ANALOG`, `PHASE`, `LOFI`, `TRIO`, `WHEEL`, `NOISE`). It does not include a drum engine or reverb/delay FX bus. Layer drums, FX, loudness matching, and preference auditions by handing off rendered 48 kHz WAVs to `agent-beeps`.

## Workflow

1. **Inspect engines before authoring** — never guess parameter names, enum labels, or bounds:
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" engines
   node "<absolute-plugin-root>/scripts/run-managed.js" engines ANALOG
   ```
   Pass `--engine <file>` or `--engines-dir <dir>` to include trusted local custom JS/TS engines.

2. **Author strict JSON** (`felucca/patch@1` or `felucca/pattern@1`):
   - Unknown keys fail with `E_SCHEMA` and a JSON pointer.
   - `felucca/patch@1` keys: `schema`, `name`, `engine`, optional `preset`, `params`, `amp` (`attack`, `decay`, `sustain`, `release`), `filterType` (`lp`|`bp`|`hp`), `fenv` (`-64..63`), `mono`, `gainDb`, `pan`, `preview` (`{ notes, bpm?, durationSec? }`).
   - `felucca/pattern@1` keys: `schema`, `name`, `bpm`, optional `stepsPerBeat`, `swing`, `bars`, `loops`, and `tracks` (1–4 tracks, up to 64 steps each with `null` rests or `{ note | notes, vel?, gate?, accent?, locks? }`).

3. **Check in memory before writing files:**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" check path/to/doc.json
   ```
   Verifies schema, finiteness, non-silence, peak, RMS, and DC offset without writing a WAV.

4. **Render canonical 48 kHz stereo WAV + metadata sidecar:**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" render path/to/doc.json --out out/sound.wav --manifest
   ```
   Defaults to 48 kHz stereo `float32` (pass `--format pcm16` for 16-bit PCM). Confirm `nonSilent: true` and `clippedSamples: 0` in the JSON output.

5. **Preview on phone or laptop over plain HTTP LAN (optional):**
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" preview out/sound.wav
   ```
   Prints `{ url, lanUrls, host, port, tokenEnabled, tracks }`. Share the tokenized `lanUrls` entry for LAN devices (uses persistent `~/.agent-felucca/server.json` token unless `--token` or `--no-token` is passed). Stop cleanly with `SIGINT`/`SIGTERM`.

6. **Hand off 48 kHz WAVs to `agent-beeps`:**
   `felucca render` outputs canonical 48 kHz stereo RIFF/WAVE files that `agent-beeps` decodes natively (zero FFmpeg, zero resampling):
   - Measure loudness/true-peak/spectrum: `beeps analyze out/sound.wav`
   - Compare iterations: `beeps compare out/a.wav out/b.wav` or `beeps diff out/a.wav out/b.wav`
   - Import as a sample source for layering drums/FX: `beeps sample import out/sound.wav --name <slug>`

## Done bar

`felucca check` and `felucca render --manifest` exit `0` with `nonSilent: true`, `clippedSamples: 0`, `sampleRate: 48000`, and valid `.wav` + `.wav.json` files on disk.
