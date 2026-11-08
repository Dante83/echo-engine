# Footstep synth: where it stands (v24 + in-world levels, 2026-11-09)

Pick up from here. Demo: `footstep-synth-demo-matched.mp3` (the current synth, every section at the same loudness). Earlier versions'
WAVs were removed from the repo (248 MB); render any version again from its commit with `render-demo.js`.
Render the current state with
`node tmp/footstep-demo/render-demo.js out.wav`. The CC0 recordings are David's, NOT in the repo (ask him; he offered
to commit them as fixtures). Their measured profiles are in `src/js/core/texture/footstep-profiles.js`.

## Done: keep as is

| Section | v5 verdict | How it is made |
|---|---|---|
| stone / rock in shoes | good | profile `stone_soft` (+ `stone_hard` 22 dB down for a hard sole) |
| stone in soft shoes | good | profile `stone_soft` |
| wood in shoes | perfect | synth (board flex, v2-style weight tone) |
| gravel, gravel running | "we got these" | profile `gravel` |
| snow, dry leaves, grass in shoes, moss | perfect | synth |
| landings | great | profile/synth + low boost by impact and weight |

## In a world (2026-11-09): David walked it in a real world

"Rock and soil are sounding the best! The gravel and rocky bits often times are a bit loud in comparison and
distracting ... tone all of it down a bit ... each step sounds the same as the last one on repeat ... our footsteps
sound loud without shoes."
- level(): gravel back to 0.85 (the study's +3.85 dB was tuned by listeners attending to nothing else); rock 0.8, a
  touch under paving; barefoot also x0.75 on loose and soft ground (it was quieter only on hard ground and wood).
- a-loveable-avatar: emulated steps were all ONE pitch (SoundDirector.stepShot dropped the caller's jittered rate for
  rate 1) over 4 renders: now +-6 % pitch and +-2.5 dB per step, over 8 renders; a Footsteps volume for all steps
  (sound set stepsGain, default 0.7) on the Closet's Sounds tab.
- Then, in a desert world: gravel "way too loud compared to the others ... much softer". Measured K-weighted as a
  world plays it: gravel -20 LU, rock -23, sand -26, soil -29 (a dense crunch carries more energy than one thud at
  the same peak). Gravel 0.85 -> 0.38 (-7 dB): -27 LU, between sand and soil. (`render-demo.js` without --matched
  prints each section's loudness.)
  Then "might be a little bit louder?": 0.5 (~-25 LU), between rock and sand.
- Shoes or barefoot is the outfit's Footsteps setting on the Closet's Sounds tab (default Shoes, hard soles); it is
  not yet detected from what the avatar wears.

## STATUS (v24, 2026-11-09)

| Surface | Verdict | Built from |
|---|---|---|
| Stone / rock, shoes | great | stone_soft profile (+ stone_hard for a hard sole), low bands de-hollowed (v19) |
| Stone / rock, soft shoes | good | stone_soft; level -13.9 dB (Turchet et al. 2016) |
| Stone / rock, barefoot | "doing good" (v21) | the slap + a soft push and flesh; no shoe under it; level 0.24 |
| Rock, a child barefoot | good | same, brighter slap for lighter feet |
| Wood, shoes / 40 kg / 120 kg | perfect / great | synth (v2's body, board flex) |
| Wood, barefoot | better | the shod build, duller contact |
| Ice | PERFECT (v12) | stone contact + frost crackle that chains like lightning + skid + rare snap |
| Gravel, walk and run | great | gravel profile |
| Sand | good | v12's barefoot-grass press (swapped, v13) |
| Snow, dry leaves, grass in shoes | perfect | synth |
| Grass, barefoot | "doing good" | the old sand fuzz, gentler (v19) |
| Soil | good | synth |
| Moss | good | synth |
| Puddle | PERFECT (v11) | water profile, hiss cut + slap, slosh, plop, drops, a bubble trail |
| Landings | great | profile/synth + a low boost by impact and weight |
| **Mud** | **plays as soil** (v24) | after v5-v23 never quite became mud; the synth is opt-in: `mudStyle: 'wet'` |

Levels: Turchet et al. 2016 Table 3 where measured (wood, gravel, snow, mud, water, soft soles). Listening: the
loudness-matched demo (`render-demo.js out.wav --matched`), at one comfortable volume.

**Mud, for the next attempt.** What was learnt: shaped noise = fizz/static (v5, v12, v18); a pulse train through
formants = a voice, a croaking frog (v7-v9); ringing, gliding bubbles = a tummy or a tube (v13-v16, v19); wet grains
(Turchet) = static (v18, scored ~2/10 even in his own test); the best moments were v7's squelch ("I hear mud!") and
v11 ("the water and the mud now, but short"), and "a squish and/or a splash" (Randy Thom) is the right frame. The
most promising next step is DATA: a close, clean recording of boots in mud (little hiss), for a GrainGraph walk or
to measure, or MOSS-SoundEffect clips generated offline (Apache-2.0 weights; check output terms).

## v24 (2026-11-09): mud plays as dirt

David on v23: "still not there, we might need to go back to the drawing board and leave mud as either dirt, or give
one last go to see if we can find anything online". A last search found nothing new (no published mud model, no
Death Stranding sound talk). So by default mud renders as soil (bit-identical), at mud's own level; a mud recording in
the Sounds tab overrides it; `spec.mudStyle = 'wet'` renders v23's mud synth. Tested.

## v23 (2026-11-09): mud's splash, ramped (history)

v22 (the splash dull everywhere, cut at ~90 ms): "that just sounds like only the white noise of impact ... there is a
bit more bubbles than that ... a tight rope to walk. The video on how they did this with Death Stranding is to have a
ramp off that cuts off some of the higher frequency sounds a little in the water splash sound base". Now the puddle's
WHOLE sound (bubbles and all, at MUD_WATER_DB -15) goes through rampLP(): a low-pass open at ~7 kHz at the impact,
closing to ~1.6 kHz (MUD_SPLASH_OPEN / _CLOSED) with an ~80 ms time constant. Above 2 kHz ~20-24 % (v21 ~23-33 %,
v22 ~8-9 %); the bubble trail is back, duller as it goes (to ~0.64 s).

## v22 (2026-11-09): mud's water: the splash only (history)

**Mud's water: the splash only.** "Reduce the brightness on the initial foot splash as you don't have all the bubbles
in water surfacing, you have just the splash with water falling down, but no bubbles going up beyond the mud itself,
which squirms and squeals beneath the foot." The puddle profile under the mud is now duller (-6 dB per octave above
~1.5 kHz, to -14) and fades after ~90 ms, before the puddle recording's rising bubbles. Above 2 kHz: ~8-9 % (v21
~23-33 %); the step ends by ~0.44 s (v21 trailed to ~0.68 s).

