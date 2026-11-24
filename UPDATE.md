**Version 0.1.0**

* Added the **thread spine**: `SharedArrayBuffer` ring buffer and seqlock snapshot, with a
  `MessagePort` fallback, so every feature works with or without cross-origin isolation.
* Added the **AudioWorklet and physics-Worker fast path**, hosted by `ThreadedEngine`, which picks
  SAB + Worker + Worklet, Worker only, or main thread automatically.
* Added the **HRTF spatializer**: per-source chain, voice pool with stealing and a reverb bus.
* Added the **recipe bank**: procedural voices (wind, water) render in one AudioWorklet at a
  fraction of the cost of a node-graph voice. `bankVoices` sets how many sound at once and
  `bankDirect` how many of those get their own HRTF panner.
* Added **medium and material absorption**: ISO 9613-1 air, a ground and material table
  (sourced and documented in `GROUND-ABSORPTION-SOURCES.md` and `ACOUSTIC-SURFACE-REGIMES.md`,
  with `derive-ground-absorption.py` to regenerate it), and an underwater preset.
* Added **terrain line of sight**: a hill between you and a source muffles it by Maekawa
  diffraction, read from the land's own heights.
* Added **baked probe fields**: the runtime side of a-faraway-land's acoustic bake, folded into
  the streamer, adapter and resolver, so enclosed spaces sound enclosed.
* Added the **emitter taxonomy**: point, cone, line and listener-attached, with area sampling
  scaffolded.
* Added the **ecotope rules engine** (biome x time x weather) and **playlists** for music beds
  over painted regions.
* Added **wind as statistics**: rather than a recording, the wind is built from aeroacoustics,
  retuned in place every block from the live wind field. Near-ground terrain shelters the ear
  from the wind, and the ear follows the local gust.
* Added **moving water** (rivers, falls, surf) from the same recipe approach, with surf that
  carries over distance and fades in and out smoothly.
* Added **breakwater** (`tools/breakwater/`), a bench for listening to and fitting the water
  recipes against reference recordings.
* Added the **client-pull `SoundscapeStreamer`** and the `echo-soundscape` / `echo-emitter`
  A-Frame components.
* Added `src/python/make-combined.py`, which builds readable and terser-minified bundles
  (`echo-engine.v0.1.0.min.js`) plus minified worklet and worker.

**Unreleased**

* Fixed **lakes too quiet to hear**: the lake shore's level was measured from the 1 m breaker the surf uses,
  so a lake sat ~40 dB under a beach and under a creek. It is now measured from a lake's own scale (+10 dB:
  a lake in a breeze is about as loud as a creek). And the lake recordings are picked by the wind they were
  made at (1–8 m/s, the exposed bank windier than the lee), where they had all sat on the two calmest.
* Added **blending between the recorded water variants**: every recorded bed (rivers, falls, surf, lake
  shores, the open sea, under the surface) plays its two nearest recordings at once, equal power, the
  second's share growing from nothing at a recording to half way between two. The drivers now sweep
  smoothly through the 15 recordings instead of stepping. `blend: false` on a layer keeps the old pick.
* Added **depth on rivers**: within its class (which depth already chooses), a deeper stream plays its
  recording slower and lower, measured from that class's own typical depth.
* Brought back **the open sea**, now from the WaterSounds ocean recordings: a ring of four world-locked
  voices out over open water, at the plane-source level for your height, wherever no beach is in range
  (which was silence). `waterSea: false` turns it off. Under the open sea the bed is now the sea's, not a
  calm lake's.
* Added **recorded body-in-water sounds** (`core/texture/WaterContact`): wading strides by body size,
  depth and pace, swim strokes, kicks under water, surfacing, entries (walk in, slip in, feet first,
  dive, flop), breath released under water (the bubbles reach the surface seconds later, where you hear
  them from above) and steps in mud. The camera's side of the surface picks the stem; levels stay
  physical within a kind. Lazily fetched, least-recently-used clips dropped past ~4 minutes of audio.
  `echo-soundscape` exposes it as `.contact` / `.contactPlayer`.
* Fixed **the built bundle not finding the water recordings**: from `dist/echo-engine*.js` the clips are
  now looked for in `assets/water/` beside `dist/`, not only at `/echo-engine/assets/water/`.
* Fixed **a world's own water recipes dropping the recorded beds**: an override with no clip layer of its
  own keeps the default's beds and becomes their fallback (`beds: false` opts out).
* Fixed **line-of-sight box yaw**: boxes turned the opposite way to a-faraway-land's bake, so any
  wall or crown not at a multiple of 90° was mirrored.
* Fixed **terrain diffraction's crest**: the diffracting edge is now the one with the greatest
  path-length difference, not the one that rises furthest above the sightline.
* Fixed **occlusion and the waterline in perceptual units**: occlusion ducks in decibels, and the
  occlusion and underwater LPF slides move in log frequency, so half-occluded or half-submerged
  sounds half way there instead of barely changed.
* Fixed **surf and lap line sources counting their length twice**: the recipe's √A already carries
  how much beach there is, so the line law is now power-normalised at the recipe's reference length.

