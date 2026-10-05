//core/texture/wind-recipes — the shipped recipe bundle.
//
//⚠ THESE ARE SEEDS, NOT MEASUREMENTS. Each centre frequency is Strouhal (f = 200·U/dMm) from a
//plausible element size, or a fixed band where no single size dominates; every LEVEL is a
//first guess. The bench (webland/wind-breaker) is where they become right: tune there, press
//Export, and paste the result over the object below. The bench writes this exact shape.
//
//`refU` is the speed every `level` is quoted at. `classes` maps a surface class (a-land's
//`surfaceType`, plus 'ear' and 'canyon') onto a recipe id, so several surfaces can share one.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

Echo.core.texture.WIND_RECIPES = {
  version: 1,
  refU: 8,
  //⚠ 0.45 was too flat: every recipe was tuned at refU = 8 m/s, and at 0.45 a 4 m/s breeze
  //played only ~6 dB under that and a 20 m/s storm only ~15 dB over the breeze, so peaceful-
  //island's gentle 4 m/s afternoon sounded like the stiff breeze it was tuned at. 0.75 keeps
  //8 m/s exactly as tuned and gives the ends their range back.
  compress: 0.75,
  classes: {
    rock: 'rock', stone: 'rock', gravel: 'soil', soil: 'soil', moss: 'soil',
    sand: 'sand', snow: 'snow', grass: 'grass', wood: 'wood',
    needleleaf: 'conifer', broadleaf: 'broadleaf', palm: 'palm', foliage: 'foliage',
    water: 'water', canyon: 'canyon', ear: 'ear', default: 'default'
  },
  recipes: {

    //A meadow HISSES: the shedding element is the blade's thin EDGE (~0.8 mm), not its width.
    grass: { id: 'grass', name: 'Open grass hill', gain: 0, layers: [
      { id: 'body',   noise: 'brown', filter: 'lowpass',  fc: 260, fcExp: 0.3, q: 0.7, level: -14, uExp: 2.0 },
      { id: 'blades', noise: 'white', filter: 'bandpass', dMm: 0.8, q: 0.9, level: -13, uExp: 2.6,
        flutter: { rate: 3, rateExp: 1, depth: 0.5, sharp: 0.2 } },
      { id: 'tips',   noise: 'white', filter: 'highpass', fc: 5200, q: 0.5, level: -24, uExp: 3.0, onset: 4, onsetWidth: 4,
        flutter: { rate: 7, rateExp: 1, depth: 0.45, sharp: 0.3 } }
    ]},

    //FITTED 2026-10-04 to three recordings (leaves rustle, autumn treetops, "trees like water"):
    //⚠ a canopy is BROADBAND and nearly flat 250 Hz–6 kHz, swings only 2–4.5 dB second to second,
    //and has NO fast flutter beyond what noise itself has — the rustle IS the noise texture.
    //Five decorrelated bands, slow gentle swells, gust 0.55. Levels from fit.js; the body is capped.
    broadleaf: { id: 'broadleaf', name: 'Broadleaf forest', gain: 0, gust: 0.55, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -16, uExp: 2 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -12, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -14.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -21, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -14, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -22.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to three pine recordings at TWO speeds (two light, one gusty; fit-two-speeds):
    //⚠ a light-wind pine is a DARK sough — flat to ~1 kHz, then a 12 dB/oct cliff — and the cliff
    //RISES with the wind (1.6 kHz at 4 m/s, ~4 kHz at 10). That is Strouhal setting a CEILING, not
    //a peak: the finest needles (~0.5 mm) are the fastest shedders. Its fitted growth came out at
    //U^2.5–2.9 with nobody telling it — the dipole law. The clean needle tone is heard in a
    //light wind and broken up by gusts (it barely grows while the rush rises past it).
    //⚠ A "boughs" layer (~8 mm, ~250 Hz, gated on at ~7 m/s) fitted the gusty recording's low
    //hump but was REMOVED: that recording sits close to one trunk, and the gate flickered on
    //with every light-wind gust, swinging 17–20 dB. The pink sough already covers that band.
    conifer: { id: 'conifer', name: 'Conifer forest', gain: 0, gust: 0.55, layers: [
      { id: 'sough', noise: 'pink', filter: 'lowpass', dMm: 0.55, q: 0.7, level: -14, uExp: 2.5, flutter: { rate: 0.8, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'needles', noise: 'pink', filter: 'bandpass', dMm: 1, q: 1.5, level: -12, uExp: 0.5, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 }, wobble: { cents: 40, rate: 0.3 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, fcExp: 0.1, q: 0.5, level: -37.5, uExp: 4.5 }
    ]},

    //FITTED 2026-10-04 to a palm recording: the same broadband family as broadleaf, a little
    //more weight at 800 Hz and less air. No clatter survived the measurement.
    palm: { id: 'palm', name: 'Palm / coast', gain: 0, gust: 0.55, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -20, uExp: 2 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -14, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -16.5, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -26.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to all four tree recordings at once: the unauthored middle.
    foliage: { id: 'foliage', name: 'Mixed canopy', gain: 0, gust: 0.55, layers: [
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -13, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -19.5, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -14, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -23.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to the first 25 s of the desert-dune recording: ⚠ nearly FLAT pink
    //from 60 Hz to 16 kHz with deep, slow swells (~8 dB, ~8 s) and almost no fast flutter. You
    //never hear a grain — it is a rush. Saltation still gates it on at ~6 m/s.
    sand: { id: 'sand', name: 'Sand / dunes', gain: 0, gust: 0.6, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, level: -11, uExp: 2, fcExp: 0.3 },
      { id: 'lift', noise: 'pink', filter: 'bandpass', fc: 450, q: 0.7, level: -15, uExp: 3, fcExp: 0.3, onset: 5.5, onsetWidth: 4.5, flutter: { rate: 2.5, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'rush', noise: 'pink', filter: 'bandpass', fc: 1800, q: 0.6, level: -15.5, uExp: 3, fcExp: 0.3, onset: 5.5, onsetWidth: 4.5, flutter: { rate: 3, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'hiss', noise: 'pink', filter: 'bandpass', fc: 5000, q: 0.6, level: -14, uExp: 3, fcExp: 0.2, onset: 6, onsetWidth: 4.5, flutter: { rate: 3.5, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 9500, q: 0.5, level: -19, uExp: 3, onset: 6, onsetWidth: 4.5 }
    ]},

    //FITTED 2026-10-04 to two winter recordings: the wind's ordinary sound with the mids and
    //highs EATEN — −12 dB by 630 Hz, −23 dB by 4 kHz. Nothing bright survives.
    snow: { id: 'snow', name: 'Snowfield', gain: 0, gust: 0.8, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -12, uExp: 2, fcExp: 0.3 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 250, q: 0.8, level: -13.5, uExp: 2.2, fcExp: 0.25, flutter: { rate: 0.6, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'hollow', noise: 'pink', filter: 'bandpass', fc: 420, q: 2.2, level: -30.5, uExp: 2.2, fcExp: 0.25, flutter: { rate: 0.5, rateExp: 0.5, depth: 0.3, sharp: 0 }, wobble: { cents: 60, rate: 0.1 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 900, q: 0.8, level: -24, uExp: 2.4, fcExp: 0.25, flutter: { rate: 0.8, rateExp: 0.5, depth: 0.15, sharp: 0 } }
    ]},

    //Bare rock is very nearly silent — what sings is EDGES, and only once the wind is up.
    rock: { id: 'rock', name: 'Rock / scree', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 180, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.2 },
      { id: 'edge', noise: 'white', filter: 'bandpass', dMm: 6, q: 8, level: -26, uExp: 3.0, onset: 9, onsetWidth: 4,
        wobble: { cents: 150, rate: 0.3 } }
    ]},

    soil: { id: 'soil', name: 'Bare soil', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 220, fcExp: 0.3, q: 0.7, level: -19, uExp: 2.0 },
      { id: 'dust', noise: 'pink',  filter: 'highpass', fc: 2500, q: 0.5, level: -26, uExp: 2.8, onset: 7, onsetWidth: 4 }
    ]},

    //A trunk sheds at ~20 Hz, below hearing. Wood's real voice is the creak (wind-creak).
    wood: { id: 'wood', name: 'Bare wood', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.0 }
    ]},

    //⚠ a-water owns waves and surf. This is only the wind's own part over open water: a broad,
    //slow-swelling rush, and spray only once the wind is really up — smooth, never a crinkle.
    water: { id: 'water', name: 'Open water', gain: 0, layers: [
      { id: 'body',  noise: 'pink', filter: 'lowpass',  fc: 420, fcExp: 0.3, q: 0.7, level: -14, uExp: 2.5,
        flutter: { rate: 0.4, rateExp: 0.5, depth: 0.35, sharp: 0 } },
      { id: 'rush',  noise: 'pink', filter: 'bandpass', fc: 900, fcExp: 0.3, q: 0.6, level: -17, uExp: 2.6,
        flutter: { rate: 0.8, rateExp: 0.5, depth: 0.4, sharp: 0 } },
      { id: 'spray', noise: 'pink', filter: 'bandpass', fc: 3200, fcExp: 0.2, q: 0.5, level: -22, uExp: 3.2, onset: 9, onsetWidth: 5,
        flutter: { rate: 1.5, rateExp: 0.5, depth: 0.5, sharp: 0.15 } }
    ]},

    //Enclosure: the walls give low resonance and, in a strong wind, edge tones.
    canyon: { id: 'canyon', name: 'Canyon / gorge', gain: 0, layers: [
      { id: 'body',    noise: 'brown', filter: 'lowpass',  fc: 160, fcExp: 0.4, q: 0.8, level: -11, uExp: 2.2 },
      { id: 'howl',    noise: 'pink',  filter: 'bandpass', fc: 320, fcExp: 0.6, q: 9, level: -15, uExp: 3.0, onset: 7, onsetWidth: 5,
        flutter: { rate: 0.6, rateExp: 0.5, depth: 0.5, sharp: 0 },
        wobble: { cents: 120, rate: 0.15 } },
      { id: 'whistle', noise: 'white', filter: 'bandpass', dMm: 3, q: 14, level: -23, uExp: 3.2, onset: 10, onsetWidth: 5,
        wobble: { cents: 200, rate: 0.3 } }
    ]},

    //FITTED 2026-10-04 (at 25 m/s) to a Beaufort-10 gale: a low roar, flat to ~600 Hz, then
    //falling ~6 dB per octave.
    //⚠ THRESHOLDS: fitted to a GALE, so without them it buffeted at every speed, only quieter.
    //In a gentle breeze there is next to no wind noise at the ear — you hear the leaves.
    //Flow separating at the pinna starts to roar around 3–4 m/s and buffets from ~6.
    ear: { id: 'ear', name: 'Ear (head-locked)', gain: 0, layers: [
      { id: 'buffet', noise: 'brown', filter: 'lowpass', fc: 140, fcExp: 0.5, q: 0.9, level: -17, uExp: 2.2, onset: 6.5, onsetWidth: 4, flutter: { rate: 2.5, rateExp: 1, depth: 0.7, sharp: 0.4 } },
      { id: 'roar', noise: 'pink', filter: 'lowpass', fc: 600, fcExp: 0.5, q: 0.7, level: -14, uExp: 2.5, onset: 4, onsetWidth: 3, flutter: { rate: 1, rateExp: 1, depth: 0.4, sharp: 0 } },
      { id: 'whisper', noise: 'pink', filter: 'bandpass', fc: 2200, fcExp: 0.4, q: 0.7, level: -24.5, uExp: 2.5 }
    ]},

    //UNKNOWN GROUND: a surface nobody gave a type (or an unpainted texel). It should be the
    //least-wrong guess, which is "the ground adds almost nothing" — in open ground what you hear
    //is the air and your own ears. So: rock's neutral body WITHOUT its edge whistle (a gale over
    //a lawn must not start singing like scree), and a faint dust only in a real wind.
    default: { id: 'default', name: 'Unknown ground', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 200, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.2 },
      { id: 'dust', noise: 'pink',  filter: 'bandpass', fc: 1800, fcExp: 0.3, q: 0.6, level: -30, uExp: 2.8, onset: 7, onsetWidth: 4,
        flutter: { rate: 1.2, rateExp: 0.5, depth: 0.4, sharp: 0 } }
    ]}
  }
};

if(Echo.core.texture.WindRecipe) Echo.core.texture.WindRecipe.install(Echo.core.texture.WIND_RECIPES);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WIND_RECIPES; }