## v21 (2026-11-09): David's notes on v20 (history)

1. **Barefoot on stone: no shoe under it.** "The slap sounds right for barefoot on rock, but the echo secondary sounds
   like a shoe. So it's like foot-shoe, foot-shoe." Since v14 a bare foot was the shoe-on-stone recording softened,
   and from v18 the slap rode on top. Now: the slap (unchanged) over a soft low push (weight and air, ~45 ms) and a
   little flesh (~800 Hz); no profile, nothing after. Adult ~35 / 34 / 31 % below 500 / 0.5-1.5 kHz / above, heard
   ~-32.6 dB (trainers -33.7).
2. **The child on rock** "sounds good, even though some of the mid tones might be a bit high ... pip pip pip": the
   slap brightens less for lighter feet ((1/k)^0.1, was ^0.2).
3. **Mud: the water under it** ("the ... splash for the mud, but not the water under it - ... layer the two?"): the
   puddle's own profile (its hiss cut as the puddle's) at MUD_WATER_DB = -15 dB under v20's mud. Tried -24 / -18 /
   -12: above 2 kHz ~8 / ~15-20 / ~32-45 %; -15 gives ~23-33 %.

## v20 (2026-11-09): David's notes on v19 (history)

1. **Barefoot on stone** "a bit brighter and a little softer": the top barely eased (-1 dB, was -4), the slap at
   ~2.9 kHz (was 2.4), level 0.24 (was 0.3). Measured: 39 % above 1.5 kHz (was 24 %), heard ~-34.5 dB (trainers -33.7,
   hard soles -19.9).
2. **Mud** "closer! ... more of that rumbly tummy sound than mud ... the gurgles, just not thick or viscous enough".
   A gurgle whose pitch slides and rings is a tummy (gas through a soft tube); in thick mud a bubble barely oscillates.
   Blops damped 5x water's (was 3x), no glide (was 0.5-1.5/s), an 8 ms swell, energy kept; fewer gurgles (3-6 x depth,
   was 5-9) and lift blops; the deep squelch no glide either; the exit kept level with the entry (a louder suck, one
   last thick blop as it lets go).

## v19 (2026-11-09): David's notes on v18 (history)

