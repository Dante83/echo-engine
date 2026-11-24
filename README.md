# echo-engine

A browser-native **spatial audio engine** for A-Frame and Three.js worlds. Drop one component on
your scene and sound follows the listener through the world: HRTF binaural positioning,
distance and air absorption, muffling behind hills and underwater, procedural wind and water,
and ecotope soundscapes that change with the biome. It runs on a Web Audio `AudioWorklet` with a
physics Worker, and falls back gracefully when the browser can't give it those.

echo-engine lives *above* [a-faraway-land](../a-faraway-land): a-faraway-land and its sibling
packages (A-Starry-Sky, A-Restless-Ocean) **bake** the world; echo-engine **runs** the sound for
that world. It also works on its own, with hand-placed emitters, and needs no server.

> **Headphones recommended.** The output target is binaural HRTF over stereo.

> **Better together.** Wind, rivers, waves and the waterline are driven by what a-faraway-land and
> A-Restless-Ocean know about the world. Every one of those reads is optional and null-safe, so
> echo-engine stays quiet and happy when a sibling isn't on the page.

## Live demo

[`examples/index.html`](examples/index.html) is a zero-asset demo: a beacon orbits you through the
full pipeline, with an underwater toggle and a forest ecotope. See
[Running the demo](#running-the-demo).

For the long tour (architecture, how one sound reaches your ears, the threading model, and the
world-to-sound contract with a-faraway-land) read **[HOW-IT-WORKS.md](HOW-IT-WORKS.md)**.

## Prerequisites

* [A-Frame](https://aframe.io) 1.7.0 or newer (the Three.js adapter is used underneath), or your
  own Three.js scene driving `Echo.runtime.ThreadedEngine`.
* A browser with Web Audio `AudioWorklet` support (any current Chrome, Edge, Firefox or Safari).
* Optional: cross-origin isolation (COOP/COEP) for the `SharedArrayBuffer` fast path. Without it
  everything still works, just on a lower tier. See [Performance tiers](#performance-tiers).

## Installing

Copy these files from `dist/` into your project:

* `echo-engine.v0.1.0.min.js`
* `echo-processor.min.js` (the AudioWorklet)
* `physics-worker.min.js` (the physics Worker)
* `coi-serviceworker.js` (optional, unlocks `SharedArrayBuffer` on static hosts)

Then add the scripts after A-Frame:

```html
<script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>
<script src="{PATH_TO_JS_FOLDER}/coi-serviceworker.js"></script>  <!-- optional; load first -->
<script src="{PATH_TO_JS_FOLDER}/echo-engine.v0.1.0.min.js"></script>
```

The worklet and worker can't share the page's global scope, so they are loaded by URL rather than
by script tag. They are found next to the bundle by default; if you serve them elsewhere, pass
`workerUrl` and `processorUrl` (absolute URLs) when you create a `ThreadedEngine`.

The un-minified `echo-engine.v0.1.0.js` is in `dist/` too, if you want readable stack traces.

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

## Configuration

### `echo-soundscape`

Put this on the `<a-scene>`.

| **Tag**            | **Description**                                                                 | **Default Value**  |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL of the `soundscape.json` manifest                                           | `''`               |
| `streamRadius`     | Distance (meters) within which assets are fetched                               | `64`               |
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

**Recorded water.** Rivers, falls, surf, lake shores and the sound under the surface lead with
recorded, simulation-timed loops (`assets/water/`, WaterSounds), 15 per kind of water; each voice blends
the two nearest its own drivers (flow speed, wave height), and a river's depth bends its recording lower.
Out over open water, away from any beach, a ring of the same ocean recordings plays the open sea. A **body in water** — wading strides, swim
strokes, kicks under water, coming up, going in, breath let out under water, steps in mud — comes from a
second recorded set (`assets/water/contact/`), played by whoever owns the body (a-loveable-avatar's
`loveable-sounds` does this by itself) through `Echo.runtime.adapters._active.contact`. Both are fetched
lazily, only the recordings actually heard. They are found beside the script (`src/` or `dist/` in this
repo's layout); host them anywhere else with `Echo.config = { waterClipBase: 'https://…/assets/water/' }`
before echo loads.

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

## Performance tiers

`ThreadedEngine` picks the best tier the page can support, with no code on your part:

| **Tier**                      | **Needs**                         |
|-------------------------------|-----------------------------------|
| SAB + Worker + Worklet        | cross-origin isolation (COOP/COEP)|
| Worker, no `SharedArrayBuffer`| a Worker                          |
| Main thread                   | nothing                           |

Same audio on every tier; the faster tiers just keep the main thread free. To get the fast path,
serve your page with `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`, or load `coi-serviceworker.js` first on a static host
you don't control. The full recipe is in
[`src/js/runtime/coop-coep/README.md`](src/js/runtime/coop-coep/README.md).

## Programmatic API

The bundle exposes one global, `Echo`.

| **Name**                         | **Description**                                                       |
|----------------------------------|-----------------------------------------------------------------------|
| `Echo.VERSION`                   | Library version string                                                |
| `Echo.runtime.ThreadedEngine`    | Host for the Worker + Worklet + native engine; `ThreadedEngine.create(ctx, opts)` |
| `Echo.runtime.adapters.SceneAdapter` | Duck-typed adapter between a scene and the engine                     |
| `Echo.runtime.EcotopeHost`       | Spawns, ages and frees ecotope one-shots                              |
| `Echo.runtime.PlaylistHost`      | Music and radio beds with crossfades                                  |
| `Echo.runtime.WindLayer`         | The wind layer used by `echo-soundscape`                              |
| `Echo.runtime.WaterLayer`        | The water layer used by `echo-soundscape`                             |
| `Echo.core.texture.WaterContact` | Recorded body-in-water sounds: `Library(ctx).request({ set, … })` → stems with buffers |
| `Echo.core.*`                    | Framework-agnostic engine: spatializer, medium, emitters, ecotope, texture recipes, bake contracts |

`ThreadedEngine` options include `maxSources`, `engine`, `bundleUrl`, `workerUrl` and
`processorUrl`. [`examples/demo.js`](examples/demo.js) shows a complete use without A-Frame.

## Design commitments

* **Bake offline, drive parameters at runtime.** Heavy acoustics are precomputed offline and the
  runtime is a cheap, tunable parametric model. Real-time wave or ray simulation in the audio
  thread is an explicit non-goal.
* **Binaural HRTF over stereo** is the output target. Multichannel is a non-goal for now.
* **Client-pull, no server.** The runtime reads a static manifest and fetches what it needs.
* **Degrade gracefully** without `SharedArrayBuffer`.

## Building from source

The page bundle is a concatenation of `src/js`, minified with [terser](https://terser.org):

```bash
npm i -g terser                              # once
python3 src/python/make-combined.py
```

This writes to `dist/`: `echo-engine.v0.1.0.js` and `.min.js`, stable-name
`echo-engine.master.js` and `.master.min.js` copies, and `echo-processor` and `physics-worker`
(readable and `.min.js`). The build is path-anchored, so it runs from anywhere. Without terser,
the readable files still build and the minify step is skipped with a warning.

```
src/js/core/      framework-agnostic engine (no Three.js / A-Frame)
src/js/runtime/   A-Frame adapter, ThreadedEngine host, COOP/COEP recipe, streaming
src/python/       build (make-combined.py), dev server, content scripts
dist/             built, <script>-consumable files
examples/         zero-asset standalone demo
tests/            headless test pyramid
```

## Running the demo

```bash
python3 src/python/serve.py 8001             # then open http://127.0.0.1:8001/examples/
```

`serve.py` sends real COOP/COEP headers, so the HUD should read `SAB + worker + worklet`. Any
static server also works (`python3 -m http.server 8080`); the demo then tries to upgrade itself
with `coi-serviceworker.js` and otherwise drops to a lower tier automatically.

## Tests

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: thread transports, the physics-producer and audio-consumer halves, pure acoustics math,
and real `OfflineAudioContext` renders.

## Status

**v0.1.0 is the first release.** The thread spine, AudioWorklet and Worker fast path, HRTF
spatializer, medium and material absorption, emitter kinds, ecotope engine, wind and water
layers, terrain line-of-sight, the client-pull streamer and the `echo-soundscape` /
`echo-emitter` components are built and tested. Painted-mask emitter sampling, the native probe
baker and ambisonics are scaffolded behind frozen contracts. Authoring tools (painting
soundscapes, importing sounds, baking) belong to the a-faraway-land editor. The Worker, Worklet
and `ThreadedEngine` I/O glue has no automated browser test yet.

## Author

* **David Evans / Dante83** - *Main Developer*
* **Claude (Anthropic)** - *Coding Buddy & AI Contributor (v0.1.0)*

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
