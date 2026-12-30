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
//                 HEAD     voices at the listener (the wind on each ear): straight to a stereo
//                          bus, panned left/right; a voice that moves off crossfades to the above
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
  var HEADER = 10, PER_LAYER = 8;   //per layer: amp, fc, q, modAmp, modRate, cents, wobRate, mix (BLEND)
  var HEAD = -2;                    //in the packet's `direct` field
  var COLOURS = { white: 0, pink: 1, brown: 2, blue: 3 };
  var TYPES = { lowpass: 0, highpass: 1, bandpass: 2, none: 3 };

  function gauss(){
    var u = 1 - Math.random(), v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  //--- tables: RecipeVoice's fillCarrier / bandNoise / fillModulator, verbatim in effect ---
  function makeCarrier(colour, sr){
    var N = Math.floor(sr * CARRIER_SEC), x = Math.min(N >> 2, Math.floor(0.02 * sr));
    var n = N + x, d = new Float32Array(n), i, w;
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
    //THE WRAP: `x` extra samples blended into the START, so d[0] is what followed d[N−1] and the
    //loop runs on through it (RecipeVoice.fillCarrier has the reasoning). Equal power.
    for(i = 0; i < x; i++){ var th = i / x * Math.PI / 2; d[i] = d[N + i] * Math.cos(th) + d[i] * Math.sin(th); }
    d = d.slice(0, N); n = N;
    var m = 0; for(i = 0; i < n; i++) m += d[i]; m /= n;
    var s = 0; for(i = 0; i < n; i++){ d[i] -= m; s += d[i] * d[i]; }
    var k = CARRIER_RMS / (Math.sqrt(s / n) || 1);
    for(i = 0; i < n; i++) d[i] *= k;
    return d;
  }

  function makeModulator(q){
    var sharp = q / 10, N = MOD_SR * MOD_SEC, x = Math.floor(0.25 * MOD_SR), n = N + x, z = new Float32Array(n), d = new Float32Array(n), i;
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
    //The wrap again; linear, because a weighted average is what keeps m ≥ −1.
    for(i = 0; i < x; i++){ var b = i / x; d[i] = d[N + i] * (1 - b) + d[i] * b; }
    d = d.slice(0, N); n = N;
    var s1 = 0;
    for(i = 0; i < n; i++) s1 += 1 + d[i];
    s1 /= n;
    if(s1 > 0) for(i = 0; i < n; i++) d[i] = (1 + d[i]) / s1 - 1;
    return d;
  }

  //--- biquad: the Web Audio spec's coefficients (normalised by a0) -----------------------
  function coeffs(c, type, f, Q, sr){
    if(type === 3){ c.b0 = 1; c.b1 = c.b2 = c.a1 = c.a2 = 0; return; }   //'none': a wire (clip layers)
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

  //What about a layer needs a NEW layer object to change (everything else glides).
  function specSig(s){
    return (s.kind || 'noise') + '|' + (s.clip ? 'clip:' + s.clip + (s.play === 'loop' ? '@loop' : '') + '|' : '') + s.colour + '|' + s.sharp + '|' + (s.wob ? 'w' : '-') + '|' + s.filter +
           (s.group ? '|g:' + s.group : '') + (s.ev ? '|' + JSON.stringify(s.ev) : '');
  }

  //=== CLIPS: recorded water, as a grain walk ================================================
  //
  //WHY (round 9, Dante): synthesis matched every statistic of the recordings and still sounded like
  //"boiling grease" and "BAM BAM BAM". So a layer may play a REAL RECORDING instead of a noise table.
  //It is read as echo's GrainGraph walk: ~120 ms grains, half-overlapped under an EQUAL-POWER (sine)
  //window, each next grain drawn among those that sound like what follows the current one — the
  //clip's own sound, never an audible loop. Ported from core/texture/GrainGraph.next(): weighted draw
  //over the neighbours, never the grain we are on, a uniform jump at a dead end.
  //
  //A clip arrives ONCE per context ('clip' message, from RecipeBank), its RMS already normalised to a
  //noise carrier's (0.25) so a layer's `level` means the same for both. Until it lands the layer is
  //silent (RecipeBank plays the recipe's fallback layers meanwhile).
  function grainNext(C, cur){
    var n = C.count, k = C.k;
    if(cur < 0) return (Math.random() * n) | 0;
    var base = cur * k, total = 0, i, idx;
    for(i = 0; i < k; i++){ idx = C.nb[base + i]; if(idx >= 0 && idx < n && idx !== cur) total += C.wt ? (C.wt[base + i] || 0) : 1; }
    if(total <= 0){ var r = (Math.random() * (n - 1)) | 0; return r >= cur ? r + 1 : r; }
    var pick = Math.random() * total;
    for(i = 0; i < k; i++){
      idx = C.nb[base + i];
      if(idx < 0 || idx >= n || idx === cur) continue;
      pick -= C.wt ? (C.wt[base + i] || 0) : 1;
      if(pick <= 0) return idx;
    }
    for(i = k - 1; i >= 0; i--){ idx = C.nb[base + i]; if(idx >= 0 && idx < n && idx !== cur) return idx; }
    return cur;
  }

  //=== EVENTS: bubbles and plunges ==========================================================
  //
  //WHY. Water sound is BUBBLES (and bigger cavities) ringing as they are made, at a DENSITY set
  //by the flow. Recordings (breakwater/fit/targets.json): a trickle is separate events in every
  //band (kurtosis 24–216, 10–15 a second); a creek has FUSED into noise below 2 kHz (kurtosis
  //≈ 3.3) with only its smallest bubbles still popping out on top (12.8 at 8 kHz); rivers,
  //rapids and falls are fused throughout. Filtered noise is the dense limit; this is the sparse
  //end, and the same recipe moves between them as its rate rises (Dante's question, answered:
  //"the water moves so fast we can no longer distinguish the events").
  //
  //A BUBBLE (van den Doel 2005, "Physically-based models for liquid sounds"): a damped sine at
  //the Minnaert frequency f0 ≈ 3/r (r in m: 3 mm → 1 kHz, 0.5 mm → 6 kHz), damping
  //d = 0.13·f0 + 0.0072·f0^1.5 per second, rising in pitch as it rises: f(t) = f0·(1 + ξ·d·t).
  //Radii are drawn from p(r) ∝ r^−β between rMin and rMax (more small bubbles than big).
  //Each event carries the same ENERGY per unit amp whatever its size, scaled so the layer's
  //RMS is amp × 0.25 (a noise layer's carrier RMS) at 100 events/s; power ∝ rate.
  //
  //A PLUNGE (Dante: "like a bucket of water"): a cavity collapsing — a low damped tone whose
  //pitch DROPS (fPlunge … × (1 − drop)) — with a splash on top: a short burst of band-limited
  //noise rising and decaying with it (in the surf recording the highs rise 12 dB WITH the low),
  //and optionally a swarm of small bubbles after it.
  //
  //WHEN. Poisson at the layer's target rate (drivers: flow, depth, drop, …) and/or on a
  //TRIGGER: the target's trigger counter goes up (WaterLayer counts surge crests), one event
  //fires. Surf crashes when a-water's drawn wave breaks; a lake laps when its lap does.
  //
  //COST. A bubble is a two-pole resonator recursion (3 multiplies a sample); the chirp retunes it
  //every 32 samples. `maxLive` caps concurrent bubbles per layer: past it the oldest is dropped,
  //which is exactly where the noise layers (fused) carry the sound anyway.
  var EV_RETUNE = 32;
  function bubbleD(f0){ return 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5); }
  function drawRadius(ev, scale){
    //Inverse CDF of r^−β on [rMin, rMax] (β ≠ 1).
    var b = ev.sizeExp > 0 ? ev.sizeExp : 2, a = 1 - b, lo = Math.pow(ev.rMin, a), hi = Math.pow(ev.rMax, a);
    return Math.pow(lo + (hi - lo) * Math.random(), 1 / a) / (scale > 0 ? scale : 1);
  }

  //spec: { colour, sharp (0..10, or -1 = no flutter), wob (bool), filter }
  Bank.prototype._layer = function(spec, old){
    var c = COLOURS[spec.colour] !== undefined ? COLOURS[spec.colour] : 0;
    if(spec.kind === 'bubbles' || spec.kind === 'plunge'){
      return { sig: specSig(spec), kind: spec.kind, ev: spec.ev || {}, live: [], nextT: Math.random() * 0.2, trig: null,
               noise: this.carrier(0), amp: 0, tAmp: 0, fc: 1, tFc: 1, rate: 0, tRate: 0, tTrig: 0, fresh: true };
    }
    var L = {
      clip: spec.clip || null, gA: null, gB: null, gCur: -1, gPhase: 0, rateC: 1,
      play: spec.play === 'loop' ? 'loop' : 'walk', lpos: -1, prev: null,
      clip2: spec.clip2 || null, lpos2: -1, prev2: null, mixC: 0, tMixC: 0, c2buf: null,
      sig: specSig(spec),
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
  //`direct` is an output ≥ 0, −1 for the buses, or HEAD (−2): the voice is at the listener, and
  //wA / wB are its LEFT and RIGHT gains instead of a bus pair.
  Bank.prototype.message = function(m){
    var V, i;
    if(m.t === 'add'){
      V = this.voices.get(m.id);
      if(!V){
        V = { id: m.id, head: 0, tHead: 0, hL: 0, hR: 0, tHL: 0, tHR: 0, layers: [], gain: 0, tGain: 0, lpf: 22050, tLpf: 22050, hpf: 10, tHpf: 10,
              send: 0, tSend: 0, panA: 0, wA: 1, wB: 0, tWA: 1, tWB: 0, direct: -1, mix: 0, tMix: 0,
              lp: newBiq(), hp: newBiq(), clp: -1, chp: -1, dying: false, fresh: true, fade: 0, fadeLeft: 0,
              w: new Float32Array(this.buses), tw: new Float32Array(this.buses), pan: new Float32Array(this.scratch.length) };
        this.voices.set(m.id, V);
      }
      V.dying = false;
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
    } else if(m.t === 'clip'){
      //{ name, pcm Float32Array (RMS-normalised), grainN, hopN (samples at this rate), count, k, nb Int16Array, wt Uint8Array }
      this.clips = this.clips || {};
      if(m.loop){ this.clips[m.name] = { pcm: m.pcm, loop: true }; return; }
      var w = new Float32Array(m.grainN);
      //EQUAL-POWER grain window (sine = √periodic-Hann: w_A² + w_B² = 1 at hop N/2). The walk joins
      //grains from DIFFERENT places, which are uncorrelated, so power — not amplitude — must be kept
      //constant across each overlap; a Hann (amplitude-complementary) window lost ~1.25 dB there.
      for(i = 0; i < m.grainN; i++) w[i] = Math.sin(Math.PI * i / m.grainN);
      this.clips[m.name] = { pcm: m.pcm, grainN: m.grainN, hopN: m.hopN, count: m.count, k: m.k, nb: m.nb, wt: m.wt, win: w };
    } else if(m.t === 'unclip'){
      //RecipeBank evicts a clip no voice has used for a while (a 60 s loop is ~11 MB of float PCM).
      if(this.clips) delete this.clips[m.name];
    } else if(m.t === 'clear'){
      this.voices.clear();
    } else if(m.t === 'stop'){
      //The owner is done with this bank: drop everything and let the processor end (process()
      //returns false), or a disconnected worklet keeps rendering silence forever.
      this.voices.clear(); this.stopped = true;
    }
  };

  //FLUTTER GROUPS. Layers naming the same `group` swell TOGETHER: they start their modulators at
  //one shared position, and with the same table (sharpness) and rate they read the identical
  //stream. A waterfall swells across its whole spectrum at once (recording: envelope correlation
  //0.36 between octaves), where independent layers made a flat, "small" wash (0.0).
  Bank.prototype._setLayers = function(V, specs){
    var out = [], groups = V.groups || (V.groups = {});
    for(var i = 0; i < specs.length; i++){
      var s = specs[i], have = V.layers[i];
      if(have && have.sig === specSig(s)){ this._slot2(have, have, s.clip2 || null); out.push(have); continue; }
      var L = this._layer(s, have);
      if(have && have.clip && have.play === 'loop' && L.play === 'loop' && have.clip !== L.clip && have.lpos >= 0){
        //A VARIANT switch: the old loop fades out under the new one (see LOOP CLIPS), at its level.
        L.prev = { clip: have.clip, pos: have.lpos, t: 0 };
        L.amp = have.amp; L.tAmp = have.tAmp; L.rateC = have.rateC;
      }
      if(have && have.play === 'loop' && L.play === 'loop'){ L.mixC = have.mixC; L.tMixC = have.tMixC; L.fresh = false; this._slot2(L, have, s.clip2 || null); }
      if(s.group && L.mod){
        if(groups[s.group] === undefined) groups[s.group] = Math.random() * MOD_SR * MOD_SEC;
        L.mpos = groups[s.group];
        for(var j = 0; j < out.length; j++) if(out[j].group === s.group && out[j].mod){ L.mpos = out[j].mpos; break; }
        L.group = s.group;
      }
      out.push(L);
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
        var pa = b[o + 5] | 0, NB = this.buses, d = b[o + 8] | 0;
        if(d === HEAD){
          V.tHead = 1; V.tHL = b[o + 6]; V.tHR = b[o + 7];
          if(V.head === 0){ V.hL = V.tHL; V.hR = V.tHR; }        //silent there until now: no glide from a stale pan
        } else {
          V.tHead = 0;
          V.tw.fill(0);
          V.tw[pa % NB] = b[o + 6]; V.tw[(pa + 1) % NB] += b[o + 7];
          if(V.head === 1) V.w.set(V.tw);                        //likewise for the buses
        }
        V.panA = pa;
        //DIRECT OUTPUT. ⚠ Never move a voice to a different direct channel while it is still
        //sounding on its old one: that is a hard cut on one channel and a step on another — a
        //CLICK, and at a 30 Hz pump flip-flopping between near-ties it was chattering static
        //beside the river (Dante, round 5; measured 124× the steady sample step). So: fade off
        //the old channel (back onto the buses) first; only once it is clear take the new one.
        if(d >= 0){
          if(V.fresh){ V.direct = d; V.mix = 1; V.tMix = 1; }
          else if(d === V.direct){ V.tMix = 1; }
          else if(V.direct < 0 || V.mix < 1e-3){ V.direct = d; V.mix = 0; V.tMix = 1; }
          else V.tMix = 0;                                       //still on the old one: leave it first
        }
        else V.tMix = 0;
        if(V.fresh){ V.lpf = V.tLpf; V.hpf = V.tHpf; V.send = V.tSend; V.mix = V.tMix; V.w.set(V.tw); V.head = V.tHead; V.hL = V.tHL; V.hR = V.tHR; V.fresh = false; }
        var p = o + HEADER;
        for(var l = 0; l < nl && l < V.layers.length; l++, p += PER_LAYER){
          var L = V.layers[l];
          if(L.ev){
            //Event layer: amp, fc (here a PITCH SCALE: target fc / the layer's own fc), rate
            //(events/s), trigger counter.
            L.tAmp = b[p]; L.tFc = b[p + 1]; L.tRate = b[p + 4]; L.tTrig = b[p + 6];
            if(L.fresh){ L.amp = L.tAmp; L.fc = L.tFc; L.rate = L.tRate; L.trig = L.tTrig; L.fresh = false; }
            continue;
          }
          L.tAmp = b[p]; L.tFc = b[p + 1]; L.tQ = b[p + 2]; L.tMAmp = b[p + 3];
          L.tRate = b[p + 4]; L.tCents = b[p + 5]; L.tWRate = b[p + 6];
          if(L.clip){ L.tRateC = b[p + 6] > 0 ? b[p + 6] : 1; if(L.fresh) L.rateC = L.tRateC;
                      L.tMixC = b[p + 7] > 0 ? (b[p + 7] < 1 ? b[p + 7] : 1) : 0; if(L.fresh) L.mixC = L.tMixC; }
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
        if(L.ev){ self._events(L, buf, n, kL); continue; }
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
        //Source: a CLIP's grain walk (filled into this.clipBuf for the block), else the noise carrier.
        var C = L.clip && self.clips ? self.clips[L.clip] : null, cb = null;
        if(L.clip){
          if(!C) continue;                                   //not loaded yet: silent (fallback layers cover it)
          cb = L.play === 'loop' ? self._loopBlock(L, C, n) : self._clipBlock(L, C, n);
        }
        var car = L.car, cl = car ? car.length : 1, pos = L.pos, step = L.step, bq = L.bq;
        var mod = L.mod, ml = mod ? mod.length : 0, mpos = L.mpos, mstep = modStep0 * L.rate;
        var da = (L.amp - a0) / n, dm = (L.mAmp - m0) / n, a = a0, mm = m0;
        var b0 = bq.b0, b1 = bq.b1, b2 = bq.b2, A1 = bq.a1, A2 = bq.a2, x1 = bq.x1, x2 = bq.x2, y1 = bq.y1, y2 = bq.y2;
        for(j = 0; j < n; j++){
          var x;
          if(cb) x = cb[j];
          else { var ci = pos | 0; x = car[ci] + (car[ci + 1 < cl ? ci + 1 : 0] - car[ci]) * (pos - ci); pos += step; if(pos >= cl) pos -= cl; }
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
      //HEAD share: 1 = all on the stereo head bus, 0 = all on the buses/direct, smoothed between.
      var h0 = V.head, L0 = V.hL, R0 = V.hR;
      V.head += (V.tHead - V.head) * kS; if(Math.abs(V.tHead - V.head) < 1e-4) V.head = V.tHead;
      V.hL += (V.tHL - V.hL) * kS; V.hR += (V.tHR - V.hR) * kS;
      var onHead = h0 > 0 || V.head > 0, allHead = h0 === 1 && V.head === 1;
      var hh = h0, dh = (V.head - h0) / n, gL = L0, dL = (V.hL - L0) / n, gR = R0, dR = (V.hR - R0) / n;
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
        mx += dmx;
        if(onHead){
          hh += dh; gL += dL; gR += dR;
          if(hL){ hL[j] += s * hh * gL; hR[j] += s * hh * gR; }
          if(allHead) continue;
          s *= 1 - hh;
        }
        if(dir){ dir[j] += s * mx; pan[j] = s * (1 - mx); }
        else pan[j] = s;
      }
      if(allHead) return;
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

  //Spawn and render one event layer's events into `buf` (accumulating).
  Bank.prototype._events = function(L, buf, n, kL){
    var sr = this.sr, ev = L.ev, i, j;
    L.amp += (L.tAmp - L.amp) * kL; L.fc += (L.tFc - L.fc) * kL; L.rate += (L.tRate - L.rate) * kL;
    var amp = L.amp, scale = L.fc > 0 ? L.fc : 1;
    //--- spawn: Poisson arrivals across this block, plus one per trigger step ---
    var starts = this._starts || (this._starts = []); starts.length = 0;
    if(L.rate > 1e-3 && amp > 1e-7){
      while(L.nextT < n / sr){ starts.push(Math.max(0, Math.floor(L.nextT * sr))); L.nextT += -Math.log(1 - Math.random()) / L.rate; }
    } else if(L.nextT < n / sr) L.nextT = n / sr + Math.random() * 0.1;
    L.nextT -= n / sr;
    if(L.trig === null) L.trig = L.tTrig;
    var steps = Math.min(4, Math.max(0, Math.round(L.tTrig - L.trig)));
    for(i = 0; i < steps; i++) starts.push(0);
    L.trig = L.tTrig;
    var maxLive = ev.maxLive > 0 ? ev.maxLive : 48;
    for(i = 0; i < starts.length && amp > 1e-7; i++){
      if(L.kind === 'bubbles') this._bubble(L, drawRadius(ev, scale), amp * (ev.gain || 1), starts[i], ev);
      else this._plunge(L, amp, scale, starts[i], ev);
      while(L.live.length > maxLive) L.live.shift();
    }
    //--- render ---
    var live = L.live, keep = 0;
    for(i = 0; i < live.length; i++){
      var e = live[i];
      if(e.at >= n){ e.at -= n; live[keep++] = e; continue; }   //not started yet (a delayed swarm bubble)
      if(e.type === 0){                                    //a resonator: bubble or plunge thump
        var y1 = e.y1, y2 = e.y2, c1 = e.c1, c2 = e.c2, t = e.t;
        for(j = e.at; j < n; j++){
          var y = c1 * y1 - c2 * y2; y2 = y1; y1 = y;
          buf[j] += y2;
          if(++t % EV_RETUNE === 0){
            //Chirp: retune ω, keep ρ; scale the state so amplitude stays continuous.
            var f = e.f0 * (1 + e.sl * t / sr); if(f < 20) f = 20; if(f > sr * 0.45) f = sr * 0.45;
            c1 = 2 * e.rho * Math.cos(2 * Math.PI * f / sr);
          }
        }
        e.y1 = y1; e.y2 = y2; e.c1 = c1; e.t = t; e.at = 0;
        if(Math.abs(y1) + Math.abs(y2) > e.floor || t < e.minT) live[keep++] = e;
      } else {                                             //a splash: noise burst through a bandpass
        var car = e.car || L.noise, cl = car.length, pos = e.pos, bq = e.bq, env1 = e.e1, env2 = e.e2, kd = e.kd, ka = e.ka, A = e.A;
        for(j = e.at; j < n; j++){
          var x = car[pos | 0]; pos += 1; if(pos >= cl) pos -= cl;
          var yy = bq.b0 * x + bq.b1 * bq.x1 + bq.b2 * bq.x2 - bq.a1 * bq.y1 - bq.a2 * bq.y2;
          bq.x2 = bq.x1; bq.x1 = x; bq.y2 = bq.y1; bq.y1 = yy;
          env1 *= kd; env2 *= ka;
          buf[j] += yy * A * (env1 - env2);
        }
        e.pos = pos; e.e1 = env1; e.e2 = env2; e.at = 0;
        if(env1 > 1e-4) live[keep++] = e;
      }
    }
    live.length = keep;
  };

  //BLEND's second slot: carry it over from `from` (the layer this one replaces, or itself), and when
  //its clip changes, crossfade the old one out under the new one exactly as slot 0 does.
  Bank.prototype._slot2 = function(L, from, want){
    var had = from.clip2, pos = from.lpos2;
    if(had === want){ L.clip2 = had; L.lpos2 = pos; L.prev2 = from.prev2; return; }
    L.clip2 = want; L.lpos2 = -1;
    L.prev2 = had && pos >= 0 ? { clip: had, pos: pos, t: 0 } : null;
  };

  //=== LOOP CLIPS (WaterSounds, 2026-11-21) ===================================================
  //A `play: 'loop'` clip is a seamless loop (60 s, its end crossfaded into its start when it was
  //made) whose structure IS the sound: whole waves running up and draining back, simulation-timed.
  //A grain walk would shred it into the short-cut texture that sounded like "a hand stirring
  //water", so it is read straight through, wrapping, from a random start per voice (two voices on
  //one clip do not phase). When the bank switches the layer to another VARIANT (the drivers moved:
  //more wind, a faster stream) the old clip keeps playing under the new one and the two cross
  //over LOOP_XF_SEC, equal power (different recordings are uncorrelated).
  var LOOP_XF_SEC = 2.0;
  //Read `n` samples of a loop at rate r from *pos (wrapping) into out, with an optional old clip V
  //crossfading out under it over LOOP_XF_SEC. Returns the new position.
  Bank.prototype._readLoop = function(pcm, pos, r, n, out, V){
    var P = pcm.length, j;
    if(pos < 0) pos = Math.random() * P;
    for(j = 0; j < n; j++){
      var ip = pos | 0, fr = pos - ip, a = pcm[ip], b = pcm[ip + 1 < P ? ip + 1 : 0];
      out[j] = a + (b - a) * fr;
      pos += r; if(pos >= P) pos -= P;
    }
    if(V){
      var Cp = this.clips && this.clips[V.clip], XF = LOOP_XF_SEC * this.sr;
      if(!Cp || V.t >= XF){ V.done = true; }
      else {
        var pp = Cp.pcm, Pp = pp.length, q = V.pos;
        for(j = 0; j < n; j++){
          var th = Math.min(1, (V.t + j) / XF) * Math.PI / 2;
          var iq = q | 0, fq = q - iq, c0 = pp[iq], c1 = pp[iq + 1 < Pp ? iq + 1 : 0];
          out[j] = out[j] * Math.sin(th) + (c0 + (c1 - c0) * fq) * Math.cos(th);
          q += r; if(q >= Pp) q -= Pp;
        }
        V.pos = q; V.t += n;
      }
    }
    return pos;
  };
  Bank.prototype._loopBlock = function(L, C, n){
    var out = L.cbuf && L.cbuf.length >= n ? L.cbuf : (L.cbuf = new Float32Array(Math.max(n, 128)));
    L.rateC += ((L.tRateC || 1) - L.rateC) * 0.05;
    var r = L.rateC > 0.5 ? (L.rateC < 2 ? L.rateC : 2) : 0.5;
    L.lpos = this._readLoop(C.pcm, L.lpos, r, n, out, L.prev);
    if(L.prev && L.prev.done) L.prev = null;
    //BLEND: the second-nearest variant, equal power against the first (uncorrelated recordings).
    var m0 = L.mixC;
    L.mixC += (L.tMixC - L.mixC) * (this.kLayer || 0.05);
    var C2 = L.clip2 && this.clips ? this.clips[L.clip2] : null;
    if(!C2 || (m0 < 1e-4 && L.mixC < 1e-4)){
      if(m0 > 1e-4 || L.mixC > 1e-4){
        //slot 2 not loaded but weighted: keep slot 0 at full rather than dip
      }
      return out;
    }
    var o2 = L.c2buf && L.c2buf.length >= n ? L.c2buf : (L.c2buf = new Float32Array(Math.max(n, 128)));
    L.lpos2 = this._readLoop(C2.pcm, L.lpos2, r, n, o2, L.prev2);
    if(L.prev2 && L.prev2.done) L.prev2 = null;
    var dm = (L.mixC - m0) / n, m = m0, H = Math.PI / 2;
    for(var j = 0; j < n; j++){
      m += dm;
      out[j] = out[j] * Math.cos(m * H) + o2[j] * Math.sin(m * H);
    }
    return out;
  };

  //One block of a clip layer's grain walk into a scratch buffer: two half-overlapped Hann grains,
  //each reading the clip at the layer's playback rate; a new grain starts every hop.
  Bank.prototype._clipBlock = function(L, C, n){
    var out = L.cbuf && L.cbuf.length >= n ? L.cbuf : (L.cbuf = new Float32Array(Math.max(n, 128)));
    var N = C.grainN, H = C.hopN, pcm = C.pcm, P = pcm.length, win = C.win;
    L.rateC += ((L.tRateC || 1) - L.rateC) * 0.05;
    var r = L.rateC > 0.25 ? (L.rateC < 4 ? L.rateC : 4) : 0.25;
    if(!L.gA){
      L.gCur = grainNext(C, -1);
      L.gA = { pos: L.gCur * C.hopN, t: 0 };
      L.gB = { pos: grainNext(C, L.gCur) * C.hopN, t: H };         //the second grain is half way in
      L.gPhase = 0;
    }
    for(var j = 0; j < n; j++){
      var y = 0, g;
      for(var q = 0; q < 2; q++){
        g = q ? L.gB : L.gA;
        if(g.t < N){
          var ip = g.pos | 0, fr = g.pos - ip, a = pcm[ip < P ? ip : P - 1], b2 = pcm[ip + 1 < P ? ip + 1 : P - 1];
          y += (a + (b2 - a) * fr) * win[g.t];
          g.pos += r; g.t++;
        }
      }
      out[j] = y;
      if(++L.gPhase >= H){
        //Hop: the grain that has finished restarts as the NEXT grain of the walk.
        L.gPhase = 0;
        L.gCur = grainNext(C, L.gCur);
        g = L.gA.t >= N ? L.gA : L.gB;
        g.pos = L.gCur * C.hopN; g.t = 0;
        if(g.pos + N * r >= P) g.pos = Math.max(0, P - 1 - N * r);
      }
    }
    return out;
  };

  //A resonator event: amplitude A·ρ^n·sin(ω n), started at sample `at` of this block.
  function resonator(sr, f0, d, A, slope, at){
    var rho = Math.exp(-d / sr), w = 2 * Math.PI * f0 / sr;
    return { type: 0, f0: f0, sl: slope, rho: rho, c1: 2 * rho * Math.cos(w), c2: rho * rho,
             y1: A * rho * Math.sin(w), y2: 0, t: 0, at: at, floor: Math.abs(A) * 1e-3, minT: 64 };
  }
  Bank.prototype._bubble = function(L, r, amp, at, ev){
    var f0 = 3 / r, d = bubbleD(f0) * (ev.decay > 0 ? ev.decay : 1);
    if(f0 > this.sr * 0.45) return;
    //Same energy per unit amp whatever the size: RMS = amp·0.25 at 100 events/s (header).
    L.live.push(resonator(this.sr, f0, d, amp * 0.05 * Math.sqrt(d), (ev.chirp == null ? 0.1 : ev.chirp) * d, at));
  };
  Bank.prototype._plunge = function(L, amp, scale, at, ev){
    var sr = this.sr, size = 0.6 + 0.8 * Math.random();
    //The cavity: a low tone that falls in pitch as it collapses.
    var f0 = (ev.fPlunge || 120) * scale / size, tau = (ev.thumpSec || 0.25) * size;
    var drop = ev.drop == null ? 0.35 : ev.drop;
    //Peak ≈ amp (a plunge is one loud event, not a density); pitch falls by `drop` over τ.
    var d = 1 / tau, A = amp * (ev.thump == null ? 1 : ev.thump) * size;
    if(A > 0) L.live.push(resonator(sr, f0, d, A, -drop / tau, at));
    //NOISE BURSTS: `bursts: [{ colour, filter, fc, q, attackSec, sec, mix }]` — e.g. a surf crash is a
    //brown low RUMBLE and a pink CRASH, both noise (round 8: a tonal thump under a white splash
    //sounded like "little drums with hisses at the end"). Without `bursts`, the classic single
    //splash: white, bandpassed, 4 ms attack.
    var bursts = ev.bursts || [{ colour: 'white', filter: 'bandpass', fc: ev.splashFc || 1500, q: ev.splashQ || 0.8,
                                 attackSec: 0.004, sec: ev.splashSec || 0.18, mix: ev.splash == null ? 0.7 : ev.splash }];
    for(var bi = 0; bi < bursts.length; bi++){
      var B = bursts[bi]; if(!(B.mix > 0)) continue;
      var bq = newBiq(), car = this.carrier(COLOURS[B.colour] !== undefined ? COLOURS[B.colour] : 0);
      coeffs(bq, TYPES[B.filter] !== undefined ? TYPES[B.filter] : 2, (B.fc || 1500) * scale, B.q || 0.8, sr);
      var ss = (B.sec || 0.2) * size, att = Math.max(0.001, B.attackSec || 0.004);
      L.live.push({ type: 1, bq: bq, car: car, pos: Math.random() * (car.length - 1), A: amp * B.mix * size * 2.5,
                    e1: 1, e2: 1, kd: Math.exp(-1 / (ss * sr)), ka: Math.exp(-1 / (att * sr)), at: at });
    }
    //The swarm: small bubbles bursting out over the splash.
    var nSw = ev.swarm | 0;
    for(var i = 0; i < nSw; i++){
      var sAt = at + Math.floor(Math.random() * sr * 0.15);   //scattered over 150 ms (events may start late)
      this._bubble(L, drawRadius({ rMin: ev.swarmRMin || 0.0008, rMax: ev.swarmRMax || 0.004, sizeExp: 2.5 }, scale),
                   amp * (ev.swarmGain == null ? 0.5 : ev.swarmGain), sAt, ev);
    }
  };

  Bank.HEADER = HEADER;
  Bank.PER_LAYER = PER_LAYER;
  Bank.HEAD = HEAD;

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
