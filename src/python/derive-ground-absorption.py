import cmath, math, os, re, sys

#Derive the OUTDOOR rows of medium/material-absorption.js from published ground-surface
#data, so the table stops being "typical architectural-acoustics coefficients, rounded"
#(its own admission) and starts being traceable to a standard -- the same treatment
#air-absorption.js already gets from ISO 9613-1.
#
#This is a ONE-OFF derivation, run by hand, NOT runtime code. The table stays a literal
#in material-absorption.js because a-faraway-land mirrors it byte-for-byte under a
#lockstep test (tests/test-sound/sound.test.js). What this script buys is provenance: it
#records what each number was derived FROM, so a later tuning-by-ear is a visible
#departure from a sourced value rather than an edit to an anonymous one.
#
#Run:  python3 src/python/derive-ground-absorption.py
#Docs: src/js/core/medium/GROUND-ABSORPTION-SOURCES.md
#
#THE CHAIN
#---------
#  named surface  ->  effective flow resistivity sigma  ->  surface impedance  ->
#  random-incidence absorption at three band centres
#
#Step 1 is a lookup in Commission Directive (EU) 2015/996 (CNOSSOS-EU) Table 2.5.a,
#cross-checked against NORDTEST NT ACOU 104 Annex E where that document names the same
#surface. Step 2 is Delany & Bazley. Step 3 is the Paris (random-incidence) integral.
#
#WHAT sigma IS AND IS NOT
#------------------------
#sigma here is an ORDINAL, MODEL-BOUND ladder from soft to hard, not a measured physical
#property of the ground. Dragna, Attenborough & Blanc-Benon (JASA 138(4) 2399, 2015) fit
#the SAME NORDTEST lawn at 366.5 kPa s/m2 under a variable-porosity model, 565 under
#modified Miki and 746 under Delany & Bazley -- a 2x spread on one patch of grass. So a
#sigma fitted under one model must never be carried into another, and none of these
#numbers should be presented as a measurement of the soil.
#
#What survives that caveat is the ORDER and the rough SPACING of the surfaces, which is
#all a three-band broadband coefficient can express anyway. Both source documents
#independently agree on that ladder (see the cross-check column printed below), which is
#the actual reason to trust it.
#
#WHY DELANY & BAZLEY ANYWAY
#--------------------------
#It is the weakest of the available models and the same authors say so: it is physically
#inadmissible (predicts a negative real part of complex effective density at low
#frequency), and its fitting error against short-range level-difference SPECTRA is worst
#on exactly our surfaces -- pine forest floor 19.8 versus 4.9 for a slit-pore model;
#lawn 13.9 versus 10.2 for variable porosity (Attenborough, "Outdoor ground impedance
#models", EuroNoise 2015, Table 2).
#
#We use it regardless, deliberately, because that error is measured against a quantity we
#do not compute. We are not predicting an interference dip at 500 Hz over a 30 m path; we
#are collapsing a surface into three broadband numbers whose ORDERING and rough frequency
#TREND is the entire signal. D&B gets that part right, needs only the one parameter both
#source tables actually publish, and the better models need porosity or pore-shape values
#that neither document gives for named surfaces.

#--- sources ----------------------------------------------------------------------------

#Commission Directive (EU) 2015/996 (CNOSSOS-EU), Table 2.5.a "G values for different
#types of ground", Official Journal of the European Union L 168/33, 1.7.2015. Read
#verbatim from the OJ PDF. sigma in kPa s/m2; G is the directive's frequency-INDEPENDENT
#absorbent-ground fraction, used here only as an independent sanity axis (see checks).
CNOSSOS = {
    'A': ('Very soft (snow or moss-like)',                                     12.5,   1.0),
    'B': ('Soft forest floor (short, dense heather-like or thick moss)',        31.5,   1.0),
    'C': ('Uncompacted, loose ground (turf, grass, loose soil)',                80.0,   1.0),
    'D': ('Normal uncompacted ground (forest floors, pasture field)',          200.0,   1.0),
    'E': ('Compacted field and gravel (compacted lawns, park area)',           500.0,   0.7),
    'F': ('Compacted dense ground (gravel road, car park)',                   2000.0,   0.3),
    'G': ('Hard surfaces (most normal asphalt, concrete)',                   20000.0,   0.0),
    'H': ('Very hard and dense surfaces (dense asphalt, concrete, water)',  200000.0,   0.0),
}

