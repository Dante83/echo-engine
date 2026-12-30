//core/texture/RecipeVoice — one wind recipe as a live Web Audio graph.
//
//Per layer:
//
//    noise(colour, looping) → biquad → vca(gain) → destination
//                               ↑          ↑
//              wobble → detune (cents)     flutter modulator → depth gain (audio rate)
//
//Every node is NATIVE: no worklet, no ScriptProcessor, nothing scheduled ahead. `update()`
//glides the params toward WindRecipe.targets() with setTargetAtTime, so the caller may call it
//at any rate it likes (20 Hz is plenty — the gusts it carries are under 1 Hz) and a dropped
//frame is a slightly late glide, never a gap.
//
//THE ENVELOPE IS  vca = amp · (1 + depth · m(t)),  built as the vca's own value (amp) plus
//the modulator through a gain of amp·depth summed into the same AudioParam. The modulators are
//shaped so that m ≥ -1 always, so the envelope never folds through zero:
//  smooth   m = tanh(z), z band-limited unit-variance noise → bounded in (-1, 1)
//  sharp    m = e^{kz}/E[e^{kz}] − 1 → ≥ -1, mean 0, rare large knocks (k from `sharp`)
//⚠ That bound is the lesson of the last wind model, where a skew warp that was not monotonic
//folded the quiet tail of the distribution into the LOUDEST peaks and sounded like dripping.
//
//BUFFERS ARE SHARED per AudioContext: one 8 s carrier per colour, one modulator per sharpness
//step. A voice owns only its nodes. Random start offsets and a ±3% playbackRate detune per
//source keep two voices of the same recipe from rendering identically and summing to centre.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  var CARRIER_SEC = 8;
  //Modulators are stored at a low rate (their content is under ~100 Hz) and LONG, because the
  //playbackRate that sets the flutter rate also sets how often the loop comes round: at
  //MOD_BASE_HZ content and 40 Hz flutter, a 32 s buffer repeats every 6.4 s, which under a
  //gusting carrier does not read as a loop. A short one would.
  var MOD_SR = 8000;
  var MOD_SEC = 32;
  var MOD_BASE_HZ = 8;
  var TAU = 0.08;

  function rng(){ return Math.random(); }

  function gauss(r){
    var u = 1 - r(), v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  //--- carriers --------------------------------------------------------------------------
  //Equal RMS across colours, so a layer's `level` means the same thing whichever colour it
  //uses (what the FILTER then passes is the bench's business).
  var CARRIER_RMS = 0.25;

  function fillCarrier(out, colour, r){
    var i, N = out.length, x = Math.min(N >> 2, Math.floor(0.02 * (N / CARRIER_SEC)));
    var n = N + x, d = new Float32Array(n), w;
    if(colour === 'pink'){
      //Paul Kellet's refined filter — the one wind-breaker started from.
      var b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for(i = 0; i < n; i++){
        w = r() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        d[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
        b6 = w * 0.115926;
      }
    } else if(colour === 'brown'){
      //Leaky integrator: −6 dB/oct above ~5 Hz, flat below, so it cannot wander off to DC.
      var y = 0;
      for(i = 0; i < n; i++){ y = 0.9993 * y + (r() * 2 - 1) * 0.02; d[i] = y; }
    } else if(colour === 'blue'){
      var prev = 0;
      for(i = 0; i < n; i++){ w = r() * 2 - 1; d[i] = w - prev; prev = w; }
    } else {
      for(i = 0; i < n; i++) d[i] = r() * 2 - 1;
    }
    //THE WRAP. The table is made `x` samples too long and the extra is blended into the START:
    //d[0] is then exactly what followed d[n−1], so the loop runs on through the wrap. (Blending
    //the end toward d[0..x] instead left the wrap a step from d[x] back to d[0].) Equal power,
    //since the two are uncorrelated.
    for(i = 0; i < x; i++){
      var th = i / x * Math.PI / 2;
      d[i] = d[N + i] * Math.cos(th) + d[i] * Math.sin(th);
    }
    n = N;
    //Remove DC, then normalise.
    var m = 0; for(i = 0; i < n; i++) m += d[i]; m /= n;
    var s = 0; for(i = 0; i < n; i++){ d[i] -= m; s += d[i] * d[i]; }
    var k = CARRIER_RMS / (Math.sqrt(s / n) || 1);
    for(i = 0; i < n; i++) out[i] = d[i] * k;
  }

  //--- modulators ------------------------------------------------------------------------
  //Band-limited noise centred on MOD_BASE_HZ: white → two one-pole lowpasses at the base
  //rate → a one-pole highpass at a tenth of it (so it carries no DC drift), standardised.
  function bandNoise(n, r){
    var z = new Float32Array(n);
    var a = Math.exp(-2 * Math.PI * MOD_BASE_HZ / MOD_SR);
    var h = Math.exp(-2 * Math.PI * (MOD_BASE_HZ / 10) / MOD_SR);
    var l1 = 0, l2 = 0, hp = 0, prev = 0, i;
    for(i = 0; i < n; i++){
      l1 = a * l1 + (1 - a) * gauss(r);
      l2 = a * l2 + (1 - a) * l1;
      hp = h * (hp + l2 - prev); prev = l2;
      z[i] = hp;
    }
    var m = 0, s = 0;
    for(i = 0; i < n; i++) m += z[i]; m /= n;
    for(i = 0; i < n; i++){ z[i] -= m; s += z[i] * z[i]; }
    var k = 1 / (Math.sqrt(s / n) || 1);
    for(i = 0; i < n; i++) z[i] *= k;
    return z;
  }

  //sharp 0 → tanh; sharp > 0 → normalised exponential with k = 1.6·sharp. Both have m ≥ -1.
  function fillModulator(out, sharp, r){
    var N = out.length, x = Math.floor(0.25 * MOD_SR), n = N + x, z = bandNoise(n, r), d = new Float32Array(n), i;
    if(!(sharp > 0)){
      for(i = 0; i < n; i++) d[i] = Math.tanh(z[i]);
    } else {
      var k = 1.6 * sharp, m = 0;
      for(i = 0; i < n; i++){ d[i] = Math.exp(k * z[i]); m += d[i]; }
      m /= n;
      for(i = 0; i < n; i++) d[i] = d[i] / m - 1;
    }
    //The wrap, as in fillCarrier: the extra quarter second leads into the start. LINEAR here, not
    //equal power, because a weighted average is what keeps m ≥ -1.
    for(i = 0; i < x; i++){
      var a = i / x;
      d[i] = d[N + i] * (1 - a) + d[i] * a;
    }
    n = N;
    //The crossfade changes the head, and one big knock there shifts a heavy-tailed mean
    //by a few percent. Re-centre MULTIPLICATIVELY on (1 + m), which keeps m ≥ -1 exact.
    var s1 = 0;
    for(i = 0; i < n; i++) s1 += 1 + d[i];
    s1 /= n;
    for(i = 0; i < n; i++) out[i] = s1 > 0 ? (1 + d[i]) / s1 - 1 : d[i];
  }

  function cache(ctx){
    return ctx.__echoWindBufs || (ctx.__echoWindBufs = { carrier: {}, mod: {} });
  }

  RecipeVoice.carrier = function(ctx, colour){
    var C = cache(ctx).carrier;
    colour = colour === 'pink' || colour === 'brown' || colour === 'blue' ? colour : 'white';
    if(C[colour]) return C[colour];
    var n = Math.floor(ctx.sampleRate * CARRIER_SEC);
    var b = ctx.createBuffer(1, n, ctx.sampleRate);
    fillCarrier(b.getChannelData(0), colour, rng);
    return (C[colour] = b);
  };

  //Sharpness is quantised to tenths: each step is a 1 MB buffer, and nobody can hear 0.43
  //against 0.4 through a gusting carrier.
  RecipeVoice.modulator = function(ctx, sharp){
    var M = cache(ctx).mod;
    var q = Math.round(Math.max(0, Math.min(1, +sharp || 0)) * 10);
    if(M[q]) return M[q];
    var b = ctx.createBuffer(1, MOD_SR * MOD_SEC, MOD_SR);
    fillModulator(b.getChannelData(0), q / 10, rng);
    return (M[q] = b);
  };

  RecipeVoice.MOD_BASE_HZ = MOD_BASE_HZ;

  //--- the voice ---------------------------------------------------------------------------
  //opts: { destination: AudioNode (required), bundle, model, tau, startAt }
  //`model` is the module that turns drivers into targets: WindRecipe (the default) or anything
  //with the same targets/soloing/bundle contract — WaterRecipe plays through this same voice.
  function RecipeVoice(ctx, recipe, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.recipe = recipe;
    this.destination = opts.destination;
    this.model = opts.model || null;       //null = WindRecipe
    this.bundle = opts.bundle || null;     //null = read the model's bundle on every update
    this.tau = opts.tau > 0 ? opts.tau : TAU;
    this.layers = [];
    this._t = {};
    this._stopped = false;
    this._sync();
  }

  //What, about a layer, needs NEW NODES to change (everything else is a param glide).
  function signature(L){
    if(L.events || L.clip || L.clips) return 'events';  //bank-only layers (events, recorded clips, clip variants): silent here
    var f = L.flutter, w = L.wobble;
    var fs = f && +f.depth > 0 ? ('f' + Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10)) : '-';
    var ws = w && +w.cents > 0 ? 'w' : '-';
    return (L.noise || 'white') + '|' + fs + '|' + ws;
  }

  RecipeVoice.prototype._buildLayer = function(L){
    var ctx = this.ctx, t = ctx.currentTime;
    var n = {};
    n.sig = signature(L);
    //EVENT layers (bubbles, plunges) exist only in the recipe bank's worklet. Here they are a
    //silent placeholder: a node graph of thousands of one-shots is exactly what the bank replaced.
    if(n.sig === 'events'){ n.events = true; return n; }
    n.src = ctx.createBufferSource();
    n.src.buffer = RecipeVoice.carrier(ctx, L.noise);
    n.src.loop = true;
    n.src.playbackRate.value = 0.97 + Math.random() * 0.06;
    n.filter = ctx.createBiquadFilter();
    n.filter.type = L.filter || 'bandpass';
    n.vca = ctx.createGain();
    n.vca.gain.value = 0;
    n.src.connect(n.filter); n.filter.connect(n.vca); n.vca.connect(this.destination);

    var fl = L.flutter;
    if(fl && +fl.depth > 0){
      n.mod = ctx.createBufferSource();
      n.mod.buffer = RecipeVoice.modulator(ctx, fl.sharp);
      n.mod.loop = true;
      n.modGain = ctx.createGain();
      n.modGain.gain.value = 0;
      n.mod.connect(n.modGain); n.modGain.connect(n.vca.gain);
    }
    var wb = L.wobble;
    if(wb && +wb.cents > 0 && n.filter.detune){
      n.wob = ctx.createBufferSource();
      n.wob.buffer = RecipeVoice.modulator(ctx, 0);
      n.wob.loop = true;
      n.wobGain = ctx.createGain();
      n.wobGain.gain.value = 0;
      n.wob.connect(n.wobGain); n.wobGain.connect(n.filter.detune);
    }
    var off = Math.random() * CARRIER_SEC;
    try { n.src.start(t, off); } catch(e){}
    if(n.mod) try { n.mod.start(t, Math.random() * MOD_SEC); } catch(e){}
    if(n.wob) try { n.wob.start(t, Math.random() * MOD_SEC); } catch(e){}
    return n;
  };

  function teardown(n, at){
    var list = [n.src, n.mod, n.wob];
    for(var i = 0; i < list.length; i++) if(list[i]) try { list[i].stop(at); } catch(e){}
    var all = [n.src, n.filter, n.vca, n.mod, n.modGain, n.wob, n.wobGain];
    var ms = Math.max(0, at - (n.ctxTime || 0)) * 1000 + 60;
    setTimeout(function(){
      for(var j = 0; j < all.length; j++) if(all[j]) try { all[j].disconnect(); } catch(e){}
    }, ms);
  }

  //Match nodes to the recipe's layers: build what is new, rebuild what changed shape, fade out
  //and drop what has gone. Called from update(), so a bench edit that changes a colour or adds
  //a layer lands on the next tick with no other plumbing.
  RecipeVoice.prototype._sync = function(){
    var L = (this.recipe && this.recipe.layers) || [];
    var ctx = this.ctx, t = ctx.currentTime, i;
    for(i = 0; i < L.length; i++){
      var have = this.layers[i];
      if(have && have.sig === signature(L[i])) continue;
      if(have){ this._fadeOut(have, t); }
      this.layers[i] = this._buildLayer(L[i]);
    }
    for(i = this.layers.length - 1; i >= L.length; i--){
      this._fadeOut(this.layers[i], t);
      this.layers.pop();
    }
  };

  RecipeVoice.prototype._fadeOut = function(n, t){
    if(n.events) return;
    try { n.vca.gain.cancelScheduledValues(t); n.vca.gain.setTargetAtTime(0, t, 0.03); } catch(e){}
    if(n.modGain) try { n.modGain.gain.cancelScheduledValues(t); n.modGain.gain.setTargetAtTime(0, t, 0.03); } catch(e){}
    n.ctxTime = this.ctx.currentTime;
    teardown(n, t + 0.2);
  };

  //drivers: whatever the model reads (WindRecipe: { U, Umean, Ufree, gain }). Re-reads the recipe every call: mutate it and call again.
  //`when` (optional, audio-clock seconds) schedules the glide in the future instead of now —
  //an offline render can lay down a whole gust curve before it starts, with no suspend().
  RecipeVoice.prototype.update = function(drv, when){
    if(this._stopped || !this.recipe) return this;
    var WR = this.model || T.WindRecipe;
    var bundle = this.bundle || WR.bundle;
    this._sync();
    var L = this.recipe.layers || [], ctx = this.ctx, tau = this.tau;
    var t = when > ctx.currentTime ? when : ctx.currentTime;
    var solo = WR.soloing(this.recipe), o = this._t;
    for(var i = 0; i < L.length; i++){
      var n = this.layers[i], layer = L[i];
      if(!n || !layer || n.events) continue;
      WR.targets(layer, this.recipe, drv, bundle, solo, o);
      var type = layer.filter || 'bandpass';
      if(n.filter.type !== type) try { n.filter.type = type; } catch(e){}
      n.vca.gain.setTargetAtTime(o.amp, t, tau);
      n.filter.frequency.setTargetAtTime(o.fc, t, tau);
      n.filter.Q.setTargetAtTime(o.q, t, tau);
      if(n.modGain){
        n.modGain.gain.setTargetAtTime(o.amp * o.depth, t, tau);
        n.mod.playbackRate.setTargetAtTime(o.rate / MOD_BASE_HZ, t, 0.25);
      }
      if(n.wobGain){
        n.wobGain.gain.setTargetAtTime(o.cents, t, tau);
        n.wob.playbackRate.setTargetAtTime(o.wobRate / MOD_BASE_HZ, t, 0.25);
      }
    }
    return this;
  };

  //Swap the recipe a running voice plays (the bench's preset list). Layers rebuild as needed.
  RecipeVoice.prototype.setRecipe = function(recipe){
    this.recipe = recipe;
    return this;
  };

  RecipeVoice.prototype.stop = function(at){
    if(this._stopped) return this;
    this._stopped = true;
    at = at == null ? this.ctx.currentTime : at;
    for(var i = 0; i < this.layers.length; i++){
      var n = this.layers[i];
      n.ctxTime = this.ctx.currentTime;
      teardown(n, at);
    }
    this.layers = [];
    return this;
  };

  T.RecipeVoice = RecipeVoice;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.RecipeVoice; }
