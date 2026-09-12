//core/texture/TextureStats — endless ambience from a recording's STATISTICS rather than its
//samples.
//
//THE IDEA, and its limits, stated up front because they decide where this is usable.
//
//Sound textures — rain, wind, fire, surf, a crowd, a stream — are perceived statistically. A
//listener cannot tell you which raindrop fell when, but is instantly certain whether a sound
//IS rain. McDermott & Simoncelli showed that what carries that judgement is a compact set of
//statistics of a cochlear filterbank's envelopes: how loud each band is on average, how much
//it fluctuates, how those fluctuations are distributed in RATE, and which bands fluctuate
//together. Match those and you get a sound that IS rain, forever, without ever repeating.
//
//WHAT THIS IS NOT. The full method resynthesises by gradient descent — iteratively nudging a
//noise signal until its measured statistics match the target. That is minutes of computation
//for seconds of audio, and it is not something to run in a game. What runs here is the
//DIRECT construction: shape noise so that it has the right statistics by design rather than
//by search. It matches the marginal statistics, the modulation spectrum and the inter-band
//correlation; it does NOT match the higher-order cross-band and cross-modulation terms the
//full method does.
//
//The honest consequence: this is right for textures whose character lives in that first tier
//of statistics — rain, wind, fire, crowd, surf, machinery hum — which is exactly the ambience
//case. It is WRONG for anything with pitch, melody or rhythm, because none of those survive
//being described statistically. Hand it a lute ballad and you get a lute-coloured wash. The
//authoring UI says so on the option.
//
//THE DESCRIPTOR (produced by a-land's TextureAnalysis.analyseStat):
//  { kind:'stat', version:1,
//    bands: [{ fc, q }],          //cochlear filterbank, ERB-spaced (analysis + synthesis
//                                 //  use the SAME biquad shape, or the stats do not transfer)
//    modRates: [f0, f1, …],       //modulation band centres, Hz
//    mean:  [b],  std: [b],       //of the COMPRESSED envelope (env^COMPRESS)
//    skew:  [b],  kurt:[b],
//    mod:   [b][m],               //rms of each modulation band, per cochlear band
//    corr:  [b],                  //0..1 how much this band co-fluctuates with its neighbours
//    envRate }                    //Hz the envelope statistics were measured at
//
//Pure: no Web Audio, no DOM. Generates plain Float32Arrays; the voice turns them into
//AudioParam automation. `rng` is injectable so a texture is reproducible in tests.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  //Envelopes are compressed before their statistics are taken, because loudness is perceived
  //roughly as a power law and the raw envelope's statistics are dominated by its few loudest
  //moments. 0.3 is the exponent the literature uses. Analysis and synthesis MUST agree.
  T.COMPRESS = 0.3;

  T.statsValid = function(desc){
    if(!desc || desc.kind !== 'stat') return false;
    if(!desc.bands || !desc.bands.length) return false;
    if(!desc.mean || desc.mean.length !== desc.bands.length) return false;
    if(!desc.mod || desc.mod.length !== desc.bands.length) return false;
    return true;
  };

  //--- one-pole and biquad helpers, kept here so the generator is self-contained ------------
  function onePole(cut, rate){ return Math.exp(-2 * Math.PI * cut / rate); }

  //A resonant bandpass, RBJ cookbook, in the same form Web Audio's BiquadFilterNode
  //'bandpass' uses. Streaming — state carries across calls, so successive chunks join
  //seamlessly instead of restarting and producing a click every chunk boundary.
  function Biquad(fc, q, rate){
    var w0 = 2 * Math.PI * fc / rate, alpha = Math.sin(w0) / (2 * q), cw = Math.cos(w0);
    var a0 = 1 + alpha;
    this.b0 = alpha / a0; this.b1 = 0; this.b2 = -alpha / a0;
    this.a1 = (-2 * cw) / a0; this.a2 = (1 - alpha) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  Biquad.prototype.step = function(x){
    var y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x;
    this.y2 = this.y1; this.y1 = y;
    return y;
  };

  //--- the generator ------------------------------------------------------------------------
  //
  //One per texture voice. `fill(band, out)` writes the next `out.length` samples of that
  //band's ENVELOPE (a gain multiplier, ≥ 0) at `desc.envRate`. Calls are continuous: every
  //filter keeps its state, so chunk N+1 starts exactly where chunk N left off and there is
  //no seam to hear.
  function Generator(desc, opts){
    opts = opts || {};
    this.desc = desc;
    this.rng = opts.rng || Math.random;
    this.rate = desc.envRate || 400;
    var nb = desc.bands.length, nm = (desc.modRates || []).length;
    this.nBands = nb;
    this.nMod = nm;

    //Per band, per modulation rate: one bandpass shaping white noise into that rate band.
    //Summing them with the measured rms per band is what reproduces the MODULATION SPECTRUM
    //— "this texture fluctuates mostly around 3 Hz" is most of what tells rain from a river.
    this._mods = [];
    for(var b = 0; b < nb; b++){
      var row = [];
      for(var m = 0; m < nm; m++){
        var fc = Math.min(desc.modRates[m], this.rate * 0.45);
        row.push(new Biquad(Math.max(0.05, fc), 1.2, this.rate));
      }
      this._mods.push(row);
    }
    //The SHARED modulator. Bands of a real texture do not fluctuate independently — when a
    //gust arrives, every band of a wind recording rises together — and independent per-band
    //noise sounds conspicuously "fizzy" and wide. Each band mixes in a common source in
    //proportion to its measured correlation.
    this._common = [];
    for(var m2 = 0; m2 < nm; m2++){
      var fc2 = Math.min(desc.modRates[m2], this.rate * 0.45);
      this._common.push(new Biquad(Math.max(0.05, fc2), 1.2, this.rate));
    }
    this._commonScratch = null;

    //THE NOISE GAIN OF EACH MODULATION BAND, divided out below.
    //
    //⚠ `desc.mod[b][m]` is an rms, and it can only mean that if every modulation band
    //contributes its own weight and nothing else. It does not: a 0.5 Hz bandpass and a 64 Hz
    //bandpass driven by the SAME unit-variance noise put out wildly different amounts of it
    //(the noise gain is Σh[n]², which scales roughly with bandwidth). So the weights were
    //being applied to terms of unequal size, the modulation spectrum came out tilted — 4 Hz
    //measured FOUR TIMES stronger than the descriptor asked for — and the whole sum was then
    //rescued by a hand-fitted `* 3.2`, which is only correct for whichever spectrum shape it
    //happened to be fitted against.
    //
    //Measured once here instead, by summing the impulse response. Exact, allocation-free at
    //run time, and it retires the magic number: with each band normalised to unit variance
    //and `mod[b]` normalised to unit L2, `acc` arrives at unit variance BY CONSTRUCTION.
    this._invG = new Float64Array(nm);
    for(var m3 = 0; m3 < nm; m3++){
      var fc3 = Math.max(0.05, Math.min(desc.modRates[m3], this.rate * 0.45));
      this._invG[m3] = 1 / Math.sqrt(noiseGain(fc3, 1.2, this.rate));
    }

    //Per-band skew-map constants, recomputed only when `desc.skew[b]` actually moves — a
    //running voice is retuned every block and its skew usually is not, so this keeps the
    //solve off the hot path without giving up the live-retune contract.
    this._skLast = new Float64Array(nb);
    this._skLam = new Float64Array(nb);
    this._skShift = new Float64Array(nb);
    this._skInv = new Float64Array(nb);
    for(var b3 = 0; b3 < nb; b3++) this._skLast[b3] = NaN;
  }

  //Σ h[n]² for one Biquad, by running an impulse through it until the tail stops mattering.
  //Analytic closed forms for this exist and are easy to get subtly wrong; this is measured
  //from the SAME class the generator runs, so it cannot disagree with it. Once per voice.
  function noiseGain(fc, q, rate){
    var f = new Biquad(fc, q, rate), sum = 0, x = 1;
    //A 0.05 Hz pole at 400 Hz rings for ~42k samples; the cap is well clear of that and the
    //convergence test ends it far earlier for every band that is not at the very bottom.
    for(var i = 0; i < 200000; i++){
      var y = f.step(x); x = 0;
      sum += y * y;
      if(i > 64 && y * y < sum * 1e-12) break;
    }
    return sum > 0 ? sum : 1;
  }

  //--- the skew map -------------------------------------------------------------------------
  //
  //⚠⚠ THE PREVIOUS MAP WAS NON-MONOTONIC AND MANUFACTURED THE VERY EVENTS IT WAS SHAPING.
  //It was `f(z) = z + (s/4)(z² − 1)`, whose derivative `1 + (s/2)z` is ZERO at `z = −2/s`.
  //At the skew 1.8 the wind rows ask for, that turning point sits at z = −1.11 — inside 1.2σ
  //— so the bottom 13% of the distribution FOLDED and came back out as positive excursions:
  //f(−3) = +0.60, f(−4) = +2.75. The long quiet stretches that are the entire point of a
  //positively skewed envelope became its LOUDEST peaks, and `^(1/COMPRESS)` then expanded
  //them. A resonant low band driven by that rings — it sounds like dripping water, and that
  //is exactly what it sounded like. The map was only honest for about skew < 0.6.
  //
  //The replacement is an exponential tilt, standardised. For z ~ N(0,1) the variable
  //`e^(λz)` is lognormal, so with u = λ²:
  //
  //    z' = (exp(λz − u/2) − 1) / √(e^u − 1)
  //
  //has mean 0, variance 1, and skew exactly `(e^u + 2)·√(e^u − 1)` — solve that for u and the
  //map delivers the REQUESTED skew rather than an approximation of it. It is monotonic for
  //every λ, and instead of reflecting it bottoms out at −1/√(e^u − 1), which is what a sparse
  //envelope physically does: it goes quiet, not negative-then-loud.
  //
  //Bisection rather than Newton because the target is monotonic in u and this runs once per
  //skew CHANGE (not per sample, not per block), so robustness is worth more than iterations.
  T.skewLambda = function(skew){
    if(!(skew > 1e-4)) return null;
    var lo = 0, hi = 4, u = 0, i, eu;
    for(i = 0; i < 60; i++){
      u = 0.5 * (lo + hi);
      eu = Math.exp(u);
      if((eu + 2) * Math.sqrt(eu - 1) < skew) lo = u; else hi = u;
    }
    u = 0.5 * (lo + hi);
    eu = Math.exp(u);
    return { lam: Math.sqrt(u), shift: 0.5 * u, inv: 1 / Math.sqrt(eu - 1) };
  };

  //Box-Muller, so the driving noise is Gaussian. Uniform noise through the shaping below
  //gives a flatter-than-natural envelope distribution.
  Generator.prototype._gauss = function(){
    var u = 1 - this.rng(), v = this.rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };

  //Advance the shared modulator by `n` samples and cache it for this block, so every band
  //sees the SAME common fluctuation this block — that is the whole point of it.
  Generator.prototype._pumpCommon = function(n){
    if(!this._commonScratch || this._commonScratch.length < n * this.nMod){
      this._commonScratch = new Float32Array(n * this.nMod);
    }
    var s = this._commonScratch;
    for(var i = 0; i < n; i++){
      var x = this._gauss();
      for(var m = 0; m < this.nMod; m++) s[m * n + i] = this._common[m].step(x);
    }
    return s;
  };

  //Fill one block for EVERY band at once. Done together rather than band-by-band because the
  //shared modulator has to be the same samples across bands, and pumping it once per band
  //would give each a different "gust".
  //
  //`outs` is an array of Float32Array, one per band, all the same length.
  Generator.prototype.fillBlock = function(outs){
    var d = this.desc, n = outs[0].length;
    var common = this._pumpCommon(n);
    var inv = 1 / T.COMPRESS;
    for(var b = 0; b < this.nBands; b++){
      var out = outs[b], mods = this._mods[b], modRms = d.mod[b];
      var rho = Math.max(0, Math.min(1, d.corr ? d.corr[b] : 0));
      var wc = Math.sqrt(rho), wi = Math.sqrt(1 - rho);
      var mean = d.mean[b], std = d.std[b];
      var skew = d.skew ? d.skew[b] : 0;
      //Re-solve the skew map only if this band's skew moved since the last block.
      if(!(skew === this._skLast[b])){
        var sk = T.skewLambda(skew);
        this._skLast[b] = skew;
        this._skLam[b] = sk ? sk.lam : 0;
        this._skShift[b] = sk ? sk.shift : 0;
        this._skInv[b] = sk ? sk.inv : 0;
      }
      var lam = this._skLam[b], shift = this._skShift[b], sinv = this._skInv[b];
      var invG = this._invG;
      for(var i = 0; i < n; i++){
        var x = this._gauss(), acc = 0;
        for(var m = 0; m < this.nMod; m++){
          var indep = mods[m].step(x);
          //÷ each modulation band's own noise gain, so `modRms` is the weight it claims to be.
          acc += (modRms[m] || 0) * invG[m] * (wi * indep + wc * common[m * n + i]);
        }
        //`acc` is now unit-variance and roughly Gaussian, with the right modulation SPECTRUM.
        //Bend it to the measured SKEW — textures are almost always positively skewed (long
        //quiet stretches punctuated by louder events), and a symmetric envelope is the
        //difference between rain and hiss — then give it the measured mean and spread.
        var z = acc;
        if(lam) z = (Math.exp(lam * z - shift) - 1) * sinv;
        var e = mean + std * z;
        //Undo the analysis compression. Negative compressed values are silence, not a
        //negative gain — clamping rather than reflecting is what keeps quiet stretches quiet.
        out[i] = e > 0 ? Math.pow(e, inv) : 0;
      }
    }
    return outs;
  };

  T.Generator = Generator;
  T.generator = function(desc, opts){ return new Generator(desc, opts); };
  T.Biquad = Biquad;

  //Default modulation band centres, octave-spaced from 0.5 Hz to 64 Hz. Below ~0.5 Hz a
  //fluctuation reads as a change in the scene rather than a texture; above ~64 Hz it stops
  //being heard as fluctuation and starts being heard as pitch.
  T.MOD_RATES = [0.5, 1, 2, 4, 8, 16, 32, 64];

  //ERB-spaced centre frequencies — the ear's own spacing, so equal steps here are equal
  //perceptual steps. Glasberg & Moore.
  T.erbBands = function(n, lo, hi){
    n = n || 24; lo = lo || 50; hi = hi || 12000;
    function toErb(f){ return 21.4 * Math.log10(1 + 0.00437 * f); }
    function fromErb(e){ return (Math.pow(10, e / 21.4) - 1) / 0.00437; }
    var e0 = toErb(lo), e1 = toErb(hi), out = [];
    for(var i = 0; i < n; i++){
      var fc = fromErb(e0 + (e1 - e0) * (i / (n - 1)));
      //ERB bandwidth at fc → Q. A filterbank with a fixed Q would be far too wide low down
      //and far too narrow up top.
      var bw = 24.7 * (0.00437 * fc + 1);
      out.push({ fc: fc, q: Math.max(0.5, fc / bw) });
    }
    return out;
  };

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.texture;
}