#NORDTEST NT ACOU 104 (1999) "Ground surfaces: Determination of the acoustic impedance",
#Annex E Table E.1 -- measured effective flow resistivity classes for ~25 named natural
#surfaces, from three national labs (SP, SINTEF, DELTA). Only the rows naming a surface
#our vocabulary also names are reproduced, and ONLY as an independent cross-check on the
#CNOSSOS ladder: two documents, different methods, same order of magnitude per surface.
#Uncertainty is +/-1 class. kPa s/m2.
NORDTEST_CROSSCHECK = {
    'moss':  ('Soft forest floor with blueberry greens and moss',  40.0),
    'grass': ('Rough grassland 100 / Lawn, moderately stepped 160', 100.0),
    'soil':  ('Pasture',                                          250.0),
}

#Our surfaceType vocabulary -> CNOSSOS type. Every assignment below is justified from the
#SOURCE TEXT, not from what would look tidy:
#
#  snow  -> A   Row A is the row that names snow.
#  moss  -> B   Row B is the row that names "thick moss"; our `moss` is documented as
#               "soft, dense, deep growth ... very thick wet undergrowth". This is also
#               what breaks the snow/moss tie -- A names snow, B names thick moss, so the
#               two surfaces separate on the sources' own wording rather than by taste.
#  grass -> C   Row C names "turf, grass".
#  soil  -> D   Row D names "forest floors, pasture field"; our `soil` is "bare earth:
#               dirt, mud, ploughed ground, forest floor". Row C's "loose soil" is the
#               competing candidate, but putting bare earth one class HARDER than living
#               turf preserves the ordering the hand-tuned table already had, and matches
#               NORDTEST's pasture (250) sitting above its grassland (100).
#  rock  -> G   Natural stone is a hard surface. Row H is reserved for the dressed case.
#  stone -> H   Row H is "very hard and dense"; dressed/flat stone is the densest,
#               least porous surface in the vocabulary. This makes `stone` strictly less
#               absorbent than `rock`, which is the physically sensible direction (broken
#               rock has more exposed area) and fixes a small inversion in the current
#               table, where stone's `high` sits ABOVE rock's.
#  water -> H   Row H names water explicitly. The best-sourced row in the table.
#
#DELIBERATELY ABSENT. `sand`, `wood`, `foliage` and `default` are NOT derived:
#  - wood/foliage are not grounds at all. No ground-impedance standard describes a hedge.
#  - `default` is a fallback, not a surface.
#  - `sand` IS a ground, but neither CNOSSOS Table 2.5.a nor the NT ACOU 104 rows we have
#    read names bare sand, and its acoustics swing hard with moisture and packing (loose
#    dune versus damp tidal beach). Guessing it a class would be inventing provenance for
#    the one row where it would be least visible. Left as authored; see the open loop in
#    GROUND-ABSORPTION-SOURCES.md.
SURFACE_TO_CNOSSOS = {
    'snow':  'A',
    'moss':  'B',
    'grass': 'C',
    'soil':  'D',
    'rock':  'G',
    'stone': 'H',
    'water': 'H',
}

NOT_DERIVED = {
    'sand':    'no ground-impedance source names bare sand; moisture/packing dominate it',
    'wood':    'not a ground surface -- no ground-impedance standard describes timber',
    'foliage': 'not a ground surface -- a hedge is a volume of gaps, not an impedance plane',
    'default': 'a fallback, not a surface',
}

