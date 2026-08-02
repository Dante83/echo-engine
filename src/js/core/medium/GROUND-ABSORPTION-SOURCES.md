# Where the ground-absorption numbers come from

Provenance for the **outdoor ground** rows of `material-absorption.js` — one of several
regimes in that table, each governed by a different standard family. For which standard
applies to walls, metal, carpet, foliage or lava, and for the caveat that this file's
dismissal of architectural coefficients applies *only* to terrain, see
[ACOUSTIC-SURFACE-REGIMES.md](ACOUSTIC-SURFACE-REGIMES.md).

Regenerate every number here with:

```bash
python3 src/python/derive-ground-absorption.py
```

That script is the derivation; this file is the argument and the citations. The table in
`material-absorption.js` stays a hand-editable literal, because a-faraway-land mirrors it
byte-for-byte under a lockstep test (`tests/test-sound/sound.test.js`) — so nothing here
runs at runtime.

## Why this file exists

The table began life described, in its own comment, as *"typical architectural-acoustics
coefficients, rounded."* Those are reverberation-room coefficients, and for a wall or a
carpet they are exactly right — that is the quantity ISO 354 measures and the one CNOSSOS
itself reaches for when reflecting off a façade. But nearly every surface a-faraway-land
paints is outdoor **ground**, whose acoustics are governed by porous-medium impedance rather
than by the absorption of a panel, and for those rows it was the wrong quantity.
`air-absorption.js` next door is grounded in ISO 9613-1; this is the same treatment for the
ground rows of the material table.

## Sources

| # | Source | Access |
|---|---|---|
| 1 | **Commission Directive (EU) 2015/996** (CNOSSOS-EU), Table 2.5.a *"G values for different types of ground"*, *Official Journal of the European Union* **L 168/33**, 1.7.2015 | Free — OJ PDF |
| 2 | **NORDTEST NT ACOU 104** (1999), *Ground surfaces: Determination of the acoustic impedance*, Annex E Table E.1 | Free — <http://www.nordtest.info/wp/1999/11/01/617/> |
| 3 | **K. Attenborough**, *Outdoor ground impedance models*, EuroNoise 2015, Maastricht, pp. 1785–1790 | Free — conforg.fr proceedings |
| 4 | **D. Dragna, K. Attenborough & P. Blanc-Benon**, *On the inadvisability of using single parameter impedance models for representing the acoustical properties of ground surfaces*, *JASA* **138**(4) 2399–2413 (2015) | Paywalled (AIP). Source 3 covers the same argument |
| 5 | **M. E. Delany & E. N. Bazley**, *Acoustical properties of fibrous absorbent materials*, *Applied Acoustics* **3** 105–116 (1970) | The impedance model, via source 3's Table 1 |

Related but **not** used, recorded so nobody re-checks them: `pyroomacoustics`' material
database is indoor construction only and states no provenance; Steam Audio's presets cover
only `gravel` and `rock` for natural ground, and set scattering to a constant 0.05 for
every material. **ANSI/ASA S1.18-2010** is the American sibling of source 2 and would be a
reasonable cross-check if anyone has access. There is **no** "CRC Handbook of Acoustics":
Crocker's *Handbook of Acoustics* is Wiley, Rossing's is Springer. The outdoor reference is
Attenborough, Li & Horoshenkov, *Predicting Outdoor Sound* (Taylor & Francis, 2007).

## The chain

    named surface → flow resistivity σ → surface impedance → random-incidence absorption

**σ per surface** is a lookup in source 1's Table 2.5.a, cross-checked against source 2
where it names the same surface. **Impedance** is Delany & Bazley, in the coefficient form
of source 3 eqs (1)–(2) and Table 1. **Absorption** is the Paris random-incidence integral
over angle, `2∫α(θ)cosθ sinθ dθ`.

### Table 2.5.a, verbatim

| Description | Type | kPa·s/m² | G |
|---|---|---|---|
| Very soft (snow or moss-like) | A | 12,5 | 1 |
| Soft forest floor (short, dense heather-like or thick moss) | B | 31,5 | 1 |
| Uncompacted, loose ground (turf, grass, loose soil) | C | 80 | 1 |
| Normal uncompacted ground (forest floors, pasture field) | D | 200 | 1 |
| Compacted field and gravel (compacted lawns, park area) | E | 500 | 0,7 |
| Compacted dense ground (gravel road, car park) | F | 2 000 | 0,3 |
| Hard surfaces (most normal asphalt, concrete) | G | 20 000 | 0 |
| Very hard and dense surfaces (dense asphalt, concrete, water) | H | 200 000 | 0 |

### Band centres

