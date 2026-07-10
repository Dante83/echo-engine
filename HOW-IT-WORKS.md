# echo-engine — How it all works

A plain-language tour of the whole system: what it is, how sound gets from a world into your
ears, how the threads fit together, and — importantly — the **contract between the world and
the sound** (which is richer than "a material under your feet").

> If you only read one section, read **[The world ↔ sound contract](#4-the-world--sound-contract)** —
> it's the part that's easy to get wrong, and it's where echo-engine meets a-faraway-land.

---

## Table of contents

1. [The big idea](#1-the-big-idea)
2. [The layers (what lives where)](#2-the-layers-what-lives-where)
3. [How one sound gets to your ears](#3-how-one-sound-gets-to-your-ears)
4. [The world ↔ sound contract](#4-the-world--sound-contract)
5. [Sound *sources*: saved, procedural, looped](#5-sound-sources-saved-procedural-looped)
6. [The threading model](#6-the-threading-model)
7. [Authoring → bake → runtime (the round trip)](#7-authoring--bake--runtime-the-round-trip)
8. [What's built vs. frozen vs. not-yet](#8-whats-built-vs-frozen-vs-not-yet)
9. [Glossary](#9-glossary)

---

## 1. The big idea

echo-engine is a **browser-native spatial audio engine** that runs *above* a-faraway-land.
The split is deliberate, and it's the same split games like *Half-Life: Alyx* (Steam Audio)
and Microsoft's Project Acoustics use:

- **a-faraway-land bakes the world.** The terrain, the buildings, the caves, the materials —
  and (soon) the *acoustics* of all that — are computed **offline**, once, and saved as static
  files. Heavy compute happens here, at author time.
- **echo-engine runs the sound.** At runtime it does only cheap, real-time work: pick which
  sounds are audible, look up the *pre-baked* acoustic parameters for where you're standing,
  and feed a fast audio graph. **No ray tracing or wave simulation happens in the audio
  thread — that's an explicit non-goal.**

Think of it like lighting. You don't path-trace every frame; you bake lightmaps offline and
sample them cheaply at runtime. echo-engine bakes "soundmaps" (acoustic probe fields) and
samples them the same way.

The output is **binaural HRTF over stereo** — the engine simulates how your two ears would
hear each source (direction, distance, the subtle filtering of your head), so on headphones
sounds appear *outside* your head, around you in 3D.

---

## 2. The layers (what lives where)

```
                 ┌─────────────────────────────────────────────┐
   AUTHOR TIME   │  a-faraway-land editor                       │
   (other repo)  │  paint terrain · place buildings · place     │
                 │  sound sources · set up ecotope rules        │
                 │            │ bake                             │
                 └────────────┼────────────────────────────────┘
                              ▼   writes static files (no server)
                 ┌─────────────────────────────────────────────┐
                 │  soundscape.json  +  audio assets  +  probe   │
                 │  field tiles  (the audio analogue of map.json)│
                 └────────────┬────────────────────────────────┘
                              ▼   client pulls by distance
   RUN TIME      ┌─────────────────────────────────────────────┐
   (this repo)   │  echo-engine runtime                         │
                 │   SoundscapeStreamer → SceneAdapter →        │
                 │   PhysicsResolver → [transport] → Engine →   │
                 │   native Web Audio graph → 🎧                 │
                 └─────────────────────────────────────────────┘
```

Inside this repo, two halves:

- **`src/js/core/` — the framework-agnostic engine.** No Three.js, no A-Frame, no DOM. Pure
  audio + math. This is what's deeply tested. Subfolders:
  - `thread/` — the cross-thread data contract (the param schema + the transports).
  - `spatializer/` — the actual sound: per-source filter/gain/pan chain, voice pool, reverb.
  - `medium/` — how air, materials, and water *color* sound (absorption, muffling).
  - `emitters/` — the kinds of sound source (point, cone, line, area, listener-attached).
  - `ecotope/` — the procedural ambience rules engine.
  - `bake/` — the contract for the offline acoustic probe field (the "soundmap").
  - `worker/` + `worklet/` — the optional fast-path threads.
- **`src/js/runtime/` — the glue to a real scene.** Adapters that turn a Three.js/A-Frame
  camera + objects into engine calls, the streaming layer, the `ThreadedEngine` host, and the
  COOP/COEP recipe. This part is allowed to know about frameworks.

The whole thing builds (via `src/python/make-combined.py`) into one `<script>`-loadable
`dist/echo-engine.v0.1.0.js`, exactly like the sibling packages.

---

## 3. How one sound gets to your ears

Take a single source — say a crackling campfire. Each audio frame:

1. **Author state**: the campfire is a *point emitter* at world position `(x,y,z)` with a
   looping buffer, a volume, and a distance falloff.
2. **Resolve** (`emitters/*` + `medium/*`): given your current listener position, the engine
   computes a flat block of numbers in the **frozen schema** — gain (from distance), a
   low-pass cutoff (from air absorption + ground/material + any occlusion), a reverb-send
   level, the source's position *relative to you*, etc. This is pure math; no audio yet.
3. **Deliver** (`thread/*`): that number block is handed to the audio side. Either directly
   (main thread) or across threads via a shared-memory snapshot (the fast path).
4. **Render** (`spatializer/*`): the engine applies those numbers to a native Web Audio chain:

   ```
   AudioBufferSource → biquad LPF → biquad HPF → Gain → PannerNode(HRTF) → master out
                                                    └──→ reverb send → ConvolverNode → master
   ```

   - **LPF/HPF**: muffling from air/material/occlusion (distant or behind-a-wall = darker).
   - **Gain**: distance attenuation lives here (not in the panner) so it's predictable/testable.
   - **PannerNode (HRTF)**: the binaural magic — places the source in 3D around your head.
   - **reverb send**: how much of this source feeds the shared room reverb.

**A key convention worth knowing:** the listener (your ears) sits at the *origin* and only
carries your *orientation* (which way you're facing). Emitters are translated so their
position is *relative to you*, but kept in world axes. So when you turn your head, we rotate
the single AudioListener — we don't recompute every source. Only translation happens per
source in JS; rotation is the browser's job.

Because there are only so many `PannerNode`s a browser can run (~16–32), a **voice pool**
caps active sources and "steals" the quietest one when it runs out. Far-away quiet things
yield to near loud ones.

---

## 4. The world ↔ sound contract

This is the part I previously described too narrowly. The world is **not** a heightmap with a
material under your feet — it's 3D, with materials on **houses, walls, caves, trees**, and all
of that matters to sound. Here's the honest, full contract — three distinct kinds of world
state, each feeding sound through a *different* mechanism:

### 4a. Ground / surface material at a position — *2.5D, cheap, per-frame*

> "What am I standing on / standing near?"

- **Hook**: `getMaterialMaskAt(x, z) → { grass: 0.6, rock: 0.4, … }` on a-faraway-land's
  `land-terrain` component. (Today this is a Phase-D stub returning `null` — the one thing
  blocking this path. echo-engine consumes it null-safely and falls back to a default biome.)
- **Drives**:
  - **Ecotope biome** — grass→meadow, sand→beach, etc. → which procedural ambience plays.
  - **Near-surface absorption** — soft ground (moss, snow) dries and darkens; hard ground
    (rock) is live and bright. (`medium/material-absorption.js`)
- **Why it's cheap**: it's a 2D texture lookup, fine to do every frame as you walk.

### 4b. 3D scene acoustics — *materials on geometry, baked offline*

> "Is a wall between me and that sound? Am I in a cave or a field? What does this room *sound
> like*?"

This is the big one you flagged, and it is **not** an `(x,z)` lookup and **not** a per-frame
raycast. Buildings, walls, caves, and trees — each with an acoustic material (stone reflects,
foliage scatters, cloth absorbs) — are **baked into an acoustic probe field offline**, the
same way erosion is baked:

1. **Voxelize** the 3D scene (geometry + per-surface materials).
2. **Place probes** through the navigable space (a sparse 3D grid).
3. **Bake**, per probe: reverb decay (RT60), tonal EQ, **occlusion**, and arrival direction —
   i.e. the acoustic "fingerprint" of standing *there*, accounting for every wall and tree.
4. **At runtime**, the engine finds the probes around you and **trilinearly interpolates**
   between them (`bake/probe-contract.js` — `trilerp`) to get smooth, cheap parameters.

So a cave gets a long, dark reverb; stepping behind a stone wall occludes (muffles + quiets)
a source on the far side; a forest scatters and softens. **The materials on your houses/walls/
caves/trees flow into sound through this bake**, landing in the same schema fields (gain, LPF,
reverb-send) the runtime already drives. The data contract is **frozen now**; the native baker
(likely C++/WASM, mirroring the erosion worker) is the deferred implementation.

### 4c. Dynamic world state — *time, weather, from sibling packages*

> "Is it night? Is it raining? Am I underwater?"

- **Sources**: A-Starry-Sky (time of day), a-water (underwater/rain), future siblings.
- **Drives**: ecotope pool selection (day birds vs night crickets), and global **medium
  presets** like the underwater percept (steep LPF + spatial collapse + wetter), which the
  engine applies across every source at once (`medium/underwater.js`, `ThreadedEngine.setMedium`).

### Summary table

| World state | Example | How it reaches sound | Status |
|---|---|---|---|
| Ground material `(x,z)` | grass vs rock underfoot | `getMaterialMaskAt` → ecotope + surface absorption | **blocked** on the a-land hook |
| 3D geometry + materials | houses, walls, caves, trees | **offline probe bake** → trilerp at runtime | contract frozen; baker deferred |
| Time / weather / medium | night, rain, underwater | sibling packages → ecotope + medium presets | underwater built; rest fast-follow |

The point: **`getMaterialMaskAt` is the *minimum* hook, not the whole story.** It unlocks the
cheap 2.5D path. The rich 3D acoustics ride the probe bake, which is a separate (already
designed) seam.

---

## 5. Sound *sources*: saved, procedural, looped

You also flagged that sources are varied — some saved, some procedural, looped and one-shot.
echo-engine models exactly that, via the **emitter taxonomy** (`emitters/`) and the **ecotope
engine** (`ecotope/`):

**Authored / saved** (placed by hand in the editor, serialized into `soundscape.json`):
- **Point** — a fountain, a campfire, a humming machine. Omnidirectional. Loop or one-shot.
- **Cone** — a PA speaker, a TV, anything directional (loud on-axis, quieter off-axis).
- **Line / spline** — a river, a shoreline, a highway: the engine renders a *virtual source at
  the closest point on the line* to you, so it sounds like "the river over there to my left."
- **Area / volume** — a room-tone bed, a field of insects: ambience that fills a painted
  region rather than emanating from a point.
- **Listener-attached** — heartbeat, breathing, UI sounds: ride with you, no distance falloff.

Each carries: asset, volume, **loop vs. one-shot**, distance model + ref/max distance, pitch.

**Procedural** (not placed individually — authored as *rules*, then spawned at runtime):
- The **ecotope engine** is a `biome × time-of-day × weather → weighted sound pool` rules
  system. You author *pools* ("forest, daytime: birds 3×, wind 1×, with these volume/pitch
  ranges, spawning every 0.4–1.4s, scattered 4–14m around the listener"). At runtime it rolls
  the dice (deterministically, with a seedable RNG) and spawns scattered one-shots. This is the
  "living world" layer — you don't place 10,000 birds, you describe the *kind* of place.

So: **saved** sources are concrete emitters in the manifest; **procedural** sources are pools/
rules in the manifest; **looped** vs **one-shot** is a per-source flag. All of them end up as
the same resolved param slots feeding the same audio graph.

---

## 6. The threading model

Audio that glitches is worse than no audio, so the engine is built so the audio thread *never*
waits on anyone. There are three thread roles, and the slow ones are **optional optimizations**:

```
  main thread          physics Worker            AudioWorklet (audio thread)
  ───────────          ──────────────            ───────────────────────────
  scene poses,    →    resolve emitters     →    read latest snapshot every
  spawn/free,          into param snapshot       128-sample quantum; if the
  apply frames         (off the main thread)      writer is mid-write, REUSE
  to native graph                                 last-known (never stall)
        └──────── SharedArrayBuffer seqlock snapshot ────────┘
                  (or postMessage copies when SAB is unavailable)
```

- **The frozen schema** (`thread/schema.js`) is the contract all three speak: a fixed layout
  of floats per source (gain, cutoffs, position, cone, …). It may only ever grow *additively*.
- **Two transports, same API**:
  - **SAB seqlock** — a lock-free shared-memory snapshot. The writer brackets each update with
    an odd→even counter; the reader retries only if it catches a write in progress, and on
    failure keeps its last-known values (the "graceful underflow"). Needs cross-origin
    isolation (COOP/COEP).
  - **Non-SAB fallback** — same API, but frames are copied via `postMessage`. One frame of
    latency, works everywhere.
- **`Engine.update(floats, num)`** takes a raw schema array. That's the crucial design choice:
  the Worker is an *optimization*, not a requirement. The exact same array can be produced on
  the main thread (or in a test) and applied directly — which is why the DSP is fully testable
  headlessly with no threading at all.
- **`ThreadedEngine`** is the host that picks the best available path transparently:
  `SAB + Worker + Worklet` → `Worker only` → `main-thread`. Every path ends in the same
  `engine.update`. The demo's HUD shows which one you got.

The `coop-coep/` recipe (a self-registering service worker, plus server-header instructions)
unlocks the SAB tier on static hosts. Without it, you silently get the non-SAB tier — same
audio, slightly higher latency.

---

## 7. Authoring → bake → runtime (the round trip)

The intended end-to-end loop (some of it lives in a-faraway-land and is still to build):

1. **Author** in the a-faraway-land editor: paint where ambience applies, place emitters
   (fountain here, river along this spline), set up ecotope pools. Soundscapes become a new
   *layer kind* in the existing layer stack, so undo/redo and tiling come for free.
2. **Bake** (a `sound-bake-worker`, mirroring the erosion worker): fold the authored sources,
   the material absorption, and (later) the acoustic probe field into static artifacts.
3. **Save** (dev-time only): write `soundscape.json` — the audio analogue of `map.json` —
   declaring assets, emitters, ecotope rules, material absorption, and probe tiles. (Example
   shape: `examples/soundscape.json`.)
4. **Run**: in the deployed world, echo-engine's `SoundscapeStreamer` `fetch()`es the manifest
   and pulls audio assets / probe tiles **by distance** as you move (LRU cache, no server). The
   `SceneAdapter` turns your camera + the streamed emitters into engine calls. You hear the
   world.

Steps 1–3 are the **a-faraway-land editor work** that's still ahead (and gated on the material
hook). Step 4 — echo-engine's whole side — is built and tested.

---

## 8. What's built vs. frozen vs. not-yet

**Built & tested (44 headless tests):**
- Thread spine (schema, SAB ring + seqlock, non-SAB fallback) and the fast path
  (PhysicsResolver, SnapshotReader, the Worker/Worklet entries, ThreadedEngine, COOP/COEP SW).
- HRTF spatializer (per-source chain, voice pool/stealing, reverb bus).
- Medium core (ISO 9613-1 air absorption → LPF, material table + blend, underwater percept).
- Emitter taxonomy: point/cone/line/listener-attached deep; area-mask stubbed silent.
- Ecotope rules engine (deterministic, budgeted).
- Probe-bake **data contract** + runtime trilerp.
- Runtime surface: SoundscapeStreamer, SceneAdapter, A-Frame `echo-soundscape`/`echo-emitter`.
- The standalone demo, wired through the full threaded pipeline.

**Built since v0.1 shipped (the a-faraway-land seams closed):**
- a-faraway-land's `getMaterialMaskAt` (§4a) — real now: splat-tile read, normalised weights.
- The a-faraway-land **editor authoring**: sound layer kind + emitter placement, Sound
  Library import, `save.js → soundscape.json` (validated against our own validator from
  both repos' test suites).
- The **acoustic probe baker** (§4b): a-faraway-land's `SoundProbeBake` — pure JS run in
  its editor's Web Worker — voxelizes terrain + placed-object boxes + painted absorption,
  ray-censuses every probe, and writes the frozen contract (`soundscape-probes.bin` + a
  `probeField` manifest key). Not C++/WASM after all — JS proved fast enough at author
  time, and the frozen contract means a native baker can still swap in later.
- The **consumption half** here: `bake/probe-field.js` (fromPacked / sampleAt /
  occlusionDelta / applySlot), `SoundscapeStreamer.loadProbeField`, SceneAdapter +
  PhysicsResolver folding per-source Δ-occlusion into the frozen slots, and
  `Engine.setRoom` / `ReverbBus.setRoom` retuning the reverb from the listener's probe.
  A cross-repo test bakes a real walled room in a-land and asserts this engine hears it.

**Frozen contracts (designed, not yet filled in):**
- Painted-mask sampling for area/line emitters (the editor binds the sampler).
- Ambisonics / per-user HRTF (SOFA).

**Not yet built:**
- An automated *browser* test of the Worker/Worklet/ThreadedEngine glue (the pure halves are
  tested; the I/O wrappers are verified by the demo).
- ThreadedEngine host glue for probe fields on the WORKER path: the resolver supports
  `setProbeField` and exposes `probeSample` for the host's reverb drive, but the
  postMessage plumbing isn't wired yet. (The main-thread SceneAdapter path — what the
  A-Frame component uses — is fully wired.)

---

## 9. Glossary

- **HRTF** (Head-Related Transfer Function): the per-ear filtering that lets you localize a
  sound in 3D. The browser's `PannerNode` with `panningModel:'HRTF'` does this for us.
- **Binaural**: two-channel audio crafted for headphones so sources appear in 3D space around
  (and outside) your head.
- **Seqlock**: a lock-free scheme where a writer bumps a counter before/after writing; readers
  retry if they see a write in progress. Lets the audio reader never block.
- **SAB / cross-origin isolation**: `SharedArrayBuffer` is the shared-memory fast path; the
  browser only enables it when the page sends COOP/COEP headers (see `coop-coep/`).
- **Ecotope**: an ecological community in a place — here, the *rules* for what a place sounds
  like (which sounds, how often, how scattered) by biome/time/weather.
- **Probe field**: a sparse 3D grid of baked acoustic measurements; the runtime interpolates
  between nearby probes (trilerp) to get smooth reverb/occlusion/EQ anywhere.
- **RT60**: the time for a reverb tail to decay by 60 dB — the headline number for "how echoey"
  a space is. Caves: long. Open fields: ~none.
- **Voice pool / stealing**: a fixed set of reusable audio voices; when they run out, the
  quietest active one is reclaimed for a new, louder source.
- **Emitter**: an authored sound source (point/cone/line/area/listener-attached).
- **Medium**: the stuff sound travels through (air, water) and the material it interacts with;
  determines muffling, drying, and the underwater percept.