#Band centres for the low/mid/high triple. These did not previously exist anywhere:
#material-absorption.js carries only the labels plus toParams()'s 1.5-20 kHz lpfHint map,
#so the bands were, strictly, undefined. Defining them is a precondition for deriving
#anything at all.
#
#250 Hz and 1 kHz sit inside NT ACOU 104's stated 200-2500 Hz validity. 4 kHz does NOT --
#every `high` number this script prints is an EXTRAPOLATION beyond any source consulted,
#and is flagged as such in the references doc. 4 kHz is still the right choice over a
#Steam-Audio-style 15 kHz centre: at that height air absorption (ISO 9613-1, already
#modelled next door in air-absorption.js) dominates ground absorption within metres, so a
#more honest ground number up there would buy nothing audible.
BANDS = (('low', 250.0), ('mid', 1000.0), ('high', 4000.0))

#--- Delany & Bazley -------------------------------------------------------------------

#Coefficient form and values as published in Attenborough, "Outdoor ground impedance
#models", EuroNoise 2015, eqs (1)-(2) and Table 1, with exp(+i.omega.t) time dependence:
#
#    R = rho0.c0 {1 + a(f/sigma)^b}          (1)
#    X = -rho0.c0 {c(f/sigma)^d}             (2)
#
#sigma in Pa s m^-2. Quoted from the paper rather than the more familiar 9.08/11.9 form of
#the original 1970 paper, because the exponents there are stated to 2 significant figures
#in most secondary sources and the two forms are checked against each other in
#test_matches_classic_form() below.
DB_A, DB_B = 0.0497, -0.754
DB_C, DB_D = 0.0758, -0.732

#Propagation-constant coefficients, same source, eqs (3)-(4) and Table 1:
#    alpha = (omega/c0) p (f/sigma)^q         (3)
#    beta  = (omega/c0) {1 + r (f/sigma)^s}   (4)
#with k = beta + i.alpha. Needed only for the hard-backed-LAYER sensitivity check below,
#not for the primary derivation.
DB_P, DB_Q = 0.169, -0.595
DB_R, DB_S = 0.0858, -0.700

C0 = 343.0      #adiabatic sound speed in air, m/s (20 C) -- only sets the layer phase


def normalised_impedance(freq_hz, sigma_pa_s_m2):
    """Delany & Bazley normalised surface impedance Z/(rho0.c0) of a semi-infinite ground.

    Semi-infinite, not a hard-backed layer: the layer form (Z coth(ikL), EuroNoise eq (5))
    needs a thickness L, and neither source document publishes one per named surface. So
    the ground is treated as deep, which is the right idealisation for soil and rock and a
    known simplification for thin turf over hardpan.
    """
    ratio = freq_hz / sigma_pa_s_m2
    real = 1.0 + DB_A * ratio ** DB_B
    imag = -DB_C * ratio ** DB_D
    return complex(real, imag)


def normalised_impedance_layer(freq_hz, sigma_pa_s_m2, thickness_m):
    """Normalised surface impedance of a POROUS LAYER of depth L over a hard backing.

    EuroNoise eq (5): Z(L) = Z.coth(ikL), with k = beta + i.alpha from eqs (3)-(4).

    This is the physically right model for turf: real grass is a couple of centimetres of
    porous root mat over compacted subsoil, not a deep porous half-space. The paper's own
    fits say so -- its grass sites come out at L = 0.019 m (Delany & Bazley layer) and
    0.025 m (modified Miki layer), and a separate 'natural grass' fit at L = 0.0154 m.

    It is NOT used for the table, because CNOSSOS Table 2.5.a publishes a sigma per ground
    type and no thickness, and inventing an L per surface would be exactly the fabricated
    provenance this script exists to avoid. It is here to BOUND the error the semi-infinite
    assumption introduces -- see the sensitivity block in the report.

    Written as Z(L) = Z.coth(gamma.L) with gamma = alpha + i.beta -- the attenuation-first
    arrangement -- rather than transcribing the paper's "coth(ikL)" literally. With the
    paper's k = beta + i.alpha, ikL = -(alpha + i.beta)L, and coth is odd, so a literal
    reading yields -coth(gamma.L): a negative real part, i.e. a surface that EMITS energy
    and an absorption coefficient below -1. The semi-infinite limit test below is what pins
    the correct branch.
    """
    ratio = freq_hz / sigma_pa_s_m2
    omega_over_c = 2.0 * math.pi * freq_hz / C0
    alpha = omega_over_c * DB_P * ratio ** DB_Q
    beta = omega_over_c * (1.0 + DB_R * ratio ** DB_S)
    gamma = complex(alpha, beta)
    z = normalised_impedance(freq_hz, sigma_pa_s_m2)
    #coth(w) as (1 + e^-2w)/(1 - e^-2w) rather than cosh/sinh: Re(gamma.L) reaches ~240 for
    #a deep layer, where cosh overflows outright. Re(gamma.L) > 0 always (alpha and L both
    #positive), so e^-2w decays and this form is stable across the whole range -- including
    #the L -> large limit the test below exercises.
    gl = gamma * thickness_m
    decay = cmath.exp(-2.0 * gl)
    return z * (1.0 + decay) / (1.0 - decay)


