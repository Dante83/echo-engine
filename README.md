# echo-engine

A browser-native **spatial audio engine** for the webland suite. It runs as a layer
*above* [a-faraway-land](../a-faraway-land): a-faraway-land and its sibling component
packages (A-Starry-Sky, a-water, future river/water) **bake** the world; echo-engine
**runs** the sound for that world on a Web Audio `AudioWorklet`.

## What it is

- A **framework-agnostic core** (`src/js/core`) that does world-class browser spatial
  audio: HRTF binaural spatialization, distance/medium/material attenuation, a
  procedural ecotope soundscape engine, and an offline acoustic-probe bake.
- A **runtime A-Frame/Three.js adapter** (`src/js/runtime`) — an `a-sound` component
  that streams a baked sound set as the user moves through a world.
- An **authoring toolset** that lives inside the a-faraway-land editor: paint
  soundscapes as *layers* (same as terrain), import sounds, set up loopers/one-shots,
  and bake a final sound set.

> **New here?** Read **[HOW-IT-WORKS.md](HOW-IT-WORKS.md)** for the full tour — the
> architecture, how one sound reaches your ears, the threading model, and (most importantly)
> the **world ↔ sound contract** between echo-engine and a-faraway-land.

## Design commitments (read before contributing)

- **Bake offline, drive parameters at runtime.** Following Microsoft Project Acoustics
  and Valve's Steam Audio, heavy acoustics are precomputed offline (exactly like
  a-faraway-land's erosion bake) and the runtime is a cheap, designer-tunable
  parametric model. **Real-time wave/ray simulation in the audio thread is an explicit
  non-goal.**
- **Binaural HRTF-over-stereo is the output target.** Multichannel 5.1/7.1 is a
  non-goal for v1 (browser support is unreliable; metaverse users are on headphones).
- **Client-pull, no server.** Like a-faraway-land, the runtime reads a static
  `soundscape.json` manifest and `fetch()`es sound assets/sound-mask tiles
  camera-driven by distance. There is no backend. The editor's write endpoint is a
  dev-time Vite convenience only.
- **Degrade gracefully without SharedArrayBuffer.** SAB (which needs COOP/COEP
  cross-origin isolation) is the fast path; every feature also works over a non-SAB
  `MessagePort`/`AudioParam` fallback.

## Layout

```
src/js/core/      framework-agnostic engine (no Three.js / A-Frame)
  thread/         SAB ring buffer + Atomics, non-SAB fallback, param-block schema
  spatializer/    per-source chain, voice pool, reverb bus, distance/cone
  medium/         ISO 9613-1 air absorption, material absorption, underwater percept
  emitters/       point / cone / area-volume / line-spline / listener-attached
  ecotope/        biome × time-of-day × weather → weighted sound pool rules engine
  bake/           offline probe-bake contracts (voxelize → probe → trilerp)
  worker/         PhysicsResolver (pure) + physics-worker.js (standalone entry)
  worklet/        SnapshotReader (pure) + echo-processor.js (standalone AudioWorklet)
src/js/runtime/   A-Frame `a-sound` adapter, ThreadedEngine host, COOP/COEP recipe, streaming
  coop-coep/      coi-serviceworker.js + recipe to unlock SharedArrayBuffer on static hosts
src/python/       concat build (make-combined.py) + content/test scripts
dist/             echo-engine.vX.Y.Z.js + worklet/worker/SW standalones — <script> consumable
examples/         zero-asset standalone demo (plain <script>, no build step)
tests/            headless test pyramid (pure Node + OfflineAudioContext)
```

## Build

```bash
python3 src/python/make-combined.py          # → dist/echo-engine.v0.1.0.js
```

The build is path-anchored, so it runs from anywhere (repo root or `src/python/`).

## Run the demo

A point source orbits the listener, driven through the **full threaded pipeline**
(`ThreadedEngine` → physics Worker → AudioWorklet → native HRTF graph; no assets). Toggle
the underwater preset and the forest ecotope. The HUD's *transport path* shows which tier
was selected and *param frames* proves the pipeline is live. Headphones recommended.

