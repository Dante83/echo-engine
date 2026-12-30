//runtime/streaming/SoundscapeStreamer — client-pull soundscape delivery (NO server).
//
//Mirrors a-faraway-land's TileStreamer/TileCache exactly, for audio: read a static
//`soundscape.json` manifest, then `fetch()` + decode sound assets camera-driven by
//DISTANCE, with an LRU AudioBuffer cache and a negative cache for 404s. There is no
//backend — the manifest and assets are plain static files the client pulls, loading and
//unloading as the listener moves. (Sound LOD by distance is a forward note, not v0.1.)
//
//The manifest is the audio analogue of map.json and is ADDITIVE/versioned the same way:
//  {
//    version, bounds, baseUrl?,
//    assets:   [{ id, url, gain? }],
//    emitters: [{ id, kind, assetId, position:[x,y,z], volume?, refDistance?, maxDistance?,
//                 loop?, axis?, coneInnerDeg?, coneOuterDeg?, coneOuterGain?, points? }],
//    ecotope:  [ <EcotopeEngine pool> ],
//    materialAbsorption?: { <materialName>: {low,mid,high} },   //overrides medium table
//    biomeMap?: { <materialName>: <biomeName> }                 //splat material → biome
//  }
//
//The fetch/decode side-effects are INJECTABLE (fetcher, decode) so the selection policy,
//LRU and manifest validation are unit-testable headlessly. fetch + decodeAudioData are
//only touched when actually streaming in a browser.

Echo.runtime = Echo.runtime || {};
Echo.runtime.streaming = Echo.runtime.streaming || {};