def absorption_at_angle(z, theta_rad):
    """Absorption 1-|R|^2 for a plane wave at `theta_rad` from normal.

    Locally reacting (the surface responds only where the wave strikes it), which is the
    standard assumption for outdoor ground and what both source documents' own fitting
    procedures assume.
    """
    cos_theta = math.cos(theta_rad)
    reflection = (z * cos_theta - 1.0) / (z * cos_theta + 1.0)
    return 1.0 - abs(reflection) ** 2


def random_incidence_absorption(z, steps=2000):
    """Paris' formula: 2.integral(alpha(theta).cos(theta).sin(theta) d.theta), 0..pi/2.

    Random incidence rather than normal: what these coefficients feed is a reverb send and
    an occluded-path gain, i.e. energy arriving diffusely from many angles, not a single
    boresight reflection. Normal incidence would overstate absorption on soft ground by
    roughly a tenth.
    """
    total = 0.0
    for i in range(steps):
        theta = (i + 0.5) * (math.pi / 2.0) / steps
        total += absorption_at_angle(z, theta) * math.cos(theta) * math.sin(theta)
    return 2.0 * total * (math.pi / 2.0) / steps


def derive(sigma_kpa_s_m2):
    """The three-band absorption triple for a surface of this flow resistivity."""
    sigma = sigma_kpa_s_m2 * 1000.0            #kPa s/m2 -> Pa s/m2
    out = {}
    for name, freq in BANDS:
        out[name] = random_incidence_absorption(normalised_impedance(freq, sigma))
    return out


#--- self-checks ------------------------------------------------------------------------

def test_matches_classic_form():
    """The paper's coefficients must agree with Delany & Bazley's original 1970 form.

    Original, with sigma in cgs rayl/cm:  Z/rho0c0 = 1 + 9.08(f/sigma)^-0.75
                                                       - i.11.9(f/sigma)^-0.73
    1 cgs rayl/cm = 1000 Pa s/m2, so the SI coefficients should be 9.08/1000^0.75 = 0.0511
    and 11.9/1000^0.73 = 0.0751. Agreement to ~3% confirms the transcription from Table 1
    and the unit convention; the residual is the paper's slightly refitted exponents.
    """
    a_expected = 9.08 / 1000.0 ** 0.75
    c_expected = 11.9 / 1000.0 ** 0.73
    assert abs(DB_A - a_expected) / a_expected < 0.04, (DB_A, a_expected)
    assert abs(DB_C - c_expected) / c_expected < 0.04, (DB_C, c_expected)


def test_monotonic_in_sigma():
    """Softer ground must absorb at least as much as harder ground, in every band.

    Asserted at the table's own 2-decimal precision, and as non-INCREASING rather than
    strictly decreasing, because of the impedance-matching peak pinned in the next test:
    at 4 kHz the two softest CNOSSOS classes straddle the optimum and land 0.0014 apart,
    which is a tie once rounded. Demanding strict monotonicity here would be demanding the
    model be something it isn't.
    """
    ladder = [CNOSSOS[t][1] for t in 'ABCDEFGH']
    for band, _ in BANDS:
        values = [round(derive(s)[band], 2) for s in ladder]
        for softer, harder in zip(values, values[1:]):
            assert softer >= harder, f'{band}: {softer} < {harder}'


