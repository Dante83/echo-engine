//spatializer/RecipeBank — the main-thread half of the recipe worklet (core/worklet/recipe-bank-
//module): an ORDER OF MAGNITUDE more wind and water voices than the node graph can afford.
//
//THE BUDGET, measured (see the module's header): a RecipeVoice costs ~2.3 % of an audio core,
//the same DSP in the worklet ~0.14 %. So every 'recipe' texture the Engine is asked to spawn
//comes here instead of to the VoicePool, and:
//
//  RECORDS     every recipe source is a cheap record (its descriptor, its last resolved slot).
//              There is no cap on records beyond the adapter's source ids.
//  VIRTUAL     each pump the records are ranked by resolved gain and only the loudest `voices`
//              (default 256) are RENDERED; the rest are virtual — alive, silent, free — and come
//              back when they are loud enough. A rendered voice ranks at +6 dB (hysteresis), so
//              two near-equal sources do not trade places every frame.
//  DIRECT      of the rendered, the loudest `direct` (default 12) non-head voices each get a
//              real HRTF panner that follows them (elevation and all); everyone else is panned
//              into a ring of `buses` (16) world-fixed HRTF panners. A voice crossfades between
//              the two, and a direct output is not handed to a new voice until the old one has
//              faded off it.
//  HEAD        voices at the listener go to a stereo bus, panned left/right by which side of the
//              head they sit on (the wind on each ear). Decided every frame, not at spawn: a
//              voice that starts beside you and moves off crossfades onto the panners.
//
//THE FRAME. Positions arrive listener-local in WORLD axes (Emitter: listener at the origin; the
//AudioListener carries the head's orientation). So the bus panners sit at fixed world
//directions around the origin and never move, and HRTF still renders them relative to the head.
//
//Parameters cross to the worklet as ONE packed Float32Array per pump (≤ 30 Hz; the worklet
//smooths everything). Layer targets come from the recipe's own model (WindRecipe / WaterRecipe
//.targets) exactly as RecipeVoice.update computes them.
//
//Async by nature: addModule has to finish before anything renders. Until `ready`, Engine keeps
//recipe spawns pending (returns null → the adapter retries), so nothing starts on the old path
//and then has to migrate.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  var PUMP_SEC = 1 / 30;
  var HYSTERESIS = 2;          //a rendered voice ranks at ×2 amplitude (+6 dB)
  var MIN_GAIN = 1e-4;         //−80 dB: below this a record is not worth a voice
  var DIRECT_RELEASE_SEC = 0.15;
  var BUS_DIST_M = 10;
  var HEAD_M = 0.5, HEAD_LEAVE_M = 0.6;   //in / out radius, so one hovering at the edge does not flip
  var HEAD_OUT = -2;                      //the worklet's HEAD: goes in the packet's `direct` field
  //A SWAP across the render line (virtual ↔ rendered) is a crossfade, not a cut: the voice that
  //loses its place fades out over this, the one that gains it fades in over it. A source that
  //actually leaves (Engine.free) keeps its own short release.
  var SWAP_FADE_SEC = 0.4;

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }

  //`clipName`: the clip this layer plays now — L.clip, or for a VARIANT layer (L.clips) the one the
  //bank picked for this voice's drivers (see VARIANTS below).
  //`clip2`: a VARIANT layer's second slot (BLEND below), mixed in the worklet by the packet's mix weight.
  function signatureOf(L, clipName, clip2){
    var f = L.flutter, w = L.wobble, E = L.events;
    if(L.clip || L.clips){
      return { kind: 'noise', clip: String(clipName || L.clip || ''), clip2: clip2 || undefined, play: L.play === 'loop' ? 'loop' : undefined,
               colour: 'white', filter: L.filter || 'none',
               sharp: f && +f.depth > 0 ? Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10) : -1, wob: false,
               group: f && +f.depth > 0 && f.group ? String(f.group) : undefined };
    }
    if(E){
      //An EVENT layer (bubbles / plunge): its static parameters travel in the spec.
      var ev = {}, k;
      for(k in E) if(E.hasOwnProperty(k) && k !== 'kind' && k !== 'rate' && k !== 'rateLaw' && k !== 'trigger') ev[k] = E[k];
      return { kind: E.kind === 'plunge' ? 'plunge' : 'bubbles', ev: ev, colour: 'white', sharp: -1, wob: false, filter: 'none' };
    }
    return {
      group: f && +f.depth > 0 && f.group ? String(f.group) : undefined,
      colour: L.noise === 'pink' || L.noise === 'brown' || L.noise === 'blue' ? L.noise : 'white',
      sharp: f && +f.depth > 0 ? Math.round(Math.max(0, Math.min(1, +f.sharp || 0)) * 10) : -1,
      wob: !!(w && +w.cents > 0),
      filter: L.filter || 'bandpass'
    };
  }
  //clip2 is in the KEY (so a change is sent) but not in the worklet's specSig (so the layer is kept
  //and only its second slot crossfades).
  function sigKey(s){ return (s.kind || 'noise') + '|' + (s.clip ? 'clip:' + s.clip + (s.play === 'loop' ? '@loop' : '') + (s.clip2 ? '+' + s.clip2 : '') + '|' : '') + s.colour + '|' + s.sharp + '|' + (s.wob ? 'w' : '-') + '|' + s.filter + (s.group ? '|g:' + s.group : '') + (s.ev ? '|' + JSON.stringify(s.ev) : ''); }

  //opts: { voices, direct, buses, moduleUrl (else a Blob URL of the module), destinationBuses }
  function RecipeBank(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.buses = buses;
    this.maxVoices = opts.voices > 0 ? opts.voices | 0 : 256;
    //Direct panners: ~0.65 % of an audio core EACH (measured, Chrome and node alike: 128 voices at
    //0 / 12 / 24 / 32 direct = 31 / 39 / 47 / 54 %). ⚠ Capped at 32: they share ONE worklet output
    //and Web Audio allows at most 32 channels per output — asking for 48 throws in the
    //AudioWorkletNode constructor and the whole bank falls back to node voices.
    this.nDirect = Math.min(32, opts.direct >= 0 ? opts.direct | 0 : 24);
    this.nBuses = opts.buses > 0 ? opts.buses | 0 : 16;
    this.records = Object.create(null);   //sourceId → record
    this.ready = false;
    this.failed = null;
    this.node = null;
    this._right = { x: 1, y: 0, z: 0 };    //the listener's right ear, world axes (setOrientation)
    this._lastPump = -Infinity;
    this._pending = [];                    //structural messages for the next post
    this._directOwner = [];                //direct slot → record (or null)
    this._directFreeAt = [];               //direct slot → ctx time it may be reused
    this._tgt = {};
    var self = this;
    this.whenReady = this._load(opts.moduleUrl).then(function(){ self._build(); self.ready = true; return self; },
      function(e){ self.failed = e; console.warn('[echo] recipe bank unavailable, wind/water fall back to node voices:', e && e.message || e); return null; });
  }

  RecipeBank.supported = function(ctx){
    return !!(ctx && ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined' && Echo.core.worklet && Echo.core.worklet.recipeBankModule);
  };

  RecipeBank.prototype._load = function(url){
    var ctx = this.ctx;
    if(!url){
      var src = '(' + Echo.core.worklet.recipeBankModule.toString() + ')(globalThis);';
      url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
    }
    //One module per context, however many banks ask.
    if(!ctx.__echoBankModule) ctx.__echoBankModule = ctx.audioWorklet.addModule(url);
    return ctx.__echoBankModule;
  };

  RecipeBank.prototype._build = function(){
    var ctx = this.ctx, N = this.nBuses, K = this.nDirect, i;
    var counts = [N, 1, 2];
    if(K > 0) counts.push(K);
    this.node = new AudioWorkletNode(ctx, 'echo-recipe-bank', {
      numberOfInputs: 0, numberOfOutputs: counts.length, outputChannelCount: counts,
      processorOptions: { buses: N, direct: K }
    });
    function panner(x, y, z){
      var p = ctx.createPanner();
      p.panningModel = 'HRTF'; p.distanceModel = 'inverse'; p.rolloffFactor = 0;
      if(p.positionX){ p.positionX.value = x; p.positionY.value = y; p.positionZ.value = z; }
      else p.setPosition(x, y, z);
      return p;
    }
    //Buses: azimuth k·2π/N, 0 = −Z (ahead at rest), clockwise toward +X — the same angle the
    //pan law below uses.
    var split = ctx.createChannelSplitter(N);
    this.node.connect(split, 0);
    this.busPanners = [];
    for(i = 0; i < N; i++){
      var az = i * 2 * Math.PI / N;
      var p = panner(Math.sin(az) * BUS_DIST_M, 0, -Math.cos(az) * BUS_DIST_M);
      split.connect(p, i);
      p.connect(this.buses.master);
      this.busPanners.push(p);
    }
    this.node.connect(this.buses.reverb, 1);
    this.node.connect(this.buses.master, 2);
    this.directPanners = [];
    if(K > 0){
      var ds = ctx.createChannelSplitter(K);
      this.node.connect(ds, 3);
      for(i = 0; i < K; i++){
        var q = panner(0, 0, -1);
        ds.connect(q, i);
        q.connect(this.buses.master);
        this.directPanners.push(q);
        this._directOwner.push(null);
        this._directFreeAt.push(0);
      }
    }
  };

  //--- RECORDED WATER CLIPS (assets/water, water-clips.json) ----------------------------------
  //Loaded ONCE per bank, on first use: fetch + decodeAudioData (the browser resamples to this
  //context's rate) + the grain map, RMS normalised to a noise carrier's (0.25), posted to the worklet.
  //state per name: 'loading' | 'ready' | 'failed'. A recipe whose clips are not all ready plays its
  //`fallbackOnly` layers instead (see pump).
  //Where the clips live: Echo.config.waterClipBase, else next to this script (…/src/js/core/spatializer/
  //→ …/assets/water/), else /echo-engine/assets/water/.
  var SCRIPT_SRC = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || '';
  RecipeBank.clipBase = function(){
    if(Echo.config && Echo.config.waterClipBase) return Echo.config.waterClipBase.replace(/\/?$/, '/');
    if(SCRIPT_SRC && /\/src\/js\/core\/spatializer\/RecipeBank\.js/.test(SCRIPT_SRC)) return SCRIPT_SRC.replace(/src\/js\/core\/spatializer\/RecipeBank\.js.*$/, 'assets/water/');
    //The built bundle (…/dist/echo-engine.v0.1.1.min.js): the repo layout puts assets/ beside dist/.
    if(SCRIPT_SRC && /\/dist\/echo-engine[^\/]*\.js(?:[?#].*)?$/.test(SCRIPT_SRC)) return SCRIPT_SRC.replace(/dist\/echo-engine[^\/]*\.js.*$/, 'assets/water/');
    return '/echo-engine/assets/water/';
  };
  //A failed download is tried again after 5 s, 10 s, 20 s … up to 5 min; its recipe plays the
  //fallback meanwhile. `_clipFails[name]` = { n, at }; a clip the manifest does not list has no
  //entry, and stays failed.
  function retryDelay(n){ return Math.min(300, 5 * Math.pow(2, n - 1)); }
  function b64(str){ var bin = atob(str), u = new Uint8Array(bin.length); for(var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
  RecipeBank.prototype.clipState = function(name){ return (this._clips && this._clips[name]) || null; };
  RecipeBank.prototype._ensureClip = function(name){
    var C = this._clips || (this._clips = {});
    var F = this._clipFails || (this._clipFails = {}), f = F[name];
    if(C[name] && !(C[name] === 'failed' && f && this.ctx.currentTime >= f.at)) return C[name];
    C[name] = 'loading';
    var self = this, base = RecipeBank.clipBase();
    var manifest = this._clipManifest || (this._clipManifest = fetch(base + 'water-clips.json').then(function(r){ if(!r.ok) throw new Error('water-clips.json ' + r.status); return r.json(); }));
    manifest['catch'](function(){ if(self._clipManifest === manifest) self._clipManifest = null; });   //fetched afresh next time
    manifest.then(function(M){
      var e = M && M.clips && M.clips[name];
      if(!e){ var none = new Error('no clip ' + name + ' in water-clips.json'); none.permanent = true; throw none; }
      return Promise.all([
        fetch(base + e.url).then(function(r){ if(!r.ok) throw new Error(e.url + ' ' + r.status); return r.arrayBuffer(); })
          .then(function(buf){ return self.ctx.decodeAudioData(buf); }),
        e.loop || !e.grain ? null :
        fetch(base + e.grain).then(function(r){ if(!r.ok) throw new Error(e.grain + ' ' + r.status); return r.json(); })
      ]);
    }).then(function(res){
      var ab = res[0], g = res[1], sr = self.ctx.sampleRate, n = ab.length, pcm = new Float32Array(n), ch, i;
      for(ch = 0; ch < ab.numberOfChannels; ch++){ var d = ab.getChannelData(ch); for(i = 0; i < n; i++) pcm[i] += d[i] / ab.numberOfChannels; }
      if(!g){ pcm = RecipeBank.loopSeam(pcm, sr); n = pcm.length; }
      var ss = 0; for(i = 0; i < n; i++) ss += pcm[i] * pcm[i];
      var k = 0.25 / (Math.sqrt(ss / n) || 1); for(i = 0; i < n; i++) pcm[i] *= k;
      if(!self.node) throw new Error('bank not built');
      if(!g){   //a LOOP clip: played straight through (worklet LOOP CLIPS), no grain map
        if(C[name] !== 'loading') return;                    //evicted while it loaded
        self.node.port.postMessage({ t: 'clip', name: name, pcm: pcm, loop: true }, [pcm.buffer]);
        C[name] = 'ready';
        return;
      }
      var nbB = b64(g.neighbours), nb = new Int16Array(nbB.buffer, nbB.byteOffset, nbB.byteLength >> 1), wt = b64(g.weights);
      var grainN = Math.max(64, Math.round(sr * g.grainMs / 1000)); grainN += grainN & 1;
      var hopN = Math.round(sr * g.hopMs / 1000);
      if(!self.node) throw new Error('bank not built');
      self.node.port.postMessage({ t: 'clip', name: name, pcm: pcm, grainN: grainN, hopN: hopN, count: g.count, k: g.k, nb: nb, wt: wt }, [pcm.buffer]);
      C[name] = 'ready';
    }).catch(function(err){
      C[name] = 'failed';
      var tries = (f ? f.n : 0) + 1;
      if(err && err.permanent) delete F[name]; else F[name] = { n: tries, at: self.ctx.currentTime + retryDelay(tries) };
      if(tries === 1) console.warn('[echo] water clip "' + name + '" unavailable, its recipe plays the synthetic fallback:', err && err.message || err);
    });
    return C[name];
  };
  //A LOOP clip was made seamless (its end crossfaded into its start), but AAC adds encoder priming
  //(near-silence) at the head and padding at the tail, and browsers differ on trimming them. So: cut
  //the near-silent edges, then fold the last 50 ms over the first 50 ms (equal power: what follows
  //the end is, by construction, what the start holds), so the wrap is smooth whatever survived.
  RecipeBank.loopSeam = function(pcm, sr){
    var n = pcm.length, a = 0, b = n, pk = 0, i;
    for(i = 0; i < n; i++){ var v = pcm[i] < 0 ? -pcm[i] : pcm[i]; if(v > pk) pk = v; }
    var floor = pk * 1e-4;
    while(a < n && Math.abs(pcm[a]) <= floor) a++;
    while(b > a && Math.abs(pcm[b - 1]) <= floor) b--;
    var X = Math.min(Math.round(0.05 * sr), (b - a) >> 2);
    if(X < 16) return pcm.subarray(a, b).slice();
    var out = pcm.slice(a, b - X), L = out.length;
    for(i = 0; i < X; i++){
      var th = (i + 0.5) / X * Math.PI / 2;
      out[i] = out[i] * Math.sin(th) + pcm[b - X + i] * Math.cos(th);
    }
    return out;
  };

  //Are all of this recipe's clips ready? (Kicks off loading on first ask.)
  RecipeBank.prototype._clipsReady = function(recipe){
    var L = (recipe && recipe.layers) || [], ok = true;
    for(var i = 0; i < L.length; i++) if(L[i] && L[i].clip && this._ensureClip(L[i].clip) !== 'ready') ok = false;
    return ok;
  };

  //--- VARIANTS (WaterSounds clip sets, 2026-11-21) ------------------------------------------
  //A layer may carry `clips: [{ name, at: { driver: value, … } }, …]` and `select: { driver: weight }`:
  //a set of recordings of the same water at different strengths (a lake at 1…8 m/s wind, surf by
  //breaker height, a stream by speed). Each voice plays the one NEAREST its own drivers, distance
  //Σ weight·|ln(driver / at)| (log: wave height and flow speed are ratio scales). Hysteresis: the
  //voice stays on its clip until another is VARIANT_HYST nearer, so a driver sitting between two
  //clips does not flip them. A clip is loaded on demand; until the nearest is ready the voice stays
  //on what it has (the worklet crosses old → new over 2 s when it switches).
  var VARIANT_HYST = 0.15;
  var VARIANT_EPS = 1e-4;
  var MAX_LOOP_CLIPS = 8;          //decoded loops kept per bank (each ~11 MB); least recently used go
  var CLIP_IDLE_SEC = 20;
  function variantDist(at, drv, sel){
    var d = 0, k, w;
    for(k in sel){
      if(!sel.hasOwnProperty(k) || at[k] === undefined) continue;
      w = +sel[k] || 0;
      d += w * Math.abs(Math.log((Math.max(0, num(drv[k], 0)) + VARIANT_EPS) / (Math.max(0, +at[k]) + VARIANT_EPS)));
    }
    return d;
  }
  RecipeBank.variantDist = variantDist;
  //BLEND (2026-11-24, Dante: "15 sounds … that blended between different velocities and depths").
  //A voice plays its TWO nearest variants at once, equal power (they are uncorrelated recordings):
  //slot 1's amplitude is sin(m·π/2), slot 0's cos(m·π/2), and the second-nearest's share grows from
  //0 at a recording to ½ halfway to the next, so the drivers sweep smoothly through the set instead
  //of stepping. SLOTS ARE BY IDENTITY: a clip still in the pair keeps its slot, so the pair only
  //changes on the side whose clip is near zero weight (and that slot still crossfades in the
  //worklet). A layer with `blend: false` plays the nearest alone, with VARIANT_HYST as before.
  //Returns { a: slot 0, b: slot 1 | null, m: slot 1's mix 0..1 }; kicks off loading.
  RecipeBank.prototype._variant = function(r, L, li){
    var V = L.clips, drv = r.desc.drivers || {}, sel = L.select || {}, i;
    if(!V || !V.length) return null;
    var vars = r.vars || (r.vars = {}), prev = vars[li] || null;
    var ds = [];
    for(i = 0; i < V.length; i++) ds.push({ n: V[i].name, d: variantDist(V[i].at || {}, drv, sel) });
    ds.sort(function(x, y){ return x.d - y.d; });
    var A = ds[0], B = L.blend === false ? null : ds[1] || null, wB = 0;
    if(B){ var sum = A.d + B.d; wB = sum > 1e-9 ? A.d / sum : 0; }
    var out;
    if(!B){
      var want = A.n, cur = prev && prev.a;
      if(cur && cur !== want){
        var cd = Infinity; for(i = 0; i < ds.length; i++) if(ds[i].n === cur) cd = ds[i].d;
        if(cd - A.d < VARIANT_HYST) want = cur;                              //hysteresis
      }
      out = { a: want, b: null, m: 0 };
    } else if(prev && (prev.a === A.n || prev.a === B.n)){
      out = prev.a === A.n ? { a: A.n, b: B.n, m: wB } : { a: B.n, b: A.n, m: 1 - wB };
    } else if(prev && (prev.b === A.n || prev.b === B.n)){
      out = prev.b === B.n ? { a: A.n, b: B.n, m: wB } : { a: B.n, b: A.n, m: 1 - wB };
    } else out = { a: A.n, b: B.n, m: wB };
    //Loading: play what is ready. Slot 1 not ready: slot 0 alone. Slot 0 not ready: slot 1 alone if it
    //is, else the previous pair while it loads (the worklet crossfades when it arrives).
    var ra = this._ensureClip(out.a) === 'ready', rb = out.b ? this._ensureClip(out.b) === 'ready' : false;
    if(!rb){ out.m = 0; if(prev && prev.b && out.b !== prev.b) out.b = prev.b; }
    if(!ra){
      if(rb) out.m = 1;
      else if(prev && this._ensureClip(prev.a) === 'ready') out = { a: prev.a, b: prev.b, m: prev.b && this._ensureClip(prev.b) === 'ready' ? prev.m : 0 };
    }
    vars[li] = out;
    var U = this._clipUse || (this._clipUse = {}), now = this.ctx.currentTime;
    U[out.a] = now; if(out.b) U[out.b] = now;
    return out;
  };
  //The clip names a record's layers play now (null for non-clip layers), and each layer's slot 1.
  RecipeBank.prototype._clipNames = function(r){
    var L = (r.desc.recipe && r.desc.recipe.layers) || [], out = [], two = [], mix = [];
    for(var i = 0; i < L.length; i++){
      if(L[i].clips){ var v = this._variant(r, L[i], i); out.push(v ? v.a : null); two.push(v ? v.b : null); mix.push(v ? v.m : 0); }
      else { out.push(L[i].clip || null); two.push(null); mix.push(0); }
    }
    r._names2 = two; r._mix = mix;
    return out;
  };
  //Drop decoded loop clips nobody has played for a while, beyond MAX_LOOP_CLIPS.
  RecipeBank.prototype._evictClips = function(){
    var C = this._clips, U = this._clipUse, now = this.ctx.currentTime, loaded = [], k;
    if(!C || !U) return;
    for(k in U) if(U.hasOwnProperty(k) && C[k] === 'ready') loaded.push(k);
    if(loaded.length <= MAX_LOOP_CLIPS) return;
    loaded.sort(function(a, b){ return U[a] - U[b]; });
    for(var i = 0; i < loaded.length - MAX_LOOP_CLIPS; i++){
      k = loaded[i];
      if(now - U[k] < CLIP_IDLE_SEC) break;
      delete C[k]; delete U[k];
      if(this.node) this.node.port.postMessage({ t: 'unclip', name: k });
    }
  };

  RecipeBank.prototype.has = function(id){ return !!this.records[id]; };

  //Engine.spawnTexture for a 'recipe' descriptor. Returns the record, or null while loading.
  RecipeBank.prototype.add = function(id, desc){
    if(!this.ready) return null;
    var TX = Echo.core.texture;
    var model = desc.model ? TX[desc.model] : TX.WindRecipe;
    if(!model || !desc.recipe) return null;
    var r = this.records[id];
    if(r) this._unrender(r, 0.04);
    r = this.records[id] = { id: id, desc: desc, model: model, gain: 0, lpf: 22050, hpf: 10, send: 0,
                             x: 0, y: 0, z: -1, head: false, dry: false, rendered: false, direct: -1,
                             sigs: null, spawnedAt: this.ctx.currentTime, confirmed: false, _lastGain: 0 };
    return r;
  };

  //Which way the head's right side points, from Engine.setListener's {fx..uz}: forward × up.
  RecipeBank.prototype.setOrientation = function(o){
    var x = o.fy * o.uz - o.fz * o.uy, y = o.fz * o.ux - o.fx * o.uz, z = o.fx * o.uy - o.fy * o.ux;
    var l = Math.sqrt(x * x + y * y + z * z);
    if(l > 1e-6){ this._right.x = x / l; this._right.y = y / l; this._right.z = z / l; }
  };

  RecipeBank.prototype.applySlot = function(id, floats, base){
    var r = this.records[id];
    if(!r) return;
    var F = Echo.core.thread.FIELD, T = Echo.core.thread;
    r.confirmed = true;
    r.gain = floats[base + F.gain]; r._lastGain = r.gain;
    var lpf = floats[base + F.lpfCutoff], hpf = floats[base + F.hpfCutoff];
    r.lpf = lpf > 40 ? (lpf < 22050 ? lpf : 22050) : 22050;
    r.hpf = hpf > 10 ? (hpf < 22050 ? hpf : 22050) : 10;
    r.send = floats[base + F.reverbSend] || 0;
    r.x = floats[base + F.posX]; r.y = floats[base + F.posY]; r.z = floats[base + F.posZ];
    r.dry = !!((floats[base + F.flags] | 0) & T.FLAG_DRY);
    var hr = r.head ? HEAD_LEAVE_M : HEAD_M;
    r.head = (r.x * r.x + r.y * r.y + r.z * r.z) < hr * hr;
  };

  RecipeBank.prototype.remove = function(id, fade){
    var r = this.records[id];
    if(!r) return;
    this._unrender(r, fade);
    delete this.records[id];
  };

  RecipeBank.prototype._unrender = function(r, fade){
    if(!r.rendered) return;
    r.rendered = false;
    //Its direct output stays quarantined for the WHOLE fade: handed on sooner, the next owner's
    //panner would jump to a new place while this voice is still fading out of it.
    if(r.direct >= 0){ this._releaseDirect(r.direct, (fade || 0.04) + 0.05); r.direct = -1; }
    this._pending.push({ t: 'del', id: r.id, fade: fade || 0.04 });
  };

  RecipeBank.prototype._releaseDirect = function(k, holdSec){
    this._directOwner[k] = null;
    this._directFreeAt[k] = this.ctx.currentTime + Math.max(DIRECT_RELEASE_SEC, holdSec || 0);
  };

  RecipeBank.prototype._layerSpecs = function(r){
    var L = (r.desc.recipe && r.desc.recipe.layers) || [], out = [], key = '', names = this._clipNames(r);
    r._names = names;
    for(var i = 0; i < L.length; i++){ var s = signatureOf(L[i], names[i], r._names2 && r._names2[i]); out.push(s); key += sigKey(s) + ';'; }
    return { specs: out, key: key };
  };

  //Rank, (un)render, assign direct outputs, compute layer targets, post. Called by
  //Engine.pumpTextures every frame; does its work at ≤ 30 Hz.
  //`force` skips the 30 Hz gate (an offline render, whose clock does not move until it starts).
  RecipeBank.prototype.pump = function(force){
    if(!this.ready) return;
    var now = this.ctx.currentTime;
    if(!force && now - this._lastPump < PUMP_SEC && !this._pending.length) return;
    this._lastPump = now;
    var recs = [], id, r, i;
    for(id in this.records){
      r = this.records[id];
      var sc = r.gain * (r.rendered ? HYSTERESIS : 1);
      if(sc > MIN_GAIN) recs.push(r); else if(r.rendered) this._unrender(r, SWAP_FADE_SEC);
      r._score = sc;
    }
    recs.sort(function(a, b){ return b._score - a._score; });
    for(i = 0; i < recs.length; i++){
      r = recs[i];
      if(i < this.maxVoices){
        var ls = this._layerSpecs(r);
        if(!r.rendered){
          //A brand-new source starts on the slot's own 20 ms ramp (like a node voice); one that
          //was waiting virtually is promoted with a crossfade.
          r.rendered = true; r.sigs = ls.key;
          this._pending.push({ t: 'add', id: r.id, layers: ls.specs, fade: r.seen ? SWAP_FADE_SEC : 0 });
        } else if(ls.key !== r.sigs){
          r.sigs = ls.key;
          this._pending.push({ t: 'layers', id: r.id, layers: ls.specs });
        }
      } else if(r.rendered) this._unrender(r, SWAP_FADE_SEC);
    }
    this._assignDirect(recs, now);
    //Everything alive at this pump has been SEEN: from now on, rendering it is a promotion.
    for(id in this.records) this.records[id].seen = true;

    //Pack. Header per voice, then per layer.
    var H = 10, P = 8, total = 1, rendered = [];
    for(i = 0; i < recs.length && i < this.maxVoices; i++){
      r = recs[i];
      if(!r.rendered) continue;
      rendered.push(r);
      total += H + ((r.desc.recipe && r.desc.recipe.layers) || []).length * P;
    }
    var buf = new Float32Array(total), o = 1, N = this.nBuses, TAU2 = Math.PI * 2, t = this._tgt;
    buf[0] = rendered.length;
    for(i = 0; i < rendered.length; i++){
      r = rendered[i];
      var M = r.model, recipe = r.desc.recipe, L = recipe.layers || [], drv = r.desc.drivers || {};
      var bundle = M.bundle, solo = M.soloing(recipe);
      //FALLBACK: a recipe with clips plays its clip layers once they are all ready, and its
      //`fallbackOnly` layers until then (or for good, if one failed). The worklet smooths the swap.
      var hasClip = false, clipsOn = true, nm = r._names || [];
      for(var hc = 0; hc < L.length; hc++){
        if(!L[hc].clip && !L[hc].clips) continue;
        hasClip = true;
        var cn = nm[hc] || L[hc].clip;
        if(!cn || this._ensureClip(cn) !== 'ready') clipsOn = false;
      }
      clipsOn = hasClip && clipsOn;
      //Pan: equal power between the two nearest buses. Continuous across a bus boundary
      //(wB → 1 there, and becomes the next pair's wA = 1), which the worklet relies on.
      var az = Math.atan2(r.x, -r.z); if(az < 0) az += TAU2;
      var u = az / (TAU2 / N), k = Math.floor(u) % N, fr = u - Math.floor(u);
      buf[o] = r.id; buf[o + 1] = num(r.gain, 0); buf[o + 2] = r.lpf; buf[o + 3] = r.hpf; buf[o + 4] = num(r.send, 0);
      buf[o + 5] = k; buf[o + 6] = Math.cos(fr * Math.PI / 2); buf[o + 7] = Math.sin(fr * Math.PI / 2);
      buf[o + 8] = r.direct; buf[o + 9] = L.length;
      if(r.head){
        //Equal power across the head by how far to one side it sits: −1 left ear, 0 middle, +1 right.
        var hd = Math.sqrt(r.x * r.x + r.y * r.y + r.z * r.z), R = this._right;
        var side = hd > 1e-4 ? Math.max(-1, Math.min(1, (r.x * R.x + r.y * R.y + r.z * R.z) / hd)) : 0;
        var ha = (side + 1) * Math.PI / 4;
        buf[o + 6] = Math.cos(ha); buf[o + 7] = Math.sin(ha); buf[o + 8] = HEAD_OUT;
      }
      var p = o + H;
      for(var l = 0; l < L.length; l++, p += P){
        M.targets(L[l], recipe, drv, bundle, solo, t);
        if(hasClip && (L[l].fallbackOnly ? clipsOn : ((L[l].clip || L[l].clips) && !clipsOn))) t.amp = 0;
        buf[p] = num(t.amp, 0); buf[p + 1] = num(t.fc, 1000); buf[p + 2] = num(t.q, 0.7);
        buf[p + 3] = num(t.amp, 0) * num(t.depth, 0); buf[p + 4] = num(t.rate, 1);
        buf[p + 5] = num(t.cents, 0); buf[p + 6] = num(t.wobRate, 0.3);
        buf[p + 7] = r._mix ? num(r._mix[l], 0) : 0;                     //BLEND: slot 1's share
      }
      o += H + L.length * P;
    }
    var batch = this._pending; this._pending = [];
    batch.push({ t: 'p', buf: buf });
    this.node.port.postMessage({ batch: batch }, [buf.buffer]);
    this.renderedCount = rendered.length;
    this.recordCount = recs.length;
    this._evictClips();
  };

  RecipeBank.prototype._assignDirect = function(recs, now){
    var K = this.nDirect;
    if(!K) return;
    //Rank for the direct outputs WITH HYSTERESIS, like the render line: a voice holding a
    //direct panner ranks at ×2 (+6 dB). Without it two near-equal voices (sholes: a creek bin at
    //−30.9 dB and a fall at −31.2) traded panners every pump.
    var cand = [], want = [], i, r, k;
    for(i = 0; i < recs.length; i++){
      r = recs[i];
      if(r.rendered && !r.head){ r._dScore = r.gain * (r.direct >= 0 ? HYSTERESIS : 1); cand.push(r); }
    }
    cand.sort(function(a, b){ return b._dScore - a._dScore; });
    for(i = 0; i < cand.length && want.length < K; i++) want.push(cand[i]);
    var keep = Object.create(null);
    for(i = 0; i < want.length; i++) keep[want[i].id] = true;
    for(k = 0; k < K; k++){
      var own = this._directOwner[k];
      if(own && (!keep[own.id] || !this.records[own.id] || !own.rendered)){ own.direct = -1; this._releaseDirect(k); }
    }
    for(i = 0; i < want.length; i++){
      r = want[i];
      if(r.direct >= 0) continue;
      for(k = 0; k < K; k++) if(!this._directOwner[k] && this._directFreeAt[k] <= now) break;
      if(k >= K) break;
      this._directOwner[k] = r; r.direct = k;
      var pn = this.directPanners[k];
      if(pn.positionX){ pn.positionX.setValueAtTime(r.x, now); pn.positionY.setValueAtTime(r.y, now); pn.positionZ.setValueAtTime(r.z, now); }
    }
    for(k = 0; k < K; k++){
      var o2 = this._directOwner[k], pp = this.directPanners[k];
      if(!o2 || !pp.positionX) continue;
      pp.positionX.setTargetAtTime(o2.x, now, 0.03); pp.positionY.setTargetAtTime(o2.y, now, 0.03); pp.positionZ.setTargetAtTime(o2.z, now, 0.03);
    }
  };

  //Engine.update's "inactive slot" rule, for records: free once confirmed or past the grace.
  RecipeBank.prototype.stale = function(id, graceSec){
    var r = this.records[id];
    return !!r && (r.confirmed || (this.ctx.currentTime - r.spawnedAt) > graceSec);
  };

  RecipeBank.prototype.clear = function(){
    for(var id in this.records) this._unrender(this.records[id], 0.04);
    this.records = Object.create(null);
  };

  //Done with this bank for good (a bench rebuilding its rig, a page tearing down): stop the
  //processor and unhook every node, so nothing keeps rendering.
  RecipeBank.prototype.dispose = function(){
    this.records = Object.create(null);
    this.ready = false;
    if(!this.node) return;
    try { this.node.port.postMessage({ t: 'stop' }); } catch(e){}
    try { this.node.disconnect(); } catch(e){}
    (this.busPanners || []).concat(this.directPanners || []).forEach(function(p){ try { p.disconnect(); } catch(e){} });
    this.node = null;
  };

  RecipeBank.prototype.describe = function(){
    var n = 0, d = 0; for(var id in this.records){ n++; if(this.records[id].direct >= 0) d++; }
    return { ready: this.ready, records: n, rendered: this.renderedCount || 0, direct: d, maxVoices: this.maxVoices };
  };

  S.RecipeBank = RecipeBank;

})(Echo.core.spatializer);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.spatializer.RecipeBank; }
