//core/texture/water-recipes — the shipped water recipe bundle.
//
//⚠ ROUND 9 ROLLBACK (Dante, 2026-10-05): rounds 7–8 put synthetic EVENTS (bubbles, plunges) into creek,
//trickle, surf and lap, and by ear they were "boiling grease", "BAM BAM BAM" and white noise. Every recipe
//here is back to its saved version (echo f20f0a0) EXCEPT underwater, which kept its fitted bed and bubble
//events ("somehow we got underwater good"). Next: RECORDED water beds (GrainGraph walks of real recordings
//in the bank), with synthesis only where it earns its place. The event engine stays in the bank.
//
//FITTED vs SEEDS (2026-10-05). creek, river, rapids, fall and the underwater drone are FITTED
//to recordings (octave-band shape; see each block, and echo-engine/tools/breakwater/fit). Those
//recordings are FUSED noise (kurtosis ≈ 3), so filtered noise is the right model. trickle, surf and
//lap are still SEEDS: their recordings are EVENTS (kurtosis 10–200: drips, crashes, slaps), which
//want the bubble/plunge event engine, not a spectral fit.
//
//`ref` is the driver set every `level` is quoted at (WaterRecipe.REF): a 1 m³/s stream at
//1 m/s, half broken, 30 cm deep, over 100 m² of water; a 5 m fall; 100 m of beach under 1 m
//breakers on an 8 s swell. `classes` maps a-land's voice classes onto recipe ids.
//
//CALIBRATION (round 3, 2026-10-05). Levels are relative, anchored on what Dante hears: a wade
//splash at 3 m sits near −18 dBFS. Real-world loudness sets the order between them —
//    surf at the waterline (1 m breakers)   ~75–80 dB(A)     loudest thing on a beach
//    a waterfall plunge from 30 m           ~75–85
//    a babbling brook from its bank         ~55–60           20 dB UNDER the surf
//    light wind in grass                    ~35–45
//and WaterLayer's reference distance is 4 m for moving water (12 for falls, 8 for surf).
//⚠ Round 2 had moving water at ~ −5 dBFS beside a knee-deep stream on island-sholes (p90 −0.3,
//−12 from 120 m away) and nothing at all for the sea: "a dam releasing its full load", louder
//than the ocean. Every moving-water and fall recipe got gain −12, measured with the scratch ear
//on island-sholes' water-env.bin: beside the stream p50 −24 / p90 −16, the 25 m cascade −14
//from 30 m and −29 from 280 m.
//⚠ Round 4 (Dante, same day): "the rivers are too dim and no rush of water at all". Moving water
//is back up to −6 (beside the stream ≈ −18), the creek has a broadband RUSH (it was all
//babble, gurgle and a body: bands, no hiss of moving water), and the river's wash arrives at
//walking-pace current, not 0.4 m/s (sholes' median river speed is 0.38). Surf is ~+10 dB and
//now CRASHES on the surge (S) instead of fluttering at random. Falls were
//silent because the adapter ran out of voice ids and skipped them; with terrain line of sight
//on, a gorge shades its plunge, so they come up to −8 (sholes' cascade ≈ −8 from 20 m, −19 from
//40 m, −29 from 80 m).
//
//ONE RULE UNDER ALL OF THEM (Dante, 2026-10-05): DEPTH IS THE LOW END, SPEED IS THE TOP.
//Every moving-water recipe splits the same kinetic-flux law (amp ∝ A^½·d^½·v^1.5) across its
//bands so that low layers lean on `d` (and only arrive with depth: onset on d), high layers
//lean on `v` (and only arrive with speed: onset on v), and pitch drops as depth grows. So a
//fast film is all top, a creek gains a body as it deepens, and a deep slow river can be the
//low hush alone. The low rumble of deep fast water is the one that says DANGER.
//
//THE PALETTE, shallow to deep. ⚠ Round 6 (Dante, listening in breakwater) stripped every layer
//that was noise CHOPPED by a fast flutter — it reads as static/clicking, not water — and every
//HISS outside the sea (a hiss is salt-water foam). Until there are sources to fit them to:
//  trickle     a film over the ground (< 5 cm): a soft liquid flow and a slowly moving mid band.
//  creek       a stream (5–50 cm): the rush, a gurgle, and a body that comes in with depth.
//  river       deep and smooth (≥ 50 cm, unbroken): the low BODY first; the wash once it moves;
//              the lap once it moves well. Quiet for its size, as real glides are.
//  rapids      broken water at depth (≥ 25 cm): the rush (onset on energy) and the deep churn
//              that arrives with depth — the sound of water that can take you.
//  fall        a plunge: power ∝ Q·H. Thunder at the bottom, a STEADY roar (a fall does not gust)
//              that drops in pitch as the fall grows, and a broad body over it.
//  surf        the sea's edge, one voice per stretch of beach (a-land's shore scan; W from
//              a-water's sea state × how squarely that beach faces the waves). Boom and crash
//              ride the SURGE S — a-water's own breaker phase at that beach, so the crash
//              lands with the drawn wave — and only arrive with height (onset on W); wash
//              and fizz drain behind; on a calm sea only the lap is left.
//  lap         a lake's edge: wind chop (fetch-limited, from the wind and the lake's size)
//              slapping the bank, on a synthetic surge at the chop's period.
//  underwater  the bed under the surface (the camera's own, head-locked): a pressure drone
//              (bubbles removed in round 6). Driven by the medium amount alone.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