**To exercise the SharedArrayBuffer fast path** (recommended) use the bundled dev server,
which serves the repo cross-origin isolated via real COOP/COEP headers:

```bash
python3 src/python/serve.py 8001             # then open http://127.0.0.1:8001/examples/
```

The HUD should read `SAB + worker + worklet`. This is deterministic and avoids the
service-worker quirks that block Workers under SW-synthesized COEP in some browsers
(notably Firefox).

**Plain static hosting** also works — serve the repo any way you like:

```bash
python3 -m http.server 8080                  # then open http://localhost:8080/examples/
```

Here `examples/coi-serviceworker.js` tries to upgrade the page to cross-origin isolation on
its own (it registers a service worker and reloads once). Where that succeeds you get the
SAB path; where it doesn't, the demo **degrades automatically** to the non-SAB Worker or the
main-thread path — same audio, lower tier. (If you switch from `coi-serviceworker.js` to
`serve.py` on the *same* port, unregister the old service worker first, or just use a fresh
port.) See `src/js/runtime/coop-coep/README.md` for the full header recipe.

## Test

```bash
cd tests/test-echo-engine && npm install && npm test
```

Four tiers, all headless:
- **thread** — pure Atomics: SAB ring FIFO, seqlock snapshot consistency, SAB↔non-SAB parity.
- **thread2** — the fast-path halves over a real SAB seqlock: the physics producer
  (`PhysicsResolver`) writes what `emitter.toSlot` would, and the audio consumer
  (`SnapshotReader`) reuses last-known + counts an underflow on a torn read.
- **skeletons** — pure math: air/material/underwater curves, emitter slot geometry,
  deterministic ecotope scatter, probe trilerp.
- **dsp** — real `OfflineAudioContext` (`node-web-audio-api`): gain scaling, ILD pan
  direction, LPF rejection, and the full emitter→medium→engine render path.

## Status

v0.1.0 in development. **Implemented & tested (44 passing):** the thread spine (SAB +
non-SAB transports, seqlock, event ring), the **AudioWorklet + physics-Worker fast path**
(a `PhysicsResolver` that resolves the emitter set into the seqlock snapshot off-thread, a
graceful-underflow `SnapshotReader`, the standalone `physics-worker.js` / `echo-processor.js`
entries, a `ThreadedEngine` host that picks SAB+Worker+Worklet / Worker-only / no-thread
main-thread fallback transparently, the `coi-serviceworker.js` COOP/COEP recipe that unlocks
SAB on static hosts, and the standalone demo wired through the whole pipeline), the HRTF
spatializer (per-source chain, voice
pool/stealing, reverb bus), the medium/material core (ISO 9613-1 air, material table,
underwater preset), the emitter taxonomy (point/cone/line/listener-attached deep;
area mask sampling stubbed), the ecotope rules engine, the probe-bake data contract +
runtime trilerp, and the **runtime integration surface** — a client-pull
`SoundscapeStreamer` (manifest + LRU + distance selection), a duck-typed `SceneAdapter`,
and the `echo-soundscape` / `echo-emitter` A-Frame components that drop into a deployed
a-faraway-land world. **Scaffolded behind frozen contracts:** painted-mask emitter
sampling, the native probe baker, ambisonics/SOFA. **Not yet built:** the a-faraway-land
**editor-side** authoring (soundscape layer kind, import/loopers UI, `sound-bake-worker`,
`save.js` → `soundscape.json`) — that work is gated on a-faraway-land exposing a
material/biome sampler (`getMaterialMaskAt` is currently a stub returning `null`); the
runtime already consumes it null-safely, so it wires in with zero changes here once it
lands. The threaded fast path is verified by the pure-logic tests + the browser demo, but
the Worker/Worklet/`ThreadedEngine` I/O glue has no automated browser test yet. See the
plan in `~/.claude/plans/` and the research PDF in this repo.
