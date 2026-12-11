# Example score and arrangement

`lightsail.score.json` is the compiled score of "Lightsail", a song bundled with
[agent-beeps](https://github.com/ehartye/agent-beeps) (MIT), written by `beeps song score lightsail` (agent-beeps 0.42.0).
`lightsail.arrangement.json` performs it on felucca's four parts: its kick, snare and hat tracks on one `DRUM` part, and
the arp, lead and bell tracks sharing one `FM6` part.

```sh
felucca check examples/scores/lightsail.arrangement.json
felucca render examples/scores/lightsail.arrangement.json --out lightsail.wav
felucca live-score examples/scores/lightsail.arrangement.json --out lightsail.live.json
```