def test_absorption_peaks_at_matched_impedance():
    """Random-incidence absorption has a MAXIMUM at finite sigma, and it is ~0.93.

    Pinned because it is the counter-intuitive part of the model and the reason the
    monotonicity test above is loosened. Absorption is greatest when the ground's impedance
    roughly matches air (|z| near 1) and falls away on BOTH sides, so ground softer than
    the optimum absorbs slightly less, not more.

    The ceiling exists because this is a random-incidence average: at grazing angles
    |R| -> 1 for any finite impedance, so those angles reflect no matter how soft the
    ground is. Normal incidence has no such ceiling (alpha -> 0.99 for CNOSSOS type A),
    which would flatter soft ground by ~0.07 and is a further reason to average over angle.
    """
    peak = max(random_incidence_absorption(normalised_impedance(1000.0, s * 1000.0))
               for s in (1, 2, 4, 8, 12.5, 20, 31.5, 50, 80))
    assert 0.90 < peak < 0.95, peak
    softest = random_incidence_absorption(normalised_impedance(1000.0, 1.0 * 1000.0))
    assert softest < peak, 'expected the softest ground to sit PAST the absorption peak'


def test_monotonic_in_frequency():
    """Every ground must absorb high frequencies more than low ones."""
    for type_key, (_, sigma, _) in CNOSSOS.items():
        a = derive(sigma)
        assert a['low'] < a['mid'] < a['high'], (type_key, a)


def test_agrees_with_cnossos_g():
    """Cross-check against the directive's INDEPENDENT axis.

    G is derived from a different consideration than sigma (it is the fraction of the path
    treated as absorbent) and the directive states it is frequency-independent, so it
    cannot produce our bands -- but it can falsify a mis-mapped row. G=1 ground must come
    out clearly absorbent; G=0 ground must come out clearly reflective.
    """
    for type_key, (_, sigma, g) in CNOSSOS.items():
        mid = derive(sigma)['mid']
        if g == 1.0:
            assert mid > 0.35, f'type {type_key} has G=1 but mid absorption {mid:.3f}'
        elif g == 0.0:
            assert mid < 0.10, f'type {type_key} has G=0 but mid absorption {mid:.3f}'


def test_semi_infinite_is_passive():
    """The half-space model -- the one the table actually uses -- must never emit energy."""
    for _, (_, sigma, _) in CNOSSOS.items():
        for _, freq in BANDS:
            a = random_incidence_absorption(normalised_impedance(freq, sigma * 1000.0))
            assert 0.0 <= a <= 1.0, (sigma, freq, a)


def test_layer_recovers_semi_infinite():
    """A DEEP layer must equal the half-space: as L grows the hard backing stops mattering.

    This is the limit that localises sign errors instantly, and it earned its keep --
    transcribing the paper's "coth(ikL)" literally with its k = beta + i.alpha yields
    -coth(gamma.L), a negative-resistance surface returning absorption of -11.
    """
    sigma = CNOSSOS['C'][1] * 1000.0
    for _, freq in BANDS:
        deep = random_incidence_absorption(normalised_impedance(freq, sigma))
        thick = random_incidence_absorption(normalised_impedance_layer(freq, sigma, 10.0))
        assert abs(deep - thick) < 1e-6, (freq, deep, thick)


