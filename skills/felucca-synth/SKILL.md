---
name: felucca-synth
description: Design environmental sound and game SFX layers, listen to renders and choose between Felucca and Beeps. Inspect Felucca synth engines, author strict JSON patches (felucca/patch@1) and 4-track groovebox patterns (felucca/pattern@1) with LFO modulation and stereo FX, verify and render canonical 48 kHz stereo WAVs, preview them on the LAN, and hand them off to agent-beeps.
when_to_use: Use when designing wind, rain, machinery, energy weapons, psionic blasts, explosion tails, ringing metal or impact layers, synthesizing bass, leads, chords, organs, chiptune, phase-distortion, FM electric pianos/bells, plucked/bowed physical models, or synthesized 808/909 drum beats with agent-felucca, inspecting the 9 built-in engines (ANALOG, PHASE, LOFI, TRIO, WHEEL, NOISE, FM6, PHYS, DRUM), configuring LFO or chorus/delay/reverb FX, checking or rendering felucca JSON patches/patterns, serving WAV previews via felucca preview, or handing 48 kHz WAVs to agent-beeps.
---

# agent-felucca synthesis workflow

Resolve `<absolute-plugin-root>` from this file (two directories above `skills/felucca-synth/`). Always invoke the verified launcher — never run checkout scripts directly or rely on `PATH`:

```sh
node "<absolute-plugin-root>/scripts/run-managed.js" <command>
```

If the launcher reports a missing or drifted runtime, run the `felucca-setup` skill first.

## Environmental sound and combat effects

Read [effects by ear](references/effects.md) before picking an engine. Use Felucca for a
moving texture or playable resonator. Use Beeps for timed attacks, debris, variants and
final mix checks. A single tool is enough when it covers the cue. Listen to the actual
render if audio input is available. Otherwise label the result measured only and supply
a listening file. Keep owner approval separate.

## Workflow

1. **Inspect engines before authoring** — never guess parameter names, enum labels, or bounds across the 9 built-in engines (`ANALOG`, `PHASE`, `LOFI`, `TRIO`, `WHEEL`, `NOISE`, `FM6`, `PHYS`, `DRUM`, 54 presets):
   ```sh
   node "<absolute-plugin-root>/scripts/run-managed.js" engines
   node "<absolute-plugin-root>/scripts/run-managed.js" engines FM6
   ```
   Pass `--engine <file>` or `--engines-dir <dir>` to include trusted local custom JS/TS engines.

2. **Author strict JSON** (`felucca/patch@1` or `felucca/pattern@1`):
   - Unknown keys fail with `E_SCHEMA` and a JSON pointer.
   - `felucca/patch@1` keys: `schema`, `name`, `engine`, optional `preset`, `params`, `amp` (`attack`, `decay`, `sustain`, `release`), `filterType` (`lp`|`bp`|`hp`), `fenv` (`-64..63`), `mono`, `gainDb`, `pan`, `lfo`, `sends`, `fx`, `preview` (`{ notes, bpm?, durationSec? }`).
   - `felucca/pattern@1` keys: `schema`, `name`, `bpm`, optional `stepsPerBeat`, `swing`, `bars`, `loops`, `fx`, and `tracks` (1–4 tracks, up to 64 steps each with `null` rests or `{ note | notes, vel?, gate?, accent?, locks? }`, plus per-track `lfo` and `sends`).
   - **Drum note aliases** (valid wherever notes are accepted): `kick` (`bd`), `snare` (`sd`), `clap` (`cp`), `chh` (`hh`, automatically chokes active `ohh` on `DRUM`), `ohh`, `ltom`, `htom`, `perc` (`cb`, `rim`).
   - **LFO & Stereo FX:** `lfo` takes `{ wave?: 'sine'|'tri'|'saw'|'sqr'|'sh', rateHz?: 0.05..40 | sync?: '1/1'|'1/2'|'1/4'|'1/8'|'1/16'|'1/4t'|'1/8t'|'1/16t', depth: -127..127, target: 'pitch'|'cutoff'|'amp'|'pan'|<param label>|'e0'..'e7' }` (never pass both `rateHz` and `sync`). `sends` takes `{ chorus?: 0..100, delay?: 0..100, reverb?: 0..100 }`; top-level `fx` takes `{ delayTimeMs?: 10..2000 | delaySync?: '1/4'|'3/16'|'1/8'|'1/16', delayFeedback?: 0..90, reverbSize?: 0..100, reverbDamp?: 0..100 }` (never pass both `delayTimeMs` and `delaySync`).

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
   - Import as a sample source for layering drums/FX: `beeps sample import out/sound.wav --origin "Felucca render"` then use its `normalizedId` with `beeps sample prepare` and put `--name <slug>`

## Done bar

`felucca check` and `felucca render --manifest` exit `0` with `nonSilent: true`, `clippedSamples: 0`, `sampleRate: 48000`, and valid `.wav` + `.wav.json` files on disk.

## Music Video & FM-1 Visual Handoff (`agent-vizard`)

Rendered 48 kHz `.wav` + `.wav.json` outputs hand off directly to `agent-vizard` (`vizard init video.vizard.json --wav track.wav --felucca-meta track.wav.json` -> `vizard render`) for 60 fps audio-reactive `.mp4` / `.gif` visuals across 9 VizardFM engines and custom GLSL shaders.

## Performing a composed song

To play a song composed in agent-beeps (chords, arps, bass lines, sections) on felucca, map its exported score to felucca's four parts with a `felucca/arrangement@1` file: read [references/arrangements.md](references/arrangements.md).

## Playing live in a browser

To make sound in a web page in real time (instruments, games, interactive music) rather than rendering a WAV, use the browser live host: read [references/live-browser.md](references/live-browser.md). It plays the same `felucca.wasm` from an AudioWorklet and reports each note on the audio clock so visuals can follow it.
