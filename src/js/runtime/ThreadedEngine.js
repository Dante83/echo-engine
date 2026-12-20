//runtime/ThreadedEngine — the host that wires the thread fast-path together.
//
//The framework-agnostic spatializer Engine (native PannerNode/Biquad/Gain graph) lives on
//the main thread and is driven by a flat param snapshot every frame. WHO produces and
//delivers that snapshot is a deployment choice this host makes, transparently to callers:
//
//   • SAB + Worker + Worklet  — physics-worker writes the seqlock snapshot in shared
//     memory; echo-processor reads it on the audio clock and posts the freshest frame to
//     us; we apply it to the native graph. (fast path; needs COOP/COEP cross-origin isolation)
//   • SAB + Worker, no Worklet — same producer, but WE read the shared snapshot on rAF.
//   • Worker, no SAB          — physics-worker posts a transferable frame copy each tick.
//   • No Worker               — a PhysicsResolver runs on the main thread in the rAF loop.
//
//Every path ends in the same `engine.update(floats, num)` call, so the Worker/Worklet are
//pure OPTIMISATIONS — the no-thread fallback is feature-identical, just on the main thread.
//This is browser-only glue (Worker / AudioWorklet / AudioContext); the pure logic it
//orchestrates (PhysicsResolver, SnapshotReader) is unit-tested headlessly on its own.

Echo.runtime = Echo.runtime || {};