def test_layer_reproduces_documented_inadmissibility():
    """A VERY thin layer at low frequency must go non-physical -- as published.

    Not a defect in this implementation but the headline result of the source paper, which
    lists among Delany & Bazley's "known disadvantages" that "(a) it predicts non-physical,
    i.e. negative, values for the real part of the surface impedance of a layer when
    extrapolated to low frequencies". Reproducing it is evidence the transcription is
    faithful, and it is the concrete reason the layer form is a sensitivity aid here and
    never a source for a shipped number.

    A 5 mm mat at 250 Hz is enough to trigger it. The 2 cm thicknesses actually fitted to
    grass in the same paper stay passive, which is why the sensitivity block can use them.
    """
    z = normalised_impedance_layer(250.0, CNOSSOS['C'][1] * 1000.0, 0.005)
    assert z.real < 0.0, f'expected the published non-physical regime, got Re(Z) = {z.real}'
    for thickness in (0.02, 0.05):
        for _, freq in BANDS:
            a = random_incidence_absorption(
                normalised_impedance_layer(freq, CNOSSOS['C'][1] * 1000.0, thickness))
            assert 0.0 <= a <= 1.0, (thickness, freq, a)


def test_thin_layer_absorbs_less_bass():
    """A thin porous layer over hardpan must absorb LESS bass than deep porous ground.

    This is the physical reason the `low` column is an upper bound. At 250 Hz the wavelength
    is ~1.4 m, so a 2 cm root mat is acoustically almost absent: the wave passes through it
    and reflects off the compacted subsoil beneath. Only asserted for the low band -- a
    layer also has quarter-wave RESONANCES, so at higher frequencies it can absorb more than
    the half-space rather than converging to it (an earlier version of this test assumed
    convergence and was simply wrong).
    """
    sigma = CNOSSOS['C'][1] * 1000.0
    deep = random_incidence_absorption(normalised_impedance(250.0, sigma))
    layer = random_incidence_absorption(normalised_impedance_layer(250.0, sigma, 0.02))
    assert layer < deep, (layer, deep)


def test_nordtest_crosscheck_same_order():
    """NORDTEST and CNOSSOS must land within a factor of ~3 for the surfaces both name.

    Two documents, different labs, different decades, same ladder -- this is the actual
    reason to trust the ordering, given that sigma itself is model-bound.
    """
    for surface, (_, nordtest_sigma) in NORDTEST_CROSSCHECK.items():
        cnossos_sigma = CNOSSOS[SURFACE_TO_CNOSSOS[surface]][1]
        ratio = max(nordtest_sigma, cnossos_sigma) / min(nordtest_sigma, cnossos_sigma)
        assert ratio < 3.0, f'{surface}: NORDTEST {nordtest_sigma} vs CNOSSOS {cnossos_sigma}'


def run_self_checks():
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
            print(f'  ok  {name}')


#--- the current table, for comparison --------------------------------------------------

HERE = os.path.dirname(os.path.abspath(__file__))
TABLE_JS = os.path.join(HERE, '..', 'js', 'core', 'medium', 'material-absorption.js')


def current_table():
    """Scrape the live absorption triples out of material-absorption.js.

    Scraped rather than duplicated here: a hardcoded copy would be a THIRD copy of the
    table (a-faraway-land already holds the second, under lockstep test) and would rot the
    first time somebody tuned a band -- which is precisely the failure this script exists
    to make visible.
    """
    with open(TABLE_JS, 'r', encoding='utf-8') as handle:
        source = handle.read()
    rows = {}
    pattern = re.compile(
        r"^\s*(\w+)\s*:\s*\{\s*low\s*:\s*([\d.]+)\s*,\s*mid\s*:\s*([\d.]+)\s*,"
        r"\s*high\s*:\s*([\d.]+)", re.MULTILINE)
    for match in pattern.finditer(source):
        rows[match.group(1)] = {
            'low': float(match.group(2)),
            'mid': float(match.group(3)),
            'high': float(match.group(4)),
        }
    return rows


#--- report -----------------------------------------------------------------------------

