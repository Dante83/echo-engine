//core/texture/WindVoice — wind, as a set of statistics rather than a recording.
//
//TextureStats can run a texture forever from a descriptor of its cochlear-envelope
//statistics. That descriptor normally comes from ANALYSING a recording. This module builds
//one from AEROACOUSTICS instead, so a world can have wind that responds continuously to a
//wind field without shipping a single audio file — and, crucially, without the descriptor
//being frozen at whatever speed the recording happened to be made at.
//
//WHY THIS WORKS AT ALL, which is the one non-obvious thing here: `Generator.fillBlock` reads
//`desc.mean/std/skew/mod/corr` FRESH on every block, and every filter in the bank keeps its
//state across blocks. So mutating the descriptor between blocks retunes the texture live,
//with no seam and no re-allocation. `retune()` below exists to do exactly that, in place.
//
//THE PHYSICS, in four parts:
//
//① THE AEOLIAN TONE. A cylinder in a flow sheds vortices alternately off each side at the
//   Strouhal frequency f = St·U/d, with St ≈ 0.2 across the whole Reynolds range that a
//   twig, a needle or a blade of grass lives in. That is a TONE, and its pitch is
//   proportional to wind speed — which is why wind rises in pitch as it gets up, and why a
//   fixed recording pitched up and down never quite convinces. A canopy has a DISTRIBUTION
//   of diameters, so the tone is smeared over `spreadOct` octaves into a coloured hiss.
//
//② THE BROADBAND FLOOR. Flow over a rough surface, and over everything too thick or too
//   thin to shed audibly, gives a tilted broadband spectrum. `tilt` is its slope in
//   dB/octave. It rolls off below the shedding band because there is no mechanism down
//   there: a 1 mm needle cannot make a 50 Hz sound.
//
//③ CONTACT, NOT FLOW. Broad leaves do not whistle — they flutter and SLAP EACH OTHER. That
//   is an impulsive process, and it does not live in the spectrum at all; it lives in the
//   envelope's SKEW (long quiet stretches with events on top) and in the MODULATION RATE
//   (tens of Hz, not tenths). `contact` is how much of the energy is that rather than flow,
//   and it is the pine/oak distinction as much as `dMm` is.
//
//   ⚠ `contact` IS A SEPARATE AXIS FROM `rustle`, and conflating them was a real bug — a
//   surface can be all broadband and still have nothing that hits anything (rock, soil, a
//   trunk, the wind over your own head). See the note in `retune`.
//
//④ SPEED. Aeolian radiation is a DIPOLE: acoustic power goes as U⁶, so pressure goes as U³.
//   That is steep, and it is not a tuning choice — it is why wind noise does not fade up
//   gently but takes off. Contact rustle is shallower (~2.4), because the impact RATE grows
//   with speed while each impact stays bounded by how far a leaf can travel.
//
//WHAT THIS DELIBERATELY IS NOT: an aeroacoustic solve. It is a spectrum-and-statistics model
//whose inputs are physical, so that a wind field driving it produces the right CHANGES —
//the pitch rising, the rustle quickening, the gust swelling — rather than the right absolute
//sound pressure. Nothing here predicts dB SPL and nothing should be read as if it did.
//
//Pure: no Web Audio, no DOM, no a-land. Node-testable, which is the whole point.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  //Strouhal number for a circular cylinder. Flat between Re 300 and 2e5, which covers a
  //0.5 mm needle in a breeze through a 60 mm branch in a gale.
  W.STROUHAL = 0.2;

  //The speed every `level0` is quoted at. Deliberately the SAME reference a-land's wind field
  //uses for its turbulence-scale law (WindField.SCALE_REF_SPEED_MS) — one reference speed
  //across both repos, so "at the reference" means one thing.
  W.REF_SPEED_MS = 5.5;

  //Below this the model is extrapolating past anything it was reasoned about, and the U^3 law
  //would drive the descriptor to numerical silence and then to NaN in the log below.
  var MIN_SPEED = 0.05;

  //THE EAR. Not a surface, so it does not belong in the shared surface table — but it is the
  //same model: a head is a ~180 mm bluff body, so it "sheds" at about 6 Hz in a breeze, which
  //is to say it makes no tone at all and everything audible is the broadband floor rolling
  //off from very low down. Which is exactly what wind on your ears IS: a low, buffeting roar
  //with no pitch. The steep negative tilt is what keeps it out of the way of the world.
  //⚠ `contact: 0.08`, and it is the whole difference between a roar and a drip. `rustle: 1`
  //is right for the SPECTRUM — a head makes no tone, only floor — but it used to set the
  //STATISTICS too, which gave the one voice that plays everywhere the envelope of an oak in
  //a gale: skew 1.8, bands half-decorrelated, and (because this row has no `contactHz`) all
  //of its rhythm in a defaulted 25 Hz leaf-slap lobe. Worse, the 0.8 Hz buffeting its own
  //comment promises was weighted by `1 - rustle`, i.e. by ZERO. It could not breathe; it
  //could only chatter. See the split in `retune` below.
  //THE SHARE OF σ_u THAT LIVES ABOVE `modRates[0]`. See the long note in `retune` — this is
  //what stops the modulation axis claiming the gust's amplitude as well as its own. From the
  //von Kármán spectrum with a 0.1 Hz gust peak: 24% of the variance above 0.5 Hz, so 0.49 of
  //the σ. Ranges 0.40 (a calm, large-scale day) to 0.73 (a peak up at 0.4 Hz); one number
  //because the field does not publish its gust peak, and the error is well inside the ±3 dB
  //this is heard at.
  W.IN_BAND = 0.49;

  //⚠ `tilt: -3`, NOT −6, AND THE REASON IS THE CARRIER, NOT THE STATISTICS. At −6 dB/octave
  //**95% of this voice's energy landed below 300 Hz** — in ERB bands that are only 30–60 Hz
  //wide. A 30 Hz-wide band of noise has an amplitude that flutters at about 30 Hz whatever
  //you multiply it by, so the ear voice arrived pre-loaded with a low irregular clicking that
  //NO envelope statistic could remove: it was the filterbank's own output, not the model's.
  //Energy-weighted carrier flutter is 35 Hz at −6 and 71 Hz at −3, which is up out of the
  //band where it reads as separate events. At −3 it is still 72% below 300 Hz, so it is still
  //the low roar this row is for, and still out of the way of the world.
  W.EAR = { dMm: 180.0, spreadOct: 3.0, rustle: 1.00, contact: 0.08, tilt: -3.0,
            level0: 1.00, speedExp: 2.5, contactHz: 12 };

  //--- the spectrum ---------------------------------------------------------------------

  //Shedding frequency in Hz for a `dMm`-millimetre element at `speedMs`.
  W.strouhalHz = function(dMm, speedMs){
    return W.STROUHAL * speedMs / (dMm * 0.001);
  };

  //Linear amplitude of the tonal lobe at `f`: log-normal in frequency, centred on the
  //shedding peak, `spreadOct` octaves wide. Log-normal rather than a resonator because the
  //spread comes from a distribution of DIAMETERS, and diameters are log-normally distributed
  //in anything that grew.
  function tone(f, fc, spreadOct){
    var o = Math.log(f / fc) / Math.LN2 / spreadOct;
    return Math.exp(-0.5 * o * o);
  }

  //Linear amplitude of the broadband floor at `f`: `tilt` dB per octave through a 1 kHz
  //anchor, rolled off below `fLo` (one-pole) because nothing makes sound below the band it
  //sheds in. 20·log10 → amplitude, so dB/octave becomes a power of two.
  function floorAt(f, tilt, fLo){
    var oct = Math.log(f / 1000) / Math.LN2;
    var a = Math.pow(10, (tilt * oct) / 20);
    var r = f / fLo;
    return a * (r * r) / (1 + r * r);
  }

  //--- the descriptor -------------------------------------------------------------------

  //Build a descriptor. `row` is a wind block ({dMm, spreadOct, rustle, contact, tilt, level0,
  //speedExp, contactHz}) — a surface type's, from Echo.core.medium.windFor(), or W.EAR.
  //
  //opts:
  //  speedMs     local wind speed at the emitter, m/s. THE input.
  //  turbulence  turbulence intensity σ_u/U (a-land's state().turbulenceIntensity). Sets how
  //              deeply the voice breathes; 0.2 is a typical open-field value.
  //  fluctHz     the rate the SOURCE responds at — for a plant, its natural sway frequency
  //              (a-land: WindField.naturalHzForHeight(h), ~3 Hz for grass, ~0.35 Hz for a
  //              15 m tree). This is what makes a meadow shimmer and a canopy heave.
  //  nBands      filter count. THE LOD KNOB: the bank is built from `bands.length`, so a
  //              distant cluster voice can run 8 where a near voice runs 24, and each stat
  //              voice is that many biquads plus that many gains.
  //  gain        an extra linear multiplier (distance, coverage, shelter — the caller's).
  W.descriptor = function(row, opts){
    opts = opts || {};
    var T = Echo.core.texture;
    var nb = opts.nBands || 24;
    var bands = opts.bands || T.erbBands(nb, 50, 12000);
    var modRates = opts.modRates || T.MOD_RATES;
    nb = bands.length;

    var desc = {
      kind: 'stat', version: 1,
      bands: bands, modRates: modRates,
      envRate: opts.envRate || 400,
      mean: new Array(nb), std: new Array(nb), skew: new Array(nb),
      kurt: new Array(nb), corr: new Array(nb), mod: new Array(nb)
    };
    for(var b = 0; b < nb; b++) desc.mod[b] = new Array(modRates.length);
    W.retune(desc, row, opts);
    return desc;
  };

  //Rewrite `desc` in place for a new wind. ALLOCATES NOTHING — this runs once per texture
  //block per live voice, and a per-block allocation is a per-block GC pause in the one place
  //a glitch is audible. `bands` and `modRates` are NOT touched: their lengths are baked into
  //the filter bank the voice already built, so changing them here would silently desynchronise
  //the descriptor from the graph reading it.
  W.retune = function(desc, row, opts){
    opts = opts || {};
    var T = Echo.core.texture;
    var C = T.COMPRESS;                       //MUST be the analysis exponent — see below
    var U = opts.speedMs; if(!(U > MIN_SPEED)) U = MIN_SPEED;
    var I = opts.turbulence; if(!(I >= 0)) I = 0.2;
    var fn = opts.fluctHz; if(!(fn > 0)) fn = 1.0;
    var gain = opts.gain == null ? 1 : opts.gain;

    var bands = desc.bands, nb = bands.length;
    var rates = desc.modRates, nm = rates.length;
    var rustle = row.rustle, tonal = 1 - rustle;

    //⚠⚠ `rustle` WAS ONE KNOB DOING TWO UNRELATED JOBS, and the second one was wrong for
    //every mineral surface in the table and for the ear.
    //
    //  · SPECTRUM: how much broadband floor there is against the tonal Strouhal peak.
    //  · STATISTICS: how IMPULSIVE the envelope is — skew, kurtosis, band decorrelation, and
    //    where the modulation energy sits in rate.
    //
    //Those are independent. Bare rock, soil, a tree trunk and your own head all have no tone
    //at all (spectral rustle 1.0 is correct) and nothing whatever that slaps anything (their
    //contact statistics should be near zero). Tying them together meant the QUIETEST, most
    //featureless rows in the table rendered as the most impulsive voices in the world: an
    //open field with no trees in it dripped.
    //
    //`contact` says the second thing. It defaults to `rustle` so every hand-written row and
    //every older world keeps exactly the sound it had.
    var contact = row.contact == null ? rustle : row.contact;
    if(contact < 0) contact = 0; else if(contact > 1) contact = 1;
    var flow = 1 - contact;

    var fc = W.strouhalHz(row.dMm, U);
    var fLo = fc / 8;                         //no mechanism below the shedding band

    //① + ② the spectrum, as a SHAPE first. Normalised to unit L2 so that the overall level
    //below is the only thing that sets loudness — otherwise a row with a wide spread would
    //be louder than a narrow one purely by covering more bands, which is an artefact of the
    //filterbank rather than anything about the wind.
    var i, ssum = 0;
    for(i = 0; i < nb; i++){
      var f = bands[i].fc;
      var a = tonal * tone(f, fc, row.spreadOct) + rustle * floorAt(f, row.tilt, fLo);
      desc.mean[i] = a;                       //shape parked in mean; scaled in place below
      ssum += a * a;
    }
    var norm = ssum > 0 ? 1 / Math.sqrt(ssum) : 0;

    //④ speed. Pressure ∝ U^speedExp against the reference.
    var amp = row.level0 * Math.pow(U / W.REF_SPEED_MS, row.speedExp) * gain * norm;

    //⚠ THE COMPRESSION IS NOT COSMETIC. TextureStats' envelopes live in a COMPRESSED domain
    //(analysis raises |band| to COMPRESS, synthesis raises the generated envelope back by
    //1/COMPRESS), so a linear target amplitude has to be written as A^COMPRESS. Writing A
    //directly would come out as A^(1/0.3) = A^3.33 — a quiet voice would go inaudible and a
    //loud one would blow up, and it would look like a level-tuning problem for a long time.
    for(i = 0; i < nb; i++){
      var A = desc.mean[i] * amp;
      desc.mean[i] = Math.pow(A, C);
    }

    //Depth of the breathing. Turbulence intensity is σ_u/U by definition, and pressure goes
    //as U^speedExp, so the pressure's relative spread is speedExp·I to first order. The
    //compressed domain then flattens it by the same factor it flattens everything:
    //d(A^C)/A^C = C·dA/A. Hence C·speedExp·I.
    //
    //⚠⚠ …TIMES THE FRACTION OF σ_u THAT ACTUALLY LIVES IN THIS BAND, AND LEAVING THAT OUT
    //MADE THE WORLD SOUND LIKE RUNNING WATER. `I` is the total velocity fluctuation over ALL
    //scales, and a boundary layer keeps almost all of that at the GUST scale — tenths of a Hz,
    //below `modRates[0]`. This axis only spans 0.5–64 Hz. So `rel` was handing the fast axis
    //the whole of σ_u, and the note thirty lines down says the slow part is carried separately
    //by the caller re-tuning `mean` per block: **it was counted twice, and sized wrong.**
    //
    //Heard, that is the difference between a wind and a stream. A wind HEAVES — its loudness
    //moves mostly below 1.5 Hz. A brook FLICKERS, in the 2–20 Hz roughness band. Measured on
    //eight grass ground sectors under a real gust, the ratio of flicker to heave was 1.29 — it
    //flickered more than it breathed — and it is 0.67 with this factor in.
    //
    //The factor is the von Kármán longitudinal spectrum, S(f) ∝ (1 + (f/f0)²)^(−5/6), which
    //puts 24% of the VARIANCE above 0.5 Hz for a gust peak at 0.1 Hz — a σ ratio of 0.49.
    //⚠ It is a σ (amplitude) ratio, so it is the SQUARE ROOT of the variance fraction.
    //
    //⚠⚠ AND IT APPLIES TO THE FLOW HALF ONLY. Applying it to the whole of `rel` is physically
    //wrong and audibly wrong: a leaf slapping another leaf is not the velocity spectrum, it is
    //an impulsive contact process whose depth belongs to the canopy, not to how much of σ_u
    //sits below 0.5 Hz. Correcting both halves flattened every tree — it dropped the analysed
    //pine/oak skew margin from 1.65 to 0.36 and took the canopy rows below the peakiness floor
    //their own test sets. Weighting by `flow`/`contact` is the same split the modulation lobes
    //already use, and it lands where it should: rock ×0.49, the ear ×0.53, grass ×0.72, an oak
    //×0.92 — the mineral rows and the ear corrected hard, the canopy left alone.
    var rel = C * row.speedExp * I * (flow * W.IN_BAND + contact);
    if(rel > 0.9) rel = 0.9;                  //past this the envelope spends real time clamped at 0

    //③ contact shows up as SKEW, not as spectrum: a positively skewed envelope is long quiet
    //stretches with events on top, which is what a rustle IS. echo's own generator note puts
    //it exactly right — a symmetric envelope is the difference between rain and hiss.
    var sk = 1.8 * contact;
    var ku = 3 + 3 * contact;

    //Gusts raise every band together (large-scale structure belongs to the boundary layer,
    //not to what is standing in it); individual leaf slaps do not. So common-mode falls as
    //contact rises.
    var rho = 0.85 - 0.4 * contact;

    for(i = 0; i < nb; i++){
      desc.std[i] = desc.mean[i] * rel;
      desc.skew[i] = sk;
      desc.kurt[i] = ku;
      desc.corr[i] = rho;
    }

    //THE MODULATION SPECTRUM — where pine and oak differ most, and the part that is easiest
    //to leave flat and never notice. Two log-normal lobes over the rate axis:
    //
    //  · the FLOW lobe at `fn`, the rate the source itself responds at. Eddies of the
    //    resonant scale arrive at that rate (a-land's field is built on L = U/fn for exactly
    //    this reason), so a meadow shimmers near 3 Hz and a canopy heaves near 0.35 Hz.
    //  · the CONTACT lobe at the row's own `contactHz`, which is things hitting each other.
    //
    //⚠⚠ THE CONTACT RATE WAS A HARDCODED 25 FOR EVERY ROW, AND THAT WAS A REAL HOLE. Each row
    //had its own SPECTRUM and they all shared one RHYTHM. It survived until a palm was asked
    //for and then measured: a palm descriptor and an oak descriptor sit **0.20 octaves** apart
    //in spectral centroid — indistinguishable — because once `rustle` is high the broadband
    //floor swamps the Strouhal peak entirely. What separates a palm's dry CLATTER from an
    //oak's RUSH is the rate, and there was no way to say it. Rhythm was doing more work than
    //the spectrum, and only the spectrum was authorable.
    //
    //⚠ NOTHING SLOWER THAN THE LOWEST RATE BELONGS HERE. Gusts are ~0.14 Hz and sit below
    //modRates[0]; they are carried by the caller RE-TUNING `mean` per block from the live
    //field, not by this axis. Blocks run at ~5 Hz, so the split is: slower than ~1 Hz is the
    //caller's job, faster than ~1 Hz is this array's. Put a 3 Hz shimmer in the per-block
    //path instead and it aliases.
    //Defaulted rather than required, so a hand-written row (or an older one) still works —
    //25 Hz is what every row used before this became authorable.
    var cHz = row.contactHz > 0 ? row.contactHz : 25.0;
    var rowSum, m, mv;
    for(i = 0; i < nb; i++){
      var out = desc.mod[i];
      rowSum = 0;
      for(m = 0; m < nm; m++){
        var r = rates[m];
        var lf = Math.log(r / fn) / Math.LN2 / 1.6;
        var lc = Math.log(r / cHz) / Math.LN2 / 1.4;
        //⚠ WEIGHTED BY `flow`/`contact`, NOT by `tonal`/`rustle`. The flow lobe is the source
        //breathing at its own rate; whether the source also makes a TONE has nothing to do
        //with it. Under the old weighting any row with rustle 1.0 lost its flow lobe
        //entirely — which is how the ear ended up with no 0.8 Hz buffeting in it at all.
        mv = flow * Math.exp(-0.5 * lf * lf) + contact * Math.exp(-0.5 * lc * lc);
        out[m] = mv;
        rowSum += mv * mv;
      }
      //Unit L2 per row, so `std` alone sets how deep the voice breathes and this array only
      //says WHERE in rate that breathing sits. The analysis half does not normalise (its
      //values are in envelope units), so a round-trip test must compare SHAPES.
      var rn = rowSum > 0 ? 1 / Math.sqrt(rowSum) : 0;
      for(m = 0; m < nm; m++) out[m] *= rn;
    }

    return desc;
  };

  //--- the creak -------------------------------------------------------------------------
  //
  //A tree groaning is not a wind sound and does not belong in the texture model: it is a
  //STICK-SLIP event in the trunk, fired at the extremes of the sway, and it is a transient
  //where everything above is stationary. a-faraway-land decides WHEN (core/wind-creak, off the
  //analytic oscillator, because a stateless bend has no phase); this decides what it sounds
  //like.
  //
  //Synthesised into an AudioBuffer ONCE and then played as an ordinary one-shot, which is why
  //this needs no new DSP anywhere: a creak is a couple of high-Q modes rung by a noise burst
  //and decaying, and the existing spawn path plays buffers already. Several variants are baked
  //so a wood does not sound like one tree with a hiccup.
  //
  //THE MODES are low and closely spaced — a trunk is a big, heavy, lossy resonator — and they
  //are DETUNED against each other so the result beats and wanders rather than ringing like a
  //bell. `heightM` sets the pitch: a bigger tree groans lower, on the same reasoning (and
  //roughly the same power law) as its sway frequency.
  W.CREAK_MODES = [1.0, 1.51, 2.34, 3.77];

  //`ctx` is any AudioContext (or OfflineAudioContext) — used only to allocate the buffer.
  W.creakBuffer = function(ctx, opts){
    opts = opts || {};
    var h = opts.heightM > 0 ? opts.heightM : 12;
    var rnd = opts.rng || Math.random;
    var sr = ctx.sampleRate;
    //Fundamental: ~150 Hz for a 12 m tree, falling with size. The exponent is the same shape
    //as the sway law for the same reason — a longer, thicker beam is a lower resonator — but
    //this one is chosen by ear against recordings, not fitted, and is not claimed otherwise.
    var f0 = 150 * Math.pow(12 / h, 0.45) * (0.85 + 0.3 * rnd());
    var dur = 0.45 + 0.5 * rnd();
    var n = Math.max(16, Math.floor(sr * dur));
    var buf = ctx.createBuffer(1, n, sr);
    var d = buf.getChannelData(0);

    //Two-pole resonators, one per mode, rung by a short noise burst. Written out rather than
    //built as a filter graph because it has to run identically in a node test with no audio
    //thread at all.
    var m, i, nm = W.CREAK_MODES.length;
    var y1 = new Float64Array(nm), y2 = new Float64Array(nm);
    var a1 = new Float64Array(nm), a2 = new Float64Array(nm), gn = new Float64Array(nm);
    for(m = 0; m < nm; m++){
      var f = f0 * W.CREAK_MODES[m] * (0.97 + 0.06 * rnd());
      //Higher modes die faster, which is what makes the tail darken as it decays — the single
      //cue that separates something big and wooden from a click.
      var t60 = dur * (0.9 / (1 + m * 0.55));
      var r = Math.exp(-6.9078 / (t60 * sr));           //ln(1000)/…, i.e. −60 dB over t60
      var w = 2 * Math.PI * f / sr;
      a1[m] = 2 * r * Math.cos(w); a2[m] = -r * r;
      gn[m] = (1 - r) / (1 + m * 0.8);
    }
    //The excitation: a fast burst, then a long ragged tail of much weaker grit. The tail is
    //what makes it a CREAK rather than a knock — the fibres keep slipping in small increments
    //after the first release.
    var burst = Math.max(4, Math.floor(sr * 0.012));
    for(i = 0; i < n; i++){
      var t = i / n;
      var exc;
      if(i < burst) exc = (rnd() * 2 - 1) * (1 - i / burst);
      else exc = (rnd() * 2 - 1) * 0.06 * Math.pow(1 - t, 2.5) * (rnd() < 0.12 ? 3.5 : 0.35);
      var acc = 0;
      for(m = 0; m < nm; m++){
        var y = gn[m] * exc + a1[m] * y1[m] + a2[m] * y2[m];
        y2[m] = y1[m]; y1[m] = y;
        acc += y;
      }
      //A gentle overall envelope on top, so nothing clicks at either end.
      d[i] = acc * Math.min(1, i / (sr * 0.004)) * Math.pow(1 - t, 0.6);
    }
    //Normalise: the resonator gains are not a level, and an un-normalised creak is either
    //inaudible or the loudest thing in the world depending on which modes happened to line up.
    var pk = 0;
    for(i = 0; i < n; i++) if(Math.abs(d[i]) > pk) pk = Math.abs(d[i]);
    if(pk > 0) for(i = 0; i < n; i++) d[i] = d[i] / pk * 0.9;
    return buf;
  };

  //The peak the ear will actually hear a row sing at, for tests and read-outs. Separate from
  //strouhalHz because a row that is almost all `rustle` has no audible peak at all, and
  //reporting one would be a confident lie.
  W.peakHz = function(row, speedMs){
    return row.rustle > 0.75 ? null : W.strouhalHz(row.dMm, speedMs);
  };

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.texture;
}
