//core/worklet/recipe-bank-module — EVERY recipe voice (wind, water) rendered in ONE AudioWorklet.
//
//WHY. A RecipeVoice is a native node graph: per layer a looping noise source, a biquad, a vca,
//a flutter modulator and a wobble modulator, ~20 nodes a voice, then SourceVoice's lpf → hpf →
//gain → HRTF panner. Measured (node-web-audio-api, 48 kHz, creek recipe): ~2.3 % of a core PER
//VOICE, HRTF or not — 32 voices are 75 % of the audio thread, 64 are 150 %. The cost is per-node
//block overhead, not arithmetic. The same DSP as one loop is ~0.14 % a voice: 256 voices ≈ 35 %.
//(Dante, 2026-10-05: "we really should have the budget to have an order of magnitude more sound".)
//
//WHAT IT RENDERS, per voice, exactly what RecipeVoice + SourceVoice do:
//   per layer   carrier table (colour, 8 s, ±3 % rate, random offset) → Web Audio biquad
//               (the SPEC's formulas: lowpass/highpass Q in dB, bandpass Q linear; detune from
//               the wobble table) → vca = amp + (amp·depth)·m(t), m from the flutter table
//   voice       Σ layers → lpf → hpf (the slot's, Q = 1 dB like a default BiquadFilter) → gain
//               → reverb send, and a PAN:
//                 BUSES    equal-power between the two nearest of 16 world-fixed directions,
//                          each one HRTF panner on the main thread (fixed cost, any voice count)
//                 DIRECT   the loudest few each get an output of their own and a real HRTF
//                          panner that follows them; a voice crossfades between bus and direct
//                 HEAD     head-locked voices (at the listener): centred, like an HRTF panner
//                          at the origin
//Tables are generated HERE with RecipeVoice's own algorithms (same statistics, not the same
//samples): shipping 11 modulators and 4 carriers across the thread boundary would be ~17 MB.
//
//Smoothing mirrors setTargetAtTime: layer targets τ 0.08 s (rates 0.25 s), slot params τ 0.02 s;
//amplitudes ramp linearly across each 128-sample block so nothing zippers.
//
//THE MODULE IS ONE FUNCTION and must stay self-contained (no references outside its body): the
//browser runs `(fn)(globalThis)` from a Blob URL inside the AudioWorkletGlobalScope; node tests
//call `fn({})` and get the DSP core without a worklet. See spatializer/RecipeBank for the main-
//thread half and the message format.

Echo.core = Echo.core || {};
Echo.core.worklet = Echo.core.worklet || {};

