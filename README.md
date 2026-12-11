# agent-felucca

## What changed in 0.2.0

Expanded `agent-felucca` from 6 to **9 MIT-licensed 48 kHz WASM engines** (`54` factory presets total) by adding clean-room MIT C99 implementations of `FM6` (6-operator phase-modulation synth), `PHYS` (plucked/bowed waveguide and modal physical modeling), and `DRUM` (8-voice synthesized drum kit with automatic closed/open hi-hat choke and named drum note aliases), alongside deterministic per-part **LFO modulation**, a unified **stereo chorus / tempo-synced delay / reverb FX bus** shared across WASM and custom JS/TS engines, extended `engine check` DSP/bounds verification, Ubuntu Emscripten + Docker toolchain CI, and an upgraded 9-engine browser WASM Patch Lab showcase.

### 0.1.0

Initial release of `agent-felucca`: a standalone MIT-licensed C/WASM 6-engine synthesizer core around Hügelton Instruments' MIT `Felucca-Engines` compiled at 48 kHz (`ANALOG`, `PHASE`, `LOFI`, `TRIO`, `WHEEL`, `NOISE`), paired with strict JSON patch/pattern schemas (`felucca/patch@1`, `felucca/pattern@1`), a dynamic Float32 JS/TS custom-engine SDK (`engine new` / `engine check`), a plain-HTTP LAN `<audio>` WAV preview server (`preview`), and a verified Hartye managed runtime with three agent skills (`felucca-setup`, `felucca-synth`, `felucca-engine`).

---

`agent-felucca` gives coding agents a deterministic, offline 48 kHz multi-engine groovebox synthesizer that runs directly in Node 24 — zero Chromium, zero FFmpeg, zero Docker or C compiler required at runtime.