(function(R){

  //--- LRU AudioBuffer cache (TileCache shape) -------------------------------
  function AssetCache(maxEntries){
    this.maxEntries = maxEntries || 32;
    this.map = new Map();
    this._tick = 0;
    this.pinned = new Set();   //ids that may not be evicted: whatever is in range now
  }
  //Room kept for clips nothing in range names (the next song, one-shots) when the in-range set
  //alone fills the cache.
  var SPARE = 8;
  AssetCache.prototype.get = function(id){
    var e = this.map.get(id);
    if(e){ e.lastUsed = ++this._tick; return e.buffer; }
    return null;
  };
  AssetCache.prototype.has = function(id){ return this.map.has(id); };
  AssetCache.prototype.set = function(id, buffer){
    this.map.set(id, { buffer: buffer, lastUsed: ++this._tick });
    this._evict();
  };
  //⚠ Never a pinned clip, even past maxEntries. With more clips in range than entries, evicting one
  //of them only made the next update fetch it again and evict another, for ever.
  AssetCache.prototype._evict = function(){
    var pinned = this.pinned, limit = this.maxEntries;
    if(pinned.size) limit = Math.max(limit, pinned.size + SPARE);
    while(this.map.size > limit){
      var oldestKey = null, oldest = Infinity;
      this.map.forEach(function(e, k){ if(e.lastUsed < oldest && !pinned.has(k)){ oldest = e.lastUsed; oldestKey = k; } });
      if(oldestKey == null) return;
      this.map['delete'](oldestKey);
    }
  };
  R.AssetCache = AssetCache;

  //--- pure helpers (unit-testable) ------------------------------------------
  //Manifest validation — additive/versioned like map.json.
  R.validateManifest = function(m){
    if(!m || typeof m !== 'object') return { ok: false, error: 'not an object' };
    if(!m.version) return { ok: false, error: 'missing version' };
    if(!Array.isArray(m.assets)) return { ok: false, error: 'assets must be an array' };
    if(!Array.isArray(m.emitters)) return { ok: false, error: 'emitters must be an array' };
    //Major-version drift is WARNED, never failed. The format is additive by policy, so an
    //older manifest is always readable and a newer one degrades to the keys we know — a
    //hard failure would be wrong. But silent drift is how the whole assets[].gain class of
    //bug survived, so it gets said out loud. (Also the only call site of core/version's
    //parse/compare, which existed unused until now.)
    var V = Echo.core;
    if(V && V.parseVersion){
      try {
        if(V.parseVersion(m.version).major !== V.parseVersion(Echo.VERSION).major){
          if(typeof console !== 'undefined' && console.warn){
            console.warn('[echo] soundscape manifest v' + m.version + ' vs runtime v' +
                         Echo.VERSION + ' — major mismatch; unknown keys are ignored.');
          }
        }
      } catch(e){ /* unparseable version: presence was the contract, keep loading */ }
    }
    return { ok: true };
  };

  //Which emitters are within `radius` of the listener (the stream-by-distance policy).
  //Line emitters (no single position) are always considered in-range — their voice slides
  //to the closest point at runtime. Returns the in-range emitter manifest entries.
  //
  //`ctx` (optional) is the current world situation — { timeOfDay, weather, waterZone, biome,
  //wind }. Emitters carrying a `condition` block that doesn't match are dropped from the
  //active set, i.e. gating happens at ACTIVATION, not per-frame on the gain: it costs
  //nothing per frame, and the voice release fade turns "deactivated" into a fade-out rather
  //than a click. Omit ctx (or pass null) and conditions are ignored entirely.
  //
  //`radius` is the least distance; an emitter that states a maxDistance is kept for as far as it
  //can be heard (audibleReach), or a waterfall meant to carry 200 m stops dead at 64.
  R.selectActive = function(emitters, listenerPos, radius, ctx, assetIndex){
    var out = [], C = Echo.core && Echo.core.conditions;
    for(var i = 0; i < emitters.length; i++){
      var e = emitters[i];
      if(ctx && e.condition && C && !C.matches(e.condition, ctx)) continue;
      if(!e.position){ out.push(e); continue; } //line/area: always candidate
      var dx = e.position[0] - listenerPos.x, dy = e.position[1] - listenerPos.y, dz = e.position[2] - listenerPos.z;
      var reach = Math.max(radius, R.audibleReach(e, assetIndex));
      if(dx * dx + dy * dy + dz * dz <= reach * reach) out.push(e);
    }
    return out;
  };

  //How far an entry carries: where its falloff reaches AUDIBLE_EPS, and never past its maxDistance.
  //maxDistance alone will not do, because exporters write 10000 for "no limit" and the whole world
  //would stream. 0 when it states none.
  var AUDIBLE_EPS = 0.01;      //−40 dB
  R.audibleReach = function(e, assetIndex){
    var max = e.maxDistance;
    if(!(max > 0)) return 0;
    var model = e.distanceModel || 'inverse';
    if(model !== 'inverse' && model !== 'exponential') return max;     //linear ends there; a line carries
    var over = R.assetVolume(e, assetIndex) / AUDIBLE_EPS;
    if(!(over > 1)) return 0;
    var ref = e.refDistance == null ? 1 : e.refDistance, roll = e.rolloff == null ? 1 : e.rolloff;
    if(!(roll > 0)) return max;
    var d = model === 'inverse' ? ref * (1 + (over - 1) / roll) : ref * Math.pow(over, 1 / roll);
    return Math.min(max, d);
  };

  //Index a manifest's assets by id — the lookup assetVolume needs, hoisted so callers
  //build it once per manifest rather than per emitter per frame.
  R.indexAssets = function(manifest){
    var out = {}, list = (manifest && manifest.assets) || [];
    for(var i = 0; i < list.length; i++) if(list[i] && list[i].id != null) out[list[i].id] = list[i];
    return out;
  };

  //The author's effective linear gain for one emitter entry: the per-emitter trim TIMES the
  //clip's own loudness. Both are linear, both default to 1.
  //
  //assets[].gain was in the manifest contract from the start and was silently dropped by
  //every consumer — a clip normalised to -12 dB in the editor played back at full level in
  //the game, and a-land's audition compensated locally, so the editor and the shipped build
  //disagreed. Folded HERE, in one place both the SceneAdapter and a-land's audition call,
  //rather than pre-multiplied at export (which would make the manifest lie about the
  //author's numbers and double-apply for anyone who read it correctly later).
  R.assetVolume = function(entry, assetIndex){
    var v = (entry && entry.volume != null) ? entry.volume : 1;
    var a = assetIndex && entry ? assetIndex[entry.assetId] : null;
    var g = (a && a.gain != null) ? a.gain : 1;
    return v * g;
  };

  //Dominant splat material → biome name (the ecotope's biome input). `weights` is a map
  //{material: weight}; mapping overrides the defaults. Frozen contract: when a-faraway-land
  //exposes getMaterialMaskAt (its Phase D), the adapter feeds its weights straight in here.
  var DEFAULT_BIOME_MAP = { grass: 'meadow', dirt: 'forest', rock: 'mountain', sand: 'beach', snow: 'alpine', water: 'shore' };
  R.biomeFromMaterial = function(weights, mapping){
    mapping = mapping || DEFAULT_BIOME_MAP;
    var best = null, bestW = -Infinity;
    for(var k in weights){ if(weights[k] > bestW){ bestW = weights[k]; best = k; } }
    return best == null ? null : (mapping[best] || best);
  };
  R.DEFAULT_BIOME_MAP = DEFAULT_BIOME_MAP;

  //--- the streamer ----------------------------------------------------------
  function SoundscapeStreamer(opts){
    opts = opts || {};
    this.ctx = opts.audioContext || null;
    this.baseUrl = opts.baseUrl || '';
    this.streamRadius = opts.streamRadius || 64;
    this.cache = new AssetCache(opts.maxAssets || 32);
    this.manifest = null;
    this.inFlight = new Set();
    this.failed = new Map();     //assetId → { n, until }: asked for again after `until` (see noteFailure)
    this.now = opts.now || function(){ return Date.now() / 1000; };

    var self = this;
    this.fetcher = opts.fetcher || ((typeof fetch !== 'undefined') ? fetch.bind(globalThis) : null);
    this.decode = opts.decode || function(arrayBuffer){
      //Default: Web Audio decodeAudioData (promise form).
      return self.ctx.decodeAudioData(arrayBuffer);
    };
  }

  //NEGATIVE CACHE WITH A WAY BACK. A failed fetch is not repeated every frame, but it is not
  //remembered for the session either: one dropped connection used to silence a clip for good.
  //Retried after 5 s, 10 s, 20 s … up to 5 minutes.
  function noteFailure(map, key, now){
    var f = map.get(key), n = (f ? f.n : 0) + 1;
    map.set(key, { n: n, until: now + Math.min(300, 5 * Math.pow(2, n - 1)) });
  }
  function resting(map, key, now){ var f = map.get(key); return !!f && now < f.until; }

  SoundscapeStreamer.prototype.load = function(url){
    var self = this;
    if(!this.fetcher) return Promise.reject(new Error('no fetcher available'));
    if(url) this.baseUrl = this.baseUrl || url.replace(/[^/]*$/, '');
    return this.fetcher(url).then(function(r){
      if(!r.ok) throw new Error('manifest HTTP ' + r.status);
      return r.json();
    }).then(function(m){
      var v = R.validateManifest(m);
      if(!v.ok) throw new Error('bad manifest: ' + v.error);
      if(m.baseUrl) self.baseUrl = m.baseUrl;
      self.manifest = m;
      self._assetById = R.indexAssets(m);
      //Baked acoustics ride along when the manifest names a probe field; a missing or
      //corrupt .bin degrades silently to "no baked acoustics" — never a load failure.
      return self.loadProbeField()
        .then(function(){ return self.loadMasks(); }, function(){ return self.loadMasks(); })
        .then(function(){ return m; }, function(){ return m; });
    });
  };

  //Fetch + decode the baked acoustic probe field the manifest points at (additive
  //`probeField` key: the grid header inline, the raw Float32 probes in a sibling .bin —
  //a-faraway-land's SoundProbeBake writes both). Resolves the parsed field (stashed on
  //this.probeField for the SceneAdapter to pick up) or null; never rejects fatally.
  SoundscapeStreamer.prototype.loadProbeField = function(){
    var self = this, header = this.manifest && this.manifest.probeField;
    if(!header || !header.url || !this.fetcher) return Promise.resolve(null);
    var url = /^https?:|^\//.test(header.url) ? header.url : this.baseUrl + header.url;
    return this.fetcher(url).then(function(r){
      if(!r.ok) throw new Error('probe field HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(function(buf){
      var PF = Echo.core.bake && Echo.core.bake.probeField;
      var field = PF ? PF.fromPacked(header, new Float32Array(buf)) : null;
      self.probeField = field;
      return field;
    })['catch'](function(){ self.probeField = null; return null; });
  };

  //Painted ambient-bed regions (manifest `masks`). Unlike the probe field this loads NO bytes
  //up front: the header carries the per-region three-state tile index, and the tiles
  //themselves stream in around the listener via updateMasks. Degradation is the same — a
  //missing or self-inconsistent header leaves this.masks null, no sampler gets bound, and
  //beds are simply absent. Never a load failure.
  SoundscapeStreamer.prototype.loadMasks = function(){
    var header = this.manifest && this.manifest.masks;
    var MK = Echo.core.masks;
    this.masks = (header && MK) ? MK.fromHeader(header) : null;
    return Promise.resolve(this.masks);
  };

  //Stream the mask tiles the listener is near. Called from update(), so it tracks movement
  //without the host having to remember a second call.
  //
  //TWO DELIBERATE BRAKES, because terrain and textures must win the network:
  //  · `priority:'low'` on the request, so the browser schedules these behind higher-priority
  //    fetches rather than round-robin with them.
  //  · MASK_CONCURRENCY in flight at once. echo pulls client-side and cannot see a-land's
  //    TileStreamer queue, so we cap our own socket usage instead of trying to coordinate a
  //    priority across two repos that never share a process.
  //A 3×3 ring at 256 m tiles resolves long before a walking listener arrives, so being slow
  //here costs nothing audible.
  var MASK_CONCURRENCY = 2;

  SoundscapeStreamer.prototype.updateMasks = function(listenerPos){
    var set = this.masks, MK = Echo.core.masks;
    if(!set || !MK || !this.fetcher || !listenerPos) return;
    if(this._maskInFlight == null){ this._maskInFlight = 0; this._maskFailed = new Map(); this._maskLoading = new Set(); }
    for(var maskId in set.index){
      if(!set.index.hasOwnProperty(maskId)) continue;
      var need = MK.tilesNeeded(set, maskId, listenerPos.x, listenerPos.z, this.maskRing || 1);
      for(var i = 0; i < need.length; i++){
        if(this._maskInFlight >= MASK_CONCURRENCY) return;
        var key = maskId + ':' + need[i];
        if(this._maskLoading.has(key) || resting(this._maskFailed, key, this.now())) continue;
        this._fetchMaskTile(set, maskId, need[i], key);
      }
    }
  };

  SoundscapeStreamer.prototype._fetchMaskTile = function(set, maskId, tileIdx, key){
    var MK = Echo.core.masks, self = this;
    var rel = MK.tileUrl(set, maskId, tileIdx);
    var url = /^https?:|^\//.test(rel) ? rel : this.baseUrl + rel;
    this._maskInFlight++;
    this._maskLoading.add(key);
    //`priority` is a hint modern browsers honour and older ones ignore — harmless either way.
    this.fetcher(url, { priority: 'low' })
      .then(function(r){ if(!r.ok) throw new Error('mask tile HTTP ' + r.status); return r.blob(); })
      .then(function(blob){ return MK.decodePNG(blob, set.n); })
      .then(function(px){
        if(!px) throw new Error('mask tile did not decode');
        self._maskInFlight--; self._maskLoading['delete'](key); self._maskFailed['delete'](key);
        MK.putTile(set, maskId, tileIdx, px);
        //The threaded path holds its OWN copy of the set behind a postMessage, so a tile that
        //only lands here would leave the worker sampling an empty region forever. Hosts wire
        //this to ThreadedEngine.setMaskTile.
        if(self.onMaskTile) self.onMaskTile(+maskId, tileIdx, px);
      })['catch'](function(){
        if(!self._maskLoading['delete'](key)) return;        //it arrived; a later step threw
        self._maskInFlight--;
        noteFailure(self._maskFailed, key, self.now());
      });
  };

  //The loaded manifest's assets keyed by id (built once at load). Consumers fold per-clip
  //loudness through R.assetVolume with this.
  SoundscapeStreamer.prototype.assetIndex = function(){ return this._assetById || null; };

  SoundscapeStreamer.prototype.assetUrl = function(assetId){
    var a = this._assetById && this._assetById[assetId];
    if(!a) return null;
    return /^https?:|^\//.test(a.url) ? a.url : (this.baseUrl + a.url);
  };

  //Resolve an asset to a decoded AudioBuffer, fetching+decoding+caching on first need.
  //Returns Promise<AudioBuffer|null>. A failure is retried later, not at once (noteFailure).
  SoundscapeStreamer.prototype.ensureAsset = function(assetId){
    var cached = this.cache.get(assetId);
    if(cached) return Promise.resolve(cached);
    if(resting(this.failed, assetId, this.now())) return Promise.resolve(null);
    if(this.inFlight.has(assetId)) return Promise.resolve(null); //already loading this tick
    var url = this.assetUrl(assetId);
    if(!url || !this.fetcher) return Promise.resolve(null);
    var self = this;
    this.inFlight.add(assetId);
    return this.fetcher(url)
      .then(function(r){ if(!r.ok) throw new Error('asset HTTP ' + r.status); return r.arrayBuffer(); })
      .then(function(ab){ return self.decode(ab); })
      .then(function(buf){ self.cache.set(assetId, buf); self.inFlight['delete'](assetId); self.failed['delete'](assetId); return buf; })
      ['catch'](function(){ noteFailure(self.failed, assetId, self.now()); self.inFlight['delete'](assetId); return null; });
  };

  //Per-frame: compute the in-range emitter set and kick off any missing asset loads.
  //Returns the active emitter manifest entries (the adapter spawns/frees against this).
  //`ctx` (optional) is the world situation authored conditions are tested against — pass the
  //adapter's env straight through; it already carries biome and whatever the host set.
  //`extra` (optional) are the host's own always-live entries (echo-emitter): their clips are asked
  //for and kept on the same terms, every frame until they are here.
  SoundscapeStreamer.prototype.update = function(listenerPos, ctx, extra){
    if(!this.manifest) return [];
    var active = R.selectActive(this.manifest.emitters, listenerPos, this.streamRadius, ctx, this._assetById);
    var pinned = this.cache.pinned, i;
    pinned.clear();
    for(i = 0; i < active.length; i++) if(active[i].assetId != null) pinned.add(active[i].assetId);
    for(i = 0; extra && i < extra.length; i++) if(extra[i].assetId != null) pinned.add(extra[i].assetId);
    var self = this;
    pinned.forEach(function(id){ self.ensureAsset(id); });
    //Painted regions follow the listener, not the emitter radius: an area emitter has no
    //position to be "in range" of, so its mask is what decides audibility.
    this.updateMasks(listenerPos);
    return active;
  };

  //The manifest's sequenced beds (music / radio), or [] — additive key, so an older manifest
  //simply has none.
  SoundscapeStreamer.prototype.playlists = function(){
    return (this.manifest && this.manifest.playlists) || [];
  };

  //--- endless-audio descriptors -----------------------------------------------------------
  //Grain tables / texture statistics live in sidecars, one per (clip, mode), because a grain
  //table dwarfs the whole rest of the manifest. Fetched LAZILY, the first time a bed using
  //one comes into range, and cached forever after — there are only ever a handful.
  //
  //Absent, unfetched or malformed all return null, and the caller plays the clip as an
  //ordinary loop. That degradation is deliberate: a repeating bed is a far better failure
  //than a silent one, and it is what an older runtime does with this manifest anyway.
  SoundscapeStreamer.prototype.texture = function(assetId, kind){
    if(!this.manifest || !this.manifest.textures) return null;
    var key = assetId + ':' + kind;
    this._textures = this._textures || {};
    var c = this._textures[key];
    if(c && !(c.retryAt != null && this.now() >= c.retryAt)) return c.desc || null;

    var entry = null, list = this.manifest.textures;
    for(var i = 0; i < list.length; i++){
      if(list[i] && list[i].assetId === assetId && list[i].kind === kind){ entry = list[i]; break; }
    }
    if(!entry || !entry.url){ this._textures[key] = { desc: null }; return null; }

    var self = this, fails = (c && c.fails || 0) + 1;
    var slot = this._textures[key] = { pending: true, desc: null, fails: fails, retryAt: null };
    var url = /^https?:|^\//.test(entry.url) ? entry.url : this.baseUrl + entry.url;
    (this.fetcher || fetch)(url)
      .then(function(r){ if(!r.ok) throw new Error('texture HTTP ' + r.status); return r.json(); })
      .then(function(doc){ slot.desc = _inflateTexture(doc); slot.pending = false; },
            function(){ slot.pending = false; slot.retryAt = self.now() + Math.min(300, 5 * Math.pow(2, fails - 1)); });
    return null;
  };

  //The sidecar's on-disk form back into what core/texture consumes. A grain table travels as
  //base64 (a 20k-grain graph is ~160 kB that way and ~700 kB as a decimal array); statistics
  //are small enough to be plain JSON and need nothing done to them.
  function _inflateTexture(doc){
    if(!doc) return null;
    if(doc.kind !== 'grain') return doc;
    if(typeof doc.neighbours !== 'string') return doc;   //already inflated
    var nb = _b64(doc.neighbours), w = _b64(doc.weights);
    return {
      kind: 'grain', version: doc.version,
      grainMs: doc.grainMs, hopMs: doc.hopMs, count: doc.count, k: doc.k,
      neighbours: new Int16Array(nb.buffer, nb.byteOffset, nb.byteLength / 2),
      weights: w
    };
  }
  function _b64(s){
    if(typeof atob !== 'undefined'){
      var bin = atob(s), out = new Uint8Array(bin.length);
      for(var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(s, 'base64'));
  }

  R.SoundscapeStreamer = SoundscapeStreamer;
})(Echo.runtime.streaming);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime.streaming;
}