Echo.core.worklet.recipeBankModule = function(G){
  'use strict';

  var CARRIER_SEC = 8, CARRIER_RMS = 0.25;
  var MOD_SR = 8000, MOD_SEC = 32, MOD_BASE_HZ = 8;
  var TAU_LAYER = 0.08, TAU_RATE = 0.25, TAU_SLOT = 0.02;
  var HEADER = 10, PER_LAYER = 7;
  var COLOURS = { white: 0, pink: 1, brown: 2, blue: 3 };
  var TYPES = { lowpass: 0, highpass: 1, bandpass: 2 };

  function gauss(){
    var u = 1 - Math.random(), v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  //--- tables: RecipeVoice's fillCarrier / bandNoise / fillModulator, verbatim in effect ---
  function makeCarrier(colour, sr){
    var n = Math.floor(sr * CARRIER_SEC), d = new Float32Array(n), i, w;
    if(colour === 1){
      var b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for(i = 0; i < n; i++){
        w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520; b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
        d[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
      }
    } else if(colour === 2){
      var y = 0;
      for(i = 0; i < n; i++){ y = 0.9993 * y + (Math.random() * 2 - 1) * 0.02; d[i] = y; }
    } else if(colour === 3){
      var prev = 0;
      for(i = 0; i < n; i++){ w = Math.random() * 2 - 1; d[i] = w - prev; prev = w; }
    } else {
      for(i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    var m = 0; for(i = 0; i < n; i++) m += d[i]; m /= n;
    var s = 0; for(i = 0; i < n; i++){ d[i] -= m; s += d[i] * d[i]; }
    var k = CARRIER_RMS / (Math.sqrt(s / n) || 1);
    for(i = 0; i < n; i++) d[i] *= k;
    var x = Math.min(n >> 2, Math.floor(0.02 * (n / CARRIER_SEC)));
    for(i = 0; i < x; i++){ var a = i / x; d[n - x + i] = d[n - x + i] * (1 - a) + d[i] * a; }
    return d;
  }

  function makeModulator(q){
    var sharp = q / 10, n = MOD_SR * MOD_SEC, z = new Float32Array(n), d = new Float32Array(n), i;
    var a = Math.exp(-2 * Math.PI * MOD_BASE_HZ / MOD_SR), h = Math.exp(-2 * Math.PI * (MOD_BASE_HZ / 10) / MOD_SR);
    var l1 = 0, l2 = 0, hp = 0, prev = 0;
    for(i = 0; i < n; i++){
      l1 = a * l1 + (1 - a) * gauss(); l2 = a * l2 + (1 - a) * l1;
      hp = h * (hp + l2 - prev); prev = l2; z[i] = hp;
    }
    var m = 0, s = 0;
    for(i = 0; i < n; i++) m += z[i]; m /= n;
    for(i = 0; i < n; i++){ z[i] -= m; s += z[i] * z[i]; }
    var k = 1 / (Math.sqrt(s / n) || 1);
    for(i = 0; i < n; i++) z[i] *= k;
    if(!(sharp > 0)){ for(i = 0; i < n; i++) d[i] = Math.tanh(z[i]); }
    else {
      var kk = 1.6 * sharp, mm = 0;
      for(i = 0; i < n; i++){ d[i] = Math.exp(kk * z[i]); mm += d[i]; }
      mm /= n;
      for(i = 0; i < n; i++) d[i] = d[i] / mm - 1;
    }
    var x = Math.floor(0.25 * MOD_SR);
    for(i = 0; i < x; i++){ var b = i / x; d[n - x + i] = d[n - x + i] * (1 - b) + d[i] * b; }
    var s1 = 0;
    for(i = 0; i < n; i++) s1 += 1 + d[i];
    s1 /= n;
    if(s1 > 0) for(i = 0; i < n; i++) d[i] = (1 + d[i]) / s1 - 1;
    return d;
  }

  //--- biquad: the Web Audio spec's coefficients (normalised by a0) -----------------------
  function coeffs(c, type, f, Q, sr){
    var nyq = sr / 2;
    if(!(f > 0)) f = 1;
    if(f >= nyq) f = nyq * 0.999;
    var w0 = 2 * Math.PI * f / sr, cw = Math.cos(w0), sw = Math.sin(w0), alpha, b0, b1, b2;
    if(type === 2){
      alpha = sw / (2 * (Q > 1e-4 ? Q : 1e-4));
      b0 = alpha; b1 = 0; b2 = -alpha;
    } else {
      alpha = sw / (2 * Math.pow(10, Q / 20));
      if(type === 0){ b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
      else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    }
    var a0 = 1 + alpha;
    c.b0 = b0 / a0; c.b1 = b1 / a0; c.b2 = b2 / a0; c.a1 = -2 * cw / a0; c.a2 = (1 - alpha) / a0;
  }

  function Bank(sr, opts){
    opts = opts || {};
    this.sr = sr;
    this.buses = opts.buses || 16;
    this.direct = opts.direct || 0;
    this.voices = new Map();
    this.carriers = [];
    this.mods = [];
    this.scratch = new Float32Array(128);
    this.kLayer = 0; this.kRate = 0; this.kSlot = 0; this._n = 0;
  }

  Bank.prototype.carrier = function(c){ return this.carriers[c] || (this.carriers[c] = makeCarrier(c, this.sr)); };
  Bank.prototype.modulator = function(q){ return this.mods[q] || (this.mods[q] = makeModulator(q)); };

  function newBiq(){ return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, x1: 0, x2: 0, y1: 0, y2: 0 }; }

  //spec: { colour, sharp (0..10, or -1 = no flutter), wob (bool), filter }
  Bank.prototype._layer = function(spec, old){
    var c = COLOURS[spec.colour] !== undefined ? COLOURS[spec.colour] : 0;
    var L = {
      sig: spec.colour + '|' + spec.sharp + '|' + (spec.wob ? 'w' : '-') + '|' + spec.filter,
      car: this.carrier(c), pos: Math.random() * this.sr * CARRIER_SEC,
      step: 0.97 + Math.random() * 0.06,
      mod: spec.sharp >= 0 ? this.modulator(spec.sharp | 0) : null, mpos: Math.random() * MOD_SR * MOD_SEC,
      wob: spec.wob ? this.modulator(0) : null, wpos: Math.random() * MOD_SR * MOD_SEC,
      type: TYPES[spec.filter] !== undefined ? TYPES[spec.filter] : 2,
      bq: newBiq(),
      amp: 0, tAmp: 0, mAmp: 0, tMAmp: 0, fc: 1000, tFc: 1000, q: 1, tQ: 1,
      rate: 1, tRate: 1, cents: 0, tCents: 0, wRate: 0.3, tWRate: 0.3, fresh: true,
      cfc: -1, cq: -1
    };
    if(old){ L.fc = old.fc; L.q = old.q; }
    return L;
  };

  //THE INPUT. 'add' / 'layers' / 'del' change what exists; 'p' is the per-pump parameter
  //packet: [count, then per voice: id, gain, lpf, hpf, send, panA, wA, wB, direct, nLayers,
  //then per layer: amp, fc, q, modAmp, modRate, cents, wobRate].
  Bank.prototype.message = function(m){
    var V, i;
    if(m.t === 'add'){
      V = this.voices.get(m.id);
      if(!V){
        V = { id: m.id, head: !!m.head, layers: [], gain: 0, tGain: 0, lpf: 22050, tLpf: 22050, hpf: 10, tHpf: 10,
              send: 0, tSend: 0, panA: 0, wA: 1, wB: 0, tWA: 1, tWB: 0, direct: -1, mix: 0, tMix: 0,
              lp: newBiq(), hp: newBiq(), clp: -1, chp: -1, dying: false, fresh: true, fade: 0, fadeLeft: 0,
              w: new Float32Array(this.buses), tw: new Float32Array(this.buses), pan: new Float32Array(this.scratch.length) };
        this.voices.set(m.id, V);
      }
      V.dying = false; V.head = !!m.head;
      //A voice promoted out of VIRTUAL fades in over `fade` s rather than the slot's 20 ms:
      //it was already there, only quieter than 256 others, and must not pop in.
      if(m.fade > 0){ V.fade = m.fade; V.fadeLeft = m.fade; }
      this._setLayers(V, m.layers || []);
    } else if(m.t === 'layers'){
      V = this.voices.get(m.id);
      if(V) this._setLayers(V, m.layers || []);
    } else if(m.t === 'del'){
      V = this.voices.get(m.id);
      if(V){ V.dying = true; V.tGain = 0; if(m.fade > 0){ V.fade = m.fade; V.fadeLeft = m.fade; } }
    } else if(m.t === 'p'){
      this._params(m.buf);
    } else if(m.t === 'clear'){
      this.voices.clear();
    } else if(m.t === 'stop'){
      //The owner is done with this bank: drop everything and let the processor end (process()
      //returns false), or a disconnected worklet keeps rendering silence forever.
      this.voices.clear(); this.stopped = true;
    }
  };

  Bank.prototype._setLayers = function(V, specs){
    var out = [];
    for(var i = 0; i < specs.length; i++){
      var s = specs[i], have = V.layers[i];
      var sig = s.colour + '|' + s.sharp + '|' + (s.wob ? 'w' : '-') + '|' + s.filter;
      out.push(have && have.sig === sig ? have : this._layer(s, have));
    }
    V.layers = out;
  };

  Bank.prototype._params = function(b){
    var n = b[0] | 0, o = 1;
    for(var v = 0; v < n; v++){
      var V = this.voices.get(b[o] | 0), nl = b[o + 9] | 0;
      if(V && !V.dying){
        V.tGain = b[o + 1]; V.tLpf = b[o + 2]; V.tHpf = b[o + 3]; V.tSend = b[o + 4];
        //PAN TARGET over ALL buses, every one smoothed on its own. ⚠ Snapping the pair when the
        //nearest bus changed was only continuous for a slow drift: a source crossing a bus
        //boundary within one pump cut one bus off and started another — a click for anything
        //moving past you (measured: 60× the steady sample step for a source circling in 2 s).
        var pa = b[o + 5] | 0, NB = this.buses;
        V.tw.fill(0);
        V.tw[pa % NB] = b[o + 6]; V.tw[(pa + 1) % NB] += b[o + 7];
        V.panA = pa;
        //DIRECT OUTPUT. ⚠ Never move a voice to a different direct channel while it is still
        //sounding on its old one: that is a hard cut on one channel and a step on another — a
        //CLICK, and at a 30 Hz pump flip-flopping between near-ties it was chattering static
        //beside the river (Dante, round 5; measured 124× the steady sample step). So: fade off
        //the old channel (back onto the buses) first; only once it is clear take the new one.
        var d = b[o + 8] | 0;
        if(d >= 0){
          if(V.fresh){ V.direct = d; V.mix = 1; V.tMix = 1; }
          else if(d === V.direct){ V.tMix = 1; }
          else if(V.direct < 0 || V.mix < 1e-3){ V.direct = d; V.mix = 0; V.tMix = 1; }
          else V.tMix = 0;                                       //still on the old one: leave it first
        }
        else V.tMix = 0;
        if(V.fresh){ V.lpf = V.tLpf; V.hpf = V.tHpf; V.send = V.tSend; V.mix = V.tMix; V.w.set(V.tw); V.fresh = false; }
        var p = o + HEADER;
        for(var l = 0; l < nl && l < V.layers.length; l++, p += PER_LAYER){
          var L = V.layers[l];
          L.tAmp = b[p]; L.tFc = b[p + 1]; L.tQ = b[p + 2]; L.tMAmp = b[p + 3];
          L.tRate = b[p + 4]; L.tCents = b[p + 5]; L.tWRate = b[p + 6];
          if(L.fresh){ L.fc = L.tFc; L.q = L.tQ; L.rate = L.tRate; L.cents = L.tCents; L.wRate = L.tWRate; L.fresh = false; }
        }
      }
      o += HEADER + nl * PER_LAYER;
    }
  };

  function biq(c, x){
    var y = c.b0 * x + c.b1 * c.x1 + c.b2 * c.x2 - c.a1 * c.y1 - c.a2 * c.y2;
    c.x2 = c.x1; c.x1 = x; c.y2 = c.y1; c.y1 = y;
    return y;
  }

  //outs: { bus: [Float32Array × buses], rev: Float32Array, head: [L, R], direct: [Float32Array × direct] }
  //Every array is `n` long and is ACCUMULATED into (the caller zeroes them).
  Bank.prototype.process = function(outs, n){
    var sr = this.sr;
    if(n !== this._n){
      this._n = n;
      this.kLayer = 1 - Math.exp(-n / (sr * TAU_LAYER));
      this.kRate = 1 - Math.exp(-n / (sr * TAU_RATE));
      this.kSlot = 1 - Math.exp(-n / (sr * TAU_SLOT));
      if(this.scratch.length < n) this.scratch = new Float32Array(n);
    }
    var kL = this.kLayer, kR = this.kRate, kS = this.kSlot, buf = this.scratch, NB = this.buses;
    var modStep0 = MOD_SR / sr / MOD_BASE_HZ;
    var self = this, dead = null;
    this.voices.forEach(function(V){
      var i, l, j;
      for(j = 0; j < n; j++) buf[j] = 0;
      //--- layers ---
      for(l = 0; l < V.layers.length; l++){
        var L = V.layers[l];
        var a0 = L.amp, m0 = L.mAmp;
        L.amp += (L.tAmp - L.amp) * kL; L.mAmp += (L.tMAmp - L.mAmp) * kL;
        L.fc += (L.tFc - L.fc) * kL; L.q += (L.tQ - L.q) * kL; L.cents += (L.tCents - L.cents) * kL;
        L.rate += (L.tRate - L.rate) * kR; L.wRate += (L.tWRate - L.wRate) * kR;
        if(a0 < 1e-7 && L.amp < 1e-7 && L.tAmp < 1e-7){ continue; }   //silent layer: skip the work
        //Wobble: the filter's detune, read once a block (its content is a few Hz).
        var det = 0;
        if(L.wob){
          var wl = L.wob.length, wi = L.wpos | 0, wf = L.wpos - wi;
          det = L.cents * (L.wob[wi] + (L.wob[(wi + 1) % wl] - L.wob[wi]) * wf);
          L.wpos += n * modStep0 * L.wRate; if(L.wpos >= wl) L.wpos -= wl;
        }
        var f = L.fc * Math.pow(2, det / 1200);
        if(Math.abs(f - L.cfc) > 1e-3 * L.cfc || L.q !== L.cq){ coeffs(L.bq, L.type, f, L.q, sr); L.cfc = f; L.cq = L.q; }
        var car = L.car, cl = car.length, pos = L.pos, step = L.step, bq = L.bq;
        var mod = L.mod, ml = mod ? mod.length : 0, mpos = L.mpos, mstep = modStep0 * L.rate;
        var da = (L.amp - a0) / n, dm = (L.mAmp - m0) / n, a = a0, mm = m0;
        var b0 = bq.b0, b1 = bq.b1, b2 = bq.b2, A1 = bq.a1, A2 = bq.a2, x1 = bq.x1, x2 = bq.x2, y1 = bq.y1, y2 = bq.y2;
        for(j = 0; j < n; j++){
          var ci = pos | 0, x = car[ci] + (car[ci + 1 < cl ? ci + 1 : 0] - car[ci]) * (pos - ci);
          pos += step; if(pos >= cl) pos -= cl;
          var y = b0 * x + b1 * x1 + b2 * x2 - A1 * y1 - A2 * y2;
          x2 = x1; x1 = x; y2 = y1; y1 = y;
          a += da; mm += dm;
          var g = a;
          if(mod){
            var mi = mpos | 0, mv = mod[mi] + (mod[mi + 1 < ml ? mi + 1 : 0] - mod[mi]) * (mpos - mi);
            mpos += mstep; if(mpos >= ml) mpos -= ml;
            g += mm * mv;
          }
          buf[j] += y * g;
        }
        bq.x1 = x1; bq.x2 = x2; bq.y1 = y1; bq.y2 = y2;
        L.pos = pos; L.mpos = mpos;
      }
      //--- the slot: lpf → hpf → gain, send, pan ---
      V.lpf += (V.tLpf - V.lpf) * kS; V.hpf += (V.tHpf - V.hpf) * kS; V.send += (V.tSend - V.send) * kS;
      if(Math.abs(V.lpf - V.clp) > 1e-3 * V.clp){ coeffs(V.lp, 0, V.lpf, 1, sr); V.clp = V.lpf; }
      if(Math.abs(V.hpf - V.chp) > 1e-3 * V.chp){ coeffs(V.hp, 1, V.hpf, 1, sr); V.chp = V.hpf; }
      var g0 = V.gain;
      //Gain follows the slot at 20 ms — except during a fade (promotion, demotion, release),
      //which is an exponential with τ = fade/3, so it is ~95 % there at `fade` (setTargetAtTime's
      //convention, as SourceVoice.release uses).
      var kG = kS;
      if(V.fadeLeft > 0){ kG = 1 - Math.exp(-n / (sr * V.fade / 3)); V.fadeLeft -= n / sr; }
      V.gain += (V.tGain - V.gain) * kG;
      if(V.dying && V.gain < 1e-5){ (dead || (dead = [])).push(V.id); return; }
      var mx0 = V.mix;
      V.mix += (V.tMix - V.mix) * kS;
      //Faded off a direct output: let go of it (the main thread hands it to someone else).
      if(V.tMix === 0 && V.mix < 1e-4 && mx0 < 1e-4){ V.mix = 0; V.direct = -1; }
      var dg = (V.gain - g0) / n, gg = g0, dmx = (V.mix - mx0) / n, mx = mx0;
      var rev = outs.rev, send = V.send;
      var dir = V.direct >= 0 && outs.direct ? outs.direct[V.direct] : null;
      var hL = outs.head ? outs.head[0] : null, hR = outs.head ? outs.head[1] : null;
      var lp = V.lp, hp = V.hp, useHp = V.hpf > 12 || V.tHpf > 12;   //a 10 Hz highpass is a wire
      if(!useHp){ hp.x1 = hp.x2 = hp.y1 = hp.y2 = 0; }
      if(V.pan.length < n) V.pan = new Float32Array(n);
      var pan = V.pan;
      for(j = 0; j < n; j++){
        var s = biq(lp, buf[j]);
        if(useHp) s = biq(hp, s);
        gg += dg;
        s *= gg;
        if(rev) rev[j] += s * send;
        if(V.head){ if(hL){ hL[j] += s * 0.70710678; hR[j] += s * 0.70710678; } pan[j] = 0; continue; }
        mx += dmx;
        if(dir){ dir[j] += s * mx; pan[j] = s * (1 - mx); }
        else pan[j] = s;
      }
      if(V.head) return;
      //Into the buses: each weight ramps linearly across the block toward its smoothed target.
      var W = V.w, TW = V.tw;
      for(var c = 0; c < NB; c++){
        var w0 = W[c], w1 = w0 + (TW[c] - w0) * kS;
        if(w1 < 1e-6 && TW[c] === 0){ W[c] = 0; if(w0 < 1e-6) continue; w1 = 0; }
        W[c] = w1;
        var ob = outs.bus[c], dw = (w1 - w0) / n, w = w0;
        for(j = 0; j < n; j++){ w += dw; ob[j] += pan[j] * w; }
      }
    });
    if(dead) for(var d = 0; d < dead.length; d++) this.voices.delete(dead[d]);
  };

  Bank.HEADER = HEADER;
  Bank.PER_LAYER = PER_LAYER;

  //--- the processor (only inside an AudioWorkletGlobalScope) ------------------------------
  //Outputs: 0 = buses (N ch), 1 = reverb (1 ch), 2 = head (2 ch), 3 = direct (K ch, if any).
  if(G && typeof G.registerProcessor === 'function' && typeof G.AudioWorkletProcessor === 'function'){
    var Proc = class extends G.AudioWorkletProcessor {
      constructor(options){
        super(options);
        var po = (options && options.processorOptions) || {}, self = this;
        this.bank = new Bank(G.sampleRate, { buses: po.buses || 16, direct: po.direct || 0 });
        this.port.onmessage = function(e){
          var d = e.data;
          if(d && d.batch){ for(var i = 0; i < d.batch.length; i++) self.bank.message(d.batch[i]); }
          else self.bank.message(d);
        };
        this._outs = { bus: null, rev: null, head: null, direct: null };
      }
      process(inputs, outputs){
        var o = this._outs, i, c;
        o.bus = outputs[0]; o.rev = outputs[1] && outputs[1][0]; o.head = outputs[2];
        o.direct = outputs[3] && outputs[3].length ? outputs[3] : null;
        for(i = 0; i < outputs.length; i++) for(c = 0; c < outputs[i].length; c++) outputs[i][c].fill(0);
        var n = outputs[0] && outputs[0][0] ? outputs[0][0].length : 128;
        if(this.bank.stopped) return false;
        this.bank.process(o, n);
        return true;
      }
    };
    try { G.registerProcessor('echo-recipe-bank', Proc); } catch(e){ /* registered twice: fine */ }
  }

  return { Bank: Bank };
};

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.worklet.recipeBankModule; }