`low` = 250 Hz, `mid` = 1 kHz, `high` = 4 kHz. These did not previously exist anywhere —
the table carried only the three labels — so defining them was a precondition for deriving
anything. 250 Hz and 1 kHz sit inside source 2's stated **200–2500 Hz** validity. **4 kHz
does not**, so every `high` value is an extrapolation beyond all sources consulted. 4 kHz
still beats a 15 kHz centre: up there ISO 9613-1 air absorption dominates ground absorption
within metres, so a better-sourced number would buy nothing audible.

## What σ is, and is not

**σ is an ordinal soft→hard ladder, not a measured property of the soil.** Sources 3 and 4
fit the *same* NORDTEST lawn (site #30) at σ = 366.5 kPa·s/m² under a variable-porosity
model, 565 under modified Miki, and 746 under Delany & Bazley — a 2× spread on one patch of
grass. A σ fitted under one model must never be carried into another, and none of these
numbers is a measurement of the ground.

What survives that caveat is the *ordering*, and it survives because two independent
documents agree on it:

| surface | CNOSSOS (source 1) | NORDTEST (source 2) |
|---|---|---|
| forest floor with moss | 31,5 (B) | 40 |
| grass / lawn | 80 (C) | 100 rough grassland, 160 lawn |
| pasture / bare earth | 200 (D) | 250 |
| gravel road | 2 000 (F) | 2 000 |

Different labs, different decades, same ladder. That agreement — not the absolute values —
is the reason to trust the result.

## Why Delany & Bazley, given that its own authors argue against it

Source 3 is a paper arguing that single-parameter models like D&B should not be used. It is
physically inadmissible (it predicts a negative real part of complex effective density at
low frequency), and its fitting error against short-range level-difference **spectra** is
worst on exactly our surfaces — source 3, Table 2:

| ground | best model | E | Delany & Bazley | E |
|---|---|---|---|---|
| Pine forest floor | slit pore | **4.9** | D&B | 19.8 |
| Lawn | variable porosity | **10.2** | D&B | 13.9 |
| Long grass | variable porosity | **9.7** | D&B layer | 16.9 |

(Source 2 calls a site unclassifiable above E = 15, so forest floor and grass are only
marginally classifiable under D&B.)

We use it anyway, deliberately, because **that error is measured against a quantity we do
not compute.** We are not predicting an interference dip at 500 Hz over a 30 m path; we are
collapsing a surface into three broadband numbers whose ordering and rough frequency trend
is the entire signal, and D&B gets that part right. The better models need porosity or
pore-shape parameters that neither source document publishes per named surface, so choosing
them would mean inventing inputs — a worse failure than using a known-crude model
knowingly.

## Row-by-row mapping

Every assignment is justified from the source *text*, not from what looked tidy.

| surfaceType | type | σ (kPa·s/m²) | why this row |
|---|---|---|---|
| `snow` | A | 12,5 | Row A is the row that names snow. |
| `moss` | B | 31,5 | Row B names *"thick moss"*; our `moss` is documented as *"soft, dense, deep growth … very thick wet undergrowth"*. This is also what separates snow from moss — the sources' own wording, not taste. |
| `grass` | C | 80 | Row C names *"turf, grass"*. |
| `soil` | D | 200 | Row D names *"forest floors, pasture field"*; our `soil` is *"bare earth: dirt, mud, ploughed ground, forest floor"*. Row C's *"loose soil"* competes, but placing bare earth one class harder than living turf preserves the ordering the hand-authored table already had and matches NORDTEST's pasture (250) sitting above its grassland (100). |
| `rock` | G | 20 000 | Natural stone is a hard surface; row H is reserved for the dressed case. |
| `stone` | H | 200 000 | Row H is *"very hard and dense"*, and dressed flat stone is the least porous surface in the vocabulary. This also makes `stone` strictly **less** absorbent than `rock`, the physically sensible direction — broken rock has more exposed area — and fixes a small inversion in the hand-authored table, where stone's `high` sat *above* rock's. |
| `water` | H | 200 000 | Row H names water explicitly. The best-sourced row in the table. |

### Deliberately not derived

- **`wood`, `foliage`** — not grounds. No ground-impedance standard describes timber, and a
  hedge is a volume of gaps rather than an impedance plane. Left exactly as authored.
- **`default`** — a fallback, not a surface.
- **`sand`** — genuinely a ground, but neither source names bare sand, and its acoustics
  swing hard with moisture and packing (loose dune vs damp tidal beach). Guessing it a class
  would be inventing provenance in the one row where that would be hardest to notice. **Open
  loop:** source 2's Annex E has ~25 rows and only a few were transcribed; re-read it for a
  sand entry.
- **`gravel`** — *absent from our vocabulary altogether*, yet it is the one surface where
  both sources agree exactly (2 000 kPa·s/m², CNOSSOS row F). The table is additive, so this
  is a cheap, unusually well-sourced row to add.

## Derived values

Random-incidence absorption, semi-infinite ground:

| surfaceType | type | low | mid | high | current (hand-authored) |
|---|---|---|---|---|---|
| `snow` | A | 0.82 | 0.92 | 0.92 | 0.45 / 0.75 / 0.90 |
| `moss` | B | 0.66 | 0.87 | 0.92 | 0.35 / 0.70 / 0.90 |
| `grass` | C | 0.46 | 0.75 | 0.90 | 0.20 / 0.55 / 0.75 |
| `soil` | D | 0.29 | 0.56 | 0.82 | 0.15 / 0.45 / 0.65 |
| `rock` | G | 0.01 | 0.04 | 0.09 | 0.02 / 0.03 / 0.04 |
| `stone` | H | 0.00 | 0.01 | 0.02 | 0.02 / 0.03 / 0.05 |
| `water` | H | 0.00 | 0.01 | 0.02 | 0.01 / 0.02 / 0.02 |

**The hard surfaces validate the hand-authored table**: `rock`, `stone` and `water` land
within ±0.05 of values chosen by ear years earlier, from a completely independent direction.
The soft surfaces move a lot, and upward — most at `low`.

Only absorption is derived. `scattering` is left alone (TextureBuilder derives it
per-material from real-world relief, which is strictly better than a per-type constant — and
note Steam Audio never differentiates it at all), and so is `transmission` (no
ground-impedance source speaks to sound passing *through* the earth).

## The open uncertainty: thin layers

The derivation models each ground as a **semi-infinite** porous half-space. Real turf is not:
it is a ~2 cm root mat over compacted subsoil. Source 3's own grass fits use layer depths of
**0.0154–0.025 m**. Modelling grass as a hard-backed layer instead (source 3 eq (5)) changes
the answer dramatically at low frequency:

| grass model | low | mid | high |
|---|---|---|---|
| semi-infinite (adopted) | 0.46 | 0.75 | 0.90 |
| layer, L = 0.02 m | **0.06** | 0.62 | 0.92 |
| layer, L = 0.05 m | 0.47 | 0.76 | 0.90 |

An **8× swing in the low band** — the difference between "grass eats bass" and "grass
reflects bass".

This is not academic, and the low band is not the idle one. `toParams()` reads only `mid`
and `high`, but the bake reads all three: a-faraway-land's `SoundProbeBake.js:350,358`
energy-weighted-averages surface absorption per band and turns it into per-band reverb time
by Sabine, `rt60 ≈ 0.054·r/α`, which `ReverbBus.setRoom` then consumes as `bands.low`.
Because that relation is **inverse**, low-band absorption sets the length of the bass reverb
tail rather nonlinearly:

| grass `low` | relative low-band RT60 |
|---|---|
| 0.20 (current) | 1.0× |
| 0.46 (semi-infinite, adopted) | 0.43× — bass tail less than half as long |
| 0.06 (layer, L = 0.02 m) | 3.3× — bass tail three times longer |

So this one number is the most audible consequence of the whole re-grounding, and it is also
the least certain. Hence the recommendation below.

Semi-infinite is nevertheless the recommendation, for three reasons: it is the geometry
CNOSSOS's σ values are published against; the layer form needs an L that source 1 does not
give per ground type, so using it would mean inventing the very parameter we refuse to
invent; and by L = 0.05 m the layer result has converged back to the half-space anyway.
**Treat the `low` column for `snow`, `moss` and `grass` as an upper bound** — and if the bass
tail on grass ends up sounding too short in practice, that is the number to suspect first,
with this section as the reason it is legitimately in play.

Two further limits worth knowing:

- **Random-incidence absorption has a ceiling of ≈0.93** and *peaks* at a finite σ (matched
  impedance, |z| near 1), falling off on both sides. So ground softer than the optimum
  absorbs slightly *less*, not more — which is why `snow` and `moss` tie at 0.92 in `high`.
  The ceiling exists because grazing angles reflect for any finite impedance. Normal
  incidence has no such ceiling (0.99 for type A) and would flatter soft ground by ~0.07.
- **D&B goes non-physical for very thin layers at low frequency** — a 5 mm mat at 250 Hz
  yields a negative real part of surface impedance. This is source 3's own stated
  disadvantage (a), reproduced by the script as a self-check, and the reason the layer form
  is a sensitivity aid here and never a source for a shipped number.

## Composition, and why area fractions are the right shape

Source 1 defines its path-averaged ground factor as *"the fraction of absorbent ground
present over the entire path covered"* — i.e. an EU directive averages a ground absorption
coefficient by **coverage fraction**. That is precisely what `M.blend(materials, weights)`
already does, and it is the standards-side argument for TextureBuilder reporting a material
as *"62% grass, 28% soil, 10% stone"* rather than as a single tag or a spatial map. Note
`blend()` currently averages absorption only; extending it to scattering and transmission is
a separate change.
