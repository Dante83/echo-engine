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

* Added **the open sea**: out over the water, past any beach, the sea used to be silent (every sea
  voice was a surf voice from a-land's shore scan). A ring of world-locked voices now plays an
  open-sea recipe from a-water's sea state: heave and wash at the wave-group period, whitecaps
  from the wind (Monahan & O'Muircheartaigh, coverage ∝ U^3.41), and the slap of water beside you
  when your ear is at the surface. Its level follows the plane-source law for your height over the
  sea, and each direction is weighted by how much of it is water. `waterSea` to turn it off.
* Added **the wake**: wading and swimming as one continuous voice per body, built from a-water's
  wade/entry announcements (a leaky average of speed, wetted area and depth; drag power ∝ v³),
  rather than a one-shot per limb. Works with splash one-shots off. `waterWake`, `wakeGain`.
* Fixed **line-of-sight box yaw**: boxes turned the opposite way to a-faraway-land's bake, so any
  wall or crown not at a multiple of 90° was mirrored.
* Fixed **terrain diffraction's crest**: the diffracting edge is now the one with the greatest
  path-length difference, not the one that rises furthest above the sightline.
* Fixed **occlusion and the waterline in perceptual units**: occlusion ducks in decibels, and the
  occlusion and underwater LPF slides move in log frequency, so half-occluded or half-submerged
  sounds half way there instead of barely changed.
* Fixed **surf and lap line sources counting their length twice**: the recipe's √A already carries
  how much beach there is, so the line law is now power-normalised at the recipe's reference length.
* Added `tmp/ocean-demo/` (render script and a listening demo).