Echo.core.texture.WATER_RECIPES = {
  version: 3,
  ref: { Q: 1, v: 1, e: 0.5, H: 5, A: 100, d: 0.3, W: 1, T: 8 },
  classes: {
    surf: 'surf', shore: 'surf', beach: 'surf', lap: 'lap', lake: 'lap',
    trickle: 'trickle', sheet: 'trickle', creek: 'creek', stream: 'creek', river: 'river',
    rapids: 'rapids', whitewater: 'rapids', fall: 'fall', waterfall: 'fall',
    underwater: 'underwater', sea: 'sea', ocean: 'sea', wake: 'wake', wade: 'wake', swim: 'wake',
    default: 'creek'
  },
  recipes: {

    //⚠ ROUND 6 (Dante, in breakwater: "trickle is broken completely"). It had NO body — three
    //layers at 1.8–4.5 kHz, the loudest a chopped band — so it played as a thin static hiss.
    //Now a soft liquid flow with a slowly MOVING (not chopped) mid band for the sense of water
    //finding its way over stones. Removed: tinkle (chopped 3 kHz band), seep (white 4.5 kHz hiss).
    trickle: { id: 'trickle', name: 'Trickle', gain: -6, layers: [
      { id: 'flow',   noise: 'pink',  filter: 'bandpass', fc: 1200, q: 0.8, level: -24,
        amp: { A: 0.5, d: 0.5, v: 1 }, pitch: { d: -0.15, v: 0.15 },
        flutter: { rate: 0.8, depth: 0.3, sharp: 0 } },
      { id: 'run',    noise: 'pink',  filter: 'bandpass', fc: 2200, q: 2.5, level: -30,
        amp: { A: 0.5, d: 0.5, v: 0.8 }, pitch: { d: -0.1, v: 0.1 },
        wobble: { cents: 400, rate: 1.5 } }
    ]},

    //FITTED 2026-10-05 to Wissahickon Creek (freesound 17473, sfindigo) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 3.9 → 1.2 dB. Rendered through the
    //recipe bank at drivers {"v":1,"d":0.3,"A":100,"e":0.5}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    creek: { id: 'creek', name: 'Stream', gain: -6, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, level: -35,
        amp: { A: 0.5, d: 1.5, v: 0.5 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.25, width: 0.3 } },
      { id: 'gurgle', noise: 'pink', filter: 'bandpass', fc: 300, q: 1, level: -42.4,
        amp: { A: 0.5, d: 1, v: 0.8 }, pitch: { d: -0.2 }, flutter: { rate: 2.5, depth: 0.5, sharp: 0.3 } },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 700, q: 0.8, level: -25.4,
        amp: { A: 0.5, d: 0.7, v: 1.1 }, pitch: { d: -0.1 }, flutter: { rate: 0.8, depth: 0.3, sharp: 0 } },
      { id: 'rush', noise: 'pink', filter: 'bandpass', fc: 1500, q: 0.7, level: -15.4,
        amp: { A: 0.5, d: 0.5, v: 1.5 }, pitch: { v: 0.15, d: -0.1 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } },
      { id: 'air', noise: 'pink', filter: 'bandpass', fc: 3500, q: 0.8, level: -22.7,
        amp: { A: 0.5, d: 0.3, v: 1.7 }, pitch: { v: 0.1 }, flutter: { rate: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'top', noise: 'pink', filter: 'highpass', fc: 7000, q: 0.5, level: -44.7,
        amp: { A: 0.5, d: 0.2, v: 2 } }
    ]},

    //FITTED 2026-10-05 to Bow River in winter (freesound 261225, lwdickens) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 8.6 → 1.2 dB. Rendered through the
    //recipe bank at drivers {"v":0.8,"d":1.2,"A":400,"e":0.2}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    river: { id: 'river', name: 'River glide', gain: -6, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -55.4,
        amp: { A: 0.5, d: 1, v: 0.5 }, pitch: { d: -0.2 } },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 220, q: 1.4, level: -27.4,
        amp: { A: 0.5, d: 0.8, v: 0.8 }, pitch: { d: -0.15 }, flutter: { rate: 0.7, depth: 0.3, sharp: 0 } },
      { id: 'wash', noise: 'white', filter: 'bandpass', fc: 500, q: 1, level: -0.7,
        amp: { A: 0.5, d: 0.5, v: 1.2 }, pitch: { d: -0.1 }, onset: { on: 'v', at: 0.15, width: 0.2 }, flutter: { rate: 1.5, depth: 0.3, sharp: 0.2 } },
      { id: 'mid', noise: 'white', filter: 'bandpass', fc: 1100, q: 0.9, level: -21.4,
        amp: { A: 0.5, d: 0.3, v: 1.4 }, onset: { on: 'v', at: 0.3, width: 0.3 }, flutter: { rate: 1, depth: 0.25, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'bandpass', fc: 3000, q: 0.8, level: -29.3,
        amp: { A: 0.5, v: 1.7 }, onset: { on: 'v', at: 0.4, width: 0.4 } }
    ]},

    //FITTED 2026-10-05 to rushing rapids (freesound 607824, postproddog) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 10.2 → 3.6 (the recording has almost no 63 Hz,
    //likely high-passed, so the residual sits there) dB. Rendered through the
    //recipe bank at drivers {"v":2.2,"d":0.6,"A":300,"e":1}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    rapids: { id: 'rapids', name: 'Rapids', gain: -6, layers: [
      { id: 'churn', noise: 'brown', filter: 'lowpass', fc: 110, q: 0.7, level: -53.2,
        amp: { A: 0.5, d: 1.25, v: 0.75 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.4, width: 0.4 }, flutter: { rate: 1.5, depth: 0.4, sharp: 0.2 } },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 220, q: 1.4, level: -20.6,
        amp: { A: 0.5, d: 0.9, v: 1 }, pitch: { d: -0.15 }, flutter: { rate: 1, depth: 0.3, sharp: 0 } },
      { id: 'rush', noise: 'white', filter: 'bandpass', fc: 450, q: 1, level: -10.6,
        amp: { A: 0.5, d: 0.5, v: 1.5, e: 1 }, pitch: { d: -0.15 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.8, depth: 0.25, sharp: 0 } },
      { id: 'mid', noise: 'white', filter: 'bandpass', fc: 1000, q: 0.9, level: -33.3,
        amp: { A: 0.5, d: 0.3, v: 1.6, e: 1 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'bandpass', fc: 2500, q: 0.8, level: -50.3,
        amp: { A: 0.5, v: 1.8, e: 1.2 }, onset: { on: 'e', at: 0.4, width: 0.3 } }
    ]},

    //FITTED 2026-10-05 to Spokane Falls (freesound 636069, coalcon) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 5.5 → 0.3 dB. Rendered through the
    //recipe bank at drivers {"Q":30,"H":15}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    fall: { id: 'fall', name: 'Waterfall', gain: -8, layers: [
      { id: 'thunder', noise: 'brown', filter: 'lowpass', fc: 90, q: 0.7, level: -17.5,
        amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 } },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 130, q: 0.7, level: -22.4,
        amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 }, flutter: { rate: 0.5, depth: 0.25, sharp: 0 } },
      { id: 'roar', noise: 'pink', filter: 'bandpass', fc: 300, q: 0.6, level: -14.5,
        amp: { Q: 0.5, H: 0.5 }, pitch: { Q: -0.1, H: -0.2 } },
      { id: 'body', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.6, level: -15.5,
        amp: { Q: 0.45, H: 0.5 }, pitch: { H: -0.1 } },
      { id: 'upper', noise: 'pink', filter: 'bandpass', fc: 2200, q: 0.7, level: -19.8,
        amp: { Q: 0.4, H: 0.6 } },
      { id: 'air', noise: 'pink', filter: 'highpass', fc: 6000, q: 0.5, level: -25.8,
        amp: { Q: 0.4, H: 0.7 } }
    ]},

    //Level law COMPRESSED from the physics (W^1.25 overall) to ~W^0.9, as wind compresses U.
    //⚠ ROUND 5 (Dante): round 4 handed the WHOLE surf to the surge — boom, crash, wash and fizz
    //all keyed on S — and the ocean became "crash da crash" on each arrival, with no roll; its
    //fizz (white, 3.5 kHz) and clicky lap pulsing on every side voice read as RAIN ON A ROOF.
    //So it is two parts again:
    //  THE ROLL   round 3's sound, which Dante liked: boom, roar and wash swelling on their own
    //             slow random flutter at about the swell period. Never silent between waves.
    //  ARRIVAL    one `crash` layer on the surge S (a-water's breaker phase, averaged along the
    //             beach), sitting UNDER the roll as an accent, not on top of it.
    //Fizz and lap are softer and smooth (no sharp flutter: sharp knocks are the patter).
    //Scratch ear, real sholes east beach, Hs 0.5: 5 m in ≈ −14 dBFS, 100 m ≈ −25.
    surf: { id: 'surf', name: 'Surf on a beach', gain: 4, layers: [
      { id: 'boom',  noise: 'brown', filter: 'lowpass',  fc: 110, q: 0.7, level: -15,
        amp: { A: 0.5, W: 1.1 }, pitch: { W: -0.2 },
        onset: { on: 'W', at: 0.4, width: 0.5 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.8, sharp: 0.5 } },
      { id: 'roar',  noise: 'pink',  filter: 'bandpass', fc: 500, q: 0.6, level: -14,
        amp: { A: 0.5, W: 0.9 }, pitch: { W: -0.15 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.7, sharp: 0.3 } },
      { id: 'wash',  noise: 'pink',  filter: 'bandpass', fc: 1100, q: 0.5, level: -15,
        amp: { A: 0.5, W: 0.7 },
        flutter: { rate: 0.1, rateOn: 'T', rateExp: -1, depth: 0.5, sharp: 0.1 } },
      { id: 'crash', noise: 'pink',  filter: 'bandpass', fc: 700, q: 0.5, level: -16,
        amp: { A: 0.5, W: 0.9, S: 1 }, pitch: { W: -0.1 },
        onset: { on: 'W', at: 0.25, width: 0.3 } },
      { id: 'fizz',  noise: 'pink',  filter: 'highpass', fc: 3000, q: 0.5, level: -26,
        amp: { A: 0.5, W: 0.6 },
        flutter: { rate: 0.08, rateOn: 'T', rateExp: -1, depth: 0.3, sharp: 0 } },
      { id: 'lap',   noise: 'pink',  filter: 'bandpass', fc: 800, q: 1, level: -27,
        amp: { A: 0.5, W: 0.4 },
        flutter: { rate: 0.35, depth: 0.4, sharp: 0 } }
    ]},

    //A LAKE'S EDGE: wind chop slapping the bank. W is centimetres here (fetch-limited: a
    //4 m/s breeze over a 40 m pond makes ~1.3 cm), so levels quoted at the bundle's W = 1 m
    //read high; at 2 cm chop they are ~17 dB lower. Each wavelet is a slap (S), a small hollow
    //plop under it, and a trickle back. Quiet and close: ref distance 3 m in WaterLayer.
    lap: { id: 'lap', name: 'Lapping on a lake shore', gain: 0, layers: [
      //Round 5: rounder and quieter. A white 1.1 kHz slap on a fast clock was a patter.
      { id: 'slap',    noise: 'pink',  filter: 'bandpass', fc: 750, q: 1.2, level: -8,
        amp: { A: 0.5, W: 0.5, S: 1 }, pitch: { W: -0.1 },
        wobble: { cents: 200, rate: 1.5 } },
      { id: 'plop',    noise: 'pink',  filter: 'bandpass', fc: 320, q: 1.8, level: -11,
        amp: { A: 0.5, W: 0.5, S: 1 }, pitch: { W: -0.1 },
        wobble: { cents: 300, rate: 1 } },
      { id: 'trickle', noise: 'pink',  filter: 'highpass', fc: 2500, q: 0.5, level: -24,
        amp: { A: 0.5, W: 0.4, S: 0.4 } }
    ]},

    //THE OPEN SEA (2026-11-11): what you hear out over the water with no beach in range — until
    //now nothing at all, because every sea voice was a surf voice from a-land's shore scan.
    //WaterLayer plays it on a ring of world-locked voices around the ear (see its THE OPEN SEA).
    //SEEDS, not fitted — tune by ear in breakwater, then fit when there is a recording. Drivers:
    //  W  a-water's Hs (m)                  the heave and the wash grow with the sea
    //  T  a-water's Tp (s)                  everything breathes in wave GROUPS at ~1/T
    //  e  WHITECAP COVERAGE, normalised: e = ½·(U/10)^3.41 — Monahan & O'Muircheartaigh (1980),
    //     W(U) = 3.84e-6·U^3.41, so e = 0.5 at a 10 m/s wind (~1 % of the sea white). Breaking
    //     crests are where nearly all open-ocean sound is made (bubbles again), so the hiss
    //     scales with √coverage and only arrives once crests break at all (onset ≈ 5 m/s).
    //  d  NEARNESS of the ear to the surface, 0..1 (1 swimming, 0 above ~3 m): the water
    //     slapping right beside you, which only someone in it (or on a hull) hears.
    //No sharp flutter anywhere: a sharp knock on a fast clock is "rain on a roof" (surf round 5).
    //CALIBRATED (tmp/ocean-demo): −6 puts a 10 m/s open sea ~7 dB under 100 m of Hs 0.8 surf heard
    //from 10 m, a 4 m/s breeze ~17 dB under it, and a gale on a 4 m sea about level with it.
    sea: { id: 'sea', name: 'Open sea', gain: -6, layers: [
      { id: 'heave', noise: 'brown', filter: 'lowpass', fc: 140, q: 0.7, level: -24,
        amp: { W: 0.8 }, pitch: { W: -0.15 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.6, sharp: 0.1 } },
      { id: 'wash', noise: 'pink', filter: 'bandpass', fc: 420, q: 0.6, level: -22,
        amp: { W: 0.7 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.5, sharp: 0 } },
      { id: 'whitecaps', noise: 'pink', filter: 'bandpass', fc: 1400, q: 0.5, level: -22,
        amp: { e: 0.5, W: 0.3 }, onset: { on: 'e', at: 0.06, width: 0.08 },
        flutter: { rate: 0.25, depth: 0.5, sharp: 0.1 } },
      { id: 'hiss', noise: 'pink', filter: 'highpass', fc: 3500, q: 0.5, level: -32,
        amp: { e: 0.5 }, onset: { on: 'e', at: 0.06, width: 0.08 },
        flutter: { rate: 0.2, depth: 0.3, sharp: 0 } },
      { id: 'slap', noise: 'pink', filter: 'bandpass', fc: 650, q: 1.1, level: -20,
        amp: { W: 0.5 }, onset: { on: 'd', at: 0.5, width: 0.8 },
        wobble: { cents: 250, rate: 1.2 },
        flutter: { rate: 0.5, rateOn: 'T', rateExp: -1, depth: 0.6, sharp: 0.2 } }
    ]},

    //MOVING THROUGH WATER (2026-11-11): a wader's legs, a swimmer's strokes — a CONTINUOUS voice,
    //not a string of one-shots (round 3's wade one-shots were a rat-tat-tat on the sea).
    //WaterLayer folds a-water's wade/entry announcements per body into a leaky average, so a
    //stroke is a swell of sound and stopping lets it drain. Drivers (see THE WAKE there):
    //  v  speed through the water, m/s. Drag power ∝ ρ·C·A·v³, so amplitude ∝ v^1.5; spray and
    //     the bubbly gurgle only arrive at speed (onset on v), as air is only entrained then.
    //  A  wetted contact, rescaled so a 0.25 m² swimmer's waterline reads as the bundle's 100.
    //  d  how deep the body sits, rescaled so half-submerged reads 0.3: deeper is lower and fuller.
    //CALIBRATED (tmp/ocean-demo), from 4 m: a slow wade ~9 dB under that surf, running through
    //the shallows about level with it (the round 3 anchor put a wade splash 4 dB under surf).
    wake: { id: 'wake', name: 'Moving through water', gain: -3, layers: [
      { id: 'swish', noise: 'pink', filter: 'bandpass', fc: 550, q: 0.7, level: -14,
        amp: { A: 0.5, v: 1.5 }, pitch: { v: 0.2, d: -0.1 }, onset: { on: 'v', at: 0.25, width: 0.3 },
        flutter: { rate: 1.2, rateOn: 'v', rateExp: 1, depth: 0.35, sharp: 0 } },
      { id: 'churn', noise: 'brown', filter: 'lowpass', fc: 220, q: 0.7, level: -17,
        amp: { A: 0.5, d: 1, v: 1 }, pitch: { d: -0.2 } },
      { id: 'gurgle', noise: 'pink', filter: 'bandpass', fc: 1200, q: 1.4, level: -24,
        amp: { A: 0.5, v: 2 }, onset: { on: 'v', at: 0.8, width: 0.6 },
        wobble: { cents: 350, rate: 2 } },
      { id: 'spray', noise: 'pink', filter: 'highpass', fc: 3000, q: 0.5, level: -30,
        amp: { A: 0.5, v: 2.5 }, onset: { on: 'v', at: 1.5, width: 1 } }
    ]},

    //FITTED to underwater (freesound 179927, yosarrian) by echo-engine/tools/breakwater/fit:
    //octave-band shape from 63 Hz to 8 kHz, rms error 3.6 → 3.6 dB, and TEXTURE (band kurtosis: events vs fused),
    //rendered through the recipe bank at drivers {} and re-scaled to the
    //loudness of the recipe it replaced, so the world calibration holds. Every layer was kept within 18 dB
    //of the recording in its own band, so each driver law stays alive. Re-fit after new recordings:
    //bands.py → fit-water.js → write-recipes.js.
    underwater: { id: 'underwater', name: 'Under the surface', gain: 0, layers: [
      { id: 'drone', noise: 'white', filter: 'lowpass', fc: 270, q: 4, level: -18.4 },
      { id: 'sub', noise: 'brown', filter: 'lowpass', fc: 60, q: 0.7, level: -17.5 },
      { id: 'press', noise: 'pink', filter: 'lowpass', fc: 180, q: 1, level: -7.4,
        flutter: { rate: 0.3, depth: 0.3, sharp: 0 } },
      { id: 'bubbles', level: -57.4,
        events: { kind: 'bubbles', rate: 12, rMin: 0.0015, rMax: 0.008, sizeExp: 1.5, chirp: 0.25, maxLive: 32 } },
      { id: 'trace', noise: 'pink', filter: 'bandpass', fc: 1800, q: 0.8, level: -49.7 }
    ]}
  }
};

if(Echo.core.texture.WaterRecipe) Echo.core.texture.WaterRecipe.install(Echo.core.texture.WATER_RECIPES);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WATER_RECIPES; }
