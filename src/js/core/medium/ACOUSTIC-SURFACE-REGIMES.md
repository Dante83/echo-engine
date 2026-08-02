# Which standard governs which surface

`material-absorption.js` holds one flat table, but the surfaces in it are not all the same
*kind* of thing, and they are not all measured by the same science. A ground is a porous
half-space characterised by flow resistivity. A wall is a flat absorber characterised by a
diffuse-field coefficient. A hedge is not a surface at all. Lava has never been measured by
anyone.

This file maps the table's rows onto **regimes**, and names the standard family that governs
each. It exists because the question *"does the ground-impedance approach extend to metal
hulls, walls, carpet, lava?"* has a clean answer — **the method extends, the source does
not** — and getting that wrong in either direction produces numbers that look sourced and
aren't.

Detail for regime 1 lives in [GROUND-ABSORPTION-SOURCES.md](GROUND-ABSORPTION-SOURCES.md).

## A correction to the ground doc's framing

That doc says the table's original *"typical architectural-acoustics coefficients"* are
indoor Sabine numbers describing a room, and therefore the wrong physics. **That is true for
terrain and false for built surfaces.** For a wall, a carpet or a steel bulkhead, the
reverberation-room coefficient *is* the standard-sanctioned quantity — CNOSSOS itself points
at it for building façades (see regime 2). So the pre-existing numbers for built surfaces are
the right *kind* of number. What they lack is a citation, not a physics.

## Regime 1 — outdoor ground

A porous half-space, horizontal, characterised by effective flow resistivity σ.

- **Standards:** CNOSSOS-EU Table 2.5.a (Commission Directive (EU) 2015/996); NORDTEST
  NT ACOU 104 Annex E.
- **Chain:** named surface → σ → surface impedance (Delany & Bazley) → random-incidence α.
- **Rows:** `snow`, `moss`, `grass`, `soil`, `rock`, `stone`, `water`-as-ground-plane.
  Missing but well-sourced: `gravel`.
- **Status:** derived and documented. See the ground doc.

## Regime 2 — built flat surfaces

Walls, floors, ceilings, barriers, tunnel cladding, metal hulls, carpet, tile, glass,
plaster. Characterised by a **diffuse-field absorption coefficient** measured in a
reverberation room — not by flow resistivity, which is a porous-medium parameter and would be
meaningless for a steel plate.

- **Standards:**
  - **ISO 354** — the measurement method. Specifies measuring the absorption coefficient of
    materials *"used as wall or ceiling treatments"*, or the equivalent absorption area of
    objects, in a reverberation room; explicitly not for weakly damped resonators.
  - **ISO 11654** — the rating: the weighted coefficient αw, built from measurements per
    ISO 354, over octaves **250 Hz to 4 kHz**.
  - **EN 1793-1** — the outdoor case: the laboratory method for the sound absorption of flat
    noise barriers and flat cladding for retaining walls or tunnels, measured in the
    EN ISO 354 reverberation room under diffuse-field conditions.
- **Why EN 1793-1 matters to us:** CNOSSOS does not invent its own vertical-surface
  absorption. At eq (2.5.35) it reduces a reflected image source by
  `LWS′ = LWS + 10·lg(1 − αr)`, with *"αr the absorption coefficient of the surface of the
  obstacle as defined by the EN 1793-1:2013"*, for `0 ≤ αr < 1`. So the same directive that
  gives us the ground ladder hands vertical surfaces off to a reverberation-room coefficient
  — and its `10·lg(1 − αr)` energy reduction is structurally the same operation echo-engine
  performs with `absorption`.
- **A convenient coincidence:** ISO 11654's octave range, 250 Hz – 4 kHz, is *exactly* the
  band centres chosen for `low`/`mid`/`high` in the ground derivation. Those were picked to
  sit inside NT ACOU 104's 200–2500 Hz validity; that they also land on the standard rating
  range for built absorbers means one set of three numbers can serve both regimes.
- **Rows today:** `wood` — and `default`, which is a fallback rather than a surface.
- **Rows a ship/interior vocabulary would add:** `metal` (hull, plate), `wall`
  (plaster/drywall), `carpet`, `glass`, `tile`, `fabric`.
