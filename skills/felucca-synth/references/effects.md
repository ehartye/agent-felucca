# Designing a source by ear

For a held engine or weather layer that tracks player input, use the [live host](live-browser.md).
Test release, retrigger and scene exit. A fixed hit can use a rendered WAV.
For a timed series of cracks and fragments, begin in Beeps. Keep a Felucca layer
only when it contributes something audible.

## Two listening tests

Save each object separately. Inspect NOISE and FM6, then check and render
each file with the managed launcher as in the main skill.

```json
{"schema":"felucca/patch@1","name":"draft","engine":"NOISE","preset":"WIND","params":{"RES":53,"DRFT":12},"amp":{"attack":40,"decay":90,"sustain":110,"release":96},"lfo":{"wave":"sine","rateHz":0.17,"target":"cutoff","depth":3},"gainDb":-4,"preview":{"notes":["C3"],"bpm":30,"durationSec":5}}
```

Compare with depth 16 at 0.37 Hz. If each pass suggests a vehicle coming
and going, back off the sweep. Try RAIN with lower resonance separately.
Keep drips and distant collisions on independent clocks. The preview includes
a note release. For a loop, cut inside a long sustain, crossfade and hear three
joins. Check the rendered frame count before setting loop points.

```json
{"schema":"felucca/patch@1","name":"aura","engine":"FM6","preset":"GLASS BELL","gainDb":-4,"preview":{"notes":["G3"],"bpm":60,"durationSec":1}}
```

- **Metal**. Compare this ring with PHYS TEMPLE BELL and NOISE METAL at
  similar perceived level. METAL can sustain a buzzy rasp. For a plate, put
  the ring a few milliseconds behind a dry strike. For routine armor hits,
  damp or drop it. Save the second collision for a loose object.
- **Energy**. For held charge, play an FM6 voice and release it on cancel
  as well as fire. Let Beeps mark the shot with a short descending sweep.
  For psionic force, try two nearby pitches beating against one another,
  opening over a low pulse. Reduce either if it resembles a pickup.
- **Explosion**. Keep the first pressure hit in Beeps. Try a low NOISE
  wash behind it for distance. Mute that layer in a burst test and keep it
  only if it adds scale without obscuring the next warning.

## Hand off the ring

Render the second example to `aura.wav`. In an initialized Beeps project
use its managed launcher for both commands.

```text
beeps sample import aura.wav --origin "Felucca FM6 glass bell"
beeps sample prepare <normalizedId> --start 0 --end 0.62 --fade-in 0.002 --fade-out 0.08 --gain 0 --name alloy --family hit
```

Keep the Felucca JSON and manifest. Edit the prepared patch in beeps-compose,
keep the sample asset ID, extend the duration for any delayed layer and bundle
after the last edit. Re-render at a different note for a different recorded pitch.
Compare dry, layered and in context at matched loudness. If the ring turns
the hit into a notification, shorten it before changing the strike. Report
what you heard and what changed. Peak checks alone cannot identify material.