def main():
    print('self-checks')
    run_self_checks()

    print('\nCNOSSOS-EU Table 2.5.a -> random-incidence absorption')
    print(f'  bands: ' + ', '.join(f'{n} {f:.0f} Hz' for n, f in BANDS)
          + '   (high is extrapolated past NT ACOU 104\'s 2500 Hz limit)')
    print(f"\n  {'ty':<3} {'kPa s/m2':>9} {'G':>4}   {'low':>5} {'mid':>5} {'high':>5}   description")
    for key in 'ABCDEFGH':
        description, sigma, g = CNOSSOS[key]
        a = derive(sigma)
        print(f"  {key:<3} {sigma:>9.1f} {g:>4.1f}   {a['low']:>5.2f} {a['mid']:>5.2f} "
              f"{a['high']:>5.2f}   {description}")

    live = current_table()
    print('\nproposed table rows (derived) vs the current hand-authored ones')
    print(f"\n  {'surfaceType':<10} {'src':<4} {'derived':>18}   {'current':>18}   delta")
    for surface, type_key in SURFACE_TO_CNOSSOS.items():
        a = derive(CNOSSOS[type_key][1])
        d = {band: round(a[band], 2) for band, _ in BANDS}
        c = live.get(surface)
        derived_str = f"{d['low']:.2f} {d['mid']:.2f} {d['high']:.2f}"
        if c:
            current_str = f"{c['low']:.2f} {c['mid']:.2f} {c['high']:.2f}"
            delta = f"{d['low'] - c['low']:+.2f} {d['mid'] - c['mid']:+.2f} {d['high'] - c['high']:+.2f}"
        else:
            current_str, delta = '(absent)', ''
        print(f"  {surface:<10} {type_key:<4} {derived_str:>18}   {current_str:>18}   {delta}")

    print('\n  not derived (left exactly as authored):')
    for surface, why in NOT_DERIVED.items():
        c = live.get(surface)
        current_str = f"{c['low']:.2f} {c['mid']:.2f} {c['high']:.2f}" if c else '(absent)'
        print(f"  {surface:<10} {'--':<4} {'':>18}   {current_str:>18}   {why}")

    #How much of the soft-row movement is the semi-infinite assumption? The paper's own
    #grass fits use L = 0.0154-0.025 m, so bracket it and show what the table WOULD say if
    #CNOSSOS published a thickness. Reported, not adopted -- it has no source per type.
    print('\nsensitivity: semi-infinite (adopted) vs hard-backed layer, for the soft rows')
    print("  the paper's own grass fits use L = 0.0154-0.025 m; CNOSSOS publishes no L")
    print(f"\n  {'surfaceType':<10} {'model':<22}   {'low':>5} {'mid':>5} {'high':>5}")
    for surface in ('snow', 'moss', 'grass', 'soil'):
        sigma = CNOSSOS[SURFACE_TO_CNOSSOS[surface]][1] * 1000.0
        deep = {b: random_incidence_absorption(normalised_impedance(f, sigma))
                for b, f in BANDS}
        print(f"  {surface:<10} {'semi-infinite':<22}   "
              f"{deep['low']:>5.2f} {deep['mid']:>5.2f} {deep['high']:>5.2f}")
        for thickness in (0.02, 0.05):
            layer = {b: random_incidence_absorption(
                normalised_impedance_layer(f, sigma, thickness)) for b, f in BANDS}
            print(f"  {'':<10} {'layer L = ' + format(thickness, '.2f') + ' m':<22}   "
                  f"{layer['low']:>5.2f} {layer['mid']:>5.2f} {layer['high']:>5.2f}")

    print('\nJS rows, ready to paste (absorption only -- scattering and transmission are')
    print('NOT touched: scattering is derived per-material from relief by TextureBuilder,')
    print('and no ground-impedance source speaks to transmission through the earth):')
    print()
    for surface, type_key in SURFACE_TO_CNOSSOS.items():
        a = derive(CNOSSOS[type_key][1])
        print(f"    {surface + ':':<9} {{low: {a['low']:.2f}, mid: {a['mid']:.2f}, "
              f"high: {a['high']:.2f}, ...}},  //CNOSSOS 2.5.a type {type_key}, "
              f"sigma {CNOSSOS[type_key][1]:g} kPa s/m2")

    return 0


if __name__ == '__main__':
    sys.exit(main())
