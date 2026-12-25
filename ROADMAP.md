# Roadmap

Notes for the next two releases. **0.1.1** is bug fixes only. **0.2.0** is new sound. The 0.2.0
section is a list of ideas, not promises: the ear decides what stays.

* [0.1.1: bug fixes](#011-bug-fixes)
* [0.2.0: new sound](#020-new-sound)

---

## 0.1.1: bug fixes

### Reproduced

Each of these was reproduced against v0.1.0 with a script or a real A-Frame 1.8.0 page.

- [ ] **1. The README quick start is silent.** `runtime/adapters/a-sound.js`, `echo-emitter` `init`.
  - *Seen:* the child entity initialises before the scene's `echo-soundscape`, so `_active` is null.
    It warns once, never retries, and the clip is never fetched.
  - *Also:* `ensureAsset` is asked once, possibly before the manifest has loaded, and
    `extraEmitters` never go through `streamer.update`, so nothing asks again.
  - *Fix:* look for the soundscape again in `tick` until it is found, and ask for the asset until it is
    cached or has failed.
- [ ] **2. Wind on the ears is mono.** `core/worklet/recipe-bank-module.js`, the `V.head` branch of `process`.
  - *Seen:* `WindLayer.setEar` builds a left and a right voice, but the worklet adds every head voice
    equally to both channels. Rendered with one voice twice as loud as the other, L − R was exactly 0.
  - *Fix:* carry a left/right pan with head voices.
- [ ] **3. Head-attached offsets do not turn with the head.** `core/emitters/ListenerAttachedEmitter.js`, `toSlot`.
  - *Seen:* the offset is documented as listener-local but used in world axes. Facing +Z, a right-ear
    offset of +0.09 stays at +0.09 instead of −0.09.
  - *Fix:* rotate it by the listener's orientation. **Do this together with 2**: panning from the
    unrotated offset would swap the ears when you turn round.
- [ ] **4. Nested `echo-emitter`s are misplaced.** `runtime/adapters/a-sound.js`, `echo-emitter` `tick`.
  - *Seen:* it reads the local position. A child at x = 4 inside a parent at x = 10 played at 4, not 14.
  - *Fix:* use the world position.
- [ ] **5. Stealing a busy voice clicks.** `core/spatializer/VoicePool.js` `allocate`, `SourceVoice.js` `play`.
  - *Seen:* the release fade starts, then `play()` stops the old source and pins the gain to 0 at once.
    On a 100 Hz tone the largest one-sample jump was 0.44, against 0.02 for a normal free.
  - *Fix:* let the old sound fade on its own gain node, or keep a few spare voices for fades.
- [ ] **6. Short playlist tracks restart every frame.** `core/playlist/Playlist.js`, `tick`.
  - *Seen:* a track no longer than the crossfade gets a trigger time of 0. A 2.5 s track with the
    default 3 s crossfade started 300 times in 5 s.
  - *Fix:* limit the crossfade to a fraction of the track's length (half, say).
- [ ] **7. Pitched-down sounds are cut off.** `runtime/EcotopeHost.js` `tick`, `Playlist.js` `_trackLength`.
  - *Seen:* length ignores `playbackRate`. A 2 s clip at rate 0.7 lasts 2.86 s but was freed at 2.07 s.
    A playlist track at rate 0.5 changed as if it were at full speed.
  - *Fix:* divide the length by the rate. `WaterContact.Player` looks to have the same slip (`until`).
- [ ] **8. More than 32 clips in range never settles.** `runtime/streaming/SoundscapeStreamer.js`, `AssetCache`.
  - *Seen:* standing still for 20 updates, 40 clips cost 192 fetches; 32 clips cost 32.
  - *Fix:* never evict a clip that is in range, and expose the cache size on `echo-soundscape`.
- [ ] **9. The noise loops have a seam.** `core/worklet/recipe-bank-module.js`, `makeCarrier` and `makeModulator`.
  - *Seen:* the tail is blended toward the first samples and then wraps back to sample 0. The step at the
    wrap, against a typical step: brown noise about 20×, modulators 44× to 130×, pink 2×, white and blue
    about 1×. Whether it is audible has not been checked by ear.
  - *Fix:* generate a little extra and blend it into the *start*, so the last sample leads into the
    first. `core/texture/RecipeVoice.js` blends its loops the same way and needs the same change.
- [ ] **10. Ecotope one-shots land underground.** `core/ecotope/EcotopeEngine.js`, `_descriptor`.
  - *Seen:* height comes from the listener, not the ground. On a 30° slope 31 % of spawns were below it,
    where terrain line of sight can muffle them.
  - *Fix:* give the engine `heightAt` and keep spawns above the ground.

### Seen in the code, not reproduced

- [ ] Changing room swaps the reverb impulse abruptly (`ReverbBus.setRoom`). Two crossfaded convolvers
      would cover it.
- [ ] Removing `echo-soundscape` leaves its AudioContext open and its window listeners attached.
- [ ] iOS can put the context in `interrupted`; resume only handles `suspended`, and only once.
- [ ] A failed download is remembered for the whole session and never retried.
- [ ] Emitters stop at `streamRadius` (64 m) even when their `maxDistance` is larger.
- [ ] A bank voice's head flag is only sent when it is added, so one that starts within 0.5 m stays
      centred after it moves away.
- [ ] `echo-emitter` and `echo-soundscape` have no `update()`, so changing volume or gain does nothing.
- [ ] `ThreadedEngine`: state set before `start()` is not replayed to the worker.

### Check on a real machine

- [ ] The speed benchmark in `recipe-bank.test.js` failed in a cloud container (33 passed, 1 failed). It
      may only be a slow machine.

---

## 0.2.0: new sound

### Ground

**What we have:** rock, stone, ice, metal, tile, concrete (all one `hard` class), wood, gravel, sand,
snow, foliage, leaves, grass, soil, moss, mud (plays as soil by default), water.

**Man-made and synthetic**

- [ ] Asphalt: gritty and dull, between concrete and fine gravel.
- [ ] Metal, properly: grating, sheet, solid plate, stairs, catwalk. Each needs its own sound, not a
      shared `hard`.
- [ ] Plastic: hard shell, hollow bin or crate, thin sheet or tarp, playground plastic.
- [ ] Rubber, foam and gym mats, artificial turf, carpet, linoleum, glass.

**Thickness and what is underneath**

- [ ] Thickness as a number on the surface, not a new surface for each case. Thin flexes and booms, thick
      is dead and solid.
- [ ] Backing: solid, hollow or suspended. The same wood is a floor, a stage or a boardwalk.
- [ ] Weight matters more on thin material: creak and flex from the body's mass.
- [ ] a-faraway-land's acoustic bake measures thickness from the world's geometry, for sound passing
      through. Footsteps would need it (or an authored value) per surface.

**Moving *through* things, not only on them**

- [ ] A new kind of contact: a volume with a depth (ankle, knee, waist), a density and an item size. It
      sounds continuously with body speed, on top of the footsteps.
- [ ] Tall grass, reeds, wheat, ferns, bushes, hanging leaves and vines.
- [ ] Ball pit: many light hollow plastic knocks, a rush when you push through, a settle when you stop.
- [ ] Also deep leaf piles, deep snow, packing peanuts, hanging beads or curtains.
- [ ] Standing still must be silent, apart from the short settle.

**Natural**

- [ ] Wet versions of every surface, driven by rain and puddle depth.
- [ ] Depth-aware steps: a-faraway-land already sends `sinkM`, so thin snow, deep snow and ice crust can
      differ.
- [ ] Scree with trailing pebbles, twigs, pine needles, shells, wet sand, boardwalk.
- [ ] Slides and tumbles: the avatar contact events already exist.

### Climbing

- [ ] Hand slaps and grips, boot scrapes, loose grit, rope creak, ladder rungs, vine rustle, effort breaths.
- [ ] Needs new contact events: `grab`, `release`, `scrape`, `slip`, with a hand or foot and a surface.
- [ ] Thickness and backing apply here too: a hollow metal ladder against a solid one.

### Storms

- [ ] Rain by what it hits: leaves, rock, soil, water, wood, snow, metal, plastic. Drips under trees
      after it stops.
- [ ] Thunder: delayed by distance (about 3 s per km), a crack near and a rumble far, with terrain echoes.
- [ ] Build-up: gusts rise, animals go quiet, then the first fat drops.
- [ ] Needs one shared weather state (`rain`, `storm`, `lightning`) that every library reads.
      A-Starry-Sky has cloud cover and a cumulonimbus type, but no rain or lightning was found in it.

### Ocean

- [ ] Shore: pebbles dragged back by each wave, sea-cave booms, slaps on rock. `getSurfAt` in
      A-Restless-Ocean already gives breaking and foam for timing.
- [ ] Open sea: whitecap hiss and storm swell from `getSeaState`.
- [ ] Boats and piers: hull slap and timber creak from its buoyancy impacts.
- [ ] Start from recordings: they have beaten synthesis for water so far.

### Avatar and wildlife

- [ ] Cloth that sounds different wet, squelching shoes, jewelry and gear jingle.
- [ ] Crickets that speed up with warmth, frogs after rain, a dawn chorus. Calls that answer each other and
      hush as you approach.

### Music that follows the situation

Probably authored in a-faraway-land, with echo-engine doing the playing. Today's playlists
play one track at a time and choose by region and conditions.

- [ ] Layers: stems in sync that fade in and out with the situation (calm, exploring, storm, danger,
      underwater, night).
- [ ] Changes that wait for the next beat or bar, with short transitions and stingers.
- [ ] Inputs that already exist or are planned: time of day, biome, wind, water zone, weather, movement.
- [ ] Programmed music: notes, scales and rules played by synths or sampled instruments, so it never
      quite repeats.
- [ ] Hysteresis and minimum times, so standing on a border does not flip the music back and forth.
- [ ] Needs a shared musical clock (tempo, bar, key) scheduled on the audio clock.
- [ ] *Open question:* where to split it. Suggested: the rules and authoring in a-faraway-land, the clock and
      voices here.

### Feeling more real

- [ ] Early reflections and slapback from nearby cliffs and trees, with crossfaded reverb.
- [ ] Travel delay for distant sounds: see the far wave, then hear it.
- [ ] Loudness adaptation: quiet places open up, thunder briefly masks the rest.
- [ ] One gust moving through grass, trees and ears in order.
- [ ] Size for big sources, so a river or a treeline is wide rather than a point.

### Synthetic or recorded?

How far synthesis goes depends on how well the models helping to write it can now do it, so test
rather than assume.

- [ ] For each new sound, make a synthetic version and a recorded one, and compare them blind.
- [ ] Try one easy case and one hard case first: asphalt, then the ball pit.
- [ ] Retry the ones that failed before, mud above all.
- [ ] Keep what earlier rounds taught: real ground does not ring, creaks are rare, and nothing may repeat
      like a machine gun.

### Suggested order

1. Thickness and backing, then the man-made surfaces, since they build on it.
2. Wet surfaces and rain, then thunder.
3. Moving through volumes: tall grass first, ball pit second.
4. Climbing.
5. Situational music, alongside the a-faraway-land work.