**[Live Interactive Showcase & Browser WASM Patch Lab →](https://ehartye.github.io/agent-felucca/)**  
Listen to pre-rendered 4-track groovebox patterns and custom Float32 JS engine demos, or play all 9 MIT C/WASM engines (54 presets, LFO modulation, stereo send FX, and live dynamic parameter metadata) directly in your browser via the exact same 102 KB `felucca.wasm` binary.

## Features

- **Nine MIT engines at 48 kHz** compiled into a prebuilt standalone zero-import WebAssembly binary (`runtime/wasm/felucca.wasm`, 54 factory presets):
  - `ANALOG` — dual band-limited oscillators (saw, square, triangle, sine, PWM, sync, sub), noise, drive, and multimode SVF.
  - `PHASE` — phase distortion synthesis with resonant waves, detuned second line / ring mod, sub, and sine wavefolder.
  - `LOFI` — chip voice with pulse, triangle, saw, LFSR noise, 32x4-bit wavetables, bit/sample reduction, pitch sweep, arpeggio, and stepped amp.
  - `TRIO` — three-oscillator voice with ring modulation, hard sync, AND waves, and 12 dB/oct multimode filter.
  - `WHEEL` — additive tonewheel organ with nine drawbars, percussion, key click, drive, and rotary effect.
  - `NOISE` — white, pink, brown, impulse, and LFSR noise through a resonant filter with drift and bit-crusher.
  - `FM6` — clean-room 6-operator phase-modulation voice with 8 algorithms, harmonic ratio table, feedback, modulator envelope, warmth filter, and stereo detune.
  - `PHYS` — clean-room waveguide and modal physical modeling (`PLUCK`, `BOW`, `MODAL`, `SYMP`) with stiffness/inharmonicity, pick position, body resonance, and stereo space.
  - `DRUM` — clean-room 8-voice synthesized drum kit (`808`, `909`, `ELECTRO`, `CHIP`) with named drum note aliases (`kick`, `snare`, `clap`, `chh`, `ohh`, `ltom`, `htom`, `perc`) and automatic `CHH -> OHH` choke.
- **Expressive LFO modulation & unified stereo send FX:**
  - Per-part LFO (`sine`, `tri`, `saw`, `sqr`, `sh` in free `rateHz` or tempo-synced `sync` divisions) targeting `pitch`, `cutoff`, `amp`, `pan`, or any engine parameter (`E0..E7` / label).
  - Unified stereo `chorus`, tempo-syncable `delay` (up to 2.0 s), and Schroeder/Moorer `reverb` bus shared sample-accurately across compiled WASM tracks and custom JS/TS tracks while keeping dry v0.1 renders bit-exact.
- **Strict JSON authoring & deterministic offline rendering:**
  - `felucca/patch@1` — single-voice patch with preset, parameter overrides, ADSR amp, filter type/envelope, mono mode, gain/pan, LFO, FX sends, and preview notes.
  - `felucca/pattern@1` — 1–4 track step sequencer (up to 64 steps per track, chords, drum note aliases, velocity, gate, swing, accents, per-step parameter locks, per-track LFO/sends, and master FX).
  - Canonical 44-byte-header 48 kHz stereo `float32` (default) or `pcm16` RIFF/WAVE output through a shared master safety stage (`-1.5 dBFS` soft-clip knee, `-1.0 dBFS` ceiling).
- **Dynamic MIT Float32 JS/TS custom-engine SDK:**
  - Scaffold (`engine new`) and DSP-verify (`engine check`) custom synth engines directly in Node 24 with zero Docker or C toolchain.
  - Automated checks enforce schema validity, accumulation (`+=`) into non-zero buffers, odd-block bounds, `allNotesOff()` decay to silence, polyphony, finiteness, audibility (`RMS > -60 dBFS`), ceiling (`peak <= -1.0 dBFS`), DC bounds (`|dc| < 0.05`), and bit-exact determinism across fresh instances.
- **Plain-HTTP LAN WAV preview server:**
  - Serve rendered WAVs and optional `.wav.json` sidecars to phones or laptops over local HTTP with byte-range (`206 Partial Content`) streaming and token auth.

> **Companion workflow:** Hand off rendered 48 kHz WAVs directly to `agent-beeps` for LUFS loudness matching, spectral `look` inspection, hybrid sample-library layering, and preference-learned LAN auditions.

## What changed in 0.4.0

- **Arrangements (`felucca/arrangement@1`):** perform a song composed in agent-beeps (`beeps song score` writes `beeps/score@1`) on felucca's four parts. Several score tracks can share a part (a beeps drum kit on one `DRUM` part, each drum given a note). The score's mix moves (gain and pan, filter sweeps, reverb and delay sends, instant or ramped) are performed on each part relative to its own settings. `render`, `check` (with per-part held-note peaks against the 8 voices, unmapped tracks and ignored score features) and the manifest all accept it. Example: `examples/scores/`.
- **`felucca live-score <arrangement> --out <file>`** writes the compiled arrangement as `felucca/live-score@1`, and **`playScore(live, score)`** in the browser live host plays it: the same events the CLI renders, sample for sample (tested).
- **Live host:** `startFelucca({ context, destination })` runs several feluccas on one AudioContext, `flush()` drops queued commands, the step clock and `playScore` skip what came due in a hidden tab, and hand-written types ship as `felucca-live.d.ts`.

## Play Live in a Browser (0.3.0)

`runtime/browser/felucca-live.js` plays `felucca.wasm` in real time from an AudioWorklet: four parts, all nine engines and presets, LFO and effects, sample-for-sample the same as the CLI. GitHub Pages serves it with the WASM at `https://ehartye.github.io/agent-felucca/live/felucca-live.js` (CORS-enabled), with a keyboard demo at [ehartye.github.io/agent-felucca/live](https://ehartye.github.io/agent-felucca/live/). See [skills/felucca-synth/references/live-browser.md](skills/felucca-synth/references/live-browser.md).

```js
import { startFelucca } from 'https://ehartye.github.io/agent-felucca/live/felucca-live.js';
const live = await startFelucca();          // from a click: browsers need a gesture for audio
live.voice(0, 'phys', 'TEMPLE BELL', { reverb: 0.4 });
live.note(0, 67, 100, 1.2);
```

## CLI Commands

Every command prints valid JSON on stdout (add `--pretty` for indented output). Failures print a single-line JSON error `{"error":{"code","category","retryable","message","pointer?","hint?","received?"}}` on stderr.

Exit codes: `0` success, `2` usage/argument error (`E_USAGE`), `1` all other failures (`E_SCHEMA`, `E_NOT_FOUND`, `E_CONFLICT`, `E_DSP_VERIFY`, `E_WASM`, `E_TOOLCHAIN`, `E_INTERNAL`).

| Command | Purpose |
| --- | --- |
| `felucca capabilities` | Print version, schemas (`felucca/patch@1`, `felucca/pattern@1`), sample rate (`48000`), built-in engines, WASM SHA-256, commands, and error codes. |
| `felucca engines [id]` | List all built-in (and loaded custom) engines with parameter descriptors and factory presets, or inspect one engine by id/name. Supports `--engine <file>` and `--engines-dir <dir>`. |
| `felucca render <file> --out <wav>` | Render a patch or pattern to 48 kHz stereo WAV (`--format float32\|pcm16`, `--manifest`, `--engine <file>`, `--engines-dir <dir>`). |
| `felucca check <file>` | Validate schema and render in memory to verify finiteness, non-silence, peak, RMS, and DC offset without writing a WAV. |
| `felucca engine new <name>` | Scaffold `<name>.engine.mjs` and `<name>.patch.json` (`--dir <path>`, `--force`). |
| `felucca engine check <file>` | Load and DSP-verify a trusted local custom JS/TS engine module in-process. |
| `felucca preview <targets...>` | Start a plain-HTTP LAN `<audio>` WAV preview server (`--host`, `--port`, `--token`, `--no-token`) and print `{ url, host, port, tokenEnabled, tracks }` on stdout. |

### Trusted Local Module Boundary

`--engine <file>`, `--engines-dir <dir>`, and `engine check <file>` dynamically import and execute local JavaScript/TypeScript engine modules **in-process** in Node. Use these options only with trusted local files you authored or reviewed.

## Handing Off 48 kHz WAVs to `agent-beeps`

`felucca render` writes canonical 48 kHz stereo RIFF/WAVE files (`float32` format 3 by default, or `pcm16` format 1) that `agent-beeps` decodes natively with zero resampling and zero FFmpeg:

```sh
# Render a 4-track synth pattern with a metadata sidecar
felucca render examples/synth-quartet.pattern.json --out out/quartet.wav --manifest

# Inspect loudness, true peak, and spectral metrics in agent-beeps
beeps analyze out/quartet.wav

# Compare two synth renders or import into an agent-beeps sample library
beeps compare out/quartet-a.wav out/quartet-b.wav
beeps diff out/quartet-a.wav out/quartet-b.wav
beeps sample import out/quartet.wav --name synth-quartet
```

## Managed Runtime Install (Codex / Claude Code)

Requires **Node.js >= 24** with npm. No Docker, C compiler, Chromium, or FFmpeg is needed.

```sh
# Install the verified managed runtime into ~/.agent-felucca/releases/<key>
# (set AGENT_FELUCCA_HOME to relocate)
node scripts/setup.js --json

# Verify release receipt, content fingerprint, dependencies, and standalone felucca.wasm
node scripts/setup.js --check --json

# Run commands through the fail-closed managed launcher (used by all skills)
node scripts/run-managed.js capabilities
```

If any file inside an installed release is modified or mismatched against the plugin checkout, `scripts/run-managed.js` and `scripts/setup.js --check --json` fail closed rather than executing drifted code.

## Development & Verification

```sh
npm run typecheck       # TypeScript strict typecheck (tsc --noEmit)
npm test                # Fast pure-Node Vitest suite (zero Docker required)
npm run wasm:verify     # Verify standalone felucca.wasm ABI, determinism, and safety bounds
npm run test:toolchain  # Explicit Docker/emcc WASM rebuild + 122/122 upstream 44.1 kHz parity
```

## License & Attribution

Licensed under the [MIT License](LICENSE).

Vendors [Hügelton Instruments' `Felucca-Engines`](vendor/felucca-engines/LICENSE) (MIT License, Copyright (c) 2026 Leo Kuroshita / Hügelton Instruments).