(function(R){
  var T = function(){ return Echo.core.thread; };

  //opts: { maxSources, ringCapacity, workerUrl, processorUrl, bundleUrl, intervalMs,
  //        sab:bool(default auto), worker:bool, worklet:bool, engine:{…Engine opts} }
  function ThreadedEngine(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.opts = opts;
    this.engine = Echo.core.spatializer.Engine.create(ctx, opts.engine || {});
    this.maxSources = opts.maxSources || (opts.engine && opts.engine.maxVoices) || 24;

    var th = T();
    this.useSAB = (opts.sab !== false) && th.canUseSAB();
    this.useWorker = (opts.worker !== false) && (typeof Worker !== 'undefined') && !!opts.workerUrl;
    //Worklet consumer requires a Worker producer: with no worker the main-thread resolver
    //already applies every frame it writes, and a worklet reading the same SAB would
    //double-apply (frames counted twice, onFrame fired twice per frame).
    this.useWorklet = this.useSAB && this.useWorker && (opts.worklet !== false) && !!(ctx.audioWorklet) && !!opts.processorUrl;

    this.transport = th.createTransport({
      maxSources: this.maxSources,
      ringCapacity: opts.ringCapacity || 256,
      useSAB: this.useSAB,
      sink: null //set below for the no-worker local path
    });

    this.worker = null;
    this.node = null;          //AudioWorkletNode
    this.reader = null;        //SnapshotReader (cross-thread SAB read, no worklet)
    this.resolver = null;      //PhysicsResolver (no-worker fallback)
    this.frames = 0;           //count of param frames applied (liveness / verification)
    this._raf = null;
    this._running = false;
    this._fellBack = false;
    this.onFrame = opts.onFrame || null;   //per-frame hook, clocked by the param producer

    //Last driver state, cached so a fallback (worker → main thread) resumes seamlessly.
    this._lastEmitters = null;
    this._lastListenerPos = { x: 0, y: 0, z: 0 };
    this._lastOrient = null;
    this._lastMedium = null;   //{ name, amount }
    this._lastEnv = null;
    this._lastProbeField = null;
    this._roomAt = 0;          //last reverb-bus retune timestamp (ms) — see _loop
  }

  //Single place every path funnels through to push a frame at the native graph. Also fires
  //the optional onFrame hook — a callback clocked by whatever drives params (the Worklet /
  //Worker on the threaded paths), so callers can update source motion at audio cadence
  //*without* relying on requestAnimationFrame, which the browser throttles to ~1 Hz in a
  //backgrounded tab. (rAF should drive visuals only.)
  ThreadedEngine.prototype._apply = function(floats, num){
    this.frames++;
    this.engine.update(floats, num);
    if(this.onFrame){
      try { this.onFrame(this); }
      catch(e){ if(typeof console !== 'undefined') console.error('[echo] onFrame threw:', e); }
    }
  };

  //Register a per-frame callback (fn(threadedEngine)). Pass null to clear.
  ThreadedEngine.prototype.setFrameCallback = function(fn){ this.onFrame = fn || null; return this; };

  ThreadedEngine.create = function(ctx, opts){ return new ThreadedEngine(ctx, opts); };

  //Boot the chosen path. Async because addModule() is. Resolves to `this`.
  ThreadedEngine.prototype.start = function(){
    var self = this, th = T();
    if(this._running) return Promise.resolve(this);
    this._running = true;
    this._fellBack = false; //a restarted engine may fall back again

    if(this.useWorker){
      this.worker = new Worker(this.opts.workerUrl);
      this.worker.onmessage = function(e){
        var d = e.data; if(!d) return;
        if(d.cmd === 'frame'){ self._apply(d.floats, d.num); return; }
        if(d.cmd === 'worker-ready'){ if(typeof console !== 'undefined') console.info('[echo] physics worker ready (' + d.mode + ')'); return; }
        if(d.cmd === 'worker-error'){
          if(typeof console !== 'undefined') console.error('[echo] physics worker reported:', d.message, d.stack || '');
          self._fallbackToMainThread('worker reported: ' + d.message);
          return;
        }
      };
      //The outer error event is opaque (Firefox blanks the message), so we mainly rely on
      //the worker-error message above; this catches the case where the worker SCRIPT itself
      //fails to load (before any of our code runs).
      this.worker.onerror = function(e){
        if(typeof console !== 'undefined') console.error('[echo] physics worker error event:', (e && e.message) || '(no message — worker script likely failed to load)', e && e.filename);
        self._fallbackToMainThread('worker error event');
      };
      this.worker.onmessageerror = function(e){
        if(typeof console !== 'undefined') console.error('[echo] physics worker message error:', e);
      };
      this.worker.postMessage({
        cmd: 'init',
        mode: this.useSAB ? 'sab' : 'local',
        sab: this.transport.sab,
        ringSab: this.transport.ringSab,
        ringCapacity: this.transport.ringCapacity,
        maxSources: this.maxSources,
        bundleUrl: this.opts.bundleUrl,
        intervalMs: this.opts.intervalMs || 16
      });
    } else {
      //No Worker: resolve on the main thread, straight into our own snapshot buffer.
      this.resolver = new Echo.core.worker.PhysicsResolver({ maxSources: this.maxSources });
      //Replay driver state set before start() — or before a stop()/start() cycle, which
      //discards the previous resolver (mirrors _fallbackToMainThread's resume).
      this.resolver.setListener(this._lastListenerPos);
      if(this._lastEnv) this.resolver.setEnv(this._lastEnv);
      if(this._lastMedium) this.resolver.setMedium(this._lastMedium.name ? Echo.core.medium[this._lastMedium.name] : null, this._lastMedium.amount);
      if(this._lastEmitters) this.resolver.setEmitters(this._lastEmitters);
      if(this._lastProbeField) this.resolver.setProbeField(this._lastProbeField);
      if(this._lastLos) this.resolver.setLineOfSight(this._lastLos);
      if(this._lastMasks) this.resolver.setMasks(this._lastMasks);
    }

    var boot = Promise.resolve();
    if(this.useWorklet){
      boot = this.ctx.audioWorklet.addModule(this.opts.processorUrl).then(function(){
        self.node = new AudioWorkletNode(self.ctx, 'echo-processor', {
          processorOptions: {
            sab: self.transport.sab,
            maxSources: self.maxSources,
            ctrlInts: th.CTRL_INTS, fps: th.FIELDS_PER_SOURCE,
            seqIdx: th.CTRL.SEQ, numIdx: th.CTRL.NUM_SOURCES,
            postEveryQuanta: Math.max(1, Math.round(self.ctx.sampleRate / 128 / 60))
          }
        });
        self.node.port.onmessage = function(e){ self._apply(e.data.floats, e.data.num); };
        //The processor must be in the graph to run, but emits silence — route through a
        //muted gain so it stays alive without contributing signal.
        var sink = self.ctx.createGain(); sink.gain.value = 0;
        self.node.connect(sink).connect(self.ctx.destination);
      }).catch(function(err){
        //addModule can fail (404, parse error, unsupported). Don't lose audio: fall back
        //to reading the shared snapshot on the main thread.
        if(typeof console !== 'undefined') console.warn('[echo] worklet unavailable, main-thread read:', err);
        self.node = null;
        self.reader = new Echo.core.worklet.SnapshotReader(self.transport.snapshot, { maxSources: self.maxSources });
      });
    } else if(this.useWorker && this.useSAB){
      //Worker produces into shared memory but there's no worklet to read it — the main
      //thread does the cross-thread seqlock read each rAF (graceful-underflow safe).
      this.reader = new Echo.core.worklet.SnapshotReader(this.transport.snapshot, { maxSources: this.maxSources });
    }

    return boot.then(function(){ self._loop(); return self; });
  };

  //Main-thread loop. Only does work when the chosen path leaves something for the main
  //thread: resolve (no worker) or cross-thread read (worker+SAB, no worklet). When a
  //worklet or a non-SAB worker pushes frames to us, this loop isn't needed at all.
  ThreadedEngine.prototype._loop = function(){
    var self = this;
    if(self._loopActive) return;               //already running — don't double-schedule
    if(!self.resolver && !self.reader) return; //frames arrive via port/postMessage
    self._loopActive = true;
    function frame(){
      if(!self._running){ self._loopActive = false; return; }
      if(self.resolver){
        //Single-thread: we wrote it, so read the buffer we just wrote directly (no seqlock
        //needed — there's no other writer). LocalSnapshot.read() would return _latest,
        //which is only set cross-thread, so use .floats.
        var num = self.resolver.resolve(self.transport.snapshot);
        //Baked acoustics: the resolver samples the listener's room fingerprint each
        //resolve (probeSample); the reverb bus lives with the AudioContext, so WE retune
        //it — at ~4 Hz like the three-adapter (setRoom self-guards small drifts).
        var ps = self.resolver.probeSample;
        if(ps && self.engine.setRoom){
          var nowMs = Date.now();
          if(nowMs - self._roomAt > 250){
            self._roomAt = nowMs;
            self._roomBands = self._roomBands || {};
            self._roomBands.low = ps.rt60Low; self._roomBands.mid = ps.rt60Mid; self._roomBands.high = ps.rt60High;
            self.engine.setRoom(self._roomBands, ps.preDelay, ps.reverbGain, ps.echoDensity);
          }
        }
        self._apply(self.transport.snapshot.floats, num);
      } else if(self.reader){
        var n = self.reader.read();
        self._apply(self.reader.frame, n);
      }
      if(typeof requestAnimationFrame !== 'undefined'){
        self._raf = requestAnimationFrame(frame); self._rafIsTimeout = false;
      } else {
        self._raf = setTimeout(frame, 16); self._rafIsTimeout = true;
      }
    }
    frame();
  };

  //Tear down the threaded producers/consumers and resolve on the main thread instead. Used
  //when the physics Worker fails (e.g. importScripts blocked by COEP). Re-applies the cached
  //driver state so audio resumes without the caller doing anything. Idempotent.
  ThreadedEngine.prototype._fallbackToMainThread = function(reason){
    if(this._fellBack || this.resolver) return;
    this._fellBack = true;
    if(typeof console !== 'undefined') console.warn('[echo] falling back to main-thread resolve (' + (reason || '') + ')');

    if(this.worker){ try { this.worker.terminate(); } catch(e){} this.worker = null; }
    if(this.node){ try { this.node.disconnect(); } catch(e){} this.node = null; }
    this.reader = null;

    this.resolver = new Echo.core.worker.PhysicsResolver({ maxSources: this.maxSources });
    this.resolver.setListener(this._lastListenerPos);
    if(this._lastEnv) this.resolver.setEnv(this._lastEnv);
    if(this._lastMedium) this.resolver.setMedium(this._lastMedium.name ? Echo.core.medium[this._lastMedium.name] : null, this._lastMedium.amount);
    if(this._lastEmitters) this.resolver.setEmitters(this._lastEmitters);
    if(this._lastProbeField) this.resolver.setProbeField(this._lastProbeField);
    if(this._lastLos) this.resolver.setLineOfSight(this._lastLos);
    if(this._lastMasks) this.resolver.setMasks(this._lastMasks);
    if(this._lastOrient) this.engine.setListener({ x: 0, y: 0, z: 0 }, this._lastOrient);
    this._loop();
    return this;
  };

  //--- driver API (same surface regardless of path) --------------------------
  ThreadedEngine.prototype.setEmitters = function(descriptors){
    this._lastEmitters = descriptors;
    if(this.worker) this.worker.postMessage({ cmd: 'emitters', emitters: descriptors });
    else if(this.resolver) this.resolver.setEmitters(descriptors);
    return this;
  };

  //Listener: orientation goes to the native AudioListener (HRTF rotation), position goes
  //to the producer for translating emitters into listener-local space (origin convention).
  ThreadedEngine.prototype.setListener = function(worldPos, orient){
    this._lastListenerPos = worldPos; if(orient) this._lastOrient = orient;
    this.engine.setListener({ x: 0, y: 0, z: 0 }, orient);
    if(this.worker) this.worker.postMessage({ cmd: 'listener', position: [worldPos.x, worldPos.y, worldPos.z] });
    else if(this.resolver) this.resolver.setListener(worldPos);
    return this;
  };

  ThreadedEngine.prototype.setEnv = function(env){
    this._lastEnv = env;
    if(this.worker) this.worker.postMessage({ cmd: 'env', env: env });
    else if(this.resolver) this.resolver.setEnv(env);
    return this;
  };

  //Baked acoustic probe field (bake/probe-field.fromPacked output). No-worker path: the
  //resolver folds per-source occlusion each resolve and the loop above retunes the reverb
  //bus from its listener sample. Worker path: posted as a structured clone (the packed
  //Float32Array survives intact); physics-worker adoption is a forward note — the editor's
  //audition (no-worker) is the first consumer.
  ThreadedEngine.prototype.setProbeField = function(field){
    this._lastProbeField = field || null;
    if(this.worker) this.worker.postMessage({ cmd: 'probeField', field: field });
    else if(this.resolver) this.resolver.setProbeField(field);
    return this;
  };

  //Ecotope scatter on the threaded path. The engine decides what fires; EcotopeHost turns
  //that into voices. Wiring it here is what makes interval/jitter AUDITIONABLE — the editor
  //drives this class, not the SceneAdapter, so before this the authored randomness could
  //only be heard after shipping.
  //
  //Transients are merged into the emitter list posted to the resolver, so they resolve
  //through the exact same slot pipeline as placed emitters (distance, occlusion, LoS, room).
  ThreadedEngine.prototype.setEcotope = function(engine, ports){
    var self = this;
    if(!engine){ this._ecoHost = null; this._ecoTransients = null; return this; }
    this._ecoHost = new Echo.runtime.EcotopeHost({
      engine: engine,
      ports: ports || {
        //Default ports: transients ride the emitter list rather than owning voice slots, so
        //there is no separate budget to keep in sync.
        allocId:   function(){ return self._ecoSeq = (self._ecoSeq || 0) + 1; },
        releaseId: function(){},
        spawn:     function(){},
        free:      function(){},
        resolve:   function(assetId){ return self._ecoResolve ? self._ecoResolve(assetId) : true; },
        //This class holds no manifest, so the host sets `assetGain` (assetId → linear) to have
        //each clip's own loudness applied to its one-shots.
        gainOf:    function(assetId){ return self.assetGain ? self.assetGain(assetId) : null; },
        publish:   function(live){ self._ecoTransients = live; }
      }
    });
    return this;
  };

  //Advance ecotope by dt. `resolve` answers "is this asset ready" (return true when the host
  //streams by id and has no buffer object to offer).
  ThreadedEngine.prototype.tickEcotope = function(dt, ctx, resolve){
    if(!this._ecoHost) return null;
    this._ecoResolve = resolve || null;
    return this._ecoHost.tick(dt, ctx, this._lastListenerPos);
  };

  //The live ecotope one-shots as emitter descriptors, for merging into setEmitters().
  ThreadedEngine.prototype.ecotopeEmitters = function(){
    var live = this._ecoTransients;
    if(!live || !live.length) return null;
    var out = [];
    for(var i = 0; i < live.length; i++){
      var o = live[i];
      out.push({ kind: 'point', id: o.id, assetId: o.assetId, position: o.position,
                 volume: o.volume, playbackRate: o.playbackRate, loop: false,
                 refDistance: o.refDistance != null ? o.refDistance : 1,
                 maxDistance: o.maxDistance, distanceModel: o.distanceModel });
    }
    return out;
  };

  //Painted soundscape masks (core/masks) for area-emitter beds. The plain data crosses the
  //thread boundary fine; the SAMPLER is rebuilt resolver-side because functions cannot.
  ThreadedEngine.prototype.setMasks = function(set){
    this._lastMasks = set || null;
    if(this.worker) this.worker.postMessage({ cmd: 'masks', masks: set });
    else if(this.resolver) this.resolver.setMasks(set);
    return this;
  };

  //One streamed mask tile. Masks are TILED, so setMasks posts what is essentially a header
  //and the tiles follow as the listener moves — a worker that only ever saw the header would
  //sample every bed as unpainted. On the main-thread path the resolver shares the very same
  //set object and has already got the tile, so this is a cheap no-op there.
  ThreadedEngine.prototype.setMaskTile = function(maskId, tileIdx, pixels){
    if(this.worker) this.worker.postMessage({ cmd: 'maskTile', maskId: maskId, tileIdx: tileIdx, pixels: pixels });
    else if(this.resolver) this.resolver.putMaskTile(maskId, tileIdx, pixels);
    return this;
  };

  //Sequenced beds (music / radio). Same reason setEcotope lives here: the EDITOR drives this
  //class and never touches SceneAdapter, so a playlist wired only into the adapter would be
  //silent while authoring and fine in the build. Both hosts bind it.
  ThreadedEngine.prototype.setPlaylists = function(entries, ports, rng){
    if(!entries || !entries.length){ this._playlistHost = null; this._plVoices = null; return this; }
    var self = this;
    ports = ports || {};
    //Wrap (rather than require) the publish port, so a caller that only cares about
    //scheduling still gets its voices kept alive. Nothing published = nothing writing the
    //param slot = a track that plays for 0.25 s — see PlaylistHost's header.
    var userPublish = ports.publish;
    ports.publish = function(live){
      self._plVoices = live;
      if(userPublish) userPublish(live);
    };
    this._playlistHost = new Echo.runtime.PlaylistHost({ ports: ports });
    this._playlistHost.setPlaylists(entries, rng);
    return this;
  };

  ThreadedEngine.prototype.tickPlaylists = function(dt, ctx){
    if(this._playlistHost) this._playlistHost.tick(dt, ctx);
    return this;
  };

  //The live playlist voices as emitter descriptors, for merging into setEmitters() — the
  //exact counterpart of ecotopeEmitters(), and for the same reason.
  //
  //They are AREA emitters on the playlist's own mask, so a music bed resolves through the
  //identical pipeline a `mix` bed does: coverage-scaled gain, occlusion, line of sight, the
  //baked room, and the arrival aim. Before this the voices had no slot at all and Engine's
  //spawn grace freed them a quarter of a second after they started.
  ThreadedEngine.prototype.playlistEmitters = function(){
    var live = this._plVoices;
    return (live && live.length) ? live : null;
  };

  //Pairwise line-of-sight inputs (core/los). Needs no bake — a hill occludes whether or not
  //anyone has pressed Bake.
  //
  //MAIN-THREAD PATH ONLY for `heightAt`: it is a function, and functions do not survive
  //postMessage. On the worker path the boxes (plain data) still cross; terrain LoS silently
  //stays main-thread. The editor's audition runs {worker:false}, so it gets both.
  ThreadedEngine.prototype.setLineOfSight = function(opts){
    this._lastLos = opts || null;
    if(this.worker){
      var o = opts || {};
      this.worker.postMessage({ cmd: 'lineOfSight', boxes: o.boxes || null, samples: o.samples || 24 });
    } else if(this.resolver){
      this.resolver.setLineOfSight(opts);
    }
    return this;
  };

  //Global medium percept (e.g. underwater). `presetName` is a key on Echo.core.medium
  //('UNDERWATER') so it survives the thread boundary as a string; null clears to air.
  ThreadedEngine.prototype.setMedium = function(presetName, amount){
    this._lastMedium = { name: presetName, amount: amount };
    if(this.worker) this.worker.postMessage({ cmd: 'medium', preset: presetName, amount: amount });
    else if(this.resolver) this.resolver.setMedium(presetName ? Echo.core.medium[presetName] : null, amount);
    return this;
  };

  //Spawning audio buffers always happens main-thread (the native graph lives here).
  ThreadedEngine.prototype.spawn = function(sourceId, buffer, opts){ return this.engine.spawn(sourceId, buffer, opts); };
  ThreadedEngine.prototype.spawnStream = function(sourceId, mediaEl, opts){ return this.engine.spawnStream(sourceId, mediaEl, opts); };
  ThreadedEngine.prototype.free = function(sourceId, fadeSec){ this.engine.free(sourceId, fadeSec); return this; };

  ThreadedEngine.prototype.stop = function(){
    this._running = false;
    if(this._raf != null){
      //Cancel with the scheduler that issued the handle — rAF ids and timeout ids share a
      //numeric space, so calling both could cancel an unrelated timer.
      if(this._rafIsTimeout) clearTimeout(this._raf);
      else if(typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(this._raf);
      this._raf = null;
    }
    //The cancelled frame() never runs its early-exit, so clear the loop guard here or a
    //later start() would find it stuck true and never reschedule the loop.
    this._loopActive = false;
    this.resolver = null;
    this.reader = null;
    if(this.worker){ this.worker.postMessage({ cmd: 'stop' }); this.worker.terminate(); this.worker = null; }
    if(this.node){ try { this.node.disconnect(); } catch(e){} this.node = null; }
    return this;
  };

  ThreadedEngine.prototype.describe = function(){
    return {
      transport: this.transport.mode,
      worker: !!this.worker,
      worklet: !!this.node,
      mainThreadResolve: !!this.resolver,
      mainThreadRead: !!this.reader,
      maxSources: this.maxSources,
      frames: this.frames
    };
  };

  //Short human label for the active path, for HUDs/diagnostics.
  ThreadedEngine.prototype.pathLabel = function(){
    if(this.node) return 'SAB + worker + worklet';
    if(this.worker && this.useSAB) return 'SAB + worker (main reads)';
    if(this.worker) return 'worker (non-SAB postMessage)';
    return 'main-thread (no threads)';
  };

  R.ThreadedEngine = ThreadedEngine;
})(Echo.runtime);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.runtime;
}