- **Status: NOT researched. This is the real open research path.** ISO 354, ISO 11654 and
  EN 1793-1 are *methods*, not data — they tell you how to measure α, not what α is for
  carpet. The measured values live in manufacturer datasheets and textbook appendices, and
  whether a free, citable, *measured* table exists with stated provenance is exactly the
  question that took a full pass to answer for ground. Expect the same effort. This is also
  where a general acoustics handbook would genuinely earn its place — unlike for outdoor
  ground, where the standards carry the data themselves.

## Regime 3 — vegetation volumes

`foliage`, hedge, canopy, undergrowth. **Not a surface.** Sound does not reflect off a hedge
so much as pass through it, losing energy per metre travelled.

- **Standard:** ISO 9613-2, Annex A / Table A.1 — attenuation of sound propagating *through*
  foliage, expressed in **dB per metre of foliage path**, per octave band, in path-length
  bands.
- **Structural consequence:** a dB/m loss through a volume maps onto echo-engine's
  `transmission` (energy through ~1 m, which the bake raises to thickness), **not** onto
  `absorption`. The existing `foliage` row already encodes that intuition by ear —
  transmission 0.85/0.60/0.35, bass passing most — which is the right shape.
- **Status: open loop.** Table A.1's actual values could not be obtained free; the ISO page
  and the sample PDF do not include it, and the consultancy pages that cite it reproduce the
  formula but not the table. **Not asserted from memory.** Getting those numbers would let
  `foliage`'s transmission be derived rather than guessed. Note also that ISO 9613-2 treats
  vegetation as a *path* effect, so a fully correct treatment is arguably a bake-side path
  attenuation rather than a material row at all.

## Regime 4 — no source exists

`lava`, and any fictional, alien or fantastical material.

Nobody has put lava in a reverberation room. There is no citation to find and no derivation
to run, so these must be authored by ear — which is fine. The point of naming the regime is
that it becomes a small, **explicit** set of rows marked "authored", rather than being
invisibly mixed in with derived ones.

One caveat worth recording, because it is easy to model in the wrong place: most of what
makes lava *sound* like lava is not its surface α. It is a hot-gas layer above it — and hot
air changes sound speed and absorption, which is an **air** effect already modelled next door
in `air-absorption.js` (ISO 9613-1, temperature-dependent), not a surface property. Reaching
for a surface coefficient to get that would be encoding the effect in the wrong term.

## Regime 5 — the medium itself

`water` appears in two places and means two different things. As a horizontal *reflecting
plane* it is regime 1, CNOSSOS row H, and the best-sourced row in the whole table. As a
*medium you are inside*, it is not a surface coefficient at all and is already handled
separately by `underwater.js`.

## Does the ground strategy extend?

**The method extends.** Named surface → published standard → derived coefficient, with a
checked-in derivation script, per-row citations, and self-checks that reproduce the source's
own published behaviour. That shape works for any regime and is worth repeating.

**The source does not.** Each regime needs its own standard family, and the failure mode is
specific and tempting: extending CNOSSOS's σ ladder to a metal hull or a carpet would be
nonsense, because σ is a *porous-medium* parameter — there is no flow resistivity of steel.
Equally, deriving grass from a reverberation-room coefficient would ignore the ground
impedance physics that the whole outdoor literature is about.

**Practical consequence.** If the vocabulary is going to span regimes, the table should record
the regime per row, so that the next person to add a surface knows which standard to reach
for and which one would be a category error. A `default` row that silently averages a
grassland and a bulkhead is the thing to avoid.

## Summary

| Regime | Characterised by | Standards | Status |
|---|---|---|---|
| 1 Outdoor ground | flow resistivity σ | CNOSSOS 2.5.a, NT ACOU 104 | **derived** |
| 2 Built flat surfaces | diffuse-field α | ISO 354, ISO 11654, EN 1793-1 | methods known, **data not researched** |
| 3 Vegetation volumes | dB/m through foliage | ISO 9613-2 Table A.1 | **open loop** — table not obtained |
| 4 Fictional | nothing | none exist | author by ear, label as authored |
| 5 Medium | not a surface | — | `underwater.js` |
