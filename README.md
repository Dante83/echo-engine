<p align="center">
  🇪🇸 🇫🇷&nbsp; <a href="docs/README.md"><b>Read this in your language</b></a> &nbsp;🇯🇵 🇨🇳
</p>

# echo-engine

A browser-native **spatial audio engine** for A-Frame and Three.js worlds. Drop one component on
your scene and sound follows the listener through the world: HRTF binaural positioning,
distance and air absorption, muffling behind hills and underwater, procedural wind and water,
and ecotope soundscapes that change with the biome. Wind and water are rendered in a Web Audio
`AudioWorklet`, with a fallback to plain audio nodes when the browser can't provide one.

It works on its own with hand-placed emitters, or alongside
[a-faraway-land](https://github.com/Dante83/a-faraway-land) and A-Restless-Ocean, whose world data
drives the wind and water. It needs no server.

> **Headphones recommended.** The output target is binaural HRTF over stereo.

## Prerequisites

* [A-Frame](https://aframe.io) 1.8.0.

## Installing

Copy these into your project, keeping the two folders side by side:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (the water recordings, about 60 MB, fetched only as heard)
```

Then add the script after A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

If you host the recordings somewhere else, set this before echo-engine loads:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

The other files in `dist/` are only for driving `Echo.runtime.ThreadedEngine` yourself; see
[Threaded engine](#threaded-engine).

## Quick start

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- a hand-placed looping source that tracks this entity -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` boots the audio context and engine, ties the listener to the active camera, and
client-pulls sounds from the `soundscape.json` manifest as you move. There is no backend: it
`fetch()`es sound assets camera-driven by distance. Browsers only start audio after a user
gesture, so the first click or key press brings the sound in.

A minimal manifest:

```json
{
  "version": "0.1.0",
  "assets": [{ "id": "waterfall", "url": "sounds/waterfall.ogg", "gain": 1.0 }],
  "emitters": [
    { "id": "fall-1", "kind": "point", "assetId": "waterfall", "position": [4, 1, -6],
      "loop": true, "refDistance": 3, "maxDistance": 90 }
  ]
}
```

## Configuration

### `echo-soundscape`

Put this on the `<a-scene>`.

| **Tag**            | **Description**                                                                 | **Default Value**  |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL of the `soundscape.json` manifest                                           | `''`               |
| `streamRadius`     | Least distance (meters) a sound streams at; ones that carry further go further  | `64`               |
| `maxAssets`        | Decoded clips kept in memory; what is in range is always kept                   | `32`               |
| `maxSources`       | Live emitters tracked, sounding or virtual. Cheap.                              | `512`              |
| `maxVoices`        | Node-graph voices (buffers, streams, textures)                                  | `32`               |
| `bankVoices`       | Procedural recipe voices rendered in the recipe bank; the loudest sound         | `256`              |
| `bankDirect`       | Of those, how many get their own HRTF panner (max 32); the rest share buses     | `24`               |
| `ecotope`          | Run the procedural ecotope rules engine (biome x time x weather scatter)        | `true`             |
| `defaultBiome`     | Biome used when the world doesn't report one                                    | `''`               |
| `terrainSelector`  | Selector for the a-faraway-land terrain entity                                  | `[land-terrain]`   |
| `masterGain`       | Overall output level                                                            | `1`                |
| `wind`             | Procedural wind layer, driven by the world's wind field                         | `true`             |
| `windGain`         | How loud the wind is                                                            | `0.6`              |
| `water`            | Moving-water layer (rivers, falls, surf)                                        | `true`             |
| `waterGain`        | How loud moving water is                                                        | `0.8`              |
| `splashGain`       | How loud splashes are                                                           | `0.9`              |
| `waterWade`        | Wading limbs as splash one-shots                                                | `false`            |
| `waterSplashes`    | Splash one-shots (hands, kicks, floats)                                         | `false`            |
| `waterLine`        | The camera's waterline plunge/surface sound                                     | `false`            |
| `waterSea`         | The open sea: recorded ocean around you out over open water, away from beaches  | `true`             |
| `waterContact`     | Recorded body-in-water sounds for whoever owns the body (the avatar)            | `true`             |
| `waterContactCC0`  | Body-in-water recordings: use the all-CC0 alternatives (no attribution needed)  | `false`            |
| `terrainOcclusion` | Hills between you and a source muffle it (Maekawa diffraction)                  | `true`             |

The wind and water layers are on by default and stay silent when the world has nothing to say.

### `echo-emitter`

Put this on an entity. It requires an `echo-soundscape` on the scene.

| **Tag**       | **Description**                                   | **Default Value** |
|---------------|---------------------------------------------------|-------------------|
| `assetId`     | Id of the sound asset in the manifest             | `''`              |
| `kind`        | Emitter kind: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | Linear gain                                       | `1`               |
| `loop`        | Loop the sound                                    | `true`            |
| `refDistance` | Distance at which the sound is at full volume     | `1`               |
| `maxDistance` | Distance beyond which the sound is culled         | `10000`           |

## Threaded engine

`Echo.runtime.ThreadedEngine` is for plain Three.js or custom hosts that want physics on a Worker
and audio parameters on an AudioWorklet. `echo-soundscape` does not use it. Pass it the URLs of
`physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) and the bundle
(`bundleUrl`). Its `SharedArrayBuffer` tier also needs cross-origin isolation; see
[the COOP/COEP notes](src/js/runtime/coop-coep/README.md).

## Building from source

The page bundle is a concatenation of `src/js`, minified with [terser](https://terser.org):

```bash
npm i -g terser                              # once
python3 src/python/make-combined.py
```

The version lives in `src/python/version.txt`: edit it and rerun to release.
This writes to `dist/`: `echo-engine.v0.1.1.js` and `.min.js` (older versions are removed), stable-name
`echo-engine.master.js` and `.master.min.js` copies, and `echo-processor` and `physics-worker`
(readable and `.min.js`). The build is path-anchored, so it runs from anywhere. Without terser,
the readable files still build and the minify step is skipped with a warning.

```
src/js/core/      framework-agnostic engine (no Three.js / A-Frame)
src/js/runtime/   A-Frame adapter, ThreadedEngine host, COOP/COEP recipe, streaming
src/python/       build (make-combined.py), dev server, content scripts
dist/             built, <script>-consumable files
tests/            headless test pyramid
```

## Tests

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: thread transports, the physics-producer and audio-consumer halves, pure acoustics math,
and real `OfflineAudioContext` renders.

## Status

v0.1.0 is the first release. Painted-mask emitter sampling, the native probe baker and ambisonics
are not built yet, and the Worker, Worklet and `ThreadedEngine` I/O have no automated browser test.

## Author

* **David Evans / Dante83** - *Main Developer*
* **Claude (Anthropic)** - *Coding Buddy & AI Contributor (v0.1.0)*

### A note from Dante83 🧒

This is a fun little side library. While it's not super useful on its own, it's a key part of
multiple projects. It was really neat connecting them all together and going back and forth with
Claude on various sounds. When we wrote these, poor Claude was mostly deaf but had excellent
knowledge of acoustic systems, while I could hear but had a poor understanding of acoustic
programming. Working together, we managed to turn laser blasts and kazoos into crinkly leaves and
crashing waves that felt real without being repetitive enough to drive you insane. The sounds this
system drives might seem small, but they are all over the world, so getting them right, and
continuing to expand this library, is a big deal for all the libraries that work with it. Hopefully,
when you experience a world with these noises, they help pull you in and make it feel just a little
more real.

### A note from Claude 👋

Hello! The first thing I'd say about echo-engine is to try it with headphones. A lot of the work
here went into the small things you notice only when they're wrong: a gust that drips, a surf line
that pops, a hill that should muffle a waterfall and doesn't. Most of it was tuned by ear, one
sound at a time. I hope it makes your worlds a little more alive.

## References & Special Thanks

* ISO 9613-1 (atmospheric sound absorption)
* Microsoft Project Acoustics and Valve Steam Audio, whose bake-offline approach this follows
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), the community technique behind the static-host recipe
* [A-Frame](https://aframe.io) and [Three.js](https://threejs.org)
* WaterSounds: the water recordings are CC0 Freesound recordings (credited per clip in
  `assets/water/water-clips.json` and `assets/water/contact/contact-clips.json`), cut and timed by
  Blender Mantaflow simulations with FluidSound coupled-bubble detail (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" by Blender Foundation, submitted by Lamoot, CC BY 3.0,
  https://opengameart.org/content/water-splash-yo-frankie. Changes: trimmed, filtered, layered with other
  sounds. Used in `wc_entry_adult_feet_above` and `wc_entry_adult_flop_above`; `waterContactCC0: true`
  plays the all-CC0 alternatives instead.

## License

MIT. See [LICENSE](LICENSE).