1. **Rock, stone (shoes AND barefoot) and ice "almost like wood ... a hollow echo ... the louder part of the sound"**:
   all three render the stone profile. MEASURED against the recording (`ring-steps.py`: per step, how long each
   third-octave rings to -20 dB, and how peaky 150-700 Hz is; refs in the scratchpad):
   recording 7.2 dB peaky, 200 Hz 22 ms, 400 Hz 10 ms; ours 15.2 dB, 41 ms, 20 ms. Two causes, both fixed for the
   hard-ground profiles (stone_soft / stone_hard: o.lowSharpen in profileStep):
   - noise squeezed into a NARROW LOW band (Q 4.3 twice: ~30 Hz wide at 200 Hz) is a wobbling near-tone; a few at
     once are a hollow box. Below 400 Hz now Q 1.4 once (+ a low-pass an octave up, or the strong bass bands leak
     into 1-4 kHz: ~30 % brighter); 400-800 Hz Q 2.6.
   - the BAKE smeared the low bands' decays (its third-octave masks at 200 Hz respond over ~20-40 ms): the profile
     holds 33-35 ms where real steps take 17-22. After each low band's peak, up to 1 dB/ms more decay (at 150 Hz,
     none from 600), keeping the band's energy.
   Now: peaky ~9-10 dB, 200 Hz ~22 ms, A-weighted centroid 1041 Hz (recording 950). Gravel, puddle, snow, leaves,
   sand, soil, moss, grass in shoes: bit-identical to v18.
