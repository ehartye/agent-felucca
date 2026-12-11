# Playing felucca live in a browser

`runtime/browser/felucca-live.js` runs `felucca.wasm` in real time from an AudioWorklet: four parts, the nine
built-in engines and their presets, LFO, chorus/delay/reverb. It renders sample-for-sample what the CLI renders
for the same commands (`tests/live/live-worklet.test.ts` checks this against the Node host).

GitHub Pages serves it with the WASM, CORS-enabled, so another page can import it directly:

```js
import { startFelucca, startStepClock, DRUM } from 'https://ehartye.github.io/agent-felucca/live/felucca-live.js';

button.onclick = async () => {                       // audio needs a user gesture
  const live = await startFelucca({ muted: false });
  live.voice(0, 'fm6', 'GLASS BELL', { reverb: 0.3 });
  live.voice(3, 'drum', 'CLUB 909');
  live.fx({ delayMs: 400, feedback: 0.35, size: 0.7 });
  live.onNote(({ part, note, time }) => sparkle(part, note)); // fires as the note reaches the speakers
  startStepClock(live, { bpm: 112, onStep(step, t) {
    if (step % 4 === 0) live.note(3, DRUM.kick, 110, 0.1, t);
    if (step % 3 === 0) live.note(0, 72 + (step % 7), 96, 0.3, t);
  }});
  requestAnimationFrame(function frame() { live.pump(); requestAnimationFrame(frame); });
};
```

A keyboard demo is at `https://ehartye.github.io/agent-felucca/live/`.

## API

| Call | Does |
|---|---|
| `startFelucca({ muted?, wasmUrl?, workletUrl? })` | Opens a 48 kHz AudioContext, loads the worklet and WASM. Call from a click or key handler. |
| `voice(part, engineId, presetName, { gainDb, pan, chorus, delay, reverb, atSec })` | Engine and preset by name (`fm6`, `'GLASS BELL'`), mix and sends 0..1. Unknown names throw with the valid list. |
| `note(part, note, vel, durSec, atSec?)` / `noteOn` / `noteOff` | Notes on the audio clock; omit `atSec` for "now". DRUM notes: `DRUM.kick` (36), `snare`, `clap`, `chh`, `ltom`, `ohh`, `htom`, `perc`. |
| `param(part, labelOrIndex, value, atSec?)` | An engine parameter by its label as `engines[i].params` lists it (ANALOG: `'CUT'`, `'RES'`, `'WAVE'`) or by index (`P.ATK` .. `P.E0 + n`). Enum parameters list their choices in `names`. |
| `mix`, `lfo(part, { wave, rateHz, depth, target })`, `fx({ delayMs, feedback, size, damp })` | The scaling `felucca/pattern@1` uses, with 0..100 values given as 0..1: the same part set up live and in a pattern renders the same. LFO targets `pitch`, `cutoff`, `amp`, `pan`, `e0`..`e7`. |
| `startStepClock(live, { bpm, stepsPerBeat, swing, onStep })` | Schedules steps about 120 ms ahead (the Web Audio "two clocks" pattern) so notes stay on the grid; `setBpm`, `stop`, `restart`. |
| `onNote(fn)` + `pump()` | Every note that started, delivered when it is heard (output latency included). Call `pump()` each animation frame and drive pictures from it, not from a second timer. |
| `playScore(live, liveScore, { loop, atSec, onSection })` | Play a `felucca/live-score@1` file (`felucca live-score`, see `arrangements.md`): the arrangement's setup and compiled events, frame for frame what `felucca render` renders. Returns `{ beat, harmony, stop() }`; `harmony` is the chord sounding now, for a live voice to stay in key. |
| `startFelucca({ context, destination })` | Several feluccas on one AudioContext: each is a full four-part felucca; `close()` leaves a shared context open. |
| `flush(parts?)` | Drop queued commands not yet played (before a track switch). |
| `analyser`, `output`, `setMuted(bool)`, `stats`, `panic()`, `close()` | The analyser listens before the output gain, so a muted synth still drives visuals. `stats.renderMs` is audio-thread time spent per second. |

## Limits

- Timers stall in hidden tabs while the audio clock runs on: `startStepClock` and `playScore` skip steps and events that came due meanwhile instead of playing them all at once.
- Types: `felucca-live.d.ts` beside the module.

- 48 kHz only. A browser that refuses a 48 kHz AudioContext gets a clear error from `startFelucca`.
- Built-in engines only: custom JS engines (`--engine`) run in Node, not in the worklet.
- Notes start about 25 frames after their command, as in the CLI: that is the engines' own onset.
- Measured cost in Chromium: under 5% of the audio thread with all four parts and the effects busy.
