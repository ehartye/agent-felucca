# Arrangements: performing a composed score on felucca

`felucca/arrangement@1` plays a song written in [agent-beeps](https://github.com/ehartye/agent-beeps)
(`beeps/song@1`: chord symbols, voice-led chords, arps and bass from the progression, sections and form) on felucca's
four parts. beeps writes the music; felucca performs every note.

1. In the beeps project: `beeps song check <song>`, then `beeps song score <song> --out song.score.json`
   (`beeps/score@1`: notes in beats with sounding pitch, sections, harmony, key). Write the song for four felucca parts.
2. Map score tracks to parts in an arrangement beside it:

```json
{
  "schema": "felucca/arrangement@1",
  "name": "Lightsail on felucca",
  "score": "./lightsail.score.json",
  "fx": { "delaySync": "3/16", "delayFeedback": 35, "reverbSize": 70, "reverbDamp": 40 },
  "parts": {
    "drums": { "tracks": [{ "track": "kick", "note": "kick" }, { "track": "snare", "note": "snare" }, { "track": "hat", "note": "chh" }],
               "engine": "DRUM", "preset": "CLUB 909", "gainDb": -4 },
    "bass":  { "tracks": ["bass"], "engine": "FM6", "preset": "DX BASS", "gainDb": -3 },
    "strings": { "tracks": ["strings"], "engine": "ANALOG", "preset": "STRINGS", "gainDb": -9, "sends": { "chorus": 30, "reverb": 35 } },
    "bells": { "tracks": ["arp", "lead", "bell"], "engine": "FM6", "preset": "GLASS BELL", "gainDb": -11, "sends": { "delay": 25 } }
  }
}
```

   - One to four `parts`, each with the pattern track fields (`engine`, `preset`, `params`, `amp`, `filterType`, `fenv`,
     `mono`, `gainDb`, `pan`, `lfo`, `sends`), plus `tracks`, an optional `transpose` and `gate` (beats held by notes the
     score leaves to the instrument, default 0.25). Built-in engines only.
   - Several score tracks may share a part. A beeps drum kit is one track per drum with pitchless hits: give each a
     `note` (drum aliases work) and put them on one `DRUM` part. Other notes play the score's `sounding` pitch plus any
     `transpose`.
   - `score` is a path relative to the arrangement, or the score object inline. `loops` repeats it.
   - **Mix moves are performed.** The score's section moves (a track's gain, pan, lowpass cutoff, reverb and delay
     sends, at once or ramped over bars) play on the track's part, relative to the beeps track's own baseline: gain and
     pan as offsets from the part's `gainDb` and `pan`, sends scaled by the same dB change (a send the part does not use
     takes the score's level), and cutoff moved along the part's cutoff parameter by octaves (felucca's cutoffs span
     30 Hz to 16 kHz over 0..127, about 14 units an octave; engines without one skip cutoff moves). Ramps step every
     256 frames; a change the score makes at once ramps over 10 ms so it does not click. A part playing several tracks
     follows their moves only when they all move alike; otherwise it skips them and `ignored` says so. Give a track
     with its own swells its own part.
3. `felucca check song.arrangement.json` validates and renders in memory. Its `arrangement` block lists each part's notes
   and `peakHeldNotes` (a warning above felucca's 8 voices per part; release tails are not counted), `unmapped` score
   tracks, and `ignored` score features (per-note pan spread of chord voices, expression curves, moves skipped on a
   shared part).
4. `felucca render song.arrangement.json --out song.wav`, then `felucca preview song.wav` for the owner's ear: beeps'
   album and audio lints measure beeps instruments, not felucca.
5. For a web page: `felucca live-score song.arrangement.json --out song.live.json`, then `playScore(live, score)` from
   the live host (see `live-browser.md`). It plays the same compiled events the render renders, sample for sample.