2. **Grass barefoot "more gravelly"**: its roughening was grain: am 0.5 -> 0.22, 0.6 -> 0.25, slower in.
3. **Mud "static on squish ... we lost the mud entirely"** (v18: Turchet's wet grains). Back to v11, the one with
   "the water and the mud", plus only what it lacked: length (gurble over ~0.4 s, a later, fuller lift) and a deep
   squelch of low blops (r 12-20 mm) damped 6x water's: a thud with a pitch, not a ring, and no noise.

## v18 (2026-11-08): David's notes on v17 (history)

1. **Barefoot on stone** "should be softer, but also the skin itself makes that 'slap slap slap' against something
   like stone you won't get with a shoe". Level 0.3 (-10.5 dB) on hard ground, between hard soles (0) and trainers
   (-13.9, Turchet et al. 2016). The body stays eased in; on top, at contact, the SLAP: a ~6 ms bright smack (~2.4
   kHz, brighter for lighter feet) and the air film squeezed out (~1.2 kHz, ~12 ms). Measured: adult 24 % above
   1.5 kHz (shoes 5 %), a 35 kg child 43 %; heard ~-30 dB (shoes -18.5, trainers -32.4).
2. **Mud** "needs some of the water splash but not as deep and some squish". The A/B is folded in. Foley's rule
   (Randy Thom, The Revenant): wet ground reads as wet through a SQUISH and/or a SPLASH; a squish is suction and
   release, compressions at uneven spacing, the pop when the foot breaks loose. Mud = a light splash (the puddle's
   profile at -21 dB, x0.7 time, shallow: -9 dB below ~300 Hz, fading by ~0.12 s) + the squish (Turchet's wet grains
   in 3-4 uneven compressions heel to toe) + a little depth (a light plunge, two blops) + the release (a low suck,
   wet grains pulling free, a pop at ~330-430 Hz). Measured: ~7-31 % < 500 Hz, 56-63 % in 0.5-2 kHz, 3-10 % > 4 kHz;
   exit within ~5 dB of the entry. Bubbles in mud are stiffer than in water (the shear modulus raises and damps
   them: arXiv 1911.03718, 2311.00484): they blop.

## v17 (2026-11-08): two papers David found (history)

**Turchet, Moffat, Tajadura-Jimenez, Reiss & Stockman, "What do your footsteps sound like? An investigation on
interactive footstep sounds adjustment", Applied Acoustics 111 (2016) 77-85.** 19 people walking in sensor sandals
set the peak level and spectrum of live synthetic steps to match what their own would sound like (Table 3).
- APPLIED to level() (it is a peak gain, like theirs): re dress shoes on concrete (= hard, 1.0): wood +0.9 dB,
  gravel +3.85, snow -4.2, mud -5.6, water -7.1. A SOFT SOLE (spec.sole 'soft') next to a hard one: concrete
  -13.9 dB, wood -7.6, gravel -3.2, snow -1.4, mud and water the same. Test: "levels follow what listeners chose".
  Spread between listeners is wide (SD ~7-12 dB): means. Surfaces not in the study keep their values.
- Listeners did not tune to their own body size; they attended to ground, then shoe (weight a distant third).
- Open: barefoot (not in the study) sits at -4.4 dB, now ~10 dB OVER trainers on stone (-14). Probably too loud.

**Turchet, "Footstep sounds synthesis: design, implementation, and evaluation of foot-floor interactions, surface
materials, shoe types, and walkers' features", Applied Acoustics 107 (2016) 46-68** (the synthesiser itself).
- Mud = WET AGGREGATE = P + P*L (Table 1): PhISEM grains plus the grains multiplied by a liquid model; no noisy
  liquid impact for wet surfaces (3.2.6). Liquid model (3.2.5): bubbles p(t) = A sin(2 pi f(t) t) e^-dt, f0 = 3/r,
  f(t) = f0 (1 + 0.1 d t), d = 0.13/r + 0.0072 r^-1.5 (water) x q >= 1 for denser liquids; r from r^-a, a in
  [1.5, 3.3], r in ~[0.15, 10] mm, the max growing with depth; A = eps r, eps^-2 in [0.01, 0.1]; the liquid's
  velocity is the exciter through a 20 ms feedback delay (deeper/stronger = more bubbles, longer).
- Their mud scored ~2.1/10 (dress shoes) and 2.6 (sneakers) as mud in their plausibility test (Tables 6-7), as
  plausible as wet coarse gravel or a low puddle: mud is hard for everyone.
- So: an A/B, not a replacement. spec.mudStyle = 'wetgrains' renders their recipe (26 soil-like grains x sqrt(k),
  each wetting 2 bubbles per echo, 4 echoes at fb 0.5; r 0.5-6 mm, a 2.4, q 3). Spectrum: ~9-19 % < 500 Hz,
  55-62 % in 0.5-2 kHz, 10-13 % > 4 kHz, against our default's ~97-99 % < 500 Hz. Demo section after "Mud".
- Shoes (3.3): soft soles on solids = exciter x white noise (a noisy contact, smooth attack, lower peak); hard soles
  a sharp exciter for heel and toe. A step can be ONE event (heel and toe together) (3.1): fits David on barefoot.
- No barefoot in either paper.

## v16 (2026-11-08): David's notes on v15 (history)

1. **Barefoot on rock/stone: ONE impact.** David: "I'm not sure we hear two distinct slaps on rock ... solid rock so
   the impact just gets absorbed. It's just the air escaping". v14's toe contact is gone: the shoe's step, eased in
   and softened, fading as fast (measured: impact ~4.6 dB under the shoe, tail as short as the shoe's).
2. **Mud** "little high pitched gurgling like we squeezed it through a tube": ringing (tonal) blops read as a pipe.
   Blops damped 6x water's (was 3x), barely gliding; fewer and lower: entry run ~375 -> 170 Hz (4-6), gurble
   ~190-375 Hz (3-6), exit ~150 -> 250 Hz (3-5) and the seal at ~170-210 Hz. Entry and exit still level.

### Open procedural sources (searched 2026-11-08)

- **STK** (Synthesis ToolKit, Perry Cook & Gary Scavone; MIT-style licence, compatible): Shakers = PhISEM/PhOLIES,
  stochastic collision events through resonant filters: Crunch, Sand Paper, Big/Little Rocks, Water Drops, Sticks.
  The SAME method as our clicks()/grains; no mud, no bare feet. Useful as a cross-check of parameters, e.g. Crunch
  ~800 Hz resonance, Water Drops resonances 450/600/750 Hz. github.com/thestk/stk
- **SDT** (Sound Design Toolkit, SkAT-VG; impact, crumpling, rolling, scraping, bubbles, fluid flow): GPLv3. Code
  can NOT be copied into echo-engine (MIT) without making it GPL. Its published papers (the models) can be read.
- **Turchet et al.** "Footstep sounds synthesis ..." (Applied Acoustics 2016): physical / physically-inspired models
  for solid, aggregate and HYBRID (mud, wet) surfaces; mud from an impact on a fluid plus a stochastic bubble
  population. Could not be read from here (host blocked). Their implementation is built on SDT (GPL).
- **Farnell, Designing Sound** (MIT Press): Pd patches incl. footsteps (Practical 26: a GRF-shaped texture); no
  licence stated, (c) all rights reserved: ideas, not code.
- **MOSS-SoundEffect v2.0** (OpenMOSS; text-to-sound, 1.3B DiT, Apache-2.0 weights): could generate REFERENCE clips
  offline (mud, ice...) to measure or to feed a GrainGraph; output terms not found stated; a GPU to run.

## v15 (2026-11-08): listening loud (history)

The demo was quiet (peaks only ever scaled DOWN; levels spanning ~16 dB, moss -30 to a 120 kg adult on wood -18,
K-weighted), so David turned it up, and what hides at low volume came out. Measured (tmp sub.js / quiet.js):

1. **The LOWS.** The ear barely hears 60-250 Hz at low volume (equal-loudness contours), so every verdict at low
   volume was a verdict on the contact with the bass muted. Share of energy in 60-250 Hz: wood 97 % (shod),
   96 % (bare), 92 % (120 kg); mud 41 %; soil 34 % (+11 % under 60 Hz); stone 16 %, stone bare 21 %; sand 21 % (+7 %
   under 60). Turned up, wood especially becomes a different, boomier sound. NOT changed yet: David to judge at a
   fixed, comfortable volume on the matched demo.
2. **DC and sub-rumble**: up to ~4e-3 DC from the layers, and real energy under 40 Hz (inaudible quiet, a speaker
   pumping loud). FIXED in the synth: a 35 Hz 2nd-order high-pass at the end of render().
3. **The demo's own clicks**: render-demo.js cut every step at the next step's onset; the puddle's bubble trail was
   still at -36 dB re its peak there (a click when loud). FIXED: steps are laid down whole and overlap.
4. **render-demo.js --matched**: each section brought to the same ITU-R BS.1770 (K-weighted) loudness, then the
   file peak-normalised to -1 dBFS. The plain mode prints each section's K-weighted loudness.

## v14 (2026-11-08): David's notes on v13 (history)

Sand "good" after the swap. (Grass barefoot's note repeated v12's word for word, "better sand than our sand ...
swap": probably carried over. NOT swapped back; ask David.)

1. **Stone barefoot** "still a bit dry on that tail end and somehow louder than stone in shoes". MEASURED
   (tmp loud.js: render x level(), median of 8): the barefoot impact (0-100 ms) was already ~4.7 dB UNDER the shoe's,
   but its tail (100-400 ms) was ~32 dB OVER it (-46 vs -78 dB): the shoe step is gone by 100 ms, the barefoot one
   went on hissing (the ~2 kHz "toe peel" noise, and v13's 1.8x later fade). That tail is the "louder" and the
   "dry". Now: the same quick fade as the shoe; the peel is gone; the TOES are a second, soft contact of the same skin
   on the same stone (the profile again at the toe, -20 dB, its top eased off): the "soft ba-dum".
2. **Mud** "lower frequency than this, and this is the enter, but not the exit". The lift (v13: 4-7 small blops
   ~375-850 Hz right after the toe) was buried under the entry's tail. Now the EXIT comes late (toe + 100-130 ms):
   a low suck, a slow run of deep blops RISING ~180 -> ~420 Hz as the pocket opens, and a bigger blop as the seal
   lets go; balanced to the entry's level (both ~-13..-16 dB per 40 ms), done by ~0.45 s. The entry is lower too
   (squelch run ~750 -> 270 Hz, gurble ~250-670 Hz).
   The CC0 mud recording can't settle the pitch: its profile is 86 % above 4 kHz (the wet hiss, v5's "fizz"), and a
   median over steps smears the exit away (87 % of its energy in the first 100 ms). Tests: the mids check is replaced
   by what was asked: no fizz, and the exit within 6 dB of the entry.

## v13 (2026-11-07): David's notes on v12 (history)

DONE: ICE "Perfect!" (crisp stone + frost crackle chaining like lightning + skid + rare snap). Puddle perfect.

1. **Sand <-> barefoot grass, SWAPPED** (David: barefoot grass "sounds like better sand than our sand ... swap this
   sound and sand"). Sand = v12's barefoot-grass press (soft earth push, muted 750 Hz pat, faint 1.4 kHz hush),
   level 0.4. Barefoot grass = v9-v12's sand fuzz, at sand's old level (0.45 x 1.1 ~ 0.5).
2. **Stone barefoot** "the whish whish a smidge dry": the profile's dry fade comes 1.8x later for bare feet.
3. **Mud** "the white noise ... sounds like water bubbles and is blocking out the mud ... purer sounds, less noise":
   every noise layer but the low plunge is gone. The deep squelch is a run of 6-10 blops falling ~1 kHz -> ~375 Hz
   (a glug); the lift a run rising ~375 -> ~850 Hz; the gurble and the settling blops as before. Blops are now
   energy-matched (amp x sqrt(damping / 400)): a low one rings ~5x longer and swamped the rest. Mud mids test
   relaxed to > 15 % (it is deep, and pure).

## v12 (2026-11-07): David's notes on v11 (history)

Ice "starting to sound like ice!" (crisp stone + frost crackle + skid). Puddle, sand, soil, moss and the rest kept.

1. **Stone barefoot** "soften the tail end ... louder than stone in shoes": level 0.6 of shod (was 0.75); the toe
   peel at ~0.4x, lower (1.8-2.2 kHz), slower in.
2. **Ice**: "cracks might want to CHAIN with a pause, like lightning does ... with the crinkle": on ~70 % of steps
   the frost crackle runs on in 1-3 bursts (more for heavier walkers), 30-110 ms apart, each a small cluster of the
   same clicks, fading (x0.6-0.85 each), sometimes led by a tiny snap. Tail at least 0.45 s.
3. **Grass barefoot** "less bright for the softness of the feet": the blades' hush at 1.4 kHz (was 2.3), toes 1.5.
4. **Mud** "the water and the mud now, but short, without the deep squelches": a deep wet SCHLORP as the foot sinks
   (a band falling ~380 -> 170 Hz, Q 2.2, wavering at ~16 Hz, 0.3 s) with a mid one over it; a few slow deep blops
   as it settles (0.18-0.43 s); the lift's suck is now a deep squelch rising 200 -> 520 Hz, longer and louder.
   (Mud's mids test relaxed to > 30 %: the depth asked for sits lower.)

## v11 (2026-11-07): David's notes on v10 (history)

DONE: puddle "Perfect!"; sand, soil "good". Kept: everything else that was great / perfect / good.

1. **Stone barefoot** "sandal on stone? a bit softer and a little brighter": the high ease-off is -4 dB by ~4 kHz
   (was -9 by 2.8 kHz), and the profile is EASED IN over the first ~8 ms after the impact (skin spreads it; a
   sole, even a sandal's, does not).
2. **Ice** v10 "just stone?": crisp stone (the hard-sole recording now at -5 dB) plus a FROST crackle (10-18 tiny,
   very high, very short clicks, 4.5-9.5 kHz, 0.3-0.8 ms, within ~12 ms: far finer and briefer than snow's crunch,
   v5's "slush") and the skid; a quiet snap on ~25 % of steps. Still waiting on which ice David means (solid /
   pond / thin, or a recording).
3. **Grass barefoot** v10 "sounds the same" (as shoes): the earth giving is the step; the blades a faint, slow,
   lowpassed hush; a muted 750 Hz pat; level 0.8x shod. (~30 % above 4 kHz vs shoes' ~60 %.)
4. **Mud** v10 "gravel with a brighter gurgle ... turn down the brightness, trim the gravel": each blop swells in
   over ~5 ms with no noise burst (v10's 1.5 ms struck starts + a noise edge each were the gravel), fewer (5-9 x
   depth), bigger (r 4.5-11.5 mm: ~260-670 Hz).

## v10 (2026-11-07): David's notes on v9 (history)

DONE (v9 verdicts): sand "sounds good, we'll go with that" (the fuzz); puddle "Bingo! Got it!" (the bubble trail).
Kept: stone / rock in shoes; wood shoes perfect, barefoot "better"; gravel; snow, leaves, grass in shoes; soil; moss;
wood 40 / 120 kg; landings.

1. **Stone barefoot**: the ~2 kHz skin drag was "a bristle broom": gone. The toe peel ("perhaps okay? a soft
   ba-dum at the end") stays.
2. **Ice** v9 was "wood with bare feet overlaid" (the hollow low band). Fifth try, kept plain: stone in shoes plus
   the hard-sole recording at -10 dB (crisper, slicker), a short skid, a quiet snap on ~25 % of steps. NEEDS A
   RECORDING or a clear picture from David of what ice should be (a frozen pond cracking? solid ice? ice skates?).
3. **Grass barefoot** v9 "no grass, just gravelier dirt": the same blades as shoes (3 kHz) parted slower and
   quieter, over a smooth giving push (no flutter).
4. **Mud** v9 "a croaking frog ... rubber bandy. Not the gurble and blop of mud": the squelch WAS a voice model, so
   it is gone (squelch() removed). Mud is now bubbles: a gurble of 8-14 (more when deeper) overlapping blops (r 3-9
   mm, ~330-1000 Hz, damped 3x water's: viscous), a dull plunge, a smooth wet squish at 650 Hz; on the lift a rising
   suck (300->650 Hz) and a few more blops.
5. **Puddle**: "a little more in the brighter tones": 16 dB off above 6 kHz (was 22).

## v9 (2026-11-07): David's notes on v8 (history)

Kept (v8 verdicts): stone / rock in shoes; wood in shoes perfect; wood barefoot "better"; gravel; snow, leaves,
grass in shoes perfect; soil "dry earth ... that works"; moss; wood 40 / 120 kg; landings.

1. **Stone barefoot** "super quiet and none of the slip sounds of feet": level 0.45 -> 0.75 of shod; plus the skin
   gripping and slipping (a soft ~2 kHz drag as the weight rolls forward, the toes peeling off at ~2.9 kHz).
2. **Ice** "kids' feet on rocks, plat plat plat ... not the deeper tones and weight of adults". Ice is a SHEET: the
   step knocks it and it answers HOLLOW and low (a Q 2.2 band at ~190-240 Hz, lower the heavier, noise not a tone),
   a short glassy edge (~2.9 kHz), the sole skidding a touch; a deep crack only ~30 % of steps. If this misses
   too, ice needs a recording.
3. **Sand** "crunchier towards gravel, not the fuzzy hiss of sand": FUZZ. A dense, rough hiss at 1.4 kHz (the
   envelope roughened ~900x a second: texture, not grains, not a swish), a trace of the crunch, the low push.
4. **Grass barefoot** "the above at a lower frequency": a bare foot PRESSES grass, it doesn't swish: soil's giving
   push, the blades crushed (a slow lowpassed rustle), a little at the toes.
5. **Mud** v8 "lost all the mud ... ripping taffy in quantum jumps" (the wide formants made the pulse train a buzz):
   back to v7's formants ("I hear mud!") without its narrow 2.4 kHz F3 and without the lift's far glide
   (800->1500 Hz), the likely "high pitched rubbery" parts.
6. **Puddle** "ends too fast ... no trail of bubbles ... a boulder ... splattered on rock": half the low plunge; a
   slower slosh back (0.4 s, wavering) and a trail of 10-18 bubbles (r 1.5-5 mm) thinning out to ~0.5 s.

## v8 (2026-11-06): David's notes on v7 (history)

Kept (v7 verdicts): stone / rock in shoes great; wood in shoes perfect; gravel great; snow, leaves, grass in shoes
perfect; grass barefoot "could be grass"; moss good; puddle "sounding great"; wood 40 / 120 kg great; landings great.

0. **A bug**: noise()'s fc2 sweep restarted its filter every ~10 ms, and each restart clicked. Now glideBP (state
   kept). It turned soil's sinking sweep into "closer to gravel".
1. **Barefoot stone / wood** were "chopping wood" as a synthesised pat. David: shoes on stone "could work as barefoot
   ... the two shouldn't be this much apart". Barefoot is now the SHOE's step, softened. Stone uses the same stone_soft
   profile with its top eased off (-9 dB by ~2.8 kHz) and a lighter low end. Wood uses the shod build (ring, board) a
   little less, with a slower, duller contact.
2. **Ice** "grinding gears on a music box" (v7's falling narrow band; v6's sines: "a 70s space phaser"). No tones or
   glides at all now. The contact is stone in shoes (stone_soft); the breaking is 1-3 broadband SNAPS (Q 0.45, a few
   ms, a dull knock under each), irregular, and a smaller one or two after.
3. **Sand** "short bursts of grass": no hiss any more. Snow's mechanism (snow is "perfect"), finer: a compression
   crunch at 1.1 kHz, ~60 tiny grain clicks at 1.2-3.5 kHz, a soft low push.
4. **Mud** "high pitched rubbery sound": the formants were narrow (Q 4-6) and glided far (the lift's 800->1500 Hz),
   which squeaks. Now wide (Q 2-3) with short glides; the wet edges and the pop do not glide.
5. **Puddle** "missing lower and mid tones": the foot plunging in (a low push growing with weight) and a mid splash
   body (800 Hz). NB: a profile renders ~20x louder than a noise() layer at the same amp, so layers on a profile need
   ~10-20x.

## v7 (2026-11-06): David's notes on v6 (history)

Kept (v6 verdicts): stone / rock in shoes great; wood in shoes perfect; gravel (walk, run) great; snow, leaves, grass
in shoes perfect; moss good; wood 40 kg / 120 kg "great" (v2's body); landings great; mud "I hear mud!"; puddle "good,
a little noisy".

1. **Barefoot** off the profiles for good: stone "shaking a bag of ice", grass "chopped ice ... a slushy", wood "a
   broom". The profiles' texture does not survive being remade as noise (v5 with their lows: "bigfoot"). Synthesised
   as a smooth PAT (skin()): a soft low push, the fleshy mid (~850 Hz), a 12 ms quiet slap; no flutter. The general
   body is 0.3x for bare feet on hard ground; on wood a bare foot sets no floor ringing (the v2 ring made it ~85 %
   below 500 Hz). The bare_stone / bare_wood profiles stay in the file, unused.
2. **Ice** was "the best space phaser from the 70s": the falling sines are now NOISE through a fast-falling band
   (glideBP, ~3.5-5.5 kHz down to ~350-650 Hz in 12-32 ms), a quieter tick, a stronger flex push. Still falling,
   no longer a tone. If it is still off: a recording of a walk on ice.
3. **Sand** "now grassy, like tall grass": v6's 40 % longer 2.6 kHz wisp -> 15 % longer, 1.7 kHz, grainier.
4. **Soil** "dry and chalky, not enough give": the 700 Hz / 2.2 kHz layers (the chalk) are gone; a slower push
   (>= 25 ms attack) whose band SINKS (520 -> 300 Hz) as the earth compresses, and again on the roll.
5. **Mud** "a rubber band like artifact": the blorps rose ~2x in pitch (a twang). Now quickly damped, barely rising,
   quieter; the lift's ringing pop is a short rising noise band.
6. **Puddle** "a little noisy": 22 dB off above 6 kHz (was 18).

Tests: barefoot on stone / wood left the centroid fit too (fitting them to the profile is what failed).

## v6 (2026-11-06): what changed (history)

Demo: `footstep-synth-demo-v6.wav` (same sections and timestamps as v5).

1. **Barefoot "bigfoot"** (stone, rock, grass, the running child; wood barefoot's "heavy footfalls"): the bare_*
   profiles are cut 15 dB below 150 Hz (easing out by 300 Hz) and get no weight tilt. The slap stays.
2. **Wood, 40 kg vs 120 kg:** v2's body, exactly (a 105/sqrt(k) Hz ring at k^0.8, its lowpassed push, the toe ring),
   with v2's board scaling.
3. **Soil "hollow, like wood":** no steep (boomy) low filter: a gentle lowpass push, the give in the mids (700 Hz,
   600 Hz on the roll), a breath of 2.2 kHz.
4. **Sand:** the pff is 40 % longer.
5. **Ice** (research: brittle fracture is a broadband tick; the crack sets the sheet bending, and bending waves are
   dispersive, so the highs arrive first and the pitch falls, lake ice's "pew"; thin ice radiates ~60-240 Hz):
   each crack is a tick plus two falling chirps (~5-8 kHz down to ~120-290 Hz in tens of ms); 3-7 cracks coming
   faster as the weight comes on (more for a heavier walker), one or two after; a short low flex push; a trace of
   frost. The snow-like crunch ("camera-like ... slush") is gone.
6. **Mud** is no longer the profile (shaped noise = fizz). `squelch()`: an irregular pulse train (~20-80/s, each
   pulse a tiny wet burst) through three GLIDING formants (~300->500, ~900->1300, ~2400 Hz), a dull plunge,
   low viscous "blorps" (90-220 Hz, damped, rising), and on the lift a rising squelch and a pop as the seal breaks.
   Measured: ~30 % below 500 Hz, ~55 % in 0.5-4 kHz, under 6 % above 4 kHz. (The `mud` profile stays in
   footstep-profiles.js, unused, for a later GrainGraph route.)
7. **Puddle:** the water profile with ~18 dB off above 6 kHz (easing in from 3.5 kHz), plus the slap, a slosh
   round the foot, the air-pocket plop, and 4-8 drops (bubbles r 0.8-2.5 mm, pitch rising as they close).

Tests: mud and puddles left the A-weighted centroid fit (their target WAS the hiss); they are held to their
character instead (mud < 10 % above 4 kHz and > 40 % in 0.5-4 kHz; puddle < 30 % above 6 kHz).

If ice still misses: a recording of someone walking on ice (David). If mud still misses: route (a), a GrainGraph
walk over the CC0 recording (David chose to keep synthesising for now).

## Sources (ice, mud research)

- Footstep synthesis survey: https://arxiv.org/pdf/2011.05538
- Nordahl et al., physically based footstep sounds (IEEE VR 2010): https://vbn.aau.dk/ws/files/40509677/NORDAHL_IEEE_VR_2010.pdf
- NIW project (natural interactive walking): https://niw.lim.di.unimi.it/news.php@default.0.60.htm
- Ice fracture acoustics, The Cryosphere 15, 2939-2955 (2021): https://tc.copernicus.org/articles/15/2939/2021/tc-15-2939-2021.pdf
- Its review supplement: https://tc.copernicus.org/preprints/tc-2021-71/tc-2021-71-RC3-supplement.pdf
- Andy Farnell on procedural audio: https://designingsound.org/2012/01/procedural-audio-interview-with-andy-farnell
- Procedural audio review (QMUL, 2023): https://www.eecs.qmul.ac.uk/~josh/documents/2023/Procedural%20audio%20review.pdf

## Lessons (do not repeat)

- Do not fit to one number (v4 fitted A-weighted centroids and lost the character).
- Do not A-weight when deciding what a sound IS: it discounts the lows. Use it only to compare brightness.
- Recordings carry their ROOM: echo-engine adds the world's reverb, so dry surfaces fade after the step.
- Measure the measurer: a Hann window from the onset hid the attack; reading every other sample aliased the top;
  a mean of 4 variants is fragile (use the median of 8+).
