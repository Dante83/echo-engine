//Echo.js — the echo-engine global namespace bootstrap.
//
//MUST load first. Every other source file attaches to the `Echo` object this
//defines: core engine modules → `Echo.core.*`, framework adapters (A-Frame /
//Three.js) → `Echo.runtime.*`. Mirrors a-faraway-land's `ALand.js` convention so
//the whole webland suite shares one mental model.
//
//Dual-environment by design: the *core* must run headless (Node + an
//OfflineAudioContext shim, for CI tests) AND in the browser. So this file makes no
//assumption about `window` — it binds to `globalThis`. A-Frame/Three adapters are
//the ONLY parts allowed to touch `window`/`AFRAME`, and they guard for it.

(function(root){
  var Echo = root.Echo || {};
  root.Echo = Echo;

  //Sub-namespaces. `core` = framework-agnostic engine (no Three/A-Frame). `runtime`
  //= the adapters + components that bind core to A-Frame/Three at use-site.
  Echo.core = Echo.core || {};
  Echo.runtime = Echo.runtime || {};

  //Bake-offline philosophy, asserted in code as well as the README: echo-engine
  //drives parametric DSP at runtime from baked data — it does NOT simulate ray/wave
  //acoustics in the audio thread. Feature code can read this to stay honest.
  Echo.PHILOSOPHY = 'bake-offline-drive-parameters-at-runtime';

  Echo.VERSION = '0.1.1';
})(typeof globalThis !== 'undefined' ? globalThis : this);

//version — semver parse/compare helpers, used to detect soundscape.json/runtime
//version mismatches under the same additive-format policy a-faraway-land uses for
//map.json. Lifted intentionally from a-land's core/version.js so the suite stays
//consistent; attaches to Echo.core.

Echo.core = Echo.core || {};

Echo.core.parseVersion = function(versionString){
  var match = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionString);
  if(!match){
    throw new Error('echo-engine: invalid version string "' + versionString + '" (expected major.minor.patch)');
  }
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10)
  };
};

//Returns -1, 0, or 1 (a < b, a === b, a > b).
Echo.core.compareVersions = function(a, b){
  var pa = typeof a === 'string' ? Echo.core.parseVersion(a) : a;
  var pb = typeof b === 'string' ? Echo.core.parseVersion(b) : b;
  if(pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if(pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if(pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
};

//thread/schema — the FROZEN cross-thread data contract.
//
//Two distinct kinds of cross-thread data flow between the physics Worker (producer)
//and the audio side (consumer), and they want different transports:
//
//  1. Per-source PARAMETER STATE (gain, filter cutoffs, position, …). The consumer
//     only ever wants the *latest* consistent snapshot — never a backlog. Carried by
//     a seqlock double-snapshot (see ParamTransport). This file defines its layout.
//
//  2. Discrete EVENTS (spawn source, free source, trigger one-shot). These must not
//     be dropped or coalesced, so they ride a FIFO ring buffer (see RingBuffer). This
//     file defines the opcodes.
//
//This layout is a published contract: it may only grow ADDITIVELY (append fields /
//opcodes, bump Echo.VERSION minor) — never reorder or repurpose, exactly like
//a-faraway-land's additive map.json policy. The worklet, the Worker, and the test
//harness all read these constants; nothing hardcodes offsets.

Echo.core = Echo.core || {};
Echo.core.thread = Echo.core.thread || {};

(function(T){
  //--- per-source parameter fields (Float32, in slot order) -------------------
  //One source = one contiguous run of these floats. Positions are in LISTENER-LOCAL
  //space (the Worker resolves listener pose before writing), which is the natural
  //input for Web Audio's PannerNode and lets the consumer stay listener-agnostic.
  var FIELDS = [
    'flags',         //bitfield (see FLAG_*); 0 ⇒ slot inactive
    'gain',          //linear amplitude (distance × occlusion × author volume)
    'lpfCutoff',     //Hz — combined medium + occlusion low-pass (biquad)
    'hpfCutoff',     //Hz — high-pass (rarely used; default ~20)
    'reverbSend',    //linear 0..1 — send level into the reverb bus
    'posX', 'posY', 'posZ',        //source position, listener-local metres
    'orientX', 'orientY', 'orientZ', //cone axis, listener-local unit vector
    'coneInnerDeg',  //inner cone angle (deg); 360 ⇒ omni
    'coneOuterDeg',  //outer cone angle (deg)
    'coneOuterGain', //linear gain outside the outer cone
    'playbackRate'   //pitch / speed multiplier (1 = unity)
  ];

  T.FIELDS = FIELDS;
  T.FIELD = {};
  for(var i = 0; i < FIELDS.length; i++) T.FIELD[FIELDS[i]] = i;
  T.FIELDS_PER_SOURCE = FIELDS.length;
  T.BYTES_PER_FLOAT = 4;
  T.BYTES_PER_SOURCE = T.FIELDS_PER_SOURCE * T.BYTES_PER_FLOAT;

  //--- per-source flag bits ---------------------------------------------------
  T.FLAG_ACTIVE   = 1 << 0;  //slot holds a live source
  T.FLAG_LOOPING  = 1 << 1;  //source loops (vs. one-shot)
  T.FLAG_MUTED    = 1 << 2;  //temporarily silenced (still allocated)
  //Bypasses BAKED ROOM ACOUSTICS: probe-field.applySlot leaves a dry slot alone, so it
  //gets no Δ-occlusion duck and no room wetness. Set by sources with no meaningful world
  //position (head-locked ambience, near-field beds) and by sources the author wants
  //deliberately outside the environment (music). NOT the same as FLAG_MUTED — a dry
  //source is at full level, it just doesn't live in the room.
  T.FLAG_DRY      = 1 << 3;
  //The source is IN the medium the listener is in, and already sounds like it: the
  //underwater bed, the plunge as the head goes under. A medium percept (medium/underwater)
  //leaves it alone — no muffling, no transmission loss — because its recipe IS the medium.
  T.FLAG_IN_MEDIUM = 1 << 4;
  //Skip the HRTF panner entirely: the voice goes straight to the master bus, so it neither
  //turns with the listener's head nor loses its stereo image (a PannerNode downmixes to
  //mono). For music and surround beds, which are "the world around you" rather than a point.
  T.FLAG_NONSPATIAL = 1 << 5;

  //--- seqlock control header (Int32, lives in its own aligned region) --------
  //SEQ: even ⇒ stable, odd ⇒ write in progress (seqlock). NUM_SOURCES: slots the
  //consumer should scan. SAMPLE_RATE/GENERATION: diagnostics + reload detection.
  T.CTRL = { SEQ: 0, NUM_SOURCES: 1, SAMPLE_RATE: 2, GENERATION: 3 };
  T.CTRL_INTS = 8; //reserve 8 int32 (32 bytes) — additive headroom

  //--- event ring opcodes (discrete, FIFO) ------------------------------------
  T.OP = {
    NOOP: 0,
    SPAWN_SOURCE: 1,   //args: [sourceId, assetId, flags]
    FREE_SOURCE: 2,    //args: [sourceId]
    TRIGGER_ONESHOT: 3,//args: [sourceId, assetId]  (ecotope / playrandom)
    SET_MEDIUM: 4,     //args: [mediumId]  (e.g., air=0, underwater=1)
    SET_LISTENER: 5    //args: [posX,posY,posZ, fwdX,fwdY,fwdZ, upX,upY,upZ] (×1000 fixed)
  };

  //Bytes needed for a param snapshot region holding `maxSources` slots, including
  //the (double) seqlock buffers. ParamTransport owns the actual allocation; this is
  //the single place the size is derived so producer + consumer always agree.
  T.paramRegionBytes = function(maxSources){
    return T.CTRL_INTS * 4 + maxSources * T.BYTES_PER_SOURCE;
  };
})(Echo.core.thread);

//Dual-env: expose for Node test harness. Stripped from the browser bundle by
//make-combined.py.


//thread/RingBuffer — a lock-free single-producer/single-consumer FIFO for discrete
//events (spawn/free/trigger/listener), over a SharedArrayBuffer with Atomics.
//
//Why a ring and not the seqlock snapshot: events must not be coalesced or dropped
//(a missed "trigger one-shot" is an audible miss; a missed "free source" leaks a
//voice). Parameter *state* uses the seqlock (ParamTransport) because there the
//consumer only wants the latest value.
//
//Records are FIXED-SIZE (RECORD_INTS int32) so the ring needs no length framing:
//[opcode, arg0 … arg8]. SET_LISTENER (9 args) is the widest payload, so 10 int32.
//
//Single-writer + single-reader is the contract (Worker writes, audio side reads, or
//vice-versa for the return channel). With one producer and one consumer, a relaxed
//head/tail with an Atomics release on publish is correct and wait-free — no CAS loop.
//
//Falls back to a plain in-memory array queue when SAB is unavailable; same API, so
//ParamTransport's non-SAB path reuses it within a thread and pairs it with
//postMessage across threads.

Echo.core = Echo.core || {};
Echo.core.thread = Echo.core.thread || {};

(function(T){
  var RECORD_INTS = 10;             //opcode + up to 9 args
  var HEAD_INTS = 2;                //[writeIndex, readIndex] in record units
  T.RING_RECORD_INTS = RECORD_INTS;

  //Bytes for a ring holding `capacity` events.
  T.ringBytes = function(capacity){
    return (HEAD_INTS + capacity * RECORD_INTS) * 4;
  };

  //--- SAB-backed ring --------------------------------------------------------
  function SabRing(sab, capacity){
    this.capacity = capacity;
    this.i32 = new Int32Array(sab);   //[w, r, ...records]
    this.sab = sab;
    this._rec = new Int32Array(RECORD_INTS); //scratch for reads
  }
  //Producer: returns false if full (consumer must catch up; we never block).
  SabRing.prototype.push = function(opcode, args){
    var w = Atomics.load(this.i32, 0);
    var r = Atomics.load(this.i32, 1);
    if(w - r >= this.capacity) return false; //full — drop is caller's call
    var base = HEAD_INTS + (w % this.capacity) * RECORD_INTS;
    this.i32[base] = opcode;
    if(args){ for(var k = 0; k < args.length && k < RECORD_INTS - 1; k++) this.i32[base + 1 + k] = args[k] | 0; }
    for(var z = (args ? args.length : 0); z < RECORD_INTS - 1; z++) this.i32[base + 1 + z] = 0;
    Atomics.store(this.i32, 0, w + 1); //publish (release): record fully written first
    return true;
  };
  //Consumer: returns the next record as a fresh Int32Array, or null if empty.
  SabRing.prototype.shift = function(){
    var r = Atomics.load(this.i32, 1);
    var w = Atomics.load(this.i32, 0);
    if(r === w) return null; //empty
    var base = HEAD_INTS + (r % this.capacity) * RECORD_INTS;
    var out = new Int32Array(RECORD_INTS);
    for(var k = 0; k < RECORD_INTS; k++) out[k] = this.i32[base + k];
    Atomics.store(this.i32, 1, r + 1); //consume
    return out;
  };
  SabRing.prototype.drain = function(fn){
    var rec;
    while((rec = this.shift()) !== null) fn(rec);
  };

  //--- plain-array fallback (no SAB) ------------------------------------------
  //Identical API. Within a thread it's a real queue; across threads ParamTransport
  //serializes pushes through postMessage into the consumer's local ArrayRing.
  function ArrayRing(capacity){
    this.capacity = capacity;
    this.q = [];
  }
  ArrayRing.prototype.push = function(opcode, args){
    if(this.q.length >= this.capacity) return false;
    var rec = new Int32Array(RECORD_INTS);
    rec[0] = opcode;
    if(args){ for(var k = 0; k < args.length && k < RECORD_INTS - 1; k++) rec[1 + k] = args[k] | 0; }
    this.q.push(rec);
    return true;
  };
  ArrayRing.prototype.shift = function(){ return this.q.length ? this.q.shift() : null; };
  ArrayRing.prototype.drain = function(fn){ var rec; while((rec = this.shift()) !== null) fn(rec); };

  T.SabRing = SabRing;
  T.ArrayRing = ArrayRing;

  //Factory: hand it a SAB (shared) or a capacity (fallback).
  T.createRing = function(opts){
    opts = opts || {};
    if(opts.sab) return new SabRing(opts.sab, opts.capacity);
    return new ArrayRing(opts.capacity || 256);
  };
})(Echo.core.thread);



//thread/ParamTransport — the unified per-source parameter channel.
//
//The audio consumer wants the *latest consistent* parameter snapshot every render
//quantum, and must NEVER block. Two interchangeable backends provide exactly that:
//
//  • SAB backend — a seqlock over a SharedArrayBuffer. The producer brackets each
//    write with an odd→even sequence counter; the reader copies the float region and
//    retries only if the counter moved mid-copy. Bounded retries: if it can't get a
//    clean read (writer is mid-write right now), it returns false and the caller
//    REUSES its last-known values — the "graceful underflow" the research doc calls
//    for, never a stalled audio thread.
//
//  • Non-SAB backend — same writer API, but endWrite() ships a *copy* of the float
//    region through a host-provided sink (wired to Worker.postMessage). The consumer
//    applies copies as they arrive and reads its local latest. This is the COOP/COEP-
//    free fallback; it adds a frame of latency but is otherwise feature-identical.
//
//Both backends share the schema in thread/schema.js, so producer and consumer never
//disagree on layout. The event ring (RingBuffer) rides alongside for discrete ops.

Echo.core = Echo.core || {};
Echo.core.thread = Echo.core.thread || {};

(function(T){
  var CTRL = T.CTRL, FPS = T.FIELDS_PER_SOURCE;

  //=== SAB seqlock snapshot ===================================================
  function SabSnapshot(sab, maxSources){
    this.maxSources = maxSources;
    this.ctrl = new Int32Array(sab, 0, T.CTRL_INTS);
    this.floats = new Float32Array(sab, T.CTRL_INTS * 4, maxSources * FPS);
    this.sab = sab;
  }
  //--- producer ---
  SabSnapshot.prototype.beginWrite = function(){
    Atomics.add(this.ctrl, CTRL.SEQ, 1);          //→ odd: write in progress
  };
  SabSnapshot.prototype.endWrite = function(numSources){
    Atomics.store(this.ctrl, CTRL.NUM_SOURCES, numSources | 0);
    Atomics.add(this.ctrl, CTRL.SEQ, 1);          //→ even: stable
  };
  SabSnapshot.prototype.setField = function(slot, fieldIdx, value){
    this.floats[slot * FPS + fieldIdx] = value;
  };
  SabSnapshot.prototype.writeSlot = function(slot, values){ //values: Float32Array(FPS)
    this.floats.set(values, slot * FPS);
  };
  //--- consumer ---
  //Copies the latest stable snapshot into `out` (Float32Array). Returns the source
  //count on success, or -1 if no clean read within `maxRetries` (caller keeps prior).
  SabSnapshot.prototype.read = function(out, maxRetries){
    var tries = maxRetries || 4;
    while(tries-- > 0){
      var s1 = Atomics.load(this.ctrl, CTRL.SEQ);
      if(s1 & 1) continue;                          //writer mid-write
      out.set(this.floats);
      var n = Atomics.load(this.ctrl, CTRL.NUM_SOURCES);
      var s2 = Atomics.load(this.ctrl, CTRL.SEQ);
      if(s1 === s2) return n;                        //consistent copy
    }
    return -1;                                       //fall back to last-known
  };

  //=== non-SAB snapshot (postMessage-backed) ==================================
  function LocalSnapshot(maxSources, sink){
    this.maxSources = maxSources;
    this.floats = new Float32Array(maxSources * FPS);
    this._latest = new Float32Array(maxSources * FPS); //consumer side
    this._num = 0;
    this._sink = sink || null;     //fn(copyFloat32, numSources) — host wires to postMessage
  }
  //--- producer ---
  LocalSnapshot.prototype.beginWrite = function(){ /* no-op: copy is atomic at flush */ };
  LocalSnapshot.prototype.endWrite = function(numSources){
    this._num = numSources | 0;
    if(this._sink){
      var copy = new Float32Array(this.floats); //transferable copy; never share producer buffer
      this._sink(copy, this._num);
    }
  };
  LocalSnapshot.prototype.setField = function(slot, fieldIdx, value){ this.floats[slot * FPS + fieldIdx] = value; };
  LocalSnapshot.prototype.writeSlot = function(slot, values){ this.floats.set(values, slot * FPS); };
  //--- consumer (called by host when a copy arrives via postMessage) ---
  LocalSnapshot.prototype.apply = function(floats, numSources){
    this._latest.set(floats); this._num = numSources | 0;
  };
  LocalSnapshot.prototype.read = function(out){
    out.set(this._latest); return this._num; //always succeeds (latest-known)
  };

  T.SabSnapshot = SabSnapshot;
  T.LocalSnapshot = LocalSnapshot;

  //=== facade =================================================================
  //create({ maxSources, ringCapacity, useSAB, sink }) → a transport. When useSAB,
  //allocates the SAB(s) and exposes them on `.sab` / `.ringSab` so the host can
  //postMessage them to the worker/worklet (which rebuild views via attach()).
  T.createTransport = function(opts){
    opts = opts || {};
    var maxSources = opts.maxSources || 64;
    var ringCap = opts.ringCapacity || 256;
    var useSAB = !!opts.useSAB;

    if(useSAB){
      var paramSab = new SharedArrayBuffer(T.paramRegionBytes(maxSources));
      var ringSab = new SharedArrayBuffer(T.ringBytes(ringCap));
      return {
        mode: 'sab',
        maxSources: maxSources,
        sab: paramSab,
        ringSab: ringSab,
        ringCapacity: ringCap,
        snapshot: new SabSnapshot(paramSab, maxSources),
        ring: T.createRing({ sab: ringSab, capacity: ringCap })
      };
    }
    return {
      mode: 'local',
      maxSources: maxSources,
      ringCapacity: ringCap,
      snapshot: new LocalSnapshot(maxSources, opts.sink || null),
      ring: T.createRing({ capacity: ringCap })
    };
  };

  //Rebuild a transport's views from SABs received via postMessage (worker/worklet
  //side). For 'local' mode the consumer constructs its own LocalSnapshot and feeds
  //it via apply(); this helper covers the SAB case.
  T.attachTransport = function(msg){
    return {
      mode: 'sab',
      maxSources: msg.maxSources,
      snapshot: new SabSnapshot(msg.sab, msg.maxSources),
      ring: T.createRing({ sab: msg.ringSab, capacity: msg.ringCapacity })
    };
  };
})(Echo.core.thread);



//thread/env — runtime capability detection for the thread spine.
//
//The whole SAB fast-path hinges on cross-origin isolation (COOP/COEP). This is the
//single biggest deployment gotcha for a static, server-free suite, so the engine
//probes it explicitly and the host picks the transport accordingly — never assuming.
//
//There is also a documented WebKit history where a *posted* SharedArrayBuffer was
//not actually shared; so we treat `crossOriginIsolated` as necessary-but-not-
//sufficient and let the host run a one-time round-trip self-test (see verifySharing)
//before committing to the SAB path in production.

Echo.core = Echo.core || {};
Echo.core.thread = Echo.core.thread || {};

(function(T){
  //Sentinel a controlled worker writes back through a posted SAB to prove sharing.
  T.SAB_PROBE_SENTINEL = 0xECC0;

  //Best-effort static capability check. True ⇒ SAB + Atomics exist AND the context
  //is cross-origin isolated (so a posted SAB is shareable, per spec).
  T.canUseSAB = function(){
    try {
      if(typeof SharedArrayBuffer === 'undefined') return false;
      if(typeof Atomics === 'undefined') return false;
      //crossOriginIsolated is defined on Window and WorkerGlobalScope. In Node it's
      //absent, but SAB works there freely — treat "no flag but SAB present" as ok for
      //headless test environments.
      var g = (typeof globalThis !== 'undefined') ? globalThis : self;
      if(typeof g.crossOriginIsolated === 'boolean') return g.crossOriginIsolated;
      return true; //Node / non-browser: SAB usable
    } catch(e){ return false; }
  };

  //One-time runtime proof that a posted SAB is genuinely shared (guards the WebKit
  //quirk). Host calls this with a worker it controls; resolves true if a value the
  //worker wrote via Atomics is visible here.
  T.verifySharing = function(testWorker, timeoutMs){
    return new Promise(function(resolve){
      if(!T.canUseSAB()){ resolve(false); return; }
      var sab = new SharedArrayBuffer(4);
      var view = new Int32Array(sab);
      var done = false;
      var to = setTimeout(function(){ if(!done){ done = true; resolve(false); } }, timeoutMs || 1000);
      testWorker.onmessage = function(){
        if(done) return; done = true; clearTimeout(to);
        resolve(Atomics.load(view, 0) === T.SAB_PROBE_SENTINEL); //worker stamps this if truly shared
      };
      testWorker.postMessage({ cmd: 'echo-sab-probe', sab: sab });
    });
  };

  //Human-readable summary for diagnostics / the demo HUD.
  T.describe = function(){
    var sab = T.canUseSAB();
    var g = (typeof globalThis !== 'undefined') ? globalThis : self;
    return {
      sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      atomics: typeof Atomics !== 'undefined',
      crossOriginIsolated: (typeof g.crossOriginIsolated === 'boolean') ? g.crossOriginIsolated : null,
      transport: sab ? 'sab' : 'local'
    };
  };
})(Echo.core.thread);



//spatializer/audio-math — pure DSP/geometry helpers shared by the voice chain, the
//physics worker, and the tests. No Web Audio, no Three.js — just numbers, so it is
//unit-testable under plain `node` and reusable on every thread.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){
  var TAU = Math.PI * 2;

  S.dbToLinear = function(db){ return Math.pow(10, db / 20); };
  S.linearToDb = function(lin){ return 20 * Math.log10(Math.max(lin, 1e-9)); };
  S.clamp = function(x, lo, hi){ return x < lo ? lo : (x > hi ? hi : x); };

  //--- distance attenuation models (mirror PannerNode's, so we can pre-compute
  //gains for non-Panner paths and assert them in tests against analytic truth) ---
  //ref = reference distance (full gain), max = clamp distance, rolloff = falloff rate.
  //`length` is used by 'line' only (see lineIntensity).
  //`refLength` (line only, optional): see below.
  S.distanceGain = function(model, distance, ref, max, rolloff, length, refLength){
    ref = ref || 1; max = max || 10000; rolloff = (rolloff == null) ? 1 : rolloff;
    var d = S.clamp(distance, ref, max);
    switch(model){
      case 'linear':
        return 1 - rolloff * (d - ref) / (max - ref);
      case 'exponential':
        return Math.pow(d / ref, -rolloff);
      case 'line':
        //A FINITE LINE SOURCE of `length` metres, heard broadside from its middle: a stretch of
        //beach, a lake bank. No PannerNode equivalent. Within ~length/π of it the level falls
        //3 dB per doubling (cylindrical spreading); well beyond, 6 dB (it has become a point).
        //⚠ The inverse law on a voice that stands for 100 m of breakers put surf 6 dB too quiet
        //at 100 m and ~9 dB at 250 m, which is the whole of "the wind drowns the sea".
        if(!(length > 0) && !(refLength > 0)) return ref / d;
        //POWER-NORMALISED when the caller says what length its level was quoted for. A water
        //recipe already scales its amplitude by √A (total power ∝ metres of beach), so the
        //law must carry only how that power SPREADS: I ∝ (P/L)·∫dx/(d²+x²). Normalising at the
        //reference distance for EVERY length (below) counted the length twice: a 400 m beach
        //was +6 dB over a 100 m one standing 8 m from it (physics: +0.35 dB) and +12 dB far
        //off (physics: +6). Anchored so a `refLength` line at `ref` is still exactly 1.
        if(refLength > 0) return Math.sqrt(linePerMetre(d, length > 0 ? length : 0) / linePerMetre(ref, refLength));
        return Math.sqrt(lineIntensity(d, length) / lineIntensity(ref, length));
      case 'inverse':
      default:
        return ref / (ref + rolloff * (d - ref));
    }
  };

  //Intensity at perpendicular distance d from the midpoint of a uniform line of length L, up to
  //a constant: ∫ dx / (d² + x²) over ±L/2 = (2/d)·atan(L/2d). Tends to L/d² (a point) as L → 0
  //and to π/d (an infinite line) as L → ∞.
  function lineIntensity(d, L){ return Math.atan(L / (2 * d)) / d; }
  //The same per unit length (total power held fixed), → 1/(2d²) as L → 0.
  function linePerMetre(d, L){ return L > 1e-9 ? lineIntensity(d, L) / L : 1 / (2 * d * d); }

  //--- geometry ---------------------------------------------------------------
  //Listener-local azimuth (rad, 0 = front, +right) / elevation (rad) / distance →
  //cartesian in Web Audio's right-handed convention (+x right, +y up, -z forward).
  S.sphericalToCartesian = function(azimuth, elevation, distance, out){
    out = out || {};
    var ce = Math.cos(elevation);
    out.x = distance * ce * Math.sin(azimuth);
    out.y = distance * Math.sin(elevation);
    out.z = -distance * ce * Math.cos(azimuth);
    return out;
  };
  S.cartesianToSpherical = function(x, y, z, out){
    out = out || {};
    var dist = Math.sqrt(x * x + y * y + z * z);
    out.distance = dist;
    out.azimuth = Math.atan2(x, -z);                 //0 = front, +right
    out.elevation = dist > 1e-9 ? Math.asin(S.clamp(y / dist, -1, 1)) : 0;
    return out;
  };

  //--- cone gain (matches PannerNode cone math) -------------------------------
  //axis: unit vector from source toward where it "faces" (listener-local). toListener:
  //unit vector from source to listener. Angles in DEGREES (Web Audio convention).
  S.coneGain = function(axisDotToListener, innerDeg, outerDeg, outerGain){
    if(innerDeg >= 360) return 1; //omni
    var angle = Math.acos(S.clamp(axisDotToListener, -1, 1)) * 180 / Math.PI;
    var inner = innerDeg / 2, outer = outerDeg / 2;
    if(angle <= inner) return 1;
    if(angle >= outer) return outerGain;
    var t = (angle - inner) / (outer - inner);
    return 1 + (outerGain - 1) * t;
  };

  //--- crude binaural cue model (for the non-HRTF fallback + ITD/ILD assertions) ---
  //Equal-power pan gain pair for an azimuth; +az = right. Returns {l, r} in [0,1].
  S.equalPowerPan = function(azimuth){
    //Map azimuth [-pi/2..pi/2] → pan [-1..1] (+right), then equal-power split so
    //l²+r²=1 at every position (no centre dip).
    var pan = S.clamp(Math.sin(azimuth), -1, 1);
    var theta = (pan + 1) * 0.25 * Math.PI; //0..pi/2
    return { l: Math.cos(theta), r: Math.sin(theta) };
  };

  //Interaural time difference (seconds) for a given azimuth — Woodworth spherical-
  //head approximation. Used to assert ITD sign/magnitude in tests (source at right →
  //positive ITD → right ear earlier).
  S.HEAD_RADIUS_M = 0.0875;
  S.SPEED_OF_SOUND = 343;
  S.itdSeconds = function(azimuth){
    var a = S.clamp(azimuth, -Math.PI / 2, Math.PI / 2);
    return (S.HEAD_RADIUS_M / S.SPEED_OF_SOUND) * (a + Math.sin(a));
  };
})(Echo.core.spatializer);



//spatializer/SourceVoice — one reusable per-source signal chain.
//
//Chain (the research doc's MVP topology):
//  BufferSource → LPF(biquad) → HPF(biquad) → Gain → Panner(HRTF) → master
//                                              └─→ reverbSend(gain) → reverb bus
//
//The persistent nodes (filters/gain/panner/send) are built ONCE and reused — only
//the AudioBufferSourceNode is recreated per play(), because buffer sources are
//single-use. That is what makes a voice poolable: stealing a voice just re-points
//its source, it doesn't rebuild the graph.
//
//Distance attenuation is owned by our Gain node (panner.rolloffFactor = 0), so it is
//deterministic and analytically testable — the Panner only does HRTF panning, never
//a second, hidden distance roll-off. Positions are LISTENER-LOCAL (listener sits at
//the origin facing -z), matching the param snapshot the Worker writes.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){
  var F; //thread schema field map, resolved lazily (load order independent)
  function fields(){ return F || (F = Echo.core.thread.FIELD); }

  function SourceVoice(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.smoothing = opts.smoothing == null ? 0.01 : opts.smoothing; //setTargetAtTime tau (s)

    this.lpf = ctx.createBiquadFilter(); this.lpf.type = 'lowpass';  this.lpf.frequency.value = 22050;
    this.hpf = ctx.createBiquadFilter(); this.hpf.type = 'highpass'; this.hpf.frequency.value = 20;
    this.gain = ctx.createGain();        this.gain.gain.value = 0;
    this.panner = ctx.createPanner();
    this.panner.panningModel = 'HRTF';
    this.panner.distanceModel = 'inverse';
    this.panner.rolloffFactor = 0;       //we own distance gain (see header)
    this.send = ctx.createGain();        this.send.gain.value = 0;

    this.lpf.connect(this.hpf);
    this.hpf.connect(this.gain);
    //Two routes to master: through the HRTF panner (placed sources) or straight (FLAG_NONSPATIAL).
    //Both stay connected; applySlot crossfades them so a recycled voice can switch cleanly.
    this.spatialOut = ctx.createGain();  this.spatialOut.gain.value = 1;
    this.directOut = ctx.createGain();   this.directOut.gain.value = 0;
    this.gain.connect(this.panner);
    this.panner.connect(this.spatialOut);
    this.spatialOut.connect(buses.master);
    this.gain.connect(this.directOut);
    this.directOut.connect(buses.master);
    this.gain.connect(this.send);
    this.send.connect(buses.reverb);

    this.source = null;
    this.stream = null;         //live MediaElement, when this voice is playing a stream
    this.active = false;
    this.sourceId = -1;
    this._lastGain = 0;                   //for voice-stealing "steal the quietest"
    this._spawnedAt = -Infinity;          //play() timestamp (spawn-grace, see Engine.update)
    this._confirmed = false;              //slot has been seen ACTIVE at least once
    this._releaseUntil = 0;               //ctx time this voice finishes fading out (see release)
    this._fadeInUntil = 0;                //ctx time this voice finishes fading IN (see play)
    this._dry = false;                    //last seen FLAG_DRY — voice-stealing protects beds/music
  }

  //Start playback of `buffer`. Re-creates the one-shot BufferSource.
  //
  //`playOpts.fadeInSec` is the OTHER half of a crossfade. Gain is always pinned to 0 here and
  //raised by the next applySlot, which normally smooths over `this.smoothing` (~10 ms) — right
  //for a bird coming into range, badly wrong for a 5 s music crossfade, where the outgoing
  //track spends five seconds fading against an incoming one that arrived instantly. Recording
  //the deadline lets applySlot stretch its ramp to match. The scheduler has always emitted
  //this field; nothing read it.
  SourceVoice.prototype.play = function(buffer, playOpts){
    playOpts = playOpts || {};
    if(this.source){ try { this.source.stop(); } catch(e){} this.source.disconnect(); }
    //CRITICAL, and the trap release()'s fade introduces: a recycled voice may still be
    //running the ramp-to-zero scheduled by its previous release. Left in place that ramp
    //keeps dragging the NEW source toward silence. Cancel it and pin the gain at 0 — the
    //next applySlot ramps up from there, which also removes the click on spawn.
    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = playOpts.fadeInSec > 0 ? (t0 + playOpts.fadeInSec) : 0;
    var src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = !!playOpts.loop;
    if(playOpts.playbackRate) src.playbackRate.value = playOpts.playbackRate;
    src.connect(this.lpf);
    src.start(playOpts.when || 0, playOpts.offset || 0);
    var self = this;
    src.onended = function(){ if(self.source === src){ self.active = false; } };
    this.source = src;
    this.active = true;
    this._spawnedAt = this.ctx.currentTime;
    this._confirmed = false;
    return this;
  };

  //Start playback of a LIVE STREAM (an <audio>/<video> element) instead of a decoded buffer.
  //
  //Everything downstream is untouched — the MediaElementSource lands on the same lpf → hpf →
  //gain → panner chain — so a radio inherits distance attenuation, occlusion, line of sight,
  //baked room acoustics, release fades and FLAG_DRY for free. That is the whole reason this
  //is a second SOURCE rather than a second pipeline.
  //
  //THREE TRAPS, all of them things that fail at runtime rather than at review:
  //  1. createMediaElementSource may be called ONCE per element, ever — a second call throws.
  //     The node is cached on the element itself, so re-spawning the same station reuses it.
  //  2. A cross-origin stream WITHOUT CORS headers is "tainted": it plays through the element
  //     but renders SILENCE through Web Audio. crossOrigin is set here, but the endpoint must
  //     still send Access-Control-Allow-Origin — that part is not fixable in code.
  //  3. Streams have no duration, no meaningful loop, and no reliable seek. Ecotope TTLs and
  //     one-shot logic must never be handed one.
  SourceVoice.prototype.playStream = function(mediaEl, playOpts){
    playOpts = playOpts || {};
    if(!mediaEl || !this.ctx.createMediaElementSource) return this;
    if(this.source){ try { this.source.stop(); } catch(e){} try { this.source.disconnect(); } catch(e){} }

    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = playOpts.fadeInSec > 0 ? (t0 + playOpts.fadeInSec) : 0;

    //One node per element, forever (trap 1).
    var node = mediaEl._echoNode;
    if(!node){
      try { node = mediaEl._echoNode = this.ctx.createMediaElementSource(mediaEl); }
      catch(e){
        if(typeof console !== 'undefined') console.warn('[echo] createMediaElementSource failed:', e);
        return this;
      }
    }
    try { node.disconnect(); } catch(e){}
    node.connect(this.lpf);
    if(playOpts.playbackRate) mediaEl.playbackRate = playOpts.playbackRate;
    var p = mediaEl.play();
    if(p && p['catch']) p['catch'](function(err){
      if(typeof console !== 'undefined') console.warn('[echo] stream play() rejected:', err);
    });

    this.source = null;          //no BufferSource to stop — release() pauses the element
    this.stream = mediaEl;
    mediaEl._echoVoice = this;   //the element's current owner, see stop()
    this.active = true;
    this._spawnedAt = this.ctx.currentTime;
    this._confirmed = false;
    return this;
  };

  //Start an ENDLESS TEXTURE — grain-graph or statistical resynthesis — instead of a buffer or
  //a stream. The third source mode, and it exists for the same reason playStream does: what
  //changes is where the samples come from, and NOTHING downstream should have to know.
  //
  //Landing on the same lpf → hpf → gain → panner → send chain means a texture cloud inherits
  //distance attenuation, occlusion, line of sight, baked room acoustics, FLAG_DRY, release
  //fades and voice-stealing protection unchanged, for free.
  //
  //ONE VOICE PER CLOUD, not one per grain. The pool is 24 voices by default; a grain cloud
  //firing 16 grains a second as 16 voices would empty it in a second and silence everything
  //else in the world. All the internal sources hang off this voice's own filter input and are
  //invisible to the pool.
  //
  //  desc  — the analysis descriptor (see core/texture/{GrainGraph,TextureStats})
  //  opts  — { buffer, playbackRate, fadeInSec, rng }; `buffer` is the source recording,
  //          required for 'grain' and unused for 'stat'.
  SourceVoice.prototype.playTexture = function(desc, opts){
    opts = opts || {};
    var TX = Echo.core.texture;
    if(!TX || !desc) return this;
    this.stop();

    var t0 = this.ctx.currentTime, g0 = this.gain.gain;
    try { g0.cancelScheduledValues(t0); g0.setValueAtTime(0, t0); } catch(e){ g0.value = 0; }
    this._releaseUntil = 0;
    this._fadeInUntil = opts.fadeInSec > 0 ? (t0 + opts.fadeInSec) : 0;

    if(desc.kind === 'grain'){
      if(!opts.buffer || !TX.GrainGraph.isValid(desc)) return this;
      this._texture = {
        kind: 'grain',
        graph: new TX.GrainGraph(desc, { rng: opts.rng }),
        buffer: opts.buffer,
        rate: opts.playbackRate || 1,
        nextAt: t0,                    //audio-clock time the next grain should start
        nodes: [],
        window: _hannCurve()
      };
    } else if(desc.kind === 'stat'){
      if(!TX.statsValid(desc)) return this;
      this._texture = _buildStatGraph(this, desc, opts);
      if(!this._texture) return this;
    } else if(desc.kind === 'recipe'){
      //A WIND RECIPE (core/texture/WindRecipe): a few filtered noises whose params the OWNER
      //drives by writing `desc.drivers` — the same "mutate the descriptor, the voice follows"
      //contract as 'stat', at a fraction of the cost (no per-block envelope curves).
      //`desc.model` names another driver model on Echo.core.texture ('WaterRecipe'); absent =
      //WindRecipe, so every wind descriptor ever written still means what it meant.
      if(!TX.RecipeVoice || !desc.recipe) return this;
      var model = desc.model ? TX[desc.model] : null;
      if(desc.model && !model) return this;     //its script is not loaded: silence, not a crash
      this._texture = {
        kind: 'recipe', desc: desc, nodes: [],
        voice: new TX.RecipeVoice(this.ctx, desc.recipe, { destination: this.lpf, model: model }),
        lastAt: -Infinity
      };
    } else {
      return this;
    }

    this.source = null;
    this.active = true;
    this._spawnedAt = t0;
    this._confirmed = false;
    this.pumpTexture();               //fill the first scheduling window immediately
    return this;
  };

  //How far ahead grains/envelopes are scheduled. Long enough that a dropped frame cannot
  //open a gap, short enough that a release() does not have half a second of already-scheduled
  //audio queued behind it.
  var TEXTURE_LOOKAHEAD = 0.35;
  //How often a recipe voice re-reads its drivers. 25 Hz: well above the gust band it carries.
  var RECIPE_CONTROL_SEC = 0.04;

  //A Hann window as a curve for setValueCurveAtTime. Every grain gets one, and it is what
  //makes the stitching inaudible: grains overlap by half their length, and two Hann windows
  //offset by half a period sum to a constant, so the crossfade is seamless by construction
  //rather than by luck.
  var _hann = null;
  function _hannCurve(){
    if(_hann) return _hann;
    var n = 64, c = new Float32Array(n);
    for(var i = 0; i < n; i++) c[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
    return (_hann = c);
  }

  //The statistical-resynthesis graph: one looping noise buffer feeding a bank of bandpass
  //filters, each scaled by an envelope generated to match the analysed statistics.
  //
  //The noise buffer LOOPS and that is fine — it carries no structure to notice. All the
  //perceptible structure is in the envelopes, and those are generated continuously and never
  //repeat.
  function _buildStatGraph(voice, desc, opts){
    var TX = Echo.core.texture, ctx = voice.ctx;
    var gen = new TX.Generator(desc, { rng: opts.rng });
    var noise = ctx.createBuffer(1, Math.max(1, Math.floor(ctx.sampleRate * 2)), ctx.sampleRate);
    var nd = noise.getChannelData(0);
    for(var i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    var src = ctx.createBufferSource();
    src.buffer = noise; src.loop = true;

    var bands = [], nb = desc.bands.length;
    for(var b = 0; b < nb; b++){
      var f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = desc.bands[b].fc;
      f.Q.value = desc.bands[b].q;
      var g = ctx.createGain();
      g.gain.value = 0;
      src.connect(f); f.connect(g); g.connect(voice.lpf);
      bands.push({ filter: f, gain: g });
    }
    try { src.start(0); } catch(e){ return null; }

    var envRate = desc.envRate || 400;
    return {
      kind: 'stat', gen: gen, noise: src, bands: bands,
      envRate: envRate,
      //One block per lookahead window, rounded up so a block always covers it.
      block: Math.max(8, Math.ceil(envRate * TEXTURE_LOOKAHEAD)),
      scratch: null,
      nextAt: voice.ctx.currentTime,
      nodes: []
    };
  }

  function _grainCleanup(src, win){
    return function(){
      try { src.disconnect(); } catch(e){}
      try { win.disconnect(); } catch(e2){}
    };
  }

  //Advance a texture voice. Called once per frame from Engine.update for any voice running
  //one — the scheduling has to happen somewhere on the main thread, and the frame loop is
  //where every other per-voice update already happens.
  SourceVoice.prototype.pumpTexture = function(){
    var X = this._texture;
    if(!X) return;
    var ctx = this.ctx, now = ctx.currentTime, horizon = now + TEXTURE_LOOKAHEAD;

    if(X.kind === 'grain'){
      //Drop finished nodes so the list cannot grow without bound over a long session.
      for(var i = X.nodes.length - 1; i >= 0; i--){
        if(X.nodes[i]._endsAt < now - 0.1) X.nodes.splice(i, 1);
      }
      if(X.nextAt < now) X.nextAt = now + 0.01;   //a stalled tab must not fire a burst
      var g = X.graph, dur = g.grainSec / X.rate, stride = g.strideSec() / X.rate;
      var guard = 0;
      while(X.nextAt < horizon && guard++ < 64){
        var idx = g.next();
        var src = ctx.createBufferSource();
        src.buffer = X.buffer;
        if(X.rate !== 1) src.playbackRate.value = X.rate;
        var win = ctx.createGain();
        win.gain.value = 0;
        try { win.gain.setValueCurveAtTime(X.window, X.nextAt, dur); }
        catch(e){ win.gain.setValueAtTime(1, X.nextAt); }
        src.connect(win); win.connect(this.lpf);
        //Tear the pair down the moment the grain finishes. A grain cloud creates ~16 node
        //pairs a second and runs for as long as the bed is audible; leaving them wired to
        //this.lpf would be tens of thousands of dead nodes in a long session.
        //
        //Via a helper, NOT an inline closure: `src` and `win` are `var`s in this while loop,
        //so an inline handler would capture the variable rather than the value and every
        //grain would end up disconnecting the LAST pair created.
        src.onended = _grainCleanup(src, win);
        var off = g.offsetOf(idx);
        //Clamp: the last grain's window can reach past the end of the recording, and a
        //BufferSource asked to start past its buffer simply plays nothing — a silent gap
        //every time the walk visits the tail.
        if(off + g.grainSec > X.buffer.duration) off = Math.max(0, X.buffer.duration - g.grainSec);
        try { src.start(X.nextAt, off, g.grainSec); } catch(e2){ break; }
        src._endsAt = X.nextAt + dur;
        X.nodes.push(src);
        X.nextAt += stride;
      }
      return;
    }

    if(X.kind === 'recipe'){
      //Control rate only. Everything faster than a gust is already running at audio rate
      //inside the graph, so there is nothing to schedule ahead and nothing to lose to a
      //dropped frame.
      if(now - X.lastAt < RECIPE_CONTROL_SEC) return;
      X.lastAt = now;
      if(X.desc.recipe !== X.voice.recipe) X.voice.setRecipe(X.desc.recipe);
      X.voice.update(X.desc.drivers || {});
      return;
    }

    if(X.kind === 'stat'){
      if(X.nextAt < now) X.nextAt = now + 0.01;
      var guard2 = 0;
      while(X.nextAt < horizon && guard2++ < 8){
        var n = X.block, dt = n / X.envRate;
        if(!X.scratch){
          X.scratch = [];
          for(var b = 0; b < X.bands.length; b++) X.scratch.push(new Float32Array(n));
        }
        X.gen.fillBlock(X.scratch);
        for(var b2 = 0; b2 < X.bands.length; b2++){
          try { X.bands[b2].gain.gain.setValueCurveAtTime(X.scratch[b2], X.nextAt, dt); }
          catch(e3){ /* overlapping curve (a tab that was backgrounded): skip this block */ }
        }
        X.nextAt += dt;
      }
    }
  };

  //Tear down a texture's internal nodes. `at` is the audio-clock time to stop them, so a
  //release can let the tail ring out.
  SourceVoice.prototype._stopTexture = function(at){
    var X = this._texture;
    if(!X) return;
    var i;
    if(X.kind === 'recipe'){
      X.voice.stop(at);
      this._texture = null;
      return;
    }
    for(i = 0; i < X.nodes.length; i++){ try { X.nodes[i].stop(at); } catch(e){} }
    if(X.noise){ try { X.noise.stop(at); } catch(e){} }
    if(X.bands) for(i = 0; i < X.bands.length; i++){
      try { X.bands[i].gain.gain.cancelScheduledValues(at); } catch(e){}
    }
    //DISCONNECT, and not before `at`. A voice is reused for the lifetime of the world, so a
    //stat texture that leaves its 24 filter+gain pairs wired into this.lpf leaks a bank per
    //spawn — after a few dozen the voice is summing hundreds of dead nodes. There is no way
    //to schedule a disconnect on the audio clock, so it goes on a wall-clock timer set to the
    //stop time; disconnecting immediately would cut the release tail dead.
    var delay = Math.max(0, at - this.ctx.currentTime) * 1000 + 50;
    setTimeout(function(){
      for(var j = 0; j < X.nodes.length; j++){ try { X.nodes[j].disconnect(); } catch(e){} }
      if(X.noise){ try { X.noise.disconnect(); } catch(e){} }
      if(X.bands) for(var b = 0; b < X.bands.length; b++){
        try { X.bands[b].filter.disconnect(); } catch(e){}
        try { X.bands[b].gain.disconnect(); } catch(e){}
      }
      X.nodes.length = 0; X.bands = null; X.noise = null;
    }, delay);
    this._texture = null;
  };

  //Apply one source's parameter slot from a flat Float32Array (snapshot layout).
  SourceVoice.prototype.applySlot = function(floats, base){
    var f = fields(), t = this.ctx.currentTime, tau = this.smoothing;
    var g = floats[base + f.gain];
    //Fade-in, while one is running: tau = remaining/3 puts setTargetAtTime's exponential
    //~95% of the way up at the deadline, mirroring exactly what release() does on the way
    //down. Once past it, back to the normal smoothing so the voice tracks the listener
    //moving at full responsiveness.
    var gainTau = tau;
    if(this._fadeInUntil > t){ gainTau = Math.max(tau, (this._fadeInUntil - t) / 3); }
    else if(this._fadeInUntil) this._fadeInUntil = 0;
    this.gain.gain.setTargetAtTime(g, t, gainTau);
    this._lastGain = g;
    //Remembered for voice stealing: dry sources (beds, music) are the mix floor, so
    //"steal the quietest" must not pick them off — see VoicePool._steal.
    this._dry = !!((floats[base + f.flags] | 0) & Echo.core.thread.FLAG_DRY);
    //Unset (≤0) cutoffs fall to the NEUTRAL end of each filter: LPF fully open (hi),
    //HPF fully open (lo) — a zeroed hpfCutoff must never slam the highpass to 22 kHz.
    this.lpf.frequency.setTargetAtTime(clampHz(floats[base + f.lpfCutoff], 40, 22050, 22050), t, tau);
    this.hpf.frequency.setTargetAtTime(clampHz(floats[base + f.hpfCutoff], 10, 22050, 10), t, tau);
    this.send.gain.setTargetAtTime(floats[base + f.reverbSend], t, tau);

    var direct = ((floats[base + f.flags] | 0) & Echo.core.thread.FLAG_NONSPATIAL) ? 1 : 0;
    this.spatialOut.gain.setTargetAtTime(1 - direct, t, tau);
    this.directOut.gain.setTargetAtTime(direct, t, tau);

    //Position (listener-local). positionX/Y/Z are AudioParams in modern browsers;
    //fall back to setPosition() on older implementations.
    var x = floats[base + f.posX], y = floats[base + f.posY], z = floats[base + f.posZ];
    if(this.panner.positionX){
      this.panner.positionX.setTargetAtTime(x, t, tau);
      this.panner.positionY.setTargetAtTime(y, t, tau);
      this.panner.positionZ.setTargetAtTime(z, t, tau);
    } else if(this.panner.setPosition){
      this.panner.setPosition(x, y, z);
    }

    //Cone (directional sources). 360 inner ⇒ omni, the default.
    var inner = floats[base + f.coneInnerDeg];
    if(inner && inner < 360){
      this.panner.coneInnerAngle = inner;
      this.panner.coneOuterAngle = floats[base + f.coneOuterDeg];
      this.panner.coneOuterGain = floats[base + f.coneOuterGain];
      var ox = floats[base + f.orientX], oy = floats[base + f.orientY], oz = floats[base + f.orientZ];
      if(this.panner.orientationX){
        this.panner.orientationX.setTargetAtTime(ox, t, tau);
        this.panner.orientationY.setTargetAtTime(oy, t, tau);
        this.panner.orientationZ.setTargetAtTime(oz, t, tau);
      } else if(this.panner.setOrientation){
        this.panner.setOrientation(ox, oy, oz);
      }
    } else {
      this.panner.coneInnerAngle = 360; this.panner.coneOuterAngle = 360; this.panner.coneOuterGain = 0;
    }
  };

  SourceVoice.prototype.stop = function(){
    if(this.source){ try { this.source.stop(); } catch(e){} }
    //A texture has no single source — it is a cloud of short grains, or a noise bank. Fan out.
    if(this._texture) this._stopTexture(this.ctx.currentTime);
    //A stream has no BufferSource to stop — pause the element and let go of it, or the radio
    //keeps playing (and keeps downloading) after its voice was reclaimed.
    //Unless another voice has since taken the element over (the station re-spawned while this
    //voice was still fading): then it is that voice's to pause.
    if(this.stream){
      if(this.stream._echoVoice === this || !this.stream._echoVoice){
        try { this.stream.pause(); } catch(e){}
        try { if(this.stream._echoNode) this.stream._echoNode.disconnect(); } catch(e){}
        this.stream._echoVoice = null;
      }
      this.stream = null;
    }
    this.active = false;
  };
  //Hand the voice back to the pool. `fadeSec > 0` ramps to silence and stops the source
  //AFTER the ramp instead of slamming gain to 0 — a running source cut to zero is a click,
  //and every voice free is one: an emitter leaving stream radius, a stolen voice, an
  //ecotope one-shot ageing out. `_releaseUntil` marks when the tail is actually done so
  //VoicePool.allocate can prefer voices that have finished fading.
  SourceVoice.prototype.release = function(fadeSec){
    var fade = fadeSec > 0 ? fadeSec : 0;
    this.sourceId = -1;
    this._lastGain = 0;
    this._dry = false;
    this._fadeInUntil = 0;   //a recycled voice must not inherit a half-finished ramp-up
    var t = this.ctx.currentTime, g = this.gain.gain;
    if(fade > 0 && this._texture){
      //A texture fades on the shared gain like everything else; what differs is that its
      //internal nodes have to be stopped at the END of the ramp, not at the start, or the
      //cloud goes silent instantly and the fade has nothing left to fade.
      try {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
        g.setTargetAtTime(0, t, fade / 3);
      } catch(e){ g.value = 0; }
      this._stopTexture(t + fade);
      this._releaseUntil = t + fade;
      this.active = false;
      return;
    }
    if(fade > 0 && (this.source || this.stream)){
      //tau = fade/3 puts setTargetAtTime's exponential ~95% of the way down at `fade`.
      try {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
        g.setTargetAtTime(0, t, fade / 3);
      } catch(e){ g.value = 0; }
      if(this.source){ try { this.source.stop(t + fade); } catch(e){ this.stop(); } }
      else {
        //Streams can't be stopped on the audio clock, so pause after the ramp in wall time.
        var el = this.stream, self = this;
        setTimeout(function(){ if(self.stream === el) self.stop(); }, fade * 1000);
      }
      this._releaseUntil = t + fade;
      this.active = false;
    } else {
      this.stop();
      try { g.cancelScheduledValues(t); } catch(e){}
      g.value = 0;
      this._releaseUntil = 0;
    }
  };

  function clampHz(v, lo, hi, unset){ if(!(v > 0)) return unset; return v < lo ? lo : (v > hi ? hi : v); }

  S.SourceVoice = SourceVoice;
})(Echo.core.spatializer);



//spatializer/ReverbBus — one global reverb send bus for the whole scene.
//
//Topology: every voice's `send` gain feeds this bus's `input`. The input runs through
//a ConvolverNode (the impulse response) and a wet gain into `output`, which the Engine
//connects to master. Voices stay dry on their direct path (Panner→master); only the
//send-tapped signal is wetted here. One shared convolver = O(1) reverb cost regardless
//of voice count, the whole point of an aux send.
//
//The impulse response is GENERATED, not fetched — a decaying-noise IR parameterised by
//RT60 (decay) and pre-delay. This keeps the engine asset-free and deterministic for
//tests. A real baked IR (Phase 4 probe bake) can be dropped in via setImpulse() later;
//the contract (input/output nodes + setImpulse(AudioBuffer)) is frozen now.
//
//Parametric fallback: if ConvolverNode is unavailable (or impulse generation is skipped),
//we degrade to a feedback-delay-ish stub built from a delay + feedback gain + damping
//LPF. It is not a true reverb, but it keeps the wet path audible and the graph shape
//identical, so nothing downstream needs to branch.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  function ReverbBus(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.input = ctx.createGain();           //voices' sends land here
    this.output = ctx.createGain();          //Engine connects this → master
    this.wet = ctx.createGain();
    this.wet.gain.value = opts.wet == null ? 0.9 : opts.wet;

    //Per-band decay (v2 probe contract). A scalar opts.rt60 seeds all three; this.rt60
    //stays the MID band for anything old still reading it.
    var seed = opts.rt60 == null ? 1.8 : opts.rt60;
    this.rt60Low = opts.rt60Low == null ? seed : opts.rt60Low;
    this.rt60Mid = opts.rt60Mid == null ? seed : opts.rt60Mid;
    this.rt60High = opts.rt60High == null ? seed : opts.rt60High;
    this.rt60 = this.rt60Mid;
    this.preDelay = opts.preDelay == null ? 0.012 : opts.preDelay; //seconds
    this.echoDensity = opts.echoDensity == null ? 1 : opts.echoDensity; //1 = dense wash

    this.convolver = null;                   //the current one (see setImpulse)
    this.fallback = null;
    this._out = null;                        //the current convolver's fade gain
    this._fadeUntil = 0;                     //ctx time the running crossfade ends
    this._old = null;                        //what it is fading out
    this._later = null;                      //a change asked for while it runs

    if(typeof ctx.createConvolver === 'function' && opts.parametric !== true){
      this.setImpulse(this.generateImpulse(
        { low: this.rt60Low, mid: this.rt60Mid, high: this.rt60High }, this.preDelay, this.echoDensity));
    } else {
      this._buildParametricFallback();
    }
    this.wet.connect(this.output);
  }

  //Changing rooms: how long the old room's reverb takes to hand over to the new one's.
  var XFADE_SEC = 0.5;
  var _curves = null;
  function curves(){
    if(_curves) return _curves;
    var n = 65, up = new Float32Array(n), down = new Float32Array(n);
    for(var i = 0; i < n; i++){ up[i] = Math.sin(i / (n - 1) * Math.PI / 2); down[i] = Math.cos(i / (n - 1) * Math.PI / 2); }
    return (_curves = { up: up, down: down });
  }

  //Frozen contract: drop in any IR (e.g. a baked probe IR) at runtime.
  //
  //A NEW convolver each time, crossfaded with the old (equal power: two noise IRs are
  //uncorrelated). Swapping the buffer of a sounding convolver cuts its tail dead. One fade at a
  //time; a change asked for meanwhile waits for it, and only the latest is kept.
  ReverbBus.prototype.setImpulse = function(buffer){
    if(this.fallback) return this;
    var self = this, ctx = this.ctx, t = ctx.currentTime;
    if(this._fading()){ this._later = function(){ self.setImpulse(buffer); }; return this; }
    this._dropOld();
    var conv = ctx.createConvolver(), out = ctx.createGain();
    conv.normalize = true;
    conv.buffer = buffer;
    this.input.connect(conv); conv.connect(out); out.connect(this.wet);
    if(this.convolver){
      this._old = { conv: this.convolver, out: this._out };
      if(t > 0){                                 //at time 0 nothing has sounded: just switch
        out.gain.setValueCurveAtTime(curves().up, t, XFADE_SEC);
        this._out.gain.setValueCurveAtTime(curves().down, t, XFADE_SEC);
        this._fadeUntil = t + XFADE_SEC;
        this._watch();
      } else this._dropOld();
    }
    this.convolver = conv; this._out = out;
    return this;
  };
  ReverbBus.prototype._fading = function(){ return this.ctx.currentTime < this._fadeUntil; };
  ReverbBus.prototype._dropOld = function(){
    var o = this._old;
    if(!o) return;
    this._old = null;
    try { this.input.disconnect(o.conv); } catch(e){}
    try { o.conv.disconnect(); o.out.disconnect(); } catch(e){}
  };
  //Fade over (by the AUDIO clock, which a suspended context stops): unhook the old convolver, which
  //otherwise keeps costing CPU, and make the change that was waiting.
  ReverbBus.prototype._watch = function(){
    var self = this;
    setTimeout(function(){
      if(self.ctx.state === 'closed') return;
      if(self._fading()){ self._watch(); return; }
      self._dropOld();
      var f = self._later; self._later = null;
      if(f) f();
    }, Math.max(20, (this._fadeUntil - this.ctx.currentTime) * 1000 + 20));
  };

  //Retune the room from baked probe params at the listener (see bake/probe-field).
  //rt60 = {low,mid,high} (v2) or a scalar (legacy — seeds all bands). echoDensity 0..1
  //shapes the IR's early section (0 = sparse specular slapback taps, 1 = dense wash).
  //Regenerating a convolver IR is not free, so small drifts are ignored: only a >8%
  //move in any band, a >5 ms pre-delay move, or a >0.1 echoDensity move rebuilds
  //(trilerped probe fields change smoothly as you walk, so this fires on room CHANGES,
  //not every frame). The parametric fallback retunes its delay/feedback — cheap, no
  //guard needed; it decays at the MID band and damps harder as rt60High falls off.
  ReverbBus.prototype.setRoom = function(rt60, preDelay, echoDensity){
    var bands = (rt60 != null && typeof rt60 === 'object') ? rt60 : { low: rt60, mid: rt60, high: rt60 };
    var L = Math.max(0.05, bands.low || 0.05);
    var M = Math.max(0.05, bands.mid || 0.05);
    var H = Math.max(0.05, bands.high || 0.05);
    preDelay = Math.max(0, preDelay || 0);
    var d = (echoDensity == null) ? this.echoDensity : Math.max(0, Math.min(1, echoDensity));
    if(this.convolver){
      var rel = Math.max(Math.abs(L - this.rt60Low) / this.rt60Low,
                         Math.abs(M - this.rt60Mid) / this.rt60Mid,
                         Math.abs(H - this.rt60High) / this.rt60High);
      var dPre = Math.abs(preDelay - this.preDelay), dDen = Math.abs(d - this.echoDensity);
      if(rel < 0.08 && dPre < 0.005 && dDen < 0.1){ this._later = null; return this; }
      //Mid-crossfade: hold the request, not a generated IR (a walk asks four times a second).
      if(this._fading()){
        var self = this, want = { low: L, mid: M, high: H };
        this._later = function(){ self.setRoom(want, preDelay, d); };
        return this;
      }
      this.rt60Low = L; this.rt60Mid = M; this.rt60High = H; this.rt60 = M;
      this.preDelay = preDelay; this.echoDensity = d;
      this.setImpulse(this.generateImpulse({ low: L, mid: M, high: H }, preDelay, d));
    } else if(this.fallback){
      this.rt60Low = L; this.rt60Mid = M; this.rt60High = H; this.rt60 = M;
      this.preDelay = preDelay; this.echoDensity = d;
      var delay = this.fallback.delay, fb = this.fallback.feedback;
      delay.delayTime.value = Math.max(0.02, preDelay);
      var loops = Math.max(1, M / delay.delayTime.value);
      fb.gain.value = Math.min(0.95, Math.pow(0.001, 1 / loops));
      //Darker rooms (rt60High ≪ rt60Mid) damp the loop harder.
      this.fallback.damp.frequency.value = 1000 + 5000 * Math.max(0.1, Math.min(1, H / M));
    }
    return this;
  };

  ReverbBus.prototype.setWet = function(level){
    this.wet.gain.setTargetAtTime(level, this.ctx.currentTime, 0.05);
    return this;
  };

  //Decaying-noise impulse response, per-band (v2). Stereo. The noise is split into three
  //bands with one-pole filters (low < ~250 Hz < mid < ~2.5 kHz < high) and each band gets
  //its OWN exponential envelope tuned to reach ~-60 dB at its rt60 (amp factor ln(1000)
  //≈ 6.908) — a mossy hollow's tail goes dark as it dies (rt60High ≪ rt60Low), a stone
  //room stays bright to the end. echoDensity shapes the EARLY section (~first 120 ms):
  //at 1 the wash starts dense (diffusing surfaces); toward 0 the early wash thins out
  //and discrete slapback TAPS appear instead — the flat-cliff-wall echo. A short
  //pre-delay of silence leads the tail. rt60 accepts {low,mid,high} or a scalar
  //(legacy — all bands). Deterministic enough for goldens; tests assert per-band decay
  //envelopes, not exact samples.
  ReverbBus.prototype.generateImpulse = function(rt60, preDelay, echoDensity){
    var bands = (rt60 != null && typeof rt60 === 'object') ? rt60 : { low: rt60, mid: rt60, high: rt60 };
    var rtL = Math.max(0.05, bands.low || 1.8);
    var rtM = Math.max(0.05, bands.mid || 1.8);
    var rtH = Math.max(0.05, bands.high || 1.8);
    var density = (echoDensity == null) ? 1 : Math.max(0, Math.min(1, echoDensity));
    var sr = this.ctx.sampleRate;
    var pre = Math.max(0, Math.floor((preDelay || 0) * sr));
    var tail = Math.max(1, Math.floor(Math.max(rtL, rtM, rtH) * sr));
    var len = pre + tail;
    var buf = this.ctx.createBuffer(2, len, sr);
    var dL = 6.908 / (rtL * sr), dM = 6.908 / (rtM * sr), dH = 6.908 / (rtH * sr);
    //One-pole smoothing coefficients for the band split (low | mid | high shelves).
    var kLow = 1 - Math.exp(-2 * Math.PI * 250 / sr);
    var kMid = 1 - Math.exp(-2 * Math.PI * 2500 / sr);
    var earlyN = Math.min(tail, Math.floor(0.12 * sr));   //the "echo character" window
    for(var ch = 0; ch < 2; ch++){
      var data = buf.getChannelData(ch);
      for(var i = 0; i < pre; i++) data[i] = 0;
      var lp1 = 0, lp2 = 0;
      for(var n = 0; n < tail; n++){
        var wht = Math.random() * 2 - 1;
        lp1 += kLow * (wht - lp1);          //≤250 Hz
        lp2 += kMid * (wht - lp2);          //≤2.5 kHz
        var s = lp1 * Math.exp(-dL * n) + (lp2 - lp1) * Math.exp(-dM * n) + (wht - lp2) * Math.exp(-dH * n);
        //Sparse rooms thin the early wash — the taps below carry the echo instead.
        if(n < earlyN) s *= density + (1 - density) * 0.15;
        data[pre + n] = s;
      }
      //Discrete specular taps for low-density rooms: up to 8 slapbacks spread over the
      //early window, decaying with the mid band, alternating sign across channels for a
      //little width. density 1 → none (pure wash).
      var taps = Math.round((1 - density) * 8);
      for(var k2 = 1; k2 <= taps; k2++){
        var at = Math.floor(earlyN * k2 / (taps + 1));
        data[pre + at] += Math.exp(-dM * at) * 0.8 * ((k2 + ch) & 1 ? -1 : 1);
      }
    }
    return buf;
  };

  //Delay + damped feedback. Crude, but keeps the wet path alive without a convolver.
  ReverbBus.prototype._buildParametricFallback = function(){
    var ctx = this.ctx;
    var delay = ctx.createDelay(1.0);
    delay.delayTime.value = Math.max(0.02, this.preDelay);
    var fb = ctx.createGain();
    //feedback chosen so energy decays ~60 dB over rt60 given the delay loop time.
    var loops = Math.max(1, this.rt60 / delay.delayTime.value);
    fb.gain.value = Math.min(0.95, Math.pow(0.001, 1 / loops));
    var damp = ctx.createBiquadFilter(); damp.type = 'lowpass'; damp.frequency.value = 4000;

    this.input.connect(delay);
    delay.connect(damp);
    damp.connect(fb);
    fb.connect(delay);     //feedback loop
    damp.connect(this.wet);
    this.fallback = { delay: delay, feedback: fb, damp: damp };
  };

  S.ReverbBus = ReverbBus;
})(Echo.core.spatializer);



//spatializer/VoicePool — a fixed pool of SourceVoice chains with allocation + stealing.
//
//The PDF caps active PannerNodes at ~16–32; building/tearing-down chains per play is
//expensive and GC-churny, so we build N chains once and recycle them. allocate() hands
//out a free (or stolen) voice and binds it to a sourceId; the sourceId→voice map lets
//the param updater find the right chain each frame.
//
//Stealing policy: "steal the quietest." When the pool is exhausted we evict the voice
//with the lowest _lastGain (the least audible one), which is the cheapest perceptual
//casualty. Ties broken by oldest allocation. This is the standard game-audio approach.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  //Chains beyond `capacity`, so a stolen voice can finish its fade while the source that replaced
  //it plays. `capacity` is still how many sources sound at once.
  var SPARES = 8;

  function VoicePool(ctx, buses, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.capacity = opts.capacity || 24;
    //Fade applied when a voice is handed back (see SourceVoice.release). 0 restores the
    //old instant-cut behaviour.
    this.releaseSec = opts.releaseSec == null ? 0.04 : opts.releaseSec;
    this.voices = [];
    this.byId = Object.create(null); //sourceId → voice
    this._seq = 0;                   //monotonic allocation stamp for tie-breaking
    var voiceOpts = { smoothing: opts.smoothing };
    for(var i = 0; i < this.capacity + SPARES; i++){
      var v = new S.SourceVoice(ctx, buses, voiceOpts);
      v._allocStamp = -1;
      this.voices.push(v);
    }
  }

  //Bind a voice to sourceId and return it, evicting the quietest if `capacity` are in use.
  //
  //A voice taken from something still SOUNDING is never the one handed out: it is freed like any
  //other, and fades on its own chain while the new source starts on a spare. Re-pointing the same
  //chain pinned its gain to 0 mid-waveform, which is a click.
  VoicePool.prototype.allocate = function(sourceId){
    var have = this.byId[sourceId];
    if(have && !have.active) return have;               //finished: reuse as it is
    if(have) this.free(sourceId);                       //restarted while still sounding
    else if(this.activeCount() >= this.capacity){
      var victim = this._steal();
      if(victim) this.free(victim.sourceId);
    }
    //Prefer a voice whose release fade is over; failing that the one nearest its end (only when
    //more than SPARES voices are fading at once — play() then cancels its ramp).
    var v = null, now = this.ctx.currentTime;
    for(var i = 0; i < this.voices.length; i++){
      var c = this.voices[i];
      if(c.sourceId !== -1) continue;
      if(c._releaseUntil <= now){ v = c; break; }
      if(!v || c._releaseUntil < v._releaseUntil) v = c;
    }
    if(!v) return null;
    v.sourceId = sourceId;
    v._allocStamp = ++this._seq;
    this.byId[sourceId] = v;
    return v;
  };

  //Finished (inactive) voices first — evicting one is free; then non-dry before dry; then
  //lowest _lastGain (the least audible casualty); ties → oldest allocation.
  //
  //The dry tier matters: beds and music are deliberately quiet and continuous, so pure
  //"steal the quietest" would evict the ambient bed to make room for the tenth bird — the
  //mix floor is exactly what you must not drop. Dry voices are still stealable when every
  //voice is dry, so the pool can never deadlock.
  VoicePool.prototype._steal = function(){
    var victim = null;
    for(var i = 0; i < this.voices.length; i++){
      var v = this.voices[i];
      if(v.sourceId === -1) continue;  //a spare, or one already fading out
      if(!victim) { victim = v; continue; }
      if(!v.active !== !victim.active){
        if(!v.active) victim = v;      //an ended one-shot beats anything still sounding
        continue;
      }
      if(!v._dry !== !victim._dry){
        if(!v._dry) victim = v;        //prefer sacrificing a world source over the bed
        continue;
      }
      if(v._lastGain < victim._lastGain ||
         (v._lastGain === victim._lastGain && v._allocStamp < victim._allocStamp)){
        victim = v;
      }
    }
    return victim;
  };

  //Is a source at this gain worth a voice now? Yes while there is room; once full, only if it is
  //clearly louder (+6 dB, the recipe bank's margin) than the one it would evict. Whoever retries
  //every frame must ask this first: allocate() always evicts, so two sources over the budget
  //otherwise take one voice from each other for ever, restarting each time.
  var STEAL_MARGIN = 2;
  VoicePool.prototype.admits = function(gain, dry){
    if(this.activeCount() < this.capacity) return true;
    var v = this._steal();
    if(!v || !v.active) return !!v;
    if(!v._dry !== !dry) return !!dry;     //a bed outranks a world source, never the reverse
    return gain > v._lastGain * STEAL_MARGIN;
  };

  VoicePool.prototype.get = function(sourceId){ return this.byId[sourceId] || null; };

  //`fadeSec` overrides the pool's default release for this one voice. A music crossfade needs
  //seconds, not the 40 ms click-guard every other free wants, and without the override a
  //sequenced track would cut off instead of fading under the next one.
  VoicePool.prototype.free = function(sourceId, fadeSec){
    var v = this.byId[sourceId];
    if(!v) return;
    //Only what is sounding earns a fade; a finished voice is just reset, and free at once.
    v.release(v.active ? (fadeSec != null ? fadeSec : this.releaseSec) : 0);
    v._allocStamp = -1;
    //⚠ sourceId MUST go back to -1. allocate()'s free-scan skips anything with
    //`sourceId !== -1`, so leaving it set marked a freed voice busy forever: after the first
    //free the pool never found a free voice again and every subsequent allocate fell through
    //to _steal(). That still returns a voice, so it looks fine — but stealing unbinds
    //whatever it takes, so spawning one source could silently silence another, and the
    //two-pass "prefer a voice whose release fade has finished" logic above never ran at all.
    //activeCount() counts on the same field and drifted up to capacity for the same reason.
    v.sourceId = -1;
    delete this.byId[sourceId];
  };

  VoicePool.prototype.activeCount = function(){
    var n = 0;
    for(var i = 0; i < this.voices.length; i++) if(this.voices[i].sourceId !== -1) n++;
    return n;
  };

  S.VoicePool = VoicePool;
})(Echo.core.spatializer);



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

//spatializer/Engine — the framework-agnostic mixer facade.
//
//This is the seam between "params" and "sound." It owns the master bus, the global
//reverb bus, and the voice pool, and it exposes a tiny surface the rest of the system
//drives:
//
//  spawn(sourceId, buffer, opts)   – bind a voice to a sourceId and start it
//  update(floats, numSources)      – apply a flat param snapshot for this frame
//  setListener(pos, orient)        – move/orient the listener
//  free(sourceId) / freeAll()      – release voices
//
//Crucially, update() takes a plain Float32Array in the FROZEN schema layout — exactly
//what the seqlock snapshot produces. That means the Worker thread is an OPTIMISATION,
//not a requirement: an OfflineAudioContext test (or the non-SAB path) can craft a param
//array and call update() directly, with no threading at all. DSP stays testable.
//
//No Three.js / A-Frame here — adapters translate scene poses into the schema and call
//these methods. The Engine never reaches up into a framework.

Echo.core = Echo.core || {};
Echo.core.spatializer = Echo.core.spatializer || {};

(function(S){

  function Engine(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = opts.masterGain == null ? 1 : opts.masterGain;

    this.reverb = new S.ReverbBus(ctx, opts.reverb || {});
    this.reverb.output.connect(this.master);

    this.buses = { master: this.master, reverb: this.reverb.input };
    this.pool = new S.VoicePool(ctx, this.buses, {
      capacity: opts.maxVoices || 24,
      smoothing: opts.smoothing,
      releaseSec: opts.releaseSec
    });

    //Spawn grace: on the threaded paths a voice is spawned main-thread but its slot only
    //goes active after a producer round-trip (~1-3 frames). Stale in-flight frames still
    //read the slot as inactive, so freeing on "inactive" alone would kill every fresh
    //voice. Until a voice's slot has been SEEN active once, give it this long to live.
    this.spawnGraceSec = opts.spawnGraceSec == null ? 0.25 : opts.spawnGraceSec;
    //THE RECIPE BANK (spatializer/RecipeBank): every wind/water 'recipe' texture renders in one
    //AudioWorklet at ~1/16 the cost of a node-graph voice, so `bankVoices` (256) of them fit where
    //the pool's `maxVoices` buys ~30. The pool keeps buffers, streams, grain and stat textures.
    //opts.bank === false (or no AudioWorklet) keeps the old node path for everything.
    this.bank = (opts.bank !== false && S.RecipeBank && S.RecipeBank.supported(ctx))
      ? new S.RecipeBank(ctx, this.buses, { voices: opts.bankVoices, direct: opts.bankDirect, moduleUrl: opts.bankModuleUrl })
      : null;

    //Default listener at origin facing -z, +y up (Web Audio convention).
    this.setListener({ x: 0, y: 0, z: 0 }, { fx: 0, fy: 0, fz: -1, ux: 0, uy: 1, uz: 0 });

    if(opts.connectDestination !== false && ctx.destination){
      this.master.connect(ctx.destination);
    }
  }

  Engine.create = function(ctx, opts){ return new Engine(ctx, opts); };

  //Bind sourceId → voice and start playback. opts: {loop, playbackRate, offset, when}.
  Engine.prototype.spawn = function(sourceId, buffer, opts){
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.play(buffer, opts || {});
    return v;
  };

  //Bind sourceId → voice and start a LIVE STREAM (an <audio> element) rather than a buffer.
  //Same voice, same chain, same everything downstream — see SourceVoice.playStream.
  Engine.prototype.spawnStream = function(sourceId, mediaEl, opts){
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.playStream(mediaEl, opts || {});
    return v;
  };

  //Bind sourceId → voice and start an ENDLESS TEXTURE (grain graph or statistical
  //resynthesis). One voice per cloud, however many grains it is internally — see
  //SourceVoice.playTexture.
  Engine.prototype.spawnTexture = function(sourceId, desc, opts){
    //Recipes go to the bank once it is up. While its module is still loading the spawn is
    //PENDING (null): the adapter retries next frame, so nothing starts as a node voice only to
    //be migrated a second later.
    if(desc && desc.kind === 'recipe' && this.bank && !this.bank.failed){
      if(this.pool.get(sourceId)) this.pool.free(sourceId);
      return this.bank.ready ? this.bank.add(sourceId, desc) : null;
    }
    var v = this.pool.allocate(sourceId);
    if(!v) return null;
    v.playTexture(desc, opts || {});
    return v;
  };

  //Should a source that has no voice be given one now? (Recipes: always, the bank ranks its own.)
  Engine.prototype.admits = function(gain, dry, desc){
    if(desc && desc.kind === 'recipe' && this.bank && !this.bank.failed) return true;
    return this.pool.admits(gain, dry);
  };

  //Apply one frame of params. Each slot i in [0,numSources) is sourceId i (slot index
  //IS the id, per the schema contract). Slots flagged inactive are skipped; a live voice
  //whose slot went inactive is freed so its PannerNode is reclaimed.
  Engine.prototype.update = function(floats, numSources){
    var T = Echo.core.thread;
    var fps = T.FIELDS_PER_SOURCE, FLAG_ACTIVE = T.FLAG_ACTIVE, flagIdx = T.FIELD.flags;
    //Texture voices schedule their next grains / envelope block from here. It has to happen
    //on some main-thread clock, and this is the one every other per-voice update already
    //rides — a separate timer would be a second thing to start, stop and keep in step.
    this.pumpTextures();
    for(var i = 0; i < numSources; i++){
      var base = i * fps;
      var active = (floats[base + flagIdx] | 0) & FLAG_ACTIVE;
      if(this.bank && this.bank.has(i)){
        if(active) this.bank.applySlot(i, floats, base);
        else if(this.bank.stale(i, this.spawnGraceSec)) this.bank.remove(i);
        continue;
      }
      var v = this.pool.get(i);
      if(active){
        if(v){ v._confirmed = true; v.applySlot(floats, base); }
      } else if(v){
        //Free only once the slot was confirmed active, or the spawn grace has lapsed —
        //otherwise a stale frame from before the producer learned of the spawn would
        //free (and permanently silence) a voice that just started.
        if(v._confirmed || (this.ctx.currentTime - v._spawnedAt) > this.spawnGraceSec){
          this.pool.free(i);
        }
      }
    }
  };

  //Advance every voice currently running an endless texture. Cheap when none are: the pool
  //is a couple of dozen entries and the check is a null test.
  Engine.prototype.pumpTextures = function(){
    if(this.bank) this.bank.pump();
    var voices = this.pool.voices;
    for(var i = 0; i < voices.length; i++){
      if(voices[i]._texture) voices[i].pumpTexture();
    }
  };

  Engine.prototype.setListener = function(pos, orient){
    var L = this.ctx.listener, t = this.ctx.currentTime;
    if(L.positionX){
      L.positionX.setValueAtTime(pos.x, t);
      L.positionY.setValueAtTime(pos.y, t);
      L.positionZ.setValueAtTime(pos.z, t);
    } else if(L.setPosition){
      L.setPosition(pos.x, pos.y, pos.z);
    }
    if(orient){
      if(this.bank) this.bank.setOrientation(orient);
      if(L.forwardX){
        L.forwardX.setValueAtTime(orient.fx, t);
        L.forwardY.setValueAtTime(orient.fy, t);
        L.forwardZ.setValueAtTime(orient.fz, t);
        L.upX.setValueAtTime(orient.ux, t);
        L.upY.setValueAtTime(orient.uy, t);
        L.upZ.setValueAtTime(orient.uz, t);
      } else if(L.setOrientation){
        L.setOrientation(orient.fx, orient.fy, orient.fz, orient.ux, orient.uy, orient.uz);
      }
    }
    return this;
  };

  Engine.prototype.setMasterGain = function(g){
    this.master.gain.setTargetAtTime(g, this.ctx.currentTime, 0.02);
    return this;
  };

  //Retune the shared reverb from baked probe params at the listener (bake/probe-field):
  //rt60 ({low,mid,high} per the v2 contract, or a legacy scalar) + preDelay reshape the
  //tail, `wet` (the probe's reverbGain, 0..1) scales how much of the room you hear at
  //all — an open field is ~0 (dry), a cave ~1 — and `echoDensity` sets the early
  //character (0 = sparse specular slapbacks, 1 = dense wash).
  Engine.prototype.setRoom = function(rt60, preDelay, wet, echoDensity){
    this.reverb.setRoom(rt60, preDelay, echoDensity);
    if(wet != null) this.reverb.setWet(Math.max(0, Math.min(1, wet)));
    return this;
  };

  Engine.prototype.free = function(sourceId, fadeSec){
    if(this.bank && this.bank.has(sourceId)) this.bank.remove(sourceId, fadeSec);
    this.pool.free(sourceId, fadeSec);
    return this;
  };
  //Is anything sounding for this source — a pool voice or a bank record? (A virtual bank record
  //counts: it is alive and will be rendered when it is loud enough.)
  Engine.prototype.hasVoice = function(sourceId){
    return !!(this.pool.get(sourceId) || (this.bank && this.bank.has(sourceId)));
  };
  Engine.prototype.freeAll = function(){
    if(this.bank) this.bank.clear();
    for(var i = 0; i < this.pool.voices.length; i++){
      var v = this.pool.voices[i];
      if(v.sourceId !== -1) this.pool.free(v.sourceId);
    }
    return this;
  };

  //Finished with this engine for good: everything off and unhooked. The AudioContext is the
  //caller's to close.
  Engine.prototype.dispose = function(){
    this.freeAll();
    if(this.bank) this.bank.dispose();
    try { this.master.disconnect(); } catch(e){}
    return this;
  };

  Engine.prototype.activeVoices = function(){ return this.pool.activeCount(); };

  S.Engine = Engine;
})(Echo.core.spatializer);



//medium/air-absorption — ISO 9613-1 atmospheric absorption, reduced to a baked
//distance→LPF-cutoff curve.
//
//Why this lives in echo-engine's *core* and not a shader: air absorption is the cheap,
//high-impact "distance sounds duller" cue. The full ISO 9613-1 model gives a frequency-
//dependent absorption coefficient α(f) in dB/m as a function of temperature, humidity and
//pressure. We do NOT run a per-frequency filter bank at runtime — that violates the
//bake-offline thesis. Instead we collapse α(f)·distance into a SINGLE equivalent one-pole
//low-pass cutoff (the frequency at which the air has eaten `thresholdDb` of energy) and
//feed it to the per-source LPF param. One number per source per frame; the perceptual
//result is nearly identical for ambient material.
//
//Pure math — no Web Audio — so it is unit-testable and reusable on the Worker thread.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //Reference conditions (ISO 9613-1).
  var T0  = 293.15;   //20 °C reference temperature (K)
  var T01 = 273.16;   //triple-point isotherm (K)
  var PR0 = 101.325;  //reference pressure (kPa)

  var DEFAULTS = { tempC: 20, humidity: 50, pressureKpa: 101.325 };

  //Atmospheric absorption coefficient α at frequency `f` (Hz), in dB/m.
  //env: { tempC, humidity (% RH), pressureKpa }.
  M.absorptionCoefficient = function(f, env){
    env = env || DEFAULTS;
    var tempC = env.tempC == null ? 20 : env.tempC;
    var hr    = env.humidity == null ? 50 : env.humidity;
    var pkpa  = env.pressureKpa == null ? PR0 : env.pressureKpa;

    var T  = tempC + 273.15;       //air temperature (K)
    var pr = pkpa / PR0;           //relative pressure
    var Tr = T / T0;               //relative temperature

    //Saturation vapour pressure ratio, then molar concentration of water vapour (%).
    var psatRatio = Math.pow(10, -6.8346 * Math.pow(T01 / T, 1.261) + 4.6151);
    var h = hr * psatRatio / pr;

    //Relaxation frequencies for oxygen and nitrogen.
    var frO = pr * (24 + 4.04e4 * h * (0.02 + h) / (0.391 + h));
    var frN = pr * Math.pow(Tr, -0.5) *
              (9 + 280 * h * Math.exp(-4.17 * (Math.pow(Tr, -1 / 3) - 1)));

    var f2 = f * f;
    var alpha = 8.686 * f2 * (
      1.84e-11 * (1 / pr) * Math.pow(Tr, 0.5) +
      Math.pow(Tr, -2.5) * (
        0.01275 * Math.exp(-2239.1 / T) / (frO + f2 / frO) +
        0.1068  * Math.exp(-3352.0 / T) / (frN + f2 / frN)
      )
    );
    return alpha; //dB/m
  };

  //Total air attenuation (dB) of frequency `f` over `distance` metres.
  M.absorptionDb = function(f, distance, env){
    return M.absorptionCoefficient(f, env) * distance;
  };

  //Collapse the curve to ONE equivalent LPF cutoff: the lowest frequency whose air
  //attenuation over `distance` reaches `thresholdDb` (default 3 dB). Above this the air
  //is "rolling off," so a one-pole LPF there is a faithful proxy. Monotonic in f (α∝f²),
  //so a bounded binary search converges fast. Returns Hz, clamped to [200, 20000].
  M.cutoffForDistance = function(distance, env, thresholdDb){
    var thr = thresholdDb == null ? 3 : thresholdDb;
    if(!(distance > 0)) return 20000;
    //If even 20 kHz hasn't lost `thr` dB, the air is effectively transparent here.
    if(M.absorptionDb(20000, distance, env) < thr) return 20000;
    var lo = 200, hi = 20000;
    for(var i = 0; i < 24; i++){
      var mid = 0.5 * (lo + hi);
      if(M.absorptionDb(mid, distance, env) >= thr) hi = mid; else lo = mid;
    }
    return hi < 200 ? 200 : hi;
  };

  M.DEFAULTS = DEFAULTS;
})(Echo.core.medium);



//medium/material-absorption — surface acoustic properties as a small, extensible table.
//
//This is the runtime consumer of a-faraway-land's material/splat layers: the same
//surfaces the user paints for PBR (grass, rock, sand, water, snow, wood, …) carry an
//ACOUSTIC absorption coefficient too. Absorption (0 = perfectly reflective, 1 = fully
//absorbed) drives two things:
//   • how much a surface DAMPS the reverb send / occluded path (broadband gain), and
//   • how it DULLS reflected/occluded sound (high frequencies are absorbed first).
//
//We store a coarse three-band coefficient (low/mid/high) per material — enough to
//distinguish "hard bright stone" from "soft dark moss" without a full octave table.
//Like the param schema, the table is ADDITIVE: append materials, never renumber. The
//bake step resolves a painted material id → these coefficients; the runtime just reads.
//
//v2 (ABRDF-lite) adds two more surface properties per entry:
//  scattering   scalar [0,1] — specular↔diffuse reflection character. 0 = mirror wall
//               (distinct slapback), 1 = fully diffusing (echo smears into reverb tail).
//               One scalar, not per-band: at 3-band coarseness macro-roughness is
//               band-agnostic.
//  transmission {low,mid,high} [0,1] — energy passing THROUGH ~1 m of the material
//               (bake raises to thickness). Acoustic impedance lives HERE, as the
//               transmission estimate — never as a separate authored knob, since
//               absorption already encodes reflectivity.
//
//Pure data + math, no Web Audio.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //absorption[low, mid, high] in [0,1]. Sources: typical architectural-acoustics
  //coefficients, rounded — good enough for game ambience, refine per project.
  //MIRRORED by a-faraway-land src/js/core/acoustics.js — keep values byte-identical.
  //
  //grass.scattering was 0.50 until 2026-07-31, authored by ear. It does not hold up.
  //Scattering is the fraction of reflected energy leaving the specular direction, and
  //a surface only scatters off relief comparable to the wavelength (Rayleigh: RMS
  //height ≳ λ/8, i.e. 17 cm at 250 Hz, 4 cm at 1 kHz). Turf has millimetres. Driving
  //TextureBuilder's derivation over the real grass packs returns 0.05–0.06 at EVERY
  //displacement scale from 0.05 m to 0.5 m — it is not merely low, it is insensitive
  //to relief, so no plausible authoring makes grass a diffuser. What actually makes a
  //meadow sound like a meadow is ABSORPTION (the low/mid/high above, which the
  //CNOSSOS-derived work supports and would push higher still), not diffusion. 0.08
  //rather than the 0.05 floor because real grassland carries tussocks and hollows the
  //texture does not encode. See GROUND-ABSORPTION-SOURCES.md.
  //── THE WIND BLOCK ──────────────────────────────────────────────────────────────────────
  //What a surface SOUNDS like in wind is a RECIPE now (core/texture/wind-recipes.js, mapped
  //from the surface name by the bundle's `classes`), tuned by ear on the wind-breaker bench.
  //The one wind property left here is physical, and MIRRORED by a-faraway-land acoustics.js:
  //  creak     0..1, how much a trunk of this stick-slips when bent (a-faraway-land's
  //            core/wind-creak). Wood does; a monocot column like a palm does not.
  //
  //'needleleaf' and 'broadleaf' are APPENDED, not replacements: 'foliage' stays, and stays
  //deliberately between them, because every world authored before the split still says it.
  var TABLE = {
    //Bare rock in the open is very nearly silent — what makes rock sing is gaps and cavities,
    //which is geometry neither repo analyses. A whistling gorge is an authored emitter.
    rock:    { low: 0.02, mid: 0.03, high: 0.04, scattering: 0.60, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //rough outcrop: hard but diffusing
               wind: { creak: 0 } },
    stone:   { low: 0.02, mid: 0.03, high: 0.05, scattering: 0.15, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //dressed/flat: the slapback surface
               wind: { creak: 0 } },
    sand:    { low: 0.15, mid: 0.40, high: 0.60, scattering: 0.35, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //saltation is threshold-y; speedExp carries it
               wind: { creak: 0 } },
    soil:    { low: 0.15, mid: 0.45, high: 0.65, scattering: 0.40, transmission: { low: 0.00, mid: 0.00, high: 0.00 },
               wind: { creak: 0 } },
    //GRAVEL, added because greenfield's Path material already declares it and nothing in the
    //table did — so every ground voice over a path was resolving to `default`, which is the
    //one row nobody tuned. Loose mineral chips: between soil and stone on absorption.
    gravel:  { low: 0.10, mid: 0.30, high: 0.50, scattering: 0.55, transmission: { low: 0.00, mid: 0.00, high: 0.00 },
               wind: { creak: 0 } },
    grass:   { low: 0.20, mid: 0.55, high: 0.75, scattering: 0.08, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //absorbs, does not diffuse — see note
               wind: { creak: 0 } },
    moss:    { low: 0.35, mid: 0.70, high: 0.90, scattering: 0.55, transmission: { low: 0.00, mid: 0.00, high: 0.00 }, //soft, dark, dead
               wind: { creak: 0 } },
    snow:    { low: 0.45, mid: 0.75, high: 0.90, scattering: 0.45, transmission: { low: 0.05, mid: 0.02, high: 0.00 }, //spindrift: quiet, crisp
               wind: { creak: 0 } },
    //A trunk is 60 mm+ and sheds at ~18 Hz — below hearing, so all floor and no tone.
    wood:    { low: 0.10, mid: 0.10, high: 0.12, scattering: 0.25, transmission: { low: 0.30, mid: 0.20, high: 0.10 }, //the thin-wall bass leak
               wind: { creak: 1 } },
    //THE PINE WHISPER: stiff needles shed cleanly and hardly touch — narrow, rising, tonal.
    needleleaf: { low: 0.12, mid: 0.45, high: 0.75, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 },
               wind: { creak: 0.9 } },
    //THE RUSTLE: flat blades flutter and slap — broad, impulsive, strongly skewed.
    broadleaf: { low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 },
               wind: { creak: 1 } },
    //THE CLATTER — a genuine THIRD process, not a blend. A frond is PINNATE (a stiff rachis
    //carrying long flat leaflets in a comb), so the shedding element is a ~10 mm leaflet edge.
    //But the spectrum is not where it differs: a palm and an oak descriptor sit 0.20 octaves
    //apart. `contactHz` is — sparse dry knocks at 9 Hz against an oak's dense rush at 25.
    //⚠ And it does not creak: a palm trunk is a fibrous monocot column that bends without the
    //stick-slip release that makes wood complain. Same for bamboo.
    palm:    { low: 0.1, mid: 0.38, high: 0.65, scattering: 0.75, transmission: { low: 0.88, mid: 0.65, high: 0.4 },
               wind: { creak: 0 } },
    foliage: { low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 }, //hedges barely block, bass least
               wind: { creak: 0.85 } },
    //⚠ a-water owns wind-over-water. This row is only spray at the edge of a puddle.
    water:   { low: 0.01, mid: 0.02, high: 0.02, scattering: 0.10, transmission: { low: 0.02, mid: 0.01, high: 0.01 }, //flat + huge impedance mismatch
               wind: { creak: 0 } },
    default: { low: 0.10, mid: 0.20, high: 0.30, scattering: 0.40, transmission: { low: 0.10, mid: 0.05, high: 0.02 },
               wind: { creak: 0 } }
  };

  M.MATERIALS = TABLE;

  M.absorptionFor = function(material){
    return TABLE[material] || TABLE.default;
  };

  //The emission half: what this surface SOUNDS LIKE in wind. Never null — an unknown surface
  //gets the default row, because a wind voice with no parameters is a crash, not a silence.
  M.windFor = function(material){
    var e = TABLE[material];
    return (e && e.wind) || TABLE.default.wind;
  };

  //Register/override a material (e.g. the bake step injecting project-specific surfaces).
  //scattering/transmission are optional; unset falls back to the default entry's values
  //so pre-v2 callers keep working.
  //
  //Accepts BOTH absorption shapes, because two are already in the wild: this table's own
  //flat {low,mid,high,…} and a-faraway-land's nested {absorption:{low,mid,high}, scattering,
  //transmission} (what it writes as the manifest's materialAcoustics block). Normalising
  //here — at the single ingest point — means no caller has to reshape, and there is one
  //place to look when a third producer appears.
  M.registerMaterial = function(name, coeffs){
    coeffs = coeffs || {};
    var abs = coeffs.absorption || coeffs;
    //⚠ KEEP THE WIND BLOCK. This rebuilds the entry from scratch, so a manifest registering a
    //project material that happens to be named after a surface type ('grass', 'sand') would
    //otherwise strip the emission half off it and silence that surface's wind with nothing
    //logged. Prior entry first, then the type default — never nothing.
    var prev = TABLE[name];
    TABLE[name] = {
      low: abs.low, mid: abs.mid, high: abs.high,
      scattering: coeffs.scattering != null ? coeffs.scattering : TABLE.default.scattering,
      transmission: coeffs.transmission || TABLE.default.transmission,
      wind: coeffs.wind || (prev && prev.wind) || TABLE.default.wind
    };
    return TABLE[name];
  };

  //Reduce a set of surfaces to one effective coefficient, weighted by coverage (e.g. the
  //splat weights at the listener/source point). weights parallel to materials; normalised.
  M.blend = function(materials, weights){
    var acc = { low: 0, mid: 0, high: 0 }, wsum = 0;
    for(var i = 0; i < materials.length; i++){
      var w = weights ? weights[i] : 1;
      var c = M.absorptionFor(materials[i]);
      acc.low += c.low * w; acc.mid += c.mid * w; acc.high += c.high * w; wsum += w;
    }
    if(wsum > 0){ acc.low /= wsum; acc.mid /= wsum; acc.high /= wsum; }
    return acc;
  };

  //Translate a blended coefficient into the two params the engine actually applies:
  //  reverbScale  – multiplier on the reverb send (more absorption ⇒ less wet)
  //  lpfHint      – an LPF cutoff (Hz) reflecting high-band absorption (more high-band
  //                 absorption ⇒ lower cutoff ⇒ duller). Mapped log-ish across audio band.
  M.toParams = function(coeffs){
    var midAbs = coeffs.mid, hiAbs = coeffs.high;
    var reverbScale = 1 - 0.85 * midAbs;            //fully-absorbent room ⇒ near-dry
    //high=0 → ~20 kHz (open), high=1 → ~1.5 kHz (heavily damped). Exponential map.
    var lpfHint = 1500 + (20000 - 1500) * Math.pow(1 - hiAbs, 2.2);
    return { reverbScale: reverbScale, lpfHint: lpfHint };
  };
})(Echo.core.medium);



//medium/underwater — the "submerged" perceptual preset.
//
//Going underwater is the single most dramatic medium change, and it is almost entirely
//a PERCEPTUAL effect, not a physical sim: the brain's cues for direction (ITD/ILD via the
//air-filled ear canal) break down, highs vanish, and everything gains a slow wobble plus a
//bubble bed. We bottle that as a preset rather than modelling water acoustics literally.
//
//The preset is expressed two ways:
//   1. DESCRIPTOR — the parameter targets + LFO/EQ settings (what an A-Frame attribute or
//      the editor would expose), frozen so later phases can wire richer DSP to the names.
//   2. applySlot() — the cheap subset achievable through the v0.1 per-source schema today:
//      a steep LPF, a reverb-send bump (muffled tank), and SPATIAL COLLAPSE (shrink the
//      listener-local position toward the median plane so HRTF cues flatten). The mid-scoop
//      EQ, wobble LFO and bubble bed are named in the descriptor and land when the worklet
//      grows those stages.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //Frozen descriptor — the full intended effect. v0.1 applies the subset marked //live.
  M.UNDERWATER = {
    lpfCutoff: 600,        //live — steep muffling
    hpfCutoff: 40,         //live — trim sub rumble
    reverbSend: 0.5,       //live — enclosed, muffled tank
    spatialCollapse: 0.7,  //live — 0 = full HRTF, 1 = fully mono/centred
    //live — AIR → WATER. Sound made in air barely crosses the surface (the impedance
    //mismatch reflects ~99.9 % of it); what an ear under the surface hears from a river on
    //the bank is a murmur, not the river. Without it the LPF alone let a river's low end
    //straight through, and it buried the underwater bed (Dante, 2026-10-05). −30 dB is
    //perceptual, not the ~−30…−60 of a physics table: you should still know the world is
    //up there. Sources flagged FLAG_IN_MEDIUM (the bed itself) are exempt.
    transmissionDb: -30,
    midScoopHz: 900,       //(future) parametric EQ dip centre
    midScoopGainDb: -6,    //(future)
    wobbleHz: 0.4,         //(future) slow detune LFO rate
    wobbleCents: 12,       //(future) detune depth
    bubbleBedAsset: 'amb_underwater_bubbles' //(future) ecotope ambient bed to spawn
  };

  M.AIR = { lpfCutoff: 22050, hpfCutoff: 20, reverbSend: 0, spatialCollapse: 0, transmissionDb: 0 };

  //Mutate one source's param slot in place toward the underwater target. `amount` in
  //[0,1] lets a caller crossfade (e.g. the listener's head crossing the surface).
  M.applySlot = function(floats, base, preset, amount){
    var T = Echo.core.thread, F = T.FIELD;
    preset = preset || M.UNDERWATER;
    amount = amount == null ? 1 : amount;
    //A source already in this medium sounds like it by construction: leave it as it is.
    if(floats[base + F.flags] & T.FLAG_IN_MEDIUM) return floats;
    var lerp = function(a, b){ return a + (b - a) * amount; };

    //Transmission loss across the surface, in dB so the crossfade is perceptually even.
    if(preset.transmissionDb) floats[base + F.gain] *= Math.pow(10, preset.transmissionDb * amount / 20);

    //Pull LPF down toward the muffled target (take the lower of the two so an already
    //occluded source doesn't get BRIGHTER underwater).
    //⚠ In LOG frequency: the waterline crossfade is this `amount`, and a linear-Hz lerp held
    //11 kHz half way under (22 kHz → 600 Hz), so the muffling all arrived in the last few cm.
    var curLpf = floats[base + F.lpfCutoff] || 22050;
    var tgtLpf = preset.lpfCutoff > 0 ? preset.lpfCutoff : curLpf;
    floats[base + F.lpfCutoff] = Math.min(curLpf, curLpf * Math.pow(tgtLpf / curLpf, amount));
    floats[base + F.hpfCutoff] = lerp(floats[base + F.hpfCutoff] || 20, preset.hpfCutoff);
    floats[base + F.reverbSend] = lerp(floats[base + F.reverbSend] || 0, preset.reverbSend);

    //Spatial collapse: scale the listener-local position toward the listener so the HRTF
    //panning flattens (direction becomes ambiguous underwater).
    var k = 1 - preset.spatialCollapse * amount;
    floats[base + F.posX] *= k;
    floats[base + F.posY] *= k;
    floats[base + F.posZ] *= k;
    return floats;
  };
})(Echo.core.medium);



//core/conditions — "is this sound allowed to be audible right now?", in one place.
//
//Three unrelated things need the same answer: ecotope pools (does this bird pool belong to
//the current biome/time/weather), placed emitters (a-faraway-land authors a condition block
//per emitter), and music playlists. They were going to grow three subtly-different copies of
//the same AND/OR rules, so the rule lives here and everyone delegates.
//
//SEMANTICS (the whole contract):
//  · A category is a list of allowed values (timeOfDay:['dawn','dusk']). Within a category
//    the values OR — the condition matches if the current situation is ANY of them.
//  · An absent or empty category is UNCONSTRAINED — it always matches. This is what makes
//    "no condition authored" mean "always audible" without a special case.
//  · Range gates (wind) carry their own min/max and only apply when enabled.
//  · Every constrained category and enabled range ANDs together for the final answer.
//
//THE NULL-CONTEXT FORK (`requireContext`), which is a real behavioural choice, not a detail:
//  When the condition constrains a category but the HOST never supplies that value, we can
//  either let it pass (permissive) or fail it (strict). Permissive is the historical
//  EcotopeEngine behaviour and is preserved as the default so existing worlds don't change —
//  but it means a pool tagged timeOfDay:['night'] sings at noon in any host that doesn't
//  call setContext, which reads as a bug the first time an author hits it. Strict callers
//  pass requireContext:true and get silence-until-told instead.
//
//⚠ `ctx.wind` IS METRES PER SECOND, and so are a condition's windMin/windMax.
//
//Written down because for a while it was written nowhere, in either repo. The producer is
//a-faraway-land's core/wind-field.js, which speaks m/s throughout — a host feeds this
//`WindField.state(t).speedMs` at the listener. Get it wrong in either direction and every
//wind-gated sound fires in the wrong conditions with NOTHING ANYWHERE ERRORING, because a
//range that never matches is indistinguishable from a world where those sounds are just rare.
//For scale: 5 m/s is a fresh breeze, 20 m/s is a gale, 33 m/s is a hurricane.
//
//Pure — no Web Audio, no DOM — so the Worker, the main thread and the Node tests share it.

Echo.core = Echo.core || {};
Echo.core.conditions = Echo.core.conditions || {};

(function(C){

  //Categories that are "list of allowed values" shaped. Adding one here is the only edit
  //needed to make it enforced everywhere conditions are consulted.
  var LIST_KEYS = ['timeOfDay', 'weather', 'waterZone', 'biome'];
  C.LIST_KEYS = LIST_KEYS;

  //A condition with nothing constrained at all — the serialized form of "always".
  C.isEmpty = function(cond){
    if(!cond) return true;
    for(var i = 0; i < LIST_KEYS.length; i++){
      var v = cond[LIST_KEYS[i]];
      if(v != null && !Array.isArray(v)) return false;      //scalar shorthand counts
      if(Array.isArray(v) && v.length) return false;
    }
    return !cond.windEnabled;
  };

  //One list category. `allowed` may be an array, a bare string (shorthand), or absent.
  function listMatches(allowed, value, requireContext){
    if(allowed == null) return true;                        //unconstrained
    var list = Array.isArray(allowed) ? allowed : [allowed];
    if(!list.length) return true;                           //empty list == unconstrained
    if(value == null) return !requireContext;               //see the null-context fork above
    return list.indexOf(value) >= 0;
  }
  C.listMatches = listMatches;

  //The answer. `cond` is the authored block (or null), `ctx` is what the host knows right
  //now: { timeOfDay, weather, waterZone, biome, wind }.
  C.matches = function(cond, ctx, opts){
    if(!cond) return true;
    ctx = ctx || {};
    var strict = !!(opts && opts.requireContext);
    for(var i = 0; i < LIST_KEYS.length; i++){
      var k = LIST_KEYS[i];
      if(!listMatches(cond[k], ctx[k], strict)) return false;
    }
    if(cond.windEnabled){
      if(ctx.wind == null){ if(strict) return false; }
      else {
        var lo = cond.windMin == null ? -Infinity : cond.windMin;
        var hi = cond.windMax == null ? Infinity : cond.windMax;
        if(ctx.wind < lo || ctx.wind > hi) return false;
      }
    }
    return true;
  };

})(Echo.core.conditions);



//core/masks — consume a-faraway-land's painted soundscape masks.
//
//The other half of "paint soundscapes like a layer". a-land rasterizes each ambient bed
//layer's painted region (tools/PaintRaster) into PNG tiles shipped beside the probe field;
//this reads them back and answers "how deep inside region N is this point".
//
//AreaEmitter has carried a frozen `sampler(maskId, worldPos) → coverage` hook since v0.1 and
//nothing ever bound one, so every area emitter authored was silent. THE BINDING CONTRACT,
//stated once here because it is the part that trips people:
//
//    The emitter carries `maskId` ONLY. The HOST owns the mask set and injects `sampler`
//    after construction. Samplers are FUNCTIONS, and functions do not survive structured
//    clone — so an emitter descriptor crossing a thread boundary may never carry one.
//
//TILED, AND WHY. The first cut was one whole-world plane per region at 256². The bytes were
//fine; the RESOLUTION was the bug — pegging a fixed grid to world size makes one texel 32 m
//on an 8192 m world, so a bed could never follow a riverbank, and fidelity silently degraded
//as a world grew. Now a texel is a fixed number of METRES and the grid is cut into 256 m
//tiles that stream in as the listener approaches, like terrain heightmaps and textures.
//
//THREE-STATE TILE INDEX. Per region a tile is one of:
//    empty   — absent from both lists. Samples 0. Never fetched.
//    full    — in `full`. Samples 1. Never fetched — it is a flag, not a file.
//    partial — in `partial`. The only tiles that cost bytes or requests.
//A region's interior is therefore free and you pay for its BOUNDARY only, which is what makes
//a metric resolution affordable at all.
//
//APRON. Each tile carries a 1-texel border copied from its neighbours, so a bilinear tap near
//an edge never needs a second tile to be resident. Without it, sampling at a tile seam would
//depend on load order — an audible, intermittent, miserable bug.
//
//NOT-YET-RESIDENT SAMPLES 0, deliberately. That makes the bed INACTIVE rather than ramping up
//from zero, so a late tile produces silence then a normal activation fade, never a swell out
//of nowhere. Prefetching the listener's 3×3 tile ring is what keeps that from being audible;
//see SoundscapeStreamer.
//
//Degradation is deliberate and total: a missing, truncated or mismatched artifact leaves the
//set empty, the host binds a sampler that reads 0, and beds are simply absent. A soundscape
//that loses its masks must go quiet, never throw — same policy as bake/probe-field.

Echo.core = Echo.core || {};
Echo.core.masks = Echo.core.masks || {};

(function(M){

  //header = { url, encoding:'png-u8', tileMetres, texelsPerMetre, apron, dims:[n,n],
  //           grid:[gw,gh], bounds:{min:{x,z},max:{x,z}},
  //           layers:[{ maskId, hue?, full:[idx…], partial:[idx…] }] }
  //
  //Returns a mask SET with no tiles resident yet. Tiles arrive via M.putTile as the streamer
  //fetches them; nothing here fetches or decodes, so this stays testable headlessly.
  M.fromHeader = function(header){
    if(!header || !header.layers || !header.layers.length) return null;
    var dims = header.dims;
    if(!dims || dims.length !== 2) return null;
    var n = dims[0] | 0;
    if(!(n > 2) || dims[1] !== dims[0]) return null;          //square tiles only
    var grid = header.grid;
    if(!grid || grid.length !== 2) return null;
    var gw = grid[0] | 0, gh = grid[1] | 0;
    if(!(gw > 0) || !(gh > 0)) return null;
    var tileM = +header.tileMetres, tpm = +header.texelsPerMetre;
    if(!(tileM > 0) || !(tpm > 0)) return null;
    var apron = header.apron != null ? (header.apron | 0) : 1;
    //The interior must actually fit the declared tile: a header claiming a 258² tile holds
    //256 m at 1 texel/m is self-consistent, one claiming 64² is not, and silently sampling a
    //mismatched grid would drift beds off their painted ground.
    if(Math.round(tileM * tpm) + apron * 2 !== n) return null;
    var b = header.bounds;
    if(!b || !b.min || !b.max) return null;

    //maskId → { full:{idx:1}, partial:{idx:1}, tiles:{idx:Uint8Array} }, resolved once
    //(sampleAt runs per source per frame, so nothing here may allocate or scan).
    var index = {};
    for(var i = 0; i < header.layers.length; i++){
      var L = header.layers[i];
      if(!L || L.maskId == null) continue;
      var full = {}, partial = {}, k;
      for(k = 0; k < (L.full || []).length; k++) full[L.full[k]] = 1;
      for(k = 0; k < (L.partial || []).length; k++) partial[L.partial[k]] = 1;
      index[L.maskId] = { full: full, partial: partial, tiles: {}, hue: L.hue };
    }
    return {
      n: n, apron: apron, tileM: tileM, tpm: tpm, gw: gw, gh: gh,
      url: header.url || 'soundscape-masks/{maskId}/{x}_{y}.png',
      index: index,
      minX: b.min.x, minZ: b.min.z,
      maxX: b.max.x, maxZ: b.max.z
    };
  };

  //All-resident convenience for the EDITOR's live audition, which builds tiles in memory and
  //never fetches. tiles = [{ maskId, tx, tz, idx, pixels }] straight out of packRegionTiles.
  M.fromTiles = function(header, tiles){
    var set = M.fromHeader(header);
    if(!set) return null;
    for(var i = 0; i < (tiles || []).length; i++){
      var t = tiles[i];
      M.putTile(set, t.maskId, t.idx != null ? t.idx : (t.tz * set.gw + t.tx), t.pixels);
    }
    return set;
  };

  //Hand a decoded tile to the set. `pixels` is the tile's single-channel coverage, n².
  M.putTile = function(set, maskId, tileIdx, pixels){
    if(!set) return false;
    var e = set.index[maskId];
    if(!e || !pixels || pixels.length < set.n * set.n) return false;
    e.tiles[tileIdx] = pixels;
    return true;
  };

  //Drop a resident tile (the streamer's eviction hook). `full`/`empty` states are unaffected —
  //they were never tiles.
  M.dropTile = function(set, maskId, tileIdx){
    var e = set && set.index[maskId];
    if(e) delete e.tiles[tileIdx];
  };

  //Which PARTIAL tiles a region needs resident for a listener at (x,z), as tile indices —
  //the 3×3 ring around the listener's own tile. `full`/`empty` tiles are omitted: they answer
  //without a fetch. Returns [] for an unknown maskId.
  M.tilesNeeded = function(set, maskId, x, z, ring){
    if(!set) return [];
    var e = set.index[maskId];
    if(!e) return [];
    var r = ring == null ? 1 : ring | 0;
    var ctx = Math.floor((x - set.minX) / set.tileM), ctz = Math.floor((z - set.minZ) / set.tileM);
    var out = [];
    for(var dz = -r; dz <= r; dz++){
      for(var dx = -r; dx <= r; dx++){
        var tx = ctx + dx, tz = ctz + dz;
        if(tx < 0 || tz < 0 || tx >= set.gw || tz >= set.gh) continue;
        var idx = tz * set.gw + tx;
        if(e.partial[idx] && !e.tiles[idx]) out.push(idx);
      }
    }
    return out;
  };

  //The URL one tile lives at, manifest-relative. One definition, so the streamer and any
  //prefetcher can never disagree about where a tile is.
  M.tileUrl = function(set, maskId, tileIdx){
    if(!set) return null;
    var tx = tileIdx % set.gw, tz = Math.floor(tileIdx / set.gw);
    return set.url.replace('{maskId}', maskId).replace('{x}', tx).replace('{y}', tz);
  };

  //Bilinear coverage of one mask at a world position, 0..1. Outside the world, an unknown
  //maskId, or a partial tile that hasn't arrived all read 0 — see the header on why that is
  //the right degradation rather than a guess.
  M.sampleAt = function(set, maskId, x, z){
    if(!set) return 0;
    var e = set.index[maskId];
    if(!e) return 0;
    if(x < set.minX || z < set.minZ || x > set.maxX || z > set.maxZ) return 0;
    var tx = Math.floor((x - set.minX) / set.tileM), tz = Math.floor((z - set.minZ) / set.tileM);
    if(tx < 0 || tz < 0 || tx >= set.gw || tz >= set.gh) return 0;
    var idx = tz * set.gw + tx;
    if(e.full[idx]) return 1;                 //saturated interior: a flag, no bytes
    var px = e.tiles[idx];
    if(!px) return 0;                         //empty, or not yet resident

    //Tile-local texel coords. The apron means texel (apron, apron) is the tile's first
    //INTERIOR texel, so a tap that walks off the interior lands in real neighbour data
    //instead of a clamped edge — that is the whole point of shipping the border.
    var n = set.n, ap = set.apron;
    var fx = (x - set.minX - tx * set.tileM) * set.tpm + ap - 0.5;
    var fz = (z - set.minZ - tz * set.tileM) * set.tpm + ap - 0.5;
    var x0 = Math.floor(fx), z0 = Math.floor(fz), sx = fx - x0, sz = fz - z0;
    function at(xi, zi){
      if(xi < 0) xi = 0; else if(xi >= n) xi = n - 1;
      if(zi < 0) zi = 0; else if(zi >= n) zi = n - 1;
      return px[zi * n + xi] / 255;
    }
    var a = at(x0, z0), b2 = at(x0 + 1, z0), c = at(x0, z0 + 1), d = at(x0 + 1, z0 + 1);
    return (a * (1 - sx) + b2 * sx) * (1 - sz) + (c * (1 - sx) + d * sx) * sz;
  };

  //The function AreaEmitter wants. Bound by the host after fromEntry; never serialized.
  //Closes over the SET, not a snapshot, so tiles streaming in later are picked up live.
  M.makeSampler = function(set){
    if(!set) return null;
    return function(maskId, worldPos){
      if(!worldPos) return 0;
      return M.sampleAt(set, maskId, worldPos.x, worldPos.z);
    };
  };

  //Decode a PNG blob to the single-channel coverage this module stores. Canvas gives RGBA;
  //a-land writes the coverage into RGB *and* A, and we read R — alpha alone would be lossy,
  //since a getImageData round trip through alpha 0 destroys the colour underneath.
  //
  //Prefers OffscreenCanvas so decoding works inside the physics worker, where PhysicsResolver
  //samples. Resolves null (never throws) on any failure: a mask that won't decode must leave
  //its bed silent, not take the soundscape down.
  M.decodePNG = function(blob, n){
    if(typeof createImageBitmap !== 'function') return Promise.resolve(null);
    var hasOffscreen = typeof OffscreenCanvas === 'function';
    return createImageBitmap(blob).then(function(bmp){
      if(bmp.width !== n || bmp.height !== n){ if(bmp.close) bmp.close(); return null; }
      var cv;
      if(hasOffscreen){
        cv = new OffscreenCanvas(n, n);
      } else if(typeof document !== 'undefined'){
        cv = document.createElement('canvas'); cv.width = n; cv.height = n;
      } else { if(bmp.close) bmp.close(); return null; }
      var ctx = cv.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      if(bmp.close) bmp.close();
      var d = ctx.getImageData(0, 0, n, n).data;
      var out = new Uint8Array(n * n);
      for(var i = 0; i < out.length; i++) out[i] = d[i * 4];
      return out;
    })['catch'](function(){ return null; });
  };

})(Echo.core.masks);



//core/los — PAIRWISE line-of-sight occlusion: is something standing between us?
//
//WHY THIS EXISTS. The baked probe field stores per-probe ENCLOSURE ("how sealed-in is this
//spot"), and bake/probe-field approximates pairwise occlusion as |occ(source) − occ(listener)|.
//That works beautifully for caves — one of us is inside, the other isn't — and it is exactly
//blind to the most ordinary case in an outdoor world:
//
//    listener  ── hill ──  source          occ(listener) ≈ 0, occ(source) ≈ 0, Δ = 0
//
//Both of you are standing in open air, so the enclosure heuristic reports nothing at all and
//the hill may as well not be there. The same hole swallows a single wall in a field: the
//bake's wooden-wall test only passes because it builds a SEALED ROOM. Enclosure can never
//express "there is something between us" because it never looks between us.
//
//So this module asks the other question, directly: march the segment from listener to source
//and see what it hits. The two are COMPLEMENTARY, not alternatives — a cave mouth and a hill
//are different phenomena — so the caller takes the max of the two occlusions rather than
//replacing one with the other.
//
//WHY IT IS CHEAP ENOUGH TO DO PER SOURCE PER FRAME. Terrain is a HEIGHTFIELD, so "does the
//ground rise above the segment" is a 1D walk sampling height(x,z) — no voxels, no BVH, no
//bake, no artifact to ship or invalidate. Objects are already reduced to yaw-rotated boxes
//for the probe bake, so they are a handful of slab tests. Both are bounded by a sample count
//the caller picks.
//
//Pure — no Web Audio, no DOM, no THREE — so the main thread, the physics Worker and the Node
//tests all run the identical code.

Echo.core = Echo.core || {};
Echo.core.los = Echo.core.los || {};

(function(L){

  //How far below the straight segment the ground must rise before we call it blocked. A
  //listener walking a ridge shouldn't self-occlude on the dirt at their own feet, and both
  //endpoints sit ON the surface by construction.
  var GRAZE_M = 0.5;

  //TERRAIN uses BARRIER DIFFRACTION, not a depth ramp — see terrainBands.
  //
  //The first cut scaled occlusion by "metres the ground rises above the sightline / 8". That
  //is wrong in a way you can hear: a hill's crest crosses the sightline almost instantly as
  //you walk, so depth jumps 0 → 10 m over a couple of steps and the sound SNAPS off instead
  //of muffling. A 12 m hill sat pinned at fully-occluded across its entire shadow.
  //
  //What actually governs sound getting past a ridge is how much FURTHER it has to travel to
  //bend over the crest — the path-length difference δ — measured against the wavelength. That
  //is Maekawa's barrier approximation, the standard model for exactly this:
  //
  //    N   = 2δ/λ            (Fresnel number)
  //    att = 10·log10(3 + 20N) dB
  //
  //It gives the smooth ramp for free (δ grows gradually as you move deeper into shadow) AND
  //the per-band tilt for free (λ is in the formula, so bass diffracts and hiss doesn't)
  //instead of the hand-picked BAND_TILT the depth model needed.
  var SPEED_OF_SOUND = 343;
  //Representative frequency per band. The bake's bands are broad, so these are the centre of
  //what each one is doing perceptually: rumble, voices, hiss.
  var BAND_HZ = { low: 125, mid: 1000, high: 4000 };
  //Attenuation at which a band counts as fully occluded. ~24 dB is about the practical limit
  //of a real barrier before flanking paths (which we don't model) dominate anyway.
  var MAX_ATT_DB = 24;
  L.BAND_HZ = BAND_HZ;
  L.MAX_ATT_DB = MAX_ATT_DB;

  //OBJECTS: a completely different measurement — metres of MATERIAL CROSSED, not height above
  //a line. These two shared one constant at first, which meant a 0.4 m stone wall registered
  //as 5% occluded: you'd have needed an eight-metre-thick wall to be properly muffled. A wall
  //is not a thin hill.
  //
  //Thickness alone still isn't the answer, because what passes through a wall depends on what
  //it's made of. The acoustic boxes already carry per-band `transmission` (the same struct the
  //probe bake voxelizes), so use it: a band gets through as transmission^(depth/REF), which
  //makes a hedge leak and a stone wall not. REF is the thickness those coefficients are quoted
  //for, so a 0.5 m slab of a material transmits exactly its tabled fraction.
  var OBJECT_REF_THICKNESS_M = 0.5;
  //Boxes with no acoustics are treated as SOLID — for line of sight, "I don't know what this
  //is" should block, not vanish. (Assets explicitly marked acoustically transparent never
  //produce a box at all — a-land's ObjectLibrary.acousticsOf returns null and they're skipped.)
  var SOLID = { low: 0, mid: 0, high: 0 };

  //Terrain march spacing, and its cap (a 600 m sightline at 4 m). The adapter asks at ~10 Hz per
  //source, not per frame, so this costs less than the old 24 samples at 60 Hz.
  var STEP_M = 4, MAX_SAMPLES = 150;
  L.STEP_M = STEP_M;
  L.GRAZE_M = GRAZE_M;
  L.OBJECT_REF_THICKNESS_M = OBJECT_REF_THICKNESS_M;

  //--- terrain ---------------------------------------------------------------
  //March the segment a→b and measure the DEEPEST the ground rises above it. Returns 0..1.
  //
  //`heightAt(x, z) → y` is the host's terrain sampler (a-faraway-land exposes exactly this on
  //land-terrain's api). Returning null/NaN for an unloaded tile is fine — unknown ground never
  //blocks, so streaming can only ever under-occlude, never invent a wall that isn't there.
  //
  //Depth (not a boolean) is what makes this usable on a continuous world: walking up out of a
  //hollow fades the occlusion in instead of snapping it.
  //Per-band terrain occlusion via Maekawa diffraction over the highest blocking crest.
  //`out` is reused (per-source per-frame, no GC).
  L.terrainBands = function(a, b, heightAt, samples, out){
    out = out || {};
    out.low = out.mid = out.high = 0;
    if(typeof heightAt !== 'function') return out;
    var n = samples | 0; if(n < 2) n = 24;
    var dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    var flat = Math.sqrt(dx * dx + dz * dz);
    if(flat < 1e-3) return out;                   //stacked vertically: no ground between
    //`samples` is a MINIMUM: the march is at most STEP_M apart. 24 over a 400 m sightline is a
    //sample every 17 m, which steps clean over a dune ridge on one frame and lands on it the next.
    var need = Math.ceil(flat / STEP_M);
    if(need > n) n = need > MAX_SAMPLES ? MAX_SAMPLES : need;

    //Find the CREST: the blocking sample with the greatest PATH-LENGTH DIFFERENCE δ, which is
    //the diffracting edge Maekawa's model is written for. ⚠ Not the one that rises furthest
    //above the line: for a small rise h, δ ≈ ½h²(1/d1 + 1/d2), so a 2 m lip 5 m from the ear
    //bends sound harder than a 4 m crest half way along a 400 m sightline (δ 0.40 vs 0.08 m).
    //Picking by height chose the wrong edge whenever a near bank and a far ridge both blocked.
    //Measured against the GRAZE fade below, height is still what says how deep we are.
    var direct = Math.sqrt(dx * dx + dy * dy + dz * dz);
    var worst = 0, delta = 0;
    for(var i = 1; i < n; i++){
      var t = i / n;
      var px = a.x + dx * t, pz = a.z + dz * t;
      var h = heightAt(px, pz);
      if(h == null || h !== h) continue;          //unknown ground doesn't block
      var depth = h - (a.y + dy * t);
      if(!(depth > 0)) continue;
      if(depth > worst) worst = depth;
      //δ = (over this edge) − (straight through). Zero at the shadow boundary, growing as you
      //move deeper behind the hill — which is the gradual ramp the depth model never had.
      var d1 = Math.sqrt((px - a.x) * (px - a.x) + (h - a.y) * (h - a.y) + (pz - a.z) * (pz - a.z));
      var d2 = Math.sqrt((b.x - px) * (b.x - px) + (b.y - h) * (b.y - h) + (b.z - pz) * (b.z - pz));
      var dl = (d1 + d2) - direct;
      if(dl > delta) delta = dl;
    }
    if(worst <= 0) return out;                    //clear line of sight
    if(!(delta > 0)) return out;

    //Fade the whole effect in over the first GRAZE_M of penetration, so a sightline exactly
    //grazing the ground doesn't step straight to Maekawa's ~5 dB floor.
    var fade = worst / GRAZE_M; if(fade > 1) fade = 1;

    out.low  = fade * _maekawa(delta, BAND_HZ.low);
    out.mid  = fade * _maekawa(delta, BAND_HZ.mid);
    out.high = fade * _maekawa(delta, BAND_HZ.high);
    return out;
  };

  //Maekawa: Fresnel number → dB → our 0..1 occlusion scale.
  function _maekawa(delta, hz){
    var lambda = SPEED_OF_SOUND / hz;
    var N = 2 * delta / lambda;
    var att = 10 * Math.log10(3 + 20 * N);
    if(!(att > 0)) return 0;
    var o = att / MAX_ATT_DB;
    return o > 1 ? 1 : o;
  }

  //Scalar convenience (the loudest band) — kept for callers that only want "how blocked".
  L.terrainOcclusion = function(a, b, heightAt, samples){
    var o = L.terrainBands(a, b, heightAt, samples, {});
    return Math.max(o.low, o.mid, o.high);
  };

  //--- objects ---------------------------------------------------------------
  //Segment vs one yaw-rotated box, returning the LENGTH of segment inside it (metres).
  //Slab test in the box's local frame — the same yaw-rotated OBB the probe bake voxelizes
  //(a-faraway-land's SoundProbeBake._fillObject), so the two agree about what a wall is.
  //box = { x, y, z, sx, sy, sz, yaw, fill? } with (x,y,z) the box's MINIMUM-Y centre (it rests
  //on the ground, matching _gatherAcousticBoxes). `fill` is read by objectBands, not here.
  L.segmentBoxDepth = function(a, b, box){
    var cy = box.y + box.sy * 0.5;                //centre height (boxes rest on the surface)
    //⚠ cos(yaw), sin(yaw) — the SAME world→local map as a-faraway-land's
    //SoundProbeBake._fillObject (rx = lx·cos − lz·sin, rz = lx·sin + lz·cos: the inverse of the
    //instancer's Ry(yaw)). This used cos(−yaw)/sin(−yaw), the opposite turn, so every box not
    //at a multiple of 90° was mirrored here relative to the bake: a wall at 30° stood at −30°.
    var c = Math.cos(box.yaw || 0), s = Math.sin(box.yaw || 0);
    //Both endpoints into box-local space (translate, then un-yaw around Y).
    var ax = a.x - box.x, az = a.z - box.z;
    var bx = b.x - box.x, bz = b.z - box.z;
    var lax = ax * c - az * s, laz = ax * s + az * c;
    var lbx = bx * c - bz * s, lbz = bx * s + bz * c;
    var lay = a.y - cy, lby = b.y - cy;
    var dX = lbx - lax, dY = lby - lay, dZ = lbz - laz;
    var hx = box.sx * 0.5, hy = box.sy * 0.5, hz = box.sz * 0.5;
    var t0 = 0, t1 = 1;
    //Three slabs. A parallel ray outside the slab misses entirely.
    var slabs = [[lax, dX, hx], [lay, dY, hy], [laz, dZ, hz]];
    for(var i = 0; i < 3; i++){
      var o = slabs[i][0], d = slabs[i][1], h = slabs[i][2];
      if(d > -1e-9 && d < 1e-9){ if(o < -h || o > h) return 0; continue; }
      var n0 = (-h - o) / d, n1 = (h - o) / d;
      if(n0 > n1){ var tmp = n0; n0 = n1; n1 = tmp; }
      if(n0 > t0) t0 = n0;
      if(n1 < t1) t1 = n1;
      if(t0 >= t1) return 0;
    }
    var len = Math.sqrt(dX * dX + dY * dY + dZ * dZ);
    return (t1 - t0) * len;
  };

  //PER-BAND occlusion from the objects on the sightline. Per band, because that is where the
  //interesting behaviour lives: a hedge stops the hiss and passes the rumble, a stone wall
  //stops everything, a plank wall is somewhere between. `out` is reused (per-source, no GC).
  //
  //MAX per band, never a sum: two thin walls are not one thick one, and summing turns a dense
  //prop field into a bunker.
  L.objectBands = function(a, b, boxes, out){
    out = out || {};
    out.low = out.mid = out.high = 0;
    if(!boxes || !boxes.length) return out;
    for(var i = 0; i < boxes.length; i++){
      var box = boxes[i];
      var d = L.segmentBoxDepth(a, b, box);
      if(d <= 0) continue;
      //`fill` (0..1, optional): how much of the box is material. A wall's box IS the wall; a
      //tree's box is its whole crown, and a crown is mostly air. Without it a 23 m elm counted
      //as 23 m of hedge — 0.6^46 at mid — so anything heard through a tree, or anything placed
      //IN one (bees, birds), was fully occluded from everywhere.
      if(box.fill > 0 && box.fill < 1) d *= box.fill;
      var t = (box.acoustics && box.acoustics.transmission) || SOLID;
      var e = d / OBJECT_REF_THICKNESS_M;      //how many reference thicknesses were crossed
      var bl = 1 - Math.pow(t.low  == null ? 0 : t.low,  e);
      var bm = 1 - Math.pow(t.mid  == null ? 0 : t.mid,  e);
      var bh = 1 - Math.pow(t.high == null ? 0 : t.high, e);
      if(bl > out.low) out.low = bl;
      if(bm > out.mid) out.mid = bm;
      if(bh > out.high) out.high = bh;
    }
    return out;
  };

  //Scalar convenience (the loudest band), kept for callers that only want "how blocked".
  L.objectOcclusion = function(a, b, boxes){
    var o = L.objectBands(a, b, boxes, {});
    return Math.max(o.low, o.mid, o.high);
  };

  //--- the combined answer ---------------------------------------------------
  //One scalar 0..1 for "how much is between the listener and this source". opts:
  //  heightAt : terrain sampler (optional)
  //  boxes    : acoustic boxes (optional)
  //  samples  : terrain march resolution (default 24)
  //Max, not sum: a hill behind a wall is not twice as blocked as either.
  L.occlusion = function(listenerPos, sourcePos, opts){
    opts = opts || {};
    var t = L.terrainOcclusion(listenerPos, sourcePos, opts.heightAt, opts.samples);
    if(t >= 1) return 1;
    var o = L.objectOcclusion(listenerPos, sourcePos, opts.boxes);
    return t > o ? t : o;
  };

  //Fallback tilt for callers that hand applyBands a bare scalar. The real terrain path no
  //longer needs it — Maekawa derives the band spread from wavelength — but a scalar has no
  //frequency information, so it gets this shape instead.
  var BAND_TILT = { low: 0.45, mid: 0.8, high: 1 };
  L.BAND_TILT = BAND_TILT;

  //Everything on the sightline, per band. Terrain (diffraction over the crest) and objects
  //(transmission through the material) combine by MAX — a hill behind a wall isn't twice as
  //blocked. Two different physics, one answer.
  L.bandsFor = function(listenerPos, sourcePos, opts, out){
    opts = opts || {};
    out = out || {};
    L.terrainBands(listenerPos, sourcePos, opts.heightAt, opts.samples, out);
    if(opts.boxes && opts.boxes.length){
      var o = L.objectBands(listenerPos, sourcePos, opts.boxes, this._ob || (this._ob = {}));
      if(o.low > out.low) out.low = o.low;
      if(o.mid > out.mid) out.mid = o.mid;
      if(o.high > out.high) out.high = o.high;
    }
    if(out.low > 1) out.low = 1;
    if(out.mid > 1) out.mid = 1;
    if(out.high > 1) out.high = 1;
    return out;
  };

  //THE PER-FRAME ANSWER, per source: bandsFor recomputed at ~10 Hz and SMOOTHED between.
  //Measured running to the sea on island-sholes: asked fresh every frame, terrain LOS stepped by
  //up to 8 dB frame to frame — the sightline slides with you, and a narrow dune ridge is caught
  //on one frame and missed on the next. Occlusion that changes as you move is continuous in the
  //world; a step is the sampler. Metre spacing (STEP_M) finds the crest; this keeps that cost
  //off the 60 Hz path and eases between answers instead of jumping to them.
  //  cache   the caller's own object, keyed by `id` (a source slot)
  //  now/dt  the caller's clock, seconds
  //Returns {low, mid, high}. A new id, or a source that jumped LOS_SNAP_M (a reused slot),
  //starts at its own answer. `L.forget(cache, id)` when a slot is freed.
  var LOS_PERIOD_S = 0.1, LOS_TAU_S = 0.25, LOS_SNAP_M = 20;
  L.track = function(cache, id, a, b, opts, now, dt){
    var st = cache[id];
    var fresh = !st || (b.x - st.x) * (b.x - st.x) + (b.z - st.z) * (b.z - st.z) > LOS_SNAP_M * LOS_SNAP_M;
    if(fresh) st = cache[id] = { x: b.x, z: b.z, at: 0, low: 0, mid: 0, high: 0, t: {} };
    if(fresh || now - st.at >= LOS_PERIOD_S){
      st.at = now; st.x = b.x; st.z = b.z;
      L.bandsFor(a, b, opts, st.t);
    }
    if(fresh){ st.low = st.t.low; st.mid = st.t.mid; st.high = st.t.high; return st; }
    var k = 1 - Math.exp(-(dt > 0 ? dt : 0.016) / LOS_TAU_S);
    st.low += (st.t.low - st.low) * k; st.mid += (st.t.mid - st.mid) * k; st.high += (st.t.high - st.high) * k;
    return st;
  };
  L.forget = function(cache, id){ if(cache) delete cache[id]; };

  //Fold line-of-sight bands into the per-band Δ-enclosure occlusion the probe field produces,
  //IN PLACE. Max per band: the two describe different geometry and the louder claim wins.
  //`los` may be a {low,mid,high} object or a bare scalar (tilted as terrain).
  L.applyBands = function(occ, los){
    if(los == null) return occ;
    var l, m, h;
    if(typeof los === 'number'){
      if(!(los > 0)) return occ;
      l = los * BAND_TILT.low; m = los * BAND_TILT.mid; h = los * BAND_TILT.high;
    } else {
      l = los.low; m = los.mid; h = los.high;
    }
    if(l > occ.low) occ.low = l > 1 ? 1 : l;
    if(m > occ.mid) occ.mid = m > 1 ? 1 : m;
    if(h > occ.high) occ.high = h > 1 ? 1 : h;
    return occ;
  };

})(Echo.core.los);



//emitters/Emitter — the authoring abstraction that turns a placed sound into params.
//
//An Emitter is what the editor/world author manipulates ("a looping bird here, a river
//along this spline"). At runtime each emitter RESOLVES, against the current listener pose
//and medium, into one per-source slot of the frozen param schema — i.e. it is the bridge
//from world-space authoring to the listener-local Float32 block the Engine consumes.
//
//Coordinate convention (matches Engine.setListener): the listener's AudioListener carries
//the world ORIENTATION while sitting at the origin, so emitters emit positions TRANSLATED
//to the listener but kept in world axes; HRTF rotation is handled by the AudioListener.
//Thus toSlot() only subtracts the listener position — no rotation math here.
//
//This base is the FROZEN interface (kind, toSlot signature, common distance/volume
//fields). PointEmitter/ConeEmitter implement it fully; the area/line/listener variants
//extend it. Pure — no Web Audio — so resolution can run on the Worker.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function Emitter(opts){
    opts = opts || {};
    this.kind = 'emitter';
    this.id = opts.id == null ? -1 : opts.id;     //slot index / sourceId
    this.assetId = opts.assetId == null ? -1 : opts.assetId;
    this.position = opts.position || { x: 0, y: 0, z: 0 }; //world
    this.volume = opts.volume == null ? 1 : opts.volume;   //author linear gain
    this.loop = !!opts.loop;
    this.muted = !!opts.muted;
    //Opt out of baked room acoustics (see thread/schema FLAG_DRY). Placed sources are wet
    //by default; the head-locked/near-field kinds flip this default in their constructors.
    this.dry = !!opts.dry;
    //Already IN the listener's medium (see thread/schema FLAG_IN_MEDIUM): the medium percept
    //skips it.
    this.inMedium = !!opts.inMedium;

    this.distanceModel = opts.distanceModel || 'inverse';
    this.refDistance = opts.refDistance == null ? 1 : opts.refDistance;
    this.maxDistance = opts.maxDistance == null ? 10000 : opts.maxDistance;
    this.rolloff = opts.rolloff == null ? 1 : opts.rolloff;
    //Metres of source, for distanceModel 'line' (audio-math.distanceGain).
    this.sourceLength = opts.sourceLength == null ? 0 : opts.sourceLength;
    //The length the source's level is quoted at (0: none, the reference-distance law).
    this.sourceRefLength = opts.sourceRefLength == null ? 0 : opts.sourceRefLength;
    this.playbackRate = opts.playbackRate == null ? 1 : opts.playbackRate;
  }

  Emitter.prototype.flags = function(){
    var T = Echo.core.thread;
    var f = T.FLAG_ACTIVE;
    if(this.loop) f |= T.FLAG_LOOPING;
    if(this.muted) f |= T.FLAG_MUTED;
    if(this.dry) f |= T.FLAG_DRY;
    if(this.inMedium) f |= T.FLAG_IN_MEDIUM;
    if(this.nonSpatial) f |= T.FLAG_NONSPATIAL;
    return f;
  };

  //Shared helper: write the omni/common fields for a source at listener-local `local`
  //(already translated) and `dist` metres away. Subclasses add cone/orientation on top.
  //env: { air, material } — optional medium hints (see medium/*).
  Emitter.prototype._writeCommon = function(out, base, local, dist, env){
    var T = Echo.core.thread, F = T.FIELD, S = Echo.core.spatializer, MED = Echo.core.medium;
    var distGain = S.distanceGain(this.distanceModel, dist, this.refDistance, this.maxDistance, this.rolloff, this.sourceLength, this.sourceRefLength);

    //LPF: take the darker of air absorption over distance and the material high-band hint.
    var lpf = 22050, reverbSend = (env && env.reverbSend) || 0;
    if(env && env.air !== false && MED && MED.cutoffForDistance){
      lpf = Math.min(lpf, MED.cutoffForDistance(dist, env && env.air));
    }
    if(env && env.material && MED && MED.toParams){
      var mp = MED.toParams(env.material);
      lpf = Math.min(lpf, mp.lpfHint);
      reverbSend *= mp.reverbScale;
    }

    out[base + F.flags] = this.flags();
    out[base + F.gain] = this.muted ? 0 : this.volume * distGain;
    out[base + F.lpfCutoff] = lpf;
    out[base + F.hpfCutoff] = 20;
    out[base + F.reverbSend] = reverbSend;
    out[base + F.posX] = local.x; out[base + F.posY] = local.y; out[base + F.posZ] = local.z;
    out[base + F.orientX] = 0; out[base + F.orientY] = 0; out[base + F.orientZ] = -1;
    out[base + F.coneInnerDeg] = 360; out[base + F.coneOuterDeg] = 360; out[base + F.coneOuterGain] = 0;
    out[base + F.playbackRate] = this.playbackRate;
    return out;
  };

  //Listener-local translation (world axes, listener at origin — see header).
  Emitter.prototype._toLocal = function(listener){
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    return { x: this.position.x - lp.x, y: this.position.y - lp.y, z: this.position.z - lp.z };
  };

  //Contract every emitter satisfies. Resolve into out[base..] for this frame.
  Emitter.prototype.toSlot = function(out, base, listener, env){
    var local = this._toLocal(listener);
    var dist = Math.sqrt(local.x * local.x + local.y * local.y + local.z * local.z);
    return this._writeCommon(out, base, local, dist, env);
  };

  E.Emitter = Emitter;

  //Factory: turn a plain authoring/serialization descriptor into an Emitter instance.
  //One shared place so every consumer agrees (the runtime SceneAdapter, the physics
  //Worker rebuilding emitters posted across the thread boundary, soundscape.json load).
  //Accepts either array-form positions ([x,y,z], as in soundscape.json) or {x,y,z}.
  function vec(v){ return Array.isArray(v) ? { x: v[0], y: v[1], z: v[2] } : v; }
  E.fromEntry = function(entry){
    var common = {
      id: entry.id == null ? -1 : entry.id,
      assetId: entry.assetId, volume: entry.volume, loop: entry.loop, muted: entry.muted,
      dry: entry.dry, inMedium: entry.inMedium,
      refDistance: entry.refDistance, maxDistance: entry.maxDistance,
      rolloff: entry.rolloff, distanceModel: entry.distanceModel, sourceLength: entry.sourceLength,
      sourceRefLength: entry.sourceRefLength,
      playbackRate: entry.playbackRate,
      position: entry.position ? vec(entry.position) : undefined
    };
    switch(entry.kind){
      case 'cone':
        common.axis = entry.axis ? vec(entry.axis) : undefined;
        common.coneInnerDeg = entry.coneInnerDeg; common.coneOuterDeg = entry.coneOuterDeg;
        common.coneOuterGain = entry.coneOuterGain;
        return new E.ConeEmitter(common);
      case 'line':
        common.points = (entry.points || []).map(vec);
        return new E.LineEmitter(common);
      case 'area':
        common.maskId = entry.maskId; common.bedRadius = entry.bedRadius;
        return new E.AreaEmitter(common);
      case 'listener':
        common.offset = entry.offset ? vec(entry.offset) : undefined;
        return new E.ListenerAttachedEmitter(common);
      default:
        return new E.PointEmitter(common);
    }
  };
})(Echo.core.emitters);



//emitters/PointEmitter — an omnidirectional point source. The workhorse emitter.
//
//A single position radiating equally in all directions: footsteps, a campfire, a dripping
//cave, a placed one-shot. It is exactly the base Emitter behaviour, so this subclass mostly
//exists to name the `kind` (for serialization / editor UI) and to be the canonical example
//the other emitters specialise from.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function PointEmitter(opts){
    E.Emitter.call(this, opts);
    this.kind = 'point';
  }
  PointEmitter.prototype = Object.create(E.Emitter.prototype);
  PointEmitter.prototype.constructor = PointEmitter;

  E.PointEmitter = PointEmitter;
})(Echo.core.emitters);



//emitters/ConeEmitter — a directional point source (PannerNode cone model).
//
//Same as a point source but it radiates within a cone: a loudspeaker, a person speaking,
//a waterfall facing downstream. Inside the inner cone it is full volume; between inner and
//outer it fades to coneOuterGain; beyond the outer cone it is at coneOuterGain. The axis is
//the world-space direction the source "faces"; like position it is kept in world axes and
//rotation is handled by the AudioListener (see Emitter header).

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function ConeEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'cone';
    this.axis = opts.axis || { x: 0, y: 0, z: -1 }; //world-space facing
    this.coneInnerDeg = opts.coneInnerDeg == null ? 60 : opts.coneInnerDeg;
    this.coneOuterDeg = opts.coneOuterDeg == null ? 120 : opts.coneOuterDeg;
    this.coneOuterGain = opts.coneOuterGain == null ? 0.1 : opts.coneOuterGain;
  }
  ConeEmitter.prototype = Object.create(E.Emitter.prototype);
  ConeEmitter.prototype.constructor = ConeEmitter;

  ConeEmitter.prototype.toSlot = function(out, base, listener, env){
    var F = Echo.core.thread.FIELD;
    E.Emitter.prototype.toSlot.call(this, out, base, listener, env); //common + omni cone
    //Overwrite cone fields with this emitter's directionality.
    var n = norm(this.axis);
    out[base + F.orientX] = n.x; out[base + F.orientY] = n.y; out[base + F.orientZ] = n.z;
    out[base + F.coneInnerDeg] = this.coneInnerDeg;
    out[base + F.coneOuterDeg] = this.coneOuterDeg;
    out[base + F.coneOuterGain] = this.coneOuterGain;
    return out;
  };

  function norm(v){
    var m = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) || 1;
    return { x: v.x / m, y: v.y / m, z: v.z / m };
  }

  E.ConeEmitter = ConeEmitter;
})(Echo.core.emitters);



//emitters/AreaEmitter — ambience bound to a painted region (SKELETON, frozen interface).
//
//This is one half of the "paint soundscapes like a layer" vision: an area emitter owns a
//region of a painted soundscape MASK (e.g. "forest interior", "meadow") and produces a
//bed of ambience whose presence/level tracks how deep inside the region the listener is.
//Unlike a point source it has no single position — it samples the mask at/around the
//listener and renders as a near-field, weakly-spatialised bed.
//
//v0.1 freezes the interface (kind, mask binding, toSlot signature) but defers the mask
//sampler to the editor-integration phase, where the soundscape mask tiles + sampler land
//alongside terrain mask sampling. Calling toSlot before a sampler is bound is a no-op that
//marks the slot inactive, so an unfinished area emitter is silent, never a crash.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function AreaEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'area';
    this.maskId = opts.maskId == null ? -1 : opts.maskId; //which soundscape mask channel
    this.sampler = opts.sampler || null;  //(maskId, worldPos) → coverage [0,1]; bound later
    this.bedRadius = opts.bedRadius == null ? 3 : opts.bedRadius; //near-field bed spread (m)
    //Dry by default, same reasoning as ListenerAttachedEmitter: a bed is rendered near-field
    //around the listener, so it has no world position to occlude against. Authors who want a
    //bed to pick up the room (a dripping-cave layer) pass dry:false.
    this.dry = opts.dry !== false;
    //A dry bed has no room to aim at, so it must not have a direction either: it bypasses the
    //panner (FLAG_NONSPATIAL) instead of sitting at a world-axis point that the listener's
    //head turns past. A wet bed keeps the arrival-vector aim below.
    this.nonSpatial = this.dry;
  }
  AreaEmitter.prototype = Object.create(E.Emitter.prototype);
  AreaEmitter.prototype.constructor = AreaEmitter;

  AreaEmitter.prototype.toSlot = function(out, base, listener, env){
    var T = Echo.core.thread, F = T.FIELD;
    //No sampler bound ⇒ silent. Still the right degradation (a bed whose mask failed to load
    //should be absent, not a mystery source at the origin) — the difference now is that the
    //host DOES bind one: SceneAdapter._bindMask / PhysicsResolver.setEmitters, from a mask
    //set built by core/masks.fromPacked. See that module's header for why the emitter can
    //only ever carry a maskId and never the function itself.
    if(!this.sampler){ out[base + F.flags] = 0; return out; }
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    var coverage = this.sampler(this.maskId, lp); //how "inside" the region we are
    if(!(coverage > 0)){ out[base + F.flags] = 0; return out; }   //outside the region

    //Render as a near-field bed. Direction: normally straight ahead of the listener (the bed
    //has no world position — it IS the surroundings), but when baked acoustics are available
    //we aim it along the room's dominant ARRIVAL vector, so a forest bed heard from inside a
    //cave comes from the direction of the open air rather than from nowhere in particular.
    //That vector has been baked and interpolated since the v2 probe contract and read by
    //nothing until now.
    var local = { x: 0, y: 0, z: -this.bedRadius };
    var a = env && env.arrival;
    if(a){
      var m = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
      if(m > 0.05){   //below this the field is isotropic and the direction means nothing
        local.x = a.x / m * this.bedRadius;
        local.y = a.y / m * this.bedRadius;
        local.z = a.z / m * this.bedRadius;
      }
    }
    this._writeCommon(out, base, local, this.bedRadius, env);
    out[base + F.gain] *= coverage;   //coverage fades the bed in as you enter the region
    return out;
  };

  E.AreaEmitter = AreaEmitter;
})(Echo.core.emitters);



//emitters/LineEmitter — a sound along a polyline/spline (SKELETON, frozen interface).
//
//The other half of painted soundscapes, for 1-D features: shorelines, rivers, roads,
//fences. The emitter holds an ordered list of world-space points; at runtime it finds the
//CLOSEST POINT on the polyline to the listener and renders a virtual point source there.
//As the listener moves along a river the source slides with them — one voice covers an
//arbitrarily long feature. (Spline smoothing and multi-tap coverage are forward notes.)
//
//The closest-point geometry IS implemented (cheap, pure, testable); what is deferred is
//baking long features into tiled point lists in the editor. With no points it is silent.

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function LineEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'line';
    this.points = opts.points || []; //[{x,y,z}, …] world-space polyline
  }
  LineEmitter.prototype = Object.create(E.Emitter.prototype);
  LineEmitter.prototype.constructor = LineEmitter;

  //Closest point on the polyline to `p` (world). Returns {point, dist}.
  LineEmitter.prototype.closestPoint = function(p){
    var pts = this.points, best = null, bestD2 = Infinity;
    for(var i = 0; i < pts.length - 1; i++){
      var c = closestOnSegment(p, pts[i], pts[i + 1]);
      var d2 = dist2(p, c);
      if(d2 < bestD2){ bestD2 = d2; best = c; }
    }
    if(!best && pts.length === 1){ best = pts[0]; bestD2 = dist2(p, pts[0]); }
    return best ? { point: best, dist: Math.sqrt(bestD2) } : null;
  };

  LineEmitter.prototype.toSlot = function(out, base, listener, env){
    var T = Echo.core.thread, F = T.FIELD;
    var lp = (listener && listener.position) || { x: 0, y: 0, z: 0 };
    var cp = this.closestPoint(lp);
    if(!cp){ out[base + F.flags] = 0; return out; } //skeleton: silent until points baked
    var local = { x: cp.point.x - lp.x, y: cp.point.y - lp.y, z: cp.point.z - lp.z };
    return this._writeCommon(out, base, local, cp.dist, env);
  };

  function closestOnSegment(p, a, b){
    var abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
    var apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
    var denom = abx * abx + aby * aby + abz * abz;
    var t = denom > 0 ? (apx * abx + apy * aby + apz * abz) / denom : 0;
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return { x: a.x + abx * t, y: a.y + aby * t, z: a.z + abz * t };
  }
  function dist2(a, b){ var dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z; return dx * dx + dy * dy + dz * dz; }

  E.LineEmitter = LineEmitter;
})(Echo.core.emitters);



//emitters/ListenerAttachedEmitter — a source locked to the listener's head.
//
//For non-diegetic or first-person sound that should NOT move with the world: the player's
//own breathing/heartbeat, a UI sting, a wind layer that follows you, the underwater bubble
//bed. It always renders at (or very near) the listener, so it is effectively omnipresent.
//Trivial but worth a named type so the editor/serialization can distinguish "attached to
//me" from "placed in the world."

Echo.core = Echo.core || {};
Echo.core.emitters = Echo.core.emitters || {};

(function(E){

  function ListenerAttachedEmitter(opts){
    opts = opts || {};
    E.Emitter.call(this, opts);
    this.kind = 'listener';
    //Small offset from the head, listener-local: +x the right ear, +y up, −z ahead. toSlot
    //turns it into world axes with the listener's own orientation. Default: dead
    //centre so HRTF is neutral and it reads as "inside the head."
    this.offset = opts.offset || { x: 0, y: 0, z: 0 };
    //DRY BY DEFAULT. probe-field's header has always said head-locked sources must be
    //exempted from baked room acoustics — they have no world position, so their Δ-occlusion
    //is meaningless and raising their wetness drowns the player's own breathing in cave
    //reverb. The flag is how that exemption is actually expressed; opt back in with
    //dry:false if you genuinely want a head-locked source to sit in the room.
    this.dry = opts.dry !== false;
  }
  ListenerAttachedEmitter.prototype = Object.create(E.Emitter.prototype);
  ListenerAttachedEmitter.prototype.constructor = ListenerAttachedEmitter;

  ListenerAttachedEmitter.prototype.toSlot = function(out, base, listener, env){
    var local = toWorldAxes(this.offset, listener && listener.orient);
    var dist = Math.sqrt(local.x * local.x + local.y * local.y + local.z * local.z);
    //No distance attenuation for head-attached audio: force ref distance so gain = volume.
    var savedModel = this.distanceModel; this.distanceModel = 'inverse';
    this._writeCommon(out, base, local, this.refDistance, env);
    this.distanceModel = savedModel;
    //Re-apply true offset position (write_common used refDistance for gain, offset for pos).
    var F = Echo.core.thread.FIELD;
    out[base + F.posX] = local.x; out[base + F.posY] = local.y; out[base + F.posZ] = local.z;
    return out;
  };

  //Slots carry WORLD axes (the AudioListener holds the head's rotation — see Emitter), so an
  //offset given in the head's own axes has to be rotated by the head first, or the right ear
  //stays on the world's +x side when you turn round. `o` = {fx,fy,fz, ux,uy,uz}; without one the
  //head is at rest (facing −z), where the two frames agree.
  function toWorldAxes(v, o){
    if(!o) return { x: v.x, y: v.y, z: v.z };
    //right = forward × up, then up again from those two, so a sloppy up vector cannot skew it.
    var rx = o.fy * o.uz - o.fz * o.uy, ry = o.fz * o.ux - o.fx * o.uz, rz = o.fx * o.uy - o.fy * o.ux;
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if(!(rl > 1e-6)) return { x: v.x, y: v.y, z: v.z };
    rx /= rl; ry /= rl; rz /= rl;
    var ux = ry * o.fz - rz * o.fy, uy = rz * o.fx - rx * o.fz, uz = rx * o.fy - ry * o.fx;
    return { x: v.x * rx + v.y * ux - v.z * o.fx,
             y: v.x * ry + v.y * uy - v.z * o.fy,
             z: v.x * rz + v.y * uz - v.z * o.fz };
  }

  E.ListenerAttachedEmitter = ListenerAttachedEmitter;
})(Echo.core.emitters);



//ecotope/EcotopeEngine — procedural ambience: biome × time × weather → scattered one-shots.
//
//This is the metaverse-suite signature feature and the natural consumer of a-faraway-land's
//biome bake. An "ecotope" is a habitat's sound budget: a weighted pool of one-shots (a bird
//call, a branch creak, a distant gull) that fire at randomised intervals, volumes, pitches,
//and positions SCATTERED around the listener — the trick that makes a forest feel alive
//without hand-placing a thousand sources. (Think id Tech / Wwise "play random" containers.)
//
//It is a pure RULES ENGINE: tick(dt, context) advances per-pool timers and returns a list of
//spawn descriptors; it never touches Web Audio. The host turns each descriptor into a
//TRIGGER_ONESHOT ring event / Engine.spawn. Randomness is an INJECTED rng so tests are
//deterministic. Pools are filtered by the current biome/time/weather, so as the listener
//walks from forest into meadow the active sound budget changes automatically.

Echo.core = Echo.core || {};
Echo.core.ecotope = Echo.core.ecotope || {};

(function(EC){

  function EcotopeEngine(opts){
    opts = opts || {};
    this.pools = [];
    this.rng = opts.rng || Math.random;       //injectable for deterministic tests
    this.maxConcurrent = opts.maxConcurrent || 16; //global one-shot voice budget
    this._live = 0;                            //currently-sounding one-shots (host reports back)
    //(x, z) → ground height, NaN where unknown. Optional; with it no one-shot is placed in the
    //ground (see _aboveGround). The host sets it.
    this.heightAt = opts.heightAt || null;
    //Strict mode: a pool tagged with a time/weather the host never reports goes SILENT
    //instead of firing unconditionally. Off by default — see core/conditions' header.
    this._condOpts = { requireContext: !!opts.requireContext };
  }

  //pool = {
  //  id, biome, timeOfDay:[…]|null, weather:[…]|null,
  //  entries: [{ assetId, weight, volume:[lo,hi], pitch:[lo,hi] }],
  //  spawn: { minInterval, maxInterval, probability, scatter:[minR,maxR], elevation:[lo,hi] }
  //}
  EcotopeEngine.prototype.addPool = function(pool){
    pool._timer = 0;
    pool._next = this._interval(pool);
    //A pool's biome/timeOfDay/weather IS a condition block; shape it once at add time so
    //_matches allocates nothing per frame.
    pool._cond = { biome: pool.biome, timeOfDay: pool.timeOfDay, weather: pool.weather, waterZone: pool.waterZone };
    this.pools.push(pool);
    return this;
  };

  EcotopeEngine.prototype.clear = function(){ this.pools.length = 0; return this; };

  //Host tells us how many ecotope one-shots are currently audible (for the budget cap).
  EcotopeEngine.prototype.setLiveCount = function(n){ this._live = n; };

  //Advance all pools by dt seconds. Returns [] or an array of spawn descriptors:
  //  { poolId, assetId, volume, playbackRate, position:{x,y,z} (world) }
  EcotopeEngine.prototype.tick = function(dt, ctx){
    ctx = ctx || {};
    var out = [];
    for(var i = 0; i < this.pools.length; i++){
      var p = this.pools[i];
      if(!this._matches(p, ctx)) { p._timer = 0; continue; }
      p._timer += dt;
      if(p._timer < p._next) continue;
      p._timer = 0;
      p._next = this._interval(p);
      if(this._live + out.length >= this.maxConcurrent) continue; //over budget this tick
      var sp = p.spawn || {};
      if(sp.probability != null && this.rng() > sp.probability) continue; //rolled a rest
      var entry = this._pick(p.entries);
      if(!entry) continue;
      //null = a mask-anchored pool that couldn't find a spot inside its region this tick.
      var desc = this._descriptor(p, entry, sp, ctx);
      if(desc) out.push(desc);
    }
    return out;
  };

  //--- internals -------------------------------------------------------------
  EcotopeEngine.prototype._interval = function(p){
    var s = p.spawn || {};
    var lo = s.minInterval == null ? 2 : s.minInterval;
    var hi = s.maxInterval == null ? 6 : s.maxInterval;
    return lo + this.rng() * (hi - lo);
  };

  //Delegates to core/conditions — the same AND/OR rule placed emitters and music use, so
  //there is exactly one definition of "audible right now". A pool's biome/timeOfDay/weather
  //IS a condition block; it just lives at the pool's top level for historical reasons.
  //requireContext defaults false, preserving the original permissive behaviour byte for byte.
  EcotopeEngine.prototype._matches = function(p, ctx){
    var C = Echo.core.conditions;
    var cond = p._cond || { biome: p.biome, timeOfDay: p.timeOfDay, weather: p.weather, waterZone: p.waterZone };
    return C.matches(cond, ctx, this._condOpts);
  };

  EcotopeEngine.prototype._pick = function(entries){
    if(!entries || !entries.length) return null;
    var total = 0, i;
    for(i = 0; i < entries.length; i++) total += (entries[i].weight == null ? 1 : entries[i].weight);
    var r = this.rng() * total;
    for(i = 0; i < entries.length; i++){
      r -= (entries[i].weight == null ? 1 : entries[i].weight);
      if(r <= 0) return entries[i];
    }
    return entries[entries.length - 1];
  };

  EcotopeEngine.prototype._range = function(rng2, def){
    if(!rng2) return def;
    return rng2[0] + this.rng() * (rng2[1] - rng2[0]);
  };

  //Scatter a one-shot on a ring at a random azimuth/elevation/radius — around WHAT is
  //`spawn.anchor`:
  //
  //  'listener' (default) — a ring around the player. Ambience that should follow you: the
  //                         forest is always chirping somewhere nearby. Unchanged behaviour.
  //  'point'              — a ring around the pool's own `position`. This is what an AUTHORED
  //                         emitter with an interval trigger becomes: a specific bird in a
  //                         specific tree, firing every few seconds, jittered so it never
  //                         repeats from exactly the same spot.
  //  'mask'               — somewhere inside a painted region near the listener. Rejection
  //                         sampling against `coverageAt`, bounded so a sparse mask can't
  //                         spin; falls back to the listener anchor if it can't find a spot.
  //
  //The 'listener' path is byte-identical to before — same rng draws in the same order — so
  //existing worlds and the deterministic-scatter test are untouched.
  var MASK_TRIES = 8;
  function _vec(v, fallback){
    if(!v) return fallback;
    if(Array.isArray(v)) return { x: v[0], y: v[1], z: v[2] };
    return v;
  }
  //Lift a spawn that landed in the hillside to just above it: buried, terrain line of sight
  //muffles it. Only ever raised (a bird above the valley floor stays up there), and not at all
  //when the anchor itself is under the terrain — in a cave the heightfield is the roof, and the
  //sound belongs in the cave with you.
  var GROUND_CLEAR_M = 0.5;
  EcotopeEngine.prototype._aboveGround = function(pos, anchor){
    if(typeof this.heightAt !== 'function') return;
    if(anchor.y < this.heightAt(anchor.x, anchor.z) - GROUND_CLEAR_M) return;
    var min = this.heightAt(pos.x, pos.z) + GROUND_CLEAR_M;
    if(pos.y < min) pos.y = min;             //NaN (unstreamed ground) compares false: left alone
  };
  EcotopeEngine.prototype._descriptor = function(p, entry, sp, ctx){
    var listener = ctx.listener || { position: { x: 0, y: 0, z: 0 } };
    var lp = listener.position || { x: 0, y: 0, z: 0 };
    //Manifest positions are arrays ([x,y,z], the soundscape.json convention) while runtime
    //ones are {x,y,z} — accept both, exactly as emitters/Emitter's vec() does, or a pool read
    //straight from a manifest silently scatters around NaN.
    var anchor = sp.anchor === 'point' ? _vec(p.position, lp) : lp;
    var radius = this._range(sp.scatter, 5);
    var az = this.rng() * Math.PI * 2;
    var elev = this._range(sp.elevation, 0) * Math.PI / 180;
    var ce = Math.cos(elev);
    var pos = {
      x: anchor.x + radius * ce * Math.sin(az),
      y: anchor.y + radius * Math.sin(elev),
      z: anchor.z - radius * ce * Math.cos(az)
    };
    //Mask anchor: keep re-rolling until the point lands inside the painted region. Draws
    //happen AFTER the common ones above so the other two anchors keep their rng sequence.
    if(sp.anchor === 'mask' && typeof ctx.coverageAt === 'function'){
      var thresh = sp.maskThreshold == null ? 0.15 : sp.maskThreshold;
      var ok = ctx.coverageAt(p.maskId, pos) > thresh;
      for(var t = 0; !ok && t < MASK_TRIES; t++){
        var r2 = this._range(sp.scatter, 5), a2 = this.rng() * Math.PI * 2;
        pos.x = lp.x + r2 * Math.sin(a2);
        pos.z = lp.z - r2 * Math.cos(a2);
        pos.y = lp.y;
        ok = ctx.coverageAt(p.maskId, pos) > thresh;
      }
      if(!ok) return null;   //nowhere in range is inside the region — stay quiet this tick
    }
    this._aboveGround(pos, anchor);
    var d = {
      poolId: p.id,
      assetId: entry.assetId,
      volume: this._range(entry.volume, 1),
      playbackRate: this._range(entry.pitch, 1),
      position: pos
    };
    //The clip's own falloff, when the entry names it (a-land writes it from the clip's config,
    //exactly as it does for a looping emitter). Without it every one-shot fell back to a 1 m
    //reference whatever the clip said, so a far-carrying howl was as near-field as a click.
    if(entry.refDistance != null) d.refDistance = entry.refDistance;
    if(entry.maxDistance != null) d.maxDistance = entry.maxDistance;
    if(entry.distanceModel) d.distanceModel = entry.distanceModel;
    return d;
  };

  EC.EcotopeEngine = EcotopeEngine;
})(Echo.core.ecotope);



//playlist/Playlist — sequenced audio over a painted region: music, radio, any "one at a
//time" list.
//
//The sibling of EcotopeEngine, and deliberately the same shape: a pure RULES ENGINE.
//tick(dt, context) advances timers and returns a list of DESCRIPTORS; it never touches Web
//Audio, never fetches, never holds a voice. The host turns descriptors into voice operations
//(see runtime/PlaylistHost). Randomness is an INJECTED rng so tests are deterministic.
//
//WHY THIS EXISTS AT ALL. An ambient bed plays its clips ALL AT ONCE (that is a-land's
//`playback:'mix'`, and it needs nothing here — it is already N area emitters on one mask).
//A music bed plays them ONE AT A TIME. That single difference is the whole ambience/music
//split, which is why a-land models both as one layer kind with one list of tracks.
//
//TWO SLOTS, NOT ONE. A crossfade needs the outgoing and incoming tracks audible together, so
//a playlist owns slots 0 and 1 and alternates between them. Both are area emitters on the
//SAME maskId, so a playlist inherits mask coverage, conditions, dry-ness and — when the bed
//opted into acoustics — the baked arrival directionality, for free. Nothing here knows that;
//it only says "play this on slot k".
//
//⚠ THE STREAM TRAP. A radio endpoint has NO DURATION and never fires `ended`. A stream track
//with no `advanceAfterSec` therefore plays forever, and that is treated as authored intent
//("leave the radio on"), not an error — but it means a stream track in the MIDDLE of a list
//silently swallows the rest of it. `durationOf` returning 0/null means the same thing for a
//buffer whose decode hasn't landed, so the two cases share one rule: unknown length ⇒ hold.
//
//CONDITIONS delegate to core/conditions. They were going to grow a third subtly-different
//copy of the AND/OR rules here; Conditions.js has named music playlists as its third caller
//since it was written.

Echo.core = Echo.core || {};
Echo.core.playlist = Echo.core.playlist || {};

(function(P){

  //spec = { id, maskId, bedRadius?, dry?, order?:'ordered'|'shuffle', crossfadeSec?,
  //         gapSec?:[lo,hi], tracks:[{assetId, volume?, playbackRate?, advanceAfterSec?}],
  //         condition? }
  //opts = { rng?, durationOf? }
  //  durationOf(assetId) → seconds, or 0/null when unknown (undecoded, or a live stream).
  function Playlist(spec, opts){
    spec = spec || {};
    opts = opts || {};
    this.id = spec.id;
    this.maskId = spec.maskId;
    this.bedRadius = spec.bedRadius == null ? 3 : spec.bedRadius;
    this.dry = spec.dry !== false;
    this.tracks = spec.tracks || [];
    this.order = spec.order === 'shuffle' ? 'shuffle' : 'ordered';
    this.crossfadeSec = spec.crossfadeSec == null ? 3 : spec.crossfadeSec;
    var g = spec.gapSec;
    this.gapSec = (g && g.length === 2) ? [+g[0] || 0, +g[1] || 0] : [0, 0];
    this.condition = spec.condition || null;

    this.rng = opts.rng || Math.random;
    this.durationOf = opts.durationOf || function(){ return 0; };

    this._active = false;      //is the region currently audible (coverage + conditions)?
    this._slot = 0;            //which of the two slots the CURRENT track occupies
    this._cursor = -1;         //index into tracks of the current track
    this._elapsed = 0;         //seconds the current track has been playing
    this._hold = 0;            //seconds of silence still to wait (gap between tracks)
    this._bag = [];            //shuffle bag; refilled a permutation at a time
    this._playing = false;
    this._len = null;          //current track's length, remembered once known (see tick)
    this._gapNow = null;       //the gap after the current track, drawn ONCE per track
  }

  //Order policy. 'ordered' wraps. 'shuffle' draws from a BAG — a permutation consumed one
  //track at a time — rather than picking at random each time, so a 3-track list actually
  //cycles all three instead of repeating one four times in a row. The bag is reshuffled when
  //empty, and a refill that would repeat the track just played rotates it away, so the seam
  //between two bags can't stutter either.
  Playlist.prototype._next = function(){
    var n = this.tracks.length;
    if(!n) return -1;
    if(this.order === 'ordered') return (this._cursor + 1) % n;
    if(!this._bag.length){
      var bag = [], i;
      for(i = 0; i < n; i++) bag.push(i);
      for(i = n - 1; i > 0; i--){
        var j = (this.rng() * (i + 1)) | 0;
        var t = bag[i]; bag[i] = bag[j]; bag[j] = t;
      }
      if(n > 1 && bag[0] === this._cursor){ bag.push(bag.shift()); }
      this._bag = bag;
    }
    return this._bag.shift();
  };

  Playlist.prototype._gap = function(){
    var lo = this.gapSec[0], hi = this.gapSec[1];
    if(hi <= lo) return lo;
    return lo + this.rng() * (hi - lo);
  };

  //How long the current track should hold the slot before the next one starts fading in.
  //Returns null when the length is unknown — an undecoded buffer or a live stream — in which
  //case we hold rather than guess. `advanceAfterSec` is the author's override and the ONLY
  //way a stream ever advances.
  Playlist.prototype._trackLength = function(i){
    var t = this.tracks[i];
    if(!t) return null;
    if(t.advanceAfterSec > 0) return t.advanceAfterSec;
    var d = this.durationOf(t.assetId);
    //Seconds HEARD, not seconds of recording: at half speed a clip lasts twice as long.
    //(advanceAfterSec above is already in heard seconds.)
    return (d > 0) ? d / (t.playbackRate > 0 ? t.playbackRate : 1) : null;
  };

  //The crossfade a track of this length can carry: at most half of it. A track no longer than
  //the crossfade otherwise triggers its successor at time 0 — a new track every frame.
  Playlist.prototype._xfade = function(len){
    return len > 0 ? Math.min(this.crossfadeSec, len / 2) : this.crossfadeSec;
  };

  //Region audibility, decided by the HOST (it owns the mask sampler) and pushed in here.
  //Conditions are evaluated here so every caller gets the same AND/OR semantics.
  Playlist.prototype.setActive = function(inRegion, ctx){
    var ok = !!inRegion;
    if(ok && this.condition){
      var C = Echo.core.conditions;
      if(C && C.matches) ok = C.matches(this.condition, ctx);
    }
    this._active = ok;
    return ok;
  };

  //Advance. Returns [] most frames; a descriptor list at a transition:
  //  { op:'play',     slot, assetId, volume, playbackRate, fadeInSec, maskId, bedRadius, dry }
  //  { op:'release',  slot, fadeSec }
  //  { op:'prefetch', assetId }
  //`prefetch` names the NEXT track only — one lookahead, evicted by the streamer's LRU. A
  //whole-list prefetch would pin a 40-track playlist in memory for no gain.
  Playlist.prototype.tick = function(dt){
    var out = [];
    if(!this.tracks.length) return out;

    //Left the region (or conditions stopped matching): release and reset to the top of the
    //current track, so walking back in starts it cleanly rather than mid-phrase.
    if(!this._active){
      if(this._playing){
        out.push({ op: 'release', slot: this._slot, fadeSec: this.crossfadeSec });
        this._playing = false;
        this._elapsed = 0;
        this._hold = 0;
      }
      return out;
    }

    //First entry into the region.
    if(!this._playing && this._hold <= 0){
      var first = this._next();
      if(first < 0) return out;
      this._cursor = first;
      this._slot = 0;
      this._elapsed = 0;
      this._len = null; this._gapNow = null;
      this._playing = true;
      out.push(this._playDesc(first, this._slot, this.crossfadeSec));
      this._pushPrefetch(out);
      return out;
    }

    //Silence between tracks.
    if(this._hold > 0){
      this._hold -= dt;
      if(this._hold > 0) return out;
      var nxt = this._next();
      if(nxt < 0) return out;
      this._cursor = nxt;
      this._slot = 1 - this._slot;
      this._elapsed = 0;
      this._len = null; this._gapNow = null;
      this._playing = true;
      out.push(this._playDesc(nxt, this._slot, this.crossfadeSec));
      this._pushPrefetch(out);
      return out;
    }

    this._elapsed += dt;
    //Remember the length the first time it is known. A buffer can stop answering durationOf
    //mid-track (evicted, or a port that only knows the clip while it is cached); asking again
    //every frame would then read "unknown", hold, and leave the bed silent after the track.
    var len = this._trackLength(this._cursor);
    if(len != null) this._len = len; else len = this._len;
    if(len == null) return out;              //unknown length ⇒ hold (see the stream trap)

    //Drawn once per track. Re-drawing it every frame made `trigger` flicker between `len` and
    //`len - crossfadeSec` and made the gap length depend on the frame the track happened to end.
    if(this._gapNow == null) this._gapNow = this._gap();
    var gap = this._gapNow;
    //With no gap the next track starts crossfadeSec BEFORE this one ends, so the two overlap
    //and the transition is seamless. With a gap we let this track finish first — overlapping
    //into silence would just clip its tail.
    var xf = this._xfade(len);
    var trigger = (gap > 0) ? len : len - xf;
    if(this._elapsed < trigger) return out;

    out.push({ op: 'release', slot: this._slot, fadeSec: xf });
    if(gap > 0){
      this._hold = gap;
      this._playing = false;
      return out;
    }
    var n2 = this._next();
    if(n2 < 0){ this._playing = false; return out; }
    this._cursor = n2;
    this._slot = 1 - this._slot;
    this._elapsed = 0;
    this._len = null; this._gapNow = null;
    out.push(this._playDesc(n2, this._slot, xf));
    this._pushPrefetch(out);
    return out;
  };

  Playlist.prototype._playDesc = function(i, slot, fadeInSec){
    var t = this.tracks[i] || {};
    var d = {
      op: 'play', slot: slot, assetId: t.assetId,
      fadeInSec: Math.min(fadeInSec, this._xfade(this._trackLength(i))),
      maskId: this.maskId, bedRadius: this.bedRadius, dry: this.dry
    };
    if(t.volume != null) d.volume = t.volume;
    if(t.playbackRate != null) d.playbackRate = t.playbackRate;
    return d;
  };

  //One lookahead. Peeks without consuming: for 'ordered' that is just the next index, and for
  //'shuffle' it is the bag's head when the bag is non-empty — peeking into an EMPTY bag would
  //have to shuffle it, which would consume the rng draw the next real _next() is owed and
  //make the sequence depend on whether anyone happened to prefetch.
  Playlist.prototype._pushPrefetch = function(out){
    var i = -1;
    if(this.order === 'ordered') i = (this._cursor + 1) % this.tracks.length;
    else if(this._bag.length) i = this._bag[0];
    if(i < 0) return;
    var t = this.tracks[i];
    if(t && t.assetId != null) out.push({ op: 'prefetch', assetId: t.assetId });
  };

  P.Playlist = Playlist;

  //Build from a manifest `playlists[]` entry.
  P.fromEntry = function(entry, opts){ return new Playlist(entry, opts); };

})(Echo.core.playlist);



//core/texture/GrainGraph — endless ambience by re-stitching a recording's own grains.
//
//THE PROBLEM. A 12-second wind loop is a 12-second wind loop. Played under a forest for ten
//minutes the listener stops hearing wind and starts hearing the loop: the same gust in the
//same place every twelve seconds, which is the single most common way ambience gives itself
//away. Authors work around it by finding longer recordings, which costs download size for a
//sound nobody is supposed to notice.
//
//THE IDEA. Cut the recording into short overlapping GRAINS (~120 ms). Most grains of a wind
//recording sound like most other grains of it, so instead of playing them 1,2,3,4… play a
//RANDOM WALK over a similarity graph: after grain 7, jump to any grain that sounds like what
//normally follows 7. The output is made entirely of real recorded material — so it keeps the
//source's character exactly — but the sequence never repeats.
//
//WHAT IS BAKED VS WHAT RUNS. The expensive half (spectral features, k-nearest-neighbours) is
//an OFFLINE analysis in the editor, matching Echo.PHILOSOPHY: bake offline, drive parameters
//at runtime. What ships is a small neighbour table. What runs here is an index lookup and one
//random draw per grain — cheaper than the buffer it schedules.
//
//THE DESCRIPTOR (produced by a-land's TextureAnalysis.analyseGrain):
//  { kind:'grain', version:1,
//    grainMs, hopMs,          //grain length and the stride between grain starts, in ms
//    count,                   //number of grains
//    k,                       //neighbours stored per grain
//    neighbours: Int16Array(count*k),   //-1 pads a grain with fewer than k
//    weights:    Uint8Array(count*k) }  //relative draw weight, 0 = never
//
//Pure: no Web Audio, no DOM. `rng` is injectable, so a walk is reproducible in tests.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  function GrainGraph(desc, opts){
    opts = opts || {};
    desc = desc || {};
    this.desc = desc;
    this.count = desc.count | 0;
    this.k = desc.k | 0;
    this.neighbours = desc.neighbours || null;
    this.weights = desc.weights || null;
    this.grainSec = (desc.grainMs || 120) / 1000;
    this.hopSec = (desc.hopMs || 60) / 1000;
    this.rng = opts.rng || Math.random;
    //Where the walk currently is. -1 = not started; the first draw picks at random so two
    //instances of the same bed (two layers, or the same layer heard twice) do not phase-lock
    //into an identical sequence — which would sound exactly like the loop we are avoiding.
    this.cursor = -1;
  }

  //Is this descriptor usable at all? A malformed table must degrade to plain looping rather
  //than emit out-of-range grain indices, which would read as silence or, worse, as clicks.
  GrainGraph.isValid = function(desc){
    if(!desc || desc.kind !== 'grain') return false;
    var n = desc.count | 0, k = desc.k | 0;
    if(n < 2 || k < 1) return false;
    if(!desc.neighbours || desc.neighbours.length < n * k) return false;
    return true;
  };

  //The next grain index. Weighted draw among the current grain's neighbours.
  //
  //Two guards worth naming, because both produce a bug that sounds like "it works" until you
  //listen for a minute:
  //  · A grain whose neighbours are all -1 (a unique moment — a door slam in a rain
  //    recording) would dead-end the walk. Fall back to a uniform draw over the whole set.
  //  · Drawing the SAME grain we are on repeats it verbatim; over a few minutes a walk that
  //    can self-loop will find a two-grain cycle and sit in it. Rejected explicitly.
  GrainGraph.prototype.next = function(){
    var n = this.count;
    if(n <= 0) return 0;
    if(this.cursor < 0){ this.cursor = (this.rng() * n) | 0; return this.cursor; }

    var base = this.cursor * this.k, total = 0, i, idx, w;
    for(i = 0; i < this.k; i++){
      idx = this.neighbours[base + i];
      if(idx < 0 || idx >= n || idx === this.cursor) continue;
      total += this.weights ? (this.weights[base + i] || 0) : 1;
    }
    if(total <= 0){
      //Dead end: jump anywhere but here.
      var r = (this.rng() * (n - 1)) | 0;
      this.cursor = (r >= this.cursor) ? r + 1 : r;
      return this.cursor;
    }
    var pick = this.rng() * total;
    for(i = 0; i < this.k; i++){
      idx = this.neighbours[base + i];
      if(idx < 0 || idx >= n || idx === this.cursor) continue;
      w = this.weights ? (this.weights[base + i] || 0) : 1;
      pick -= w;
      if(pick <= 0){ this.cursor = idx; return idx; }
    }
    //Floating-point shortfall on the last step. Take the last valid candidate.
    for(i = this.k - 1; i >= 0; i--){
      idx = this.neighbours[base + i];
      if(idx >= 0 && idx < n && idx !== this.cursor){ this.cursor = idx; return idx; }
    }
    return this.cursor;
  };

  //Where grain `i` starts in the source buffer, in seconds.
  GrainGraph.prototype.offsetOf = function(i){ return i * this.hopSec; };

  //How long each grain sounds for. Successive grains overlap by half a grain and are
  //cross-faded by their windows, so the PERCEIVED rate is one grain per (grainSec/2).
  GrainGraph.prototype.strideSec = function(){ return this.grainSec * 0.5; };

  T.GrainGraph = GrainGraph;
  T.grainGraph = function(desc, opts){ return new GrainGraph(desc, opts); };

})(Echo.core.texture);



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



//core/texture/WindRecipe — wind as a small stack of filtered noises, tuned by ear.
//
//WHY THIS REPLACED WindVoice. The previous model drove McDermott–Simoncelli statistics (30
//ERB bands × mean/std/skew/kurt/mod/corr) from parameters derived from aeroacoustics, and
//none of them had ever been measured against a recording. Twelve coupled numbers, no ground
//truth: it stalled on taste, not on a bug. This is the opposite trade. A RECIPE is a handful of
//LAYERS, each one noise colour through one biquad with a level that follows the wind, and every
//number on it is something you can turn on the bench (wind-breaker) and HEAR change.
//
//THE PHYSICS IS ONLY A STARTING POINT, and it is one law: Strouhal shedding. Anything of size
//d in a flow U sheds vortices at
//
//      f ≈ St · U / d,  St ≈ 0.2      →   f = 200 · U / dMm  Hz
//
//so SMALL, SHARP things set the pitch, and it RISES with the wind:
//      a 1 mm needle or wire edge   1 kHz at 5 m/s, 3 kHz at 15
//      a 5 mm twig or glass edge    200 Hz → 600 Hz
//      a 5 cm branch                20 Hz → 60 Hz, the bottom edge of hearing
//      a wall, a boulder, a ridge   below hearing. Big things do not make a TONE; they make
//                                   the slow swell (the gust timing, which comes from the wind
//                                   field, not from here) and the broadband rumble (`body`).
//A layer with `dMm` follows that law. A layer without one has a fixed `fc`, optionally bent by
//`fcExp`. Everything else — level, Q, onset, flutter — is the bench's to decide.
//
//THREE TIMESCALES, THREE MECHANISMS. Each one lives where it is cheapest and cannot alias:
//  slow  (< 1 Hz)   gusts, walking into a hollow. The caller re-evaluates `targets()` at
//                   control rate (~20 Hz) from the LOCAL wind at the emitter and RecipeVoice
//                   glides the AudioParams there with setTargetAtTime.
//  fast  (1–60 Hz)  flutter, leaf slap, clatter. An audio-rate MODULATOR: a looping buffer of
//                   band-limited noise wired into the layer's gain. Its playbackRate IS the
//                   flutter rate, so "the leaves get busier in a gale" costs nothing per frame.
//  audio            the carrier: shared looping noise of the chosen colour.
//
//THE RECIPE SHAPE (all fields optional except `layers`; see wind-recipes.js for real ones):
//  { id, name, gain: dB,
//    gust: 0..1.5,              how much of the LOCAL gust is heard (default 1; see ampOf)
//    layers: [{
//      id,                       a name for the bench
//      noise:  'white'|'pink'|'brown'|'blue',
//      filter: any BiquadFilterNode type ('lowpass','bandpass','highpass','peaking', …),
//      dMm,                      Strouhal size, millimetres. Wins over fc when > 0.
//      fcMul,                    × the Strouhal frequency (St is ~0.2, not exactly)
//      fc, fcExp,                fixed centre, × (U/refU)^fcExp
//      q,
//      level: dB at refU,        the loudness the bench tunes
//      uExp,                     amplitude ∝ U^uExp. Dipole (aeolian) radiation is power ∝ U⁶,
//                                pressure ∝ U³; contact noise is shallower, ~2.
//      onset, onsetWidth,        m/s. Below `onset` the layer fades out over `onsetWidth`.
//                                A wire does not sing in a breeze, sand does not lift below ~6.
//      flutter: { rate: Hz at refU, rateExp, depth: 0..1, sharp: 0..1 },
//                                sharp 0 = a smooth swell, 1 = sparse hard knocks (palm, oak)
//      wobble:  { cents, rate }, slow pitch drift on the filter (a whistle that never sits still)
//      mute, solo                bench conveniences, honoured in the game too
//    }] }
//
//DRIVERS, per evaluation: { U: local m/s at the emitter (gusting), Umean: local MEAN m/s (free
//stream × terrain shelter, optional), Ufree: free-stream m/s, gain: linear }.
//
//⚠ THE COMPRESSION. Physical wind noise has ~50 dB of range over 3–18 m/s and a listener does
//not. Loudness is split into what the LOCAL wind does relative to the free stream (kept at the
//full physical exponent, so a hollow is quieter than a ridge by the real amount) and what the
//WEATHER does overall (raised to `compress` × the exponent). compress 1 = raw physics. Pitch and
//onset always use the true local U: only "how loud is weather in total" is tamed, never its
//character.
//
//Pure: no Web Audio. RecipeVoice turns targets into a graph.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  var WR = {};
  WR.ST_HZ_MM = 200;              //0.2 · U / (dMm / 1000)
  WR.FC_MIN = 20;
  WR.FC_MAX = 18000;
  WR.RATE_MIN = 0.05;
  WR.RATE_MAX = 60;

  //The bundle every lookup reads. Replaced wholesale by `install` — the bench exports one, a
  //world may fetch one. `refU` is the speed every recipe's `level` is quoted at.
  WR.bundle = { version: 1, refU: 8, compress: 0.75, recipes: {}, classes: {} };

  //⚠ Never trust a number from JSON or a slider: NaN reaching an AudioParam THROWS, and a
  //throw inside the per-frame tick silences the whole soundscape, not just the wind (that is
  //what happened the first time wind was wired up). `clamp(NaN)` returns NaN, so this comes
  //first, always.
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }
  function dbToLin(db){ return Math.pow(10, num(db, 0) / 20); }
  WR.num = num;
  WR.dbToLin = dbToLin;

  WR.install = function(bundle){
    if(!bundle || !bundle.recipes) return WR.bundle;
    WR.bundle = {
      version: num(bundle.version, 1),
      refU: num(bundle.refU, 8) > 0 ? num(bundle.refU, 8) : 8,
      compress: clamp(num(bundle.compress, 0.75), 0, 1.5),
      recipes: bundle.recipes,
      classes: bundle.classes || {}
    };
    return WR.bundle;
  };

  //A WORLD'S OWN recipes (its wind-recipes.json, exported from the bench) laid OVER the
  //current bundle: recipes replaced by id, classes remapped key by key, refU/compress taken
  //when given. Anything the world does not name keeps echo's shipped version — so a world can
  //retune its palms without owning a copy of every other surface.
  WR.merge = function(over){
    if(!over || typeof over !== 'object') return WR.bundle;
    var b = WR.bundle, k;
    if(over.recipes) for(k in over.recipes) if(over.recipes.hasOwnProperty(k) && over.recipes[k] && over.recipes[k].layers) b.recipes[k] = over.recipes[k];
    if(over.classes) for(k in over.classes) if(over.classes.hasOwnProperty(k)) b.classes[k] = over.classes[k];
    if(num(over.refU, 0) > 0) b.refU = num(over.refU, b.refU);
    if(over.compress != null) b.compress = clamp(num(over.compress, b.compress), 0, 1.5);
    return b;
  };

  //Surface class (a-land's `surfaceType`, or 'ear', or 'canyon') → recipe. Never null: an
  //unknown class gets `default`, because a voice with no recipe is a crash, not a silence.
  WR.recipeFor = function(cls, bundle){
    bundle = bundle || WR.bundle;
    var R = bundle.recipes;
    var id = (bundle.classes && bundle.classes[cls]) || cls;
    return R[id] || R['default'] || { id: 'default', layers: [] };
  };

  //Smoothstep onset: 0 below onset - w/2, 1 above onset + w/2.
  WR.onset = function(U, onset, width){
    onset = num(onset, 0);
    if(!(onset > 0)) return 1;
    var w = num(width, onset * 0.5);
    if(!(w > 0)) return U >= onset ? 1 : 0;
    var x = (U - (onset - w / 2)) / w;
    x = clamp(x, 0, 1);
    return x * x * (3 - 2 * x);
  };

  //Centre frequency of one layer at local wind U.
  WR.fcOf = function(layer, U, refU){
    var d = num(layer.dMm, 0);
    var f;
    if(d > 0) f = WR.ST_HZ_MM * U / d * num(layer.fcMul, 1);
    else {
      var e = num(layer.fcExp, 0);
      f = num(layer.fc, 1000) * (e ? Math.pow(Math.max(U, 0.1) / refU, e) : 1);
    }
    return clamp(num(f, WR.FC_MIN), WR.FC_MIN, WR.FC_MAX);
  };

  //Linear amplitude of one layer. See the compression note in the header.
  WR.ampOf = function(layer, recipe, drv, bundle){
    var U = num(drv.U, 0);
    if(!(U > 0)) return 0;
    var refU = bundle.refU;
    var free = num(drv.Ufree, 0) > 0 ? num(drv.Ufree, 0) : U;
    //The LOCAL MEAN: the free stream × terrain shelter, without the gusts. Unknown → the free
    //stream (no shelter information, so all of the local deviation is treated as gust).
    var mean = num(drv.Umean, 0) > 0 ? num(drv.Umean, 0) : free;
    var p = num(layer.uExp, 2);
    //THREE SPEEDS, THREE JOBS:
    //  U / mean     the GUST, second to second — scaled by `recipe.gust` (default 1). Measured on
    //               real recordings, a canopy swings only 2–4.5 dB: it is many trees catching
    //               the gust at different moments, which averages it out.
    //  mean / free  SHELTER — a hollow against a ridge in the same weather. Full physics, always.
    //  free / refU  the WEATHER — compressed (see the header).
    //⚠ Before `mean` existed, `gust` softened shelter too, and a hollow and a ridge converged.
    var g = num(recipe.gust, 1);
    var a = dbToLin(layer.level) *
            Math.pow(U / mean, p * g) *
            Math.pow(mean / free, p) *
            Math.pow(free / refU, p * bundle.compress) *
            WR.onset(U, layer.onset, layer.onsetWidth) *
            dbToLin(recipe.gain) *
            num(drv.gain, 1);
    return a > 0 && a < 64 ? a : (a >= 64 ? 64 : 0);
  };

  //Everything RecipeVoice needs for one layer, written into `out` (allocation-free when the
  //caller reuses it). `soloing` says whether any layer in the recipe is soloed.
  WR.targets = function(layer, recipe, drv, bundle, soloing, out){
    bundle = bundle || WR.bundle;
    out = out || {};
    var U = num(drv.U, 0), refU = bundle.refU;
    var silent = layer.mute || (soloing && !layer.solo);
    out.amp = silent ? 0 : WR.ampOf(layer, recipe, drv, bundle);
    out.fc = WR.fcOf(layer, U, refU);
    out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
    var fl = layer.flutter;
    if(fl && num(fl.depth, 0) > 0){
      var re = num(fl.rateExp, 1);
      out.rate = clamp(num(fl.rate, 4) * Math.pow(Math.max(U, 0.1) / refU, re), WR.RATE_MIN, WR.RATE_MAX);
      out.depth = clamp(num(fl.depth, 0), 0, 1);
    } else { out.rate = 1; out.depth = 0; }
    var wb = layer.wobble;
    out.cents = wb ? clamp(num(wb.cents, 0), 0, 2400) : 0;
    out.wobRate = wb ? clamp(num(wb.rate, 0.3), WR.RATE_MIN, WR.RATE_MAX) : 0.3;
    return out;
  };

  WR.soloing = function(recipe){
    var L = recipe.layers || [];
    for(var i = 0; i < L.length; i++) if(L[i] && L[i].solo) return true;
    return false;
  };

  //What a voice of this recipe would weigh, summed over layers — for the layer's "is this
  //worth a voice at all" test and for a read-out. Not a loudness model, just Σ amp.
  WR.totalAmp = function(recipe, drv, bundle){
    bundle = bundle || WR.bundle;
    var L = recipe.layers || [], s = 0;
    for(var i = 0; i < L.length; i++) if(L[i] && !L[i].mute) s += WR.ampOf(L[i], recipe, drv, bundle);
    return s;
  };

  T.WindRecipe = WR;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WindRecipe; }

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

//core/texture/wind-recipes — the shipped recipe bundle.
//
//⚠ THESE ARE SEEDS, NOT MEASUREMENTS. Each centre frequency is Strouhal (f = 200·U/dMm) from a
//plausible element size, or a fixed band where no single size dominates; every LEVEL is a
//first guess. The bench (webland/wind-breaker) is where they become right: tune there, press
//Export, and paste the result over the object below. The bench writes this exact shape.
//
//`refU` is the speed every `level` is quoted at. `classes` maps a surface class (a-land's
//`surfaceType`, plus 'ear' and 'canyon') onto a recipe id, so several surfaces can share one.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

Echo.core.texture.WIND_RECIPES = {
  version: 1,
  refU: 8,
  //⚠ 0.45 was too flat: every recipe was tuned at refU = 8 m/s, and at 0.45 a 4 m/s breeze
  //played only ~6 dB under that and a 20 m/s storm only ~15 dB over the breeze, so peaceful-
  //island's gentle 4 m/s afternoon sounded like the stiff breeze it was tuned at. 0.75 keeps
  //8 m/s exactly as tuned and gives the ends their range back.
  compress: 0.75,
  classes: {
    rock: 'rock', stone: 'rock', gravel: 'soil', soil: 'soil', moss: 'soil',
    sand: 'sand', snow: 'snow', grass: 'grass', wood: 'wood',
    needleleaf: 'conifer', broadleaf: 'broadleaf', palm: 'palm', foliage: 'foliage',
    water: 'water', canyon: 'canyon', ear: 'ear', default: 'default'
  },
  recipes: {

    //A meadow HISSES: the shedding element is the blade's thin EDGE (~0.8 mm), not its width.
    grass: { id: 'grass', name: 'Open grass hill', gain: 0, layers: [
      { id: 'body',   noise: 'brown', filter: 'lowpass',  fc: 260, fcExp: 0.3, q: 0.7, level: -14, uExp: 2.0 },
      { id: 'blades', noise: 'white', filter: 'bandpass', dMm: 0.8, q: 0.9, level: -13, uExp: 2.6,
        flutter: { rate: 3, rateExp: 1, depth: 0.5, sharp: 0.2 } },
      { id: 'tips',   noise: 'white', filter: 'highpass', fc: 5200, q: 0.5, level: -24, uExp: 3.0, onset: 4, onsetWidth: 4,
        flutter: { rate: 7, rateExp: 1, depth: 0.45, sharp: 0.3 } }
    ]},

    //FITTED 2026-10-04 to three recordings (leaves rustle, autumn treetops, "trees like water"):
    //⚠ a canopy is BROADBAND and nearly flat 250 Hz–6 kHz, swings only 2–4.5 dB second to second,
    //and has NO fast flutter beyond what noise itself has — the rustle IS the noise texture.
    //Five decorrelated bands, slow gentle swells, gust 0.55. Levels from fit.js; the body is capped.
    broadleaf: { id: 'broadleaf', name: 'Broadleaf forest', gain: 0, gust: 0.55, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -16, uExp: 2 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -12, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -14.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -21, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -14, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -22.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to three pine recordings at TWO speeds (two light, one gusty; fit-two-speeds):
    //⚠ a light-wind pine is a DARK sough — flat to ~1 kHz, then a 12 dB/oct cliff — and the cliff
    //RISES with the wind (1.6 kHz at 4 m/s, ~4 kHz at 10). That is Strouhal setting a CEILING, not
    //a peak: the finest needles (~0.5 mm) are the fastest shedders. Its fitted growth came out at
    //U^2.5–2.9 with nobody telling it — the dipole law. The clean needle tone is heard in a
    //light wind and broken up by gusts (it barely grows while the rush rises past it).
    //⚠ A "boughs" layer (~8 mm, ~250 Hz, gated on at ~7 m/s) fitted the gusty recording's low
    //hump but was REMOVED: that recording sits close to one trunk, and the gate flickered on
    //with every light-wind gust, swinging 17–20 dB. The pink sough already covers that band.
    conifer: { id: 'conifer', name: 'Conifer forest', gain: 0, gust: 0.55, layers: [
      { id: 'sough', noise: 'pink', filter: 'lowpass', dMm: 0.55, q: 0.7, level: -14, uExp: 2.5, flutter: { rate: 0.8, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'needles', noise: 'pink', filter: 'bandpass', dMm: 1, q: 1.5, level: -12, uExp: 0.5, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 }, wobble: { cents: 40, rate: 0.3 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, fcExp: 0.1, q: 0.5, level: -37.5, uExp: 4.5 }
    ]},

    //FITTED 2026-10-04 to a palm recording: the same broadband family as broadleaf, a little
    //more weight at 800 Hz and less air. No clatter survived the measurement.
    palm: { id: 'palm', name: 'Palm / coast', gain: 0, gust: 0.55, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -20, uExp: 2 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -14, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -16.5, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -26.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to all four tree recordings at once: the unauthored middle.
    foliage: { id: 'foliage', name: 'Mixed canopy', gain: 0, gust: 0.55, layers: [
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 350, q: 0.8, level: -13, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.7, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'lowmid', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.9, level: -13.5, uExp: 2.2, fcExp: 0.2, flutter: { rate: 0.9, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 1700, q: 0.9, level: -19.5, uExp: 2.3, fcExp: 0.2, flutter: { rate: 1.1, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'high', noise: 'pink', filter: 'bandpass', fc: 3600, q: 0.9, level: -14, uExp: 2.4, fcExp: 0.2, flutter: { rate: 1.4, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 7500, q: 0.5, level: -23.5, uExp: 2.5, fcExp: 0.1 }
    ]},

    //FITTED 2026-10-04 to the first 25 s of the desert-dune recording: ⚠ nearly FLAT pink
    //from 60 Hz to 16 kHz with deep, slow swells (~8 dB, ~8 s) and almost no fast flutter. You
    //never hear a grain — it is a rush. Saltation still gates it on at ~6 m/s.
    sand: { id: 'sand', name: 'Sand / dunes', gain: 0, gust: 0.6, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, level: -11, uExp: 2, fcExp: 0.3 },
      { id: 'lift', noise: 'pink', filter: 'bandpass', fc: 450, q: 0.7, level: -15, uExp: 3, fcExp: 0.3, onset: 5.5, onsetWidth: 4.5, flutter: { rate: 2.5, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'rush', noise: 'pink', filter: 'bandpass', fc: 1800, q: 0.6, level: -15.5, uExp: 3, fcExp: 0.3, onset: 5.5, onsetWidth: 4.5, flutter: { rate: 3, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'hiss', noise: 'pink', filter: 'bandpass', fc: 5000, q: 0.6, level: -14, uExp: 3, fcExp: 0.2, onset: 6, onsetWidth: 4.5, flutter: { rate: 3.5, rateExp: 0.5, depth: 0.2, sharp: 0 } },
      { id: 'air', noise: 'white', filter: 'highpass', fc: 9500, q: 0.5, level: -19, uExp: 3, onset: 6, onsetWidth: 4.5 }
    ]},

    //FITTED 2026-10-04 to two winter recordings: the wind's ordinary sound with the mids and
    //highs EATEN — −12 dB by 630 Hz, −23 dB by 4 kHz. Nothing bright survives.
    snow: { id: 'snow', name: 'Snowfield', gain: 0, gust: 0.8, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -12, uExp: 2, fcExp: 0.3 },
      { id: 'low', noise: 'pink', filter: 'bandpass', fc: 250, q: 0.8, level: -13.5, uExp: 2.2, fcExp: 0.25, flutter: { rate: 0.6, rateExp: 0.5, depth: 0.15, sharp: 0 } },
      { id: 'hollow', noise: 'pink', filter: 'bandpass', fc: 420, q: 2.2, level: -30.5, uExp: 2.2, fcExp: 0.25, flutter: { rate: 0.5, rateExp: 0.5, depth: 0.3, sharp: 0 }, wobble: { cents: 60, rate: 0.1 } },
      { id: 'mid', noise: 'pink', filter: 'bandpass', fc: 900, q: 0.8, level: -24, uExp: 2.4, fcExp: 0.25, flutter: { rate: 0.8, rateExp: 0.5, depth: 0.15, sharp: 0 } }
    ]},

    //Bare rock is very nearly silent — what sings is EDGES, and only once the wind is up.
    rock: { id: 'rock', name: 'Rock / scree', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 180, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.2 },
      { id: 'edge', noise: 'white', filter: 'bandpass', dMm: 6, q: 8, level: -26, uExp: 3.0, onset: 9, onsetWidth: 4,
        wobble: { cents: 150, rate: 0.3 } }
    ]},

    soil: { id: 'soil', name: 'Bare soil', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 220, fcExp: 0.3, q: 0.7, level: -19, uExp: 2.0 },
      { id: 'dust', noise: 'pink',  filter: 'highpass', fc: 2500, q: 0.5, level: -26, uExp: 2.8, onset: 7, onsetWidth: 4 }
    ]},

    //A trunk sheds at ~20 Hz, below hearing. Wood's real voice is the creak (wind-creak).
    wood: { id: 'wood', name: 'Bare wood', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.0 }
    ]},

    //⚠ a-water owns waves and surf. This is only the wind's own part over open water: a broad,
    //slow-swelling rush, and spray only once the wind is really up — smooth, never a crinkle.
    water: { id: 'water', name: 'Open water', gain: 0, layers: [
      { id: 'body',  noise: 'pink', filter: 'lowpass',  fc: 420, fcExp: 0.3, q: 0.7, level: -14, uExp: 2.5,
        flutter: { rate: 0.4, rateExp: 0.5, depth: 0.35, sharp: 0 } },
      { id: 'rush',  noise: 'pink', filter: 'bandpass', fc: 900, fcExp: 0.3, q: 0.6, level: -17, uExp: 2.6,
        flutter: { rate: 0.8, rateExp: 0.5, depth: 0.4, sharp: 0 } },
      { id: 'spray', noise: 'pink', filter: 'bandpass', fc: 3200, fcExp: 0.2, q: 0.5, level: -22, uExp: 3.2, onset: 9, onsetWidth: 5,
        flutter: { rate: 1.5, rateExp: 0.5, depth: 0.5, sharp: 0.15 } }
    ]},

    //Enclosure: the walls give low resonance and, in a strong wind, edge tones.
    canyon: { id: 'canyon', name: 'Canyon / gorge', gain: 0, layers: [
      { id: 'body',    noise: 'brown', filter: 'lowpass',  fc: 160, fcExp: 0.4, q: 0.8, level: -11, uExp: 2.2 },
      { id: 'howl',    noise: 'pink',  filter: 'bandpass', fc: 320, fcExp: 0.6, q: 9, level: -15, uExp: 3.0, onset: 7, onsetWidth: 5,
        flutter: { rate: 0.6, rateExp: 0.5, depth: 0.5, sharp: 0 },
        wobble: { cents: 120, rate: 0.15 } },
      { id: 'whistle', noise: 'white', filter: 'bandpass', dMm: 3, q: 14, level: -23, uExp: 3.2, onset: 10, onsetWidth: 5,
        wobble: { cents: 200, rate: 0.3 } }
    ]},

    //FITTED 2026-10-04 (at 25 m/s) to a Beaufort-10 gale: a low roar, flat to ~600 Hz, then
    //falling ~6 dB per octave.
    //⚠ THRESHOLDS: fitted to a GALE, so without them it buffeted at every speed, only quieter.
    //In a gentle breeze there is next to no wind noise at the ear — you hear the leaves.
    //Flow separating at the pinna starts to roar around 3–4 m/s and buffets from ~6.
    ear: { id: 'ear', name: 'Ear (head-locked)', gain: 0, layers: [
      { id: 'buffet', noise: 'brown', filter: 'lowpass', fc: 140, fcExp: 0.5, q: 0.9, level: -17, uExp: 2.2, onset: 6.5, onsetWidth: 4, flutter: { rate: 2.5, rateExp: 1, depth: 0.7, sharp: 0.4 } },
      { id: 'roar', noise: 'pink', filter: 'lowpass', fc: 600, fcExp: 0.5, q: 0.7, level: -14, uExp: 2.5, onset: 4, onsetWidth: 3, flutter: { rate: 1, rateExp: 1, depth: 0.4, sharp: 0 } },
      { id: 'whisper', noise: 'pink', filter: 'bandpass', fc: 2200, fcExp: 0.4, q: 0.7, level: -24.5, uExp: 2.5 }
    ]},

    //UNKNOWN GROUND: a surface nobody gave a type (or an unpainted texel). It should be the
    //least-wrong guess, which is "the ground adds almost nothing" — in open ground what you hear
    //is the air and your own ears. So: rock's neutral body WITHOUT its edge whistle (a gale over
    //a lawn must not start singing like scree), and a faint dust only in a real wind.
    default: { id: 'default', name: 'Unknown ground', gain: 0, layers: [
      { id: 'body', noise: 'brown', filter: 'lowpass',  fc: 200, fcExp: 0.3, q: 0.7, level: -20, uExp: 2.2 },
      { id: 'dust', noise: 'pink',  filter: 'bandpass', fc: 1800, fcExp: 0.3, q: 0.6, level: -30, uExp: 2.8, onset: 7, onsetWidth: 4,
        flutter: { rate: 1.2, rateExp: 0.5, depth: 0.4, sharp: 0 } }
    ]}
  }
};

if(Echo.core.texture.WindRecipe) Echo.core.texture.WindRecipe.install(Echo.core.texture.WIND_RECIPES);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WIND_RECIPES; }

//core/texture/WaterRecipe — moving water as a small stack of filtered noises, like WindRecipe.
//
//SAME VOICE, DIFFERENT LAW. A water recipe has exactly WindRecipe's layer vocabulary (noise
//colour → biquad → gain, audio-rate flutter, filter wobble), so RecipeVoice plays it unchanged:
//it is handed this module as its `model` and asks it for targets instead of WindRecipe. What
//differs is what the numbers FOLLOW. Wind has one driver, the local speed. Water has the
//quantities a-land's water solve already knows per cell:
//
//    Q   discharge, m³/s       how much water: a trickle is 0.05, a big river hundreds
//    v   surface speed, m/s
//    e   energy, 0..1          the solve's Froude-derived turbulence (1 = critical flow,
//                              whitewater); calm glides sit near 0
//    H   drop, m               waterfalls only: how far it falls
//    A   area, m²              how much noisy water this voice stands for (a cluster of
//                              river cells, a fall's plunge footprint)
//    d   depth, m              how MUCH water is moving: the low end lives on this
//    W   breaker height, m     surf only: a-water's Hs × how squarely the beach faces the waves
//    T   wave period, s        surf/lap: how often a wave comes in (a-water's peak period, or the
//                              lake's fetch-limited one)
//    S   surge, 0..1           surf/lap: WHERE IN ITS CYCLE the wave is — 1 as the front breaks
//                              on the beach, decaying as it drains. WaterLayer writes it every
//                              frame from a-water's own breaker phase (getSurfAt), so the crash
//                              lands when the drawn wave does; a synthetic clock otherwise
//
//SURF's A is metres of SHORELINE, not m². Its power per metre of beach is the wave energy flux,
//∝ W²·√(g·h_b) with the breaking depth h_b ∝ W, so amplitude ∝ A^½·W^1.25.
//
//THE PHYSICS IS ONLY A STARTING POINT, as with wind. Two things are worth building in:
//  · Most water noise is BUBBLES ringing as they are made (Minnaert: f·r ≈ 3.3 m·Hz, so a
//    3 mm bubble sings near 1 kHz and a 3 cm one near 100 Hz). Rough, fast water traps more
//    and smaller bubbles; big falls entrain big ones. Hence "bigger and faster is louder AND
//    lower": pitch exponents on Q and H are usually negative.
//  · A voice standing for A m² of independent bubbling sums INCOHERENTLY: power ∝ A, so
//    amplitude ∝ √A. A fall's acoustic power is a fraction of ρ·g·Q·H, so amplitude ∝ √(QH).
//  · DEPTH IS THE LOW END, SPEED IS THE TOP (Dante, 2026-10-05). The more water, the more low
//    frequency: big bubbles and big eddies need room. Fast thin water is all high end; the
//    lows kick in as it deepens; slow deep water can be the low hush ALONE, no highs at all.
//    So low layers carry a strong `d` exponent (and onset on d), high layers a strong `v`
//    exponent (and onset on v), and pitch falls as d rises. The overall law is the kinetic
//    flux: power ∝ A·(v·d)·v², amplitude ∝ A^½·d^½·v^1.5, split between the bands that way.
//Everything else — levels, Q, flutter, wobble — is for the ear (and the breakwater bench).
//
//THE RECIPE SHAPE (fields as WindRecipe unless noted; see water-recipes.js for real ones):
//  { id, name, gain: dB,
//    layers: [{
//      id, noise, filter, fc, q, flutter, wobble, mute, solo,   as WindRecipe
//      level:  dB at the bundle's reference drivers (bundle.ref)
//      amp:    { Q, v, e, H, A, d, W, T, S }   amplitude ∝ Π (driver / ref)^exponent
//      pitch:  { Q, v, e, H, d, W, T }   fc ∝ Π (driver / ref)^exponent
//      onset:  { on: 'e'|'v'|'Q'|'H'|'d'|'W'|'T'|'S', at, width }   smooth fade-in along one driver: rapids
//                                  only roar once the water is actually broken
//      flutter.rateOn: driver the flutter rate follows (default 'v'), with rateExp
//    }] }
//
//EVENT LAYERS (2026-10-05; rendered by the recipe bank's worklet only — the node-graph path is
//silent for them). Instead of noise/filter, a layer may carry
//    events: { kind: 'bubbles'|'plunge', rate (events/s at the ref drivers), rateLaw {driver: exp},
//              trigger: driver name (a COUNTER: one event per step, e.g. 'Sn' = surge crests),
//              …kind params (bubbles: rMin, rMax m, sizeExp, chirp, decay, maxLive, gain;
//              plunge: fPlunge Hz, thumpSec, drop, thump, splash, splashFc, splashQ, splashSec,
//              swarm, swarmRMin, swarmRMax, swarmGain) }
//`level`/`amp`/`onset` work as for noise (per-event loudness); `pitch` scales the bubble pitch
//(radii) or the plunge's cavity and splash. See core/worklet/recipe-bank-module, EVENTS.
//
//CLIP LAYERS (round 9, recorded water): `clip: '<name>'` plays a real recording (assets/water,
//water-clips.json) as a grain walk in the recipe bank. `filter` may be 'none'. `speed: {driver: exp}`
//scales its playback rate (a faster stream reads a touch higher). `fallbackOnly: true` marks a layer
//(the old synthetic bed) that plays only while the recipe's clips are loading or if one failed —
//and always on the node-graph path, which cannot play clips.
//
//DRIVERS, per evaluation: { Q, v, e, H, A, d, W, T, S, gain }. Missing drivers read as the reference value
//(so an exponent on a driver the caller never sends is a no-op, not a silence), except `gain`
//which defaults to 1.
//
//Pure: no Web Audio. RecipeVoice turns targets into a graph.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(T){

  var WT = {};
  WT.FC_MIN = 20;
  WT.FC_MAX = 18000;
  WT.RATE_MIN = 0.05;
  WT.RATE_MAX = 60;
  WT.DRIVERS = ['Q', 'v', 'e', 'H', 'A', 'd', 'W', 'T', 'S'];
  //The reference drivers every recipe's `level` is quoted at: a 1 m³/s stream at 1 m/s, half
  //broken, 30 cm deep, over 100 m² of water; a 5 m fall; 1 m breakers on an 8 s swell, at the
  //crest of the surge.
  WT.REF = { Q: 1, v: 1, e: 0.5, H: 5, A: 100, d: 0.3, W: 1, T: 8, S: 1 };

  WT.bundle = { version: 1, ref: copyRef(null), recipes: {}, classes: {} };

  //⚠ As in WindRecipe: NaN reaching an AudioParam throws, and a throw in the per-frame tick
  //silences the whole soundscape. Every number from JSON or a slider goes through num() first.
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }
  function dbToLin(db){ return Math.pow(10, num(db, 0) / 20); }
  WT.num = num;
  WT.dbToLin = dbToLin;

  function copyRef(r){
    var out = {}, k;
    for(var i = 0; i < WT.DRIVERS.length; i++){
      k = WT.DRIVERS[i];
      var v = r ? num(r[k], WT.REF[k]) : WT.REF[k];
      out[k] = v > 0 ? v : WT.REF[k];
    }
    return out;
  }

  WT.install = function(bundle){
    if(!bundle || !bundle.recipes) return WT.bundle;
    WT.bundle = {
      version: num(bundle.version, 1),
      ref: copyRef(bundle.ref),
      recipes: bundle.recipes,
      classes: bundle.classes || {}
    };
    return WT.bundle;
  };

  //A world's own recipes laid over the current bundle (recipes by id, classes key by key).
  WT.merge = function(over){
    if(!over || typeof over !== 'object') return WT.bundle;
    var b = WT.bundle, k;
    //⚠ KEEP THE RECORDED BEDS (2026-11-24). A world's own recipe (a-land map.json sound.waterRecipes,
    //tuned before the WaterSounds loop clips) has only synthetic layers; replacing the recipe whole
    //dropped the bed and played the synthesis in its place, silently. So an override with no clip
    //layer of its own inherits the default's clip layers, and its own layers become the fallback
    //(exactly what the defaults' synthesis is now). `beds: false` on the override opts out.
    if(over.recipes) for(k in over.recipes) if(over.recipes.hasOwnProperty(k) && over.recipes[k] && over.recipes[k].layers){
      b.recipes[k] = WT.keepBeds(b.recipes[k], over.recipes[k]);
    }
    if(over.classes) for(k in over.classes) if(over.classes.hasOwnProperty(k)) b.classes[k] = over.classes[k];
    if(over.ref) b.ref = copyRef(over.ref);
    return b;
  };

  function isClipLayer(L){ return !!(L && (L.clip || L.clips)); }
  WT.keepBeds = function(base, over){
    if(!base || !over || over.beds === false) return over;
    var ol = over.layers || [], bl = base.layers || [], i;
    for(i = 0; i < ol.length; i++) if(isClipLayer(ol[i])) return over;
    var beds = [];
    for(i = 0; i < bl.length; i++) if(isClipLayer(bl[i])) beds.push(bl[i]);
    if(!beds.length) return over;
    var out = {}, k;
    for(k in over) if(over.hasOwnProperty(k)) out[k] = over[k];
    out.layers = beds.concat(ol.map(function(L){
      if(L.fallbackOnly) return L;
      var c = {}; for(var j in L) if(L.hasOwnProperty(j)) c[j] = L[j];
      c.fallbackOnly = true; return c;
    }));
    return out;
  };

  //Class ('creek', 'river', 'rapids', 'fall', 'underwater', …) → recipe. Never null.
  WT.recipeFor = function(cls, bundle){
    bundle = bundle || WT.bundle;
    var R = bundle.recipes;
    var C = bundle.classes || {};
    var id = C[cls] || cls;
    //An unknown class takes the bundle's own `classes.default` before any literal 'default'
    //recipe: a class a newer a-land invents must still sound like water.
    return R[id] || (C['default'] && R[C['default']]) || R['default'] || { id: 'default', layers: [] };
  };

  //One driver's ratio to its reference, floored so a zero (dead calm, no fall) raised to a
  //positive exponent fades the layer rather than producing exactly 0 · Infinity somewhere.
  function ratio(drv, k, ref){
    var r = ref[k] > 0 ? ref[k] : 1;
    var v = drv ? num(drv[k], r) : r;
    if(!(v > 0)) v = 0;
    return Math.max(v / r, 1e-3);
  }

  //Π (driver/ref)^exp over a {driver: exponent} map.
  function law(map, drv, ref){
    if(!map) return 1;
    var p = 1;
    for(var i = 0; i < WT.DRIVERS.length; i++){
      var k = WT.DRIVERS[i], e = num(map[k], 0);
      if(e) p *= Math.pow(ratio(drv, k, ref), e);
    }
    return p;
  }
  WT.law = law;

  //Smoothstep onset along one driver: 0 below at − w/2, 1 above at + w/2.
  WT.onset = function(layer, drv, ref){
    var o = layer.onset;
    if(!o || !o.on) return 1;
    var at = num(o.at, 0);
    if(!(at > 0)) return 1;
    var x = drv ? num(drv[o.on], ref[o.on]) : ref[o.on];
    var w = num(o.width, at * 0.5);
    if(!(w > 0)) return x >= at ? 1 : 0;
    var t = clamp((x - (at - w / 2)) / w, 0, 1);
    return t * t * (3 - 2 * t);
  };

  WT.fcOf = function(layer, drv, bundle){
    var f = num(layer.fc, 1000) * law(layer.pitch, drv, bundle.ref);
    return clamp(num(f, WT.FC_MIN), WT.FC_MIN, WT.FC_MAX);
  };

  //A layer's own references over the bundle's (`speedRef`, `ampRef`): a law measured against ITS
  //water's typical scale (a lake's waves are centimetres, the bundle's W reference is a 1 m breaker).
  function refOf(over, ref){
    if(!over) return ref;
    var o = {}, k;
    for(k in ref) o[k] = ref[k];
    for(k in over) o[k] = over[k];
    return o;
  }
  WT.ampOf = function(layer, recipe, drv, bundle){
    var a = dbToLin(layer.level) *
            law(layer.amp, drv, refOf(layer.ampRef, bundle.ref)) *
            WT.onset(layer, drv, bundle.ref) *
            dbToLin(recipe.gain) *
            num(drv && drv.gain, 1);
    return a > 0 && a < 64 ? a : (a >= 64 ? 64 : 0);
  };

  //RecipeVoice's contract — the same `out` fields WindRecipe.targets writes.
  WT.targets = function(layer, recipe, drv, bundle, soloing, out){
    bundle = bundle || WT.bundle;
    out = out || {};
    var silent = layer.mute || (soloing && !layer.solo);
    out.amp = silent ? 0 : WT.ampOf(layer, recipe, drv, bundle);
    if(layer.clip || layer.clips){
      //Clip: fc/q only matter if it has a filter; wobRate carries the PLAYBACK RATE.
      out.fc = WT.fcOf(layer, drv, bundle);
      out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
      var fl = layer.flutter;
      if(fl && num(fl.depth, 0) > 0){ out.rate = clamp(num(fl.rate, 4), WT.RATE_MIN, WT.RATE_MAX); out.depth = clamp(num(fl.depth, 0), 0, 1); }
      else { out.rate = 1; out.depth = 0; }
      out.cents = 0;
      //`speedRef` (2026-11-24): the layer's own reference for its speed law, over the bundle's. A
      //recorded bed's depth law is measured against ITS class's typical depth, so a trickle is not
      //always "shallower than 30 cm" and sped up, nor a river always slowed.
      out.wobRate = clamp(law(layer.speed, drv, refOf(layer.speedRef, bundle.ref)), 0.5, 2);
      return out;
    }
    var ev = layer.events;
    if(ev){
      //Event layer: fc is a PITCH SCALE, rate is events/s, wobRate carries the trigger counter.
      out.fc = clamp(law(layer.pitch, drv, bundle.ref), 0.05, 20);
      out.q = 1; out.depth = 0; out.cents = 0;
      out.rate = Math.max(0, num(ev.rate, 0) * law(ev.rateLaw, drv, bundle.ref));
      out.wobRate = ev.trigger ? num(drv && drv[ev.trigger], 0) : 0;
      return out;
    }
    out.fc = WT.fcOf(layer, drv, bundle);
    out.q = clamp(num(layer.q, 0.7), 0.0001, 60);
    var fl = layer.flutter;
    if(fl && num(fl.depth, 0) > 0){
      var on = fl.rateOn || 'v', re = num(fl.rateExp, 0);
      var m = re ? Math.pow(ratio(drv, on, bundle.ref), re) : 1;
      out.rate = clamp(num(fl.rate, 4) * m, WT.RATE_MIN, WT.RATE_MAX);
      out.depth = clamp(num(fl.depth, 0), 0, 1);
    } else { out.rate = 1; out.depth = 0; }
    var wb = layer.wobble;
    out.cents = wb ? clamp(num(wb.cents, 0), 0, 2400) : 0;
    out.wobRate = wb ? clamp(num(wb.rate, 0.3), WT.RATE_MIN, WT.RATE_MAX) : 0.3;
    return out;
  };

  WT.soloing = function(recipe){
    var L = recipe.layers || [];
    for(var i = 0; i < L.length; i++) if(L[i] && L[i].solo) return true;
    return false;
  };

  WT.totalAmp = function(recipe, drv, bundle){
    bundle = bundle || WT.bundle;
    var L = recipe.layers || [], s = 0;
    for(var i = 0; i < L.length; i++) if(L[i] && !L[i].mute) s += WT.ampOf(L[i], recipe, drv, bundle);
    return s;
  };

  T.WaterRecipe = WT;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WaterRecipe; }

//core/texture/water-recipes — the shipped water recipe bundle.
//
//⚠ ROUND 9 ROLLBACK (Dante, 2026-10-05): rounds 7–8 put synthetic EVENTS (bubbles, plunges) into creek,
//trickle, surf and lap, and by ear they were "boiling grease", "BAM BAM BAM" and white noise. Every recipe
//here is back to its saved version (echo f20f0a0) EXCEPT underwater, which kept its fitted bed and bubble
//events ("somehow we got underwater good"). Next: RECORDED water beds (GrainGraph walks of real recordings
//in the bank), with synthesis only where it earns its place. The event engine stays in the bank.
//
//ROUND 10 — WATERSOUNDS LOOP CLIPS (2026-11-21, Dante: "Nailed it!"). lap, surf, trickle, creek, river,
//rapids, fall and underwater each lead with a `bed` layer of RECORDED, SIMULATION-TIMED loops (WaterSounds:
//CC0 recordings cut into whole-wave passages, chosen and timed by Blender Mantaflow sims, FluidSound
//coupled-bubble detail). One clip per strength (WS_CLIPS, generated by WaterSounds/export_echo.py); the
//bank plays the variant nearest the voice's drivers (RecipeBank VARIANTS) straight through (worklet LOOP
//CLIPS, never a grain walk: that shreds the waves). Each bed's level comes from breakwater/clips/
//calibrate.js, so it is as loud as the synthesis below it, which is now `fallbackOnly` (while loading,
//on failure, and on the node-graph path). Rebuild: export_echo.py → make-clips.js watersounds.json →
//calibrate.js (paste the levels).
//
//FITTED vs SEEDS (2026-10-05). creek, river, rapids, fall and the underwater drone are FITTED
//to recordings (octave-band shape; see each block, and echo-engine/tools/breakwater/fit). Those
//recordings are FUSED noise (kurtosis ≈ 3), so filtered noise is the right model. trickle, surf and
//lap are still SEEDS: their recordings are EVENTS (kurtosis 10–200: drips, crashes, slaps), which
//want the bubble/plunge event engine, not a spectral fit.
//
//`ref` is the driver set every `level` is quoted at (WaterRecipe.REF): a 1 m³/s stream at
//1 m/s, half broken, 30 cm deep, over 100 m² of water; a 5 m fall; 100 m of beach under 1 m
//breakers on an 8 s swell. `classes` maps a-land's voice classes onto recipe ids.
//
//CALIBRATION (round 3, 2026-10-05). Levels are relative, anchored on what Dante hears: a wade
//splash at 3 m sits near −18 dBFS. Real-world loudness sets the order between them —
//    surf at the waterline (1 m breakers)   ~75–80 dB(A)     loudest thing on a beach
//    a waterfall plunge from 30 m           ~75–85
//    a babbling brook from its bank         ~55–60           20 dB UNDER the surf
//    light wind in grass                    ~35–45
//and WaterLayer's reference distance is 4 m for moving water (12 for falls, 8 for surf).
//⚠ Round 2 had moving water at ~ −5 dBFS beside a knee-deep stream on island-sholes (p90 −0.3,
//−12 from 120 m away) and nothing at all for the sea: "a dam releasing its full load", louder
//than the ocean. Every moving-water and fall recipe got gain −12, measured with the scratch ear
//on island-sholes' water-env.bin: beside the stream p50 −24 / p90 −16, the 25 m cascade −14
//from 30 m and −29 from 280 m.
//⚠ Round 4 (Dante, same day): "the rivers are too dim and no rush of water at all". Moving water
//is back up to −6 (beside the stream ≈ −18), the creek has a broadband RUSH (it was all
//babble, gurgle and a body: bands, no hiss of moving water), and the river's wash arrives at
//walking-pace current, not 0.4 m/s (sholes' median river speed is 0.38). Surf is ~+10 dB and
//now CRASHES on the surge (S) instead of fluttering at random. Falls were
//silent because the adapter ran out of voice ids and skipped them; with terrain line of sight
//on, a gorge shades its plunge, so they come up to −8 (sholes' cascade ≈ −8 from 20 m, −19 from
//40 m, −29 from 80 m).
//
//ONE RULE UNDER ALL OF THEM (Dante, 2026-10-05): DEPTH IS THE LOW END, SPEED IS THE TOP.
//Every moving-water recipe splits the same kinetic-flux law (amp ∝ A^½·d^½·v^1.5) across its
//bands so that low layers lean on `d` (and only arrive with depth: onset on d), high layers
//lean on `v` (and only arrive with speed: onset on v), and pitch drops as depth grows. So a
//fast film is all top, a creek gains a body as it deepens, and a deep slow river can be the
//low hush alone. The low rumble of deep fast water is the one that says DANGER.
//
//THE PALETTE, shallow to deep. ⚠ Round 6 (Dante, listening in breakwater) stripped every layer
//that was noise CHOPPED by a fast flutter — it reads as static/clicking, not water — and every
//HISS outside the sea (a hiss is salt-water foam). Until there are sources to fit them to:
//  trickle     a film over the ground (< 5 cm): a soft liquid flow and a slowly moving mid band.
//  creek       a stream (5–50 cm): the rush, a gurgle, and a body that comes in with depth.
//  river       deep and smooth (≥ 50 cm, unbroken): the low BODY first; the wash once it moves;
//              the lap once it moves well. Quiet for its size, as real glides are.
//  rapids      broken water at depth (≥ 25 cm): the rush (onset on energy) and the deep churn
//              that arrives with depth — the sound of water that can take you.
//  fall        a plunge: power ∝ Q·H. Thunder at the bottom, a STEADY roar (a fall does not gust)
//              that drops in pitch as the fall grows, and a broad body over it.
//  surf        the sea's edge, one voice per stretch of beach (a-land's shore scan; W from
//              a-water's sea state × how squarely that beach faces the waves). Boom and crash
//              ride the SURGE S — a-water's own breaker phase at that beach, so the crash
//              lands with the drawn wave — and only arrive with height (onset on W); wash
//              and fizz drain behind; on a calm sea only the lap is left.
//  lap         a lake's edge: wind chop (fetch-limited, from the wind and the lake's size)
//              slapping the bank, on a synthetic surge at the chop's period.
//  underwater  the bed under the surface (the camera's own, head-locked): a pressure drone
//              (bubbles removed in round 6). Driven by the medium amount alone.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

//DEPTH (2026-11-24). The recordings are tagged by SPEED only; depth already picks the class (a-land's
//water-voices: trickle < 5 cm, creek < 50 cm, river deeper, rapids where deep water breaks). Within a
//class, depth bends the recording: deeper plays it slower and lower, (d / class depth)^−0.1, the way a
//bigger body of the same flow sounds (a 3 m river ≈ 0.89×, a 6 cm creek ≈ 1.13×). Each bed carries its
//class's typical depth as `speedRef`. And every bed BLENDS its two nearest recordings (RecipeBank).

//<WATERSOUNDS-CLIPS> generated by WaterSounds/export_echo.py — do not edit by hand.
//Per recipe: the recorded variants a voice picks from by its drivers (RecipeBank VARIANTS).
Echo.core.texture.WS_CLIPS = {"lap":[{"name":"ws_lake_01","at":{"W":0.0144}},
  {"name":"ws_lake_02","at":{"W":0.0217}},
  {"name":"ws_lake_03","at":{"W":0.0289}},
  {"name":"ws_lake_04","at":{"W":0.0361}},
  {"name":"ws_lake_05","at":{"W":0.0433}},
  {"name":"ws_lake_06","at":{"W":0.0506}},
  {"name":"ws_lake_07","at":{"W":0.0578}},
  {"name":"ws_lake_08","at":{"W":0.065}},
  {"name":"ws_lake_09","at":{"W":0.0722}},
  {"name":"ws_lake_10","at":{"W":0.0795}},
  {"name":"ws_lake_11","at":{"W":0.0867}},
  {"name":"ws_lake_12","at":{"W":0.0939}},
  {"name":"ws_lake_13","at":{"W":0.1011}},
  {"name":"ws_lake_14","at":{"W":0.1084}},
  {"name":"ws_lake_15","at":{"W":0.1156}}],"surf":[{"name":"ws_ocean_01","at":{"W":0.193}},
  {"name":"ws_ocean_02","at":{"W":0.38}},
  {"name":"ws_ocean_03","at":{"W":0.631}},
  {"name":"ws_ocean_04","at":{"W":0.945}},
  {"name":"ws_ocean_05","at":{"W":1.321}},
  {"name":"ws_ocean_06","at":{"W":1.761}},
  {"name":"ws_ocean_07","at":{"W":2.265}},
  {"name":"ws_ocean_08","at":{"W":2.831}},
  {"name":"ws_ocean_09","at":{"W":3.46}},
  {"name":"ws_ocean_10","at":{"W":4.153}},
  {"name":"ws_ocean_11","at":{"W":4.909}},
  {"name":"ws_ocean_12","at":{"W":5.727}},
  {"name":"ws_ocean_13","at":{"W":6.609}},
  {"name":"ws_ocean_14","at":{"W":7.555}},
  {"name":"ws_ocean_15","at":{"W":8.563}}],"trickle":[{"name":"ws_river_01","at":{"v":0.3}},
  {"name":"ws_river_02","at":{"v":0.354}},
  {"name":"ws_river_03","at":{"v":0.417}}],"creek":[{"name":"ws_river_04","at":{"v":0.491}},
  {"name":"ws_river_05","at":{"v":0.579}},
  {"name":"ws_river_06","at":{"v":0.683}},
  {"name":"ws_river_07","at":{"v":0.805}}],"river":[{"name":"ws_river_08","at":{"v":0.949}},
  {"name":"ws_river_09","at":{"v":1.118}},
  {"name":"ws_river_10","at":{"v":1.318}}],"rapids":[{"name":"ws_river_11","at":{"v":1.554}},
  {"name":"ws_river_12","at":{"v":1.832}},
  {"name":"ws_river_13","at":{"v":2.159}}],"fall":[{"name":"ws_river_14","at":{"Q":3.0}},
  {"name":"ws_river_15","at":{"Q":30.0}}],"underwater":[{"name":"ws_under_lake_01","at":{"K":1,"L":0.0144}},
  {"name":"ws_under_lake_04","at":{"K":1,"L":0.0361}},
  {"name":"ws_under_lake_08","at":{"K":1,"L":0.065}},
  {"name":"ws_under_lake_12","at":{"K":1,"L":0.0939}},
  {"name":"ws_under_lake_15","at":{"K":1,"L":0.1156}},
  {"name":"ws_under_ocean_01","at":{"K":2,"L":0.1927}},
  {"name":"ws_under_ocean_04","at":{"K":2,"L":0.9447}},
  {"name":"ws_under_ocean_08","at":{"K":2,"L":2.831}},
  {"name":"ws_under_ocean_12","at":{"K":2,"L":5.7274}},
  {"name":"ws_under_ocean_15","at":{"K":2,"L":8.5627}},
  {"name":"ws_under_river_01","at":{"K":3,"L":0.3}},
  {"name":"ws_under_river_04","at":{"K":3,"L":0.491}},
  {"name":"ws_under_river_08","at":{"K":3,"L":0.949}},
  {"name":"ws_under_river_12","at":{"K":3,"L":1.832}},
  {"name":"ws_under_river_15","at":{"K":3,"L":3.0}}]};
//</WATERSOUNDS-CLIPS>

Echo.core.texture.WATER_RECIPES = {
  version: 3,
  ref: { Q: 1, v: 1, e: 0.5, H: 5, A: 100, d: 0.3, W: 1, T: 8 },
  classes: {
    surf: 'surf', shore: 'surf', beach: 'surf', lap: 'lap', lake: 'lap',
    trickle: 'trickle', sheet: 'trickle', creek: 'creek', stream: 'creek', river: 'river',
    rapids: 'rapids', whitewater: 'rapids', fall: 'fall', waterfall: 'fall',
    underwater: 'underwater', sea: 'sea', ocean: 'sea', default: 'creek'
  },
  recipes: {

    //⚠ ROUND 6 (Dante, in breakwater: "trickle is broken completely"). It had NO body — three
    //layers at 1.8–4.5 kHz, the loudest a chopped band — so it played as a thin static hiss.
    //Now a soft liquid flow with a slowly MOVING (not chopped) mid band for the sense of water
    //finding its way over stones. Removed: tinkle (chopped 3 kHz band), seep (white 4.5 kHz hiss).
    trickle: { id: 'trickle', name: 'Trickle', gain: -6, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.trickle, select: { v: 1 }, play: 'loop', speed: { d: -0.1 }, speedRef: { d: 0.03 }, filter: 'none', level: -31.6, amp: { A: 0.5, d: 0.5, v: 1 } },
      { fallbackOnly: true, id: 'flow',   noise: 'pink',  filter: 'bandpass', fc: 1200, q: 0.8, level: -24,
        amp: { A: 0.5, d: 0.5, v: 1 }, pitch: { d: -0.15, v: 0.15 },
        flutter: { rate: 0.8, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'run',    noise: 'pink',  filter: 'bandpass', fc: 2200, q: 2.5, level: -30,
        amp: { A: 0.5, d: 0.5, v: 0.8 }, pitch: { d: -0.1, v: 0.1 },
        wobble: { cents: 400, rate: 1.5 } }
    ]},

    //FITTED 2026-10-05 to Wissahickon Creek (freesound 17473, sfindigo) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 3.9 → 1.2 dB. Rendered through the
    //recipe bank at drivers {"v":1,"d":0.3,"A":100,"e":0.5}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    creek: { id: 'creek', name: 'Stream', gain: -6, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.creek, select: { v: 1 }, play: 'loop', speed: { d: -0.1 }, speedRef: { d: 0.2 }, filter: 'none', level: -21.9, amp: { A: 0.5, d: 0.5, v: 1.2 } },
      { fallbackOnly: true, id: 'body', noise: 'brown', filter: 'lowpass', fc: 200, q: 0.7, level: -35,
        amp: { A: 0.5, d: 1.5, v: 0.5 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.25, width: 0.3 } },
      { fallbackOnly: true, id: 'gurgle', noise: 'pink', filter: 'bandpass', fc: 300, q: 1, level: -42.4,
        amp: { A: 0.5, d: 1, v: 0.8 }, pitch: { d: -0.2 }, flutter: { rate: 2.5, depth: 0.5, sharp: 0.3 } },
      { fallbackOnly: true, id: 'low', noise: 'pink', filter: 'bandpass', fc: 700, q: 0.8, level: -25.4,
        amp: { A: 0.5, d: 0.7, v: 1.1 }, pitch: { d: -0.1 }, flutter: { rate: 0.8, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'rush', noise: 'pink', filter: 'bandpass', fc: 1500, q: 0.7, level: -15.4,
        amp: { A: 0.5, d: 0.5, v: 1.5 }, pitch: { v: 0.15, d: -0.1 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } },
      { fallbackOnly: true, id: 'air', noise: 'pink', filter: 'bandpass', fc: 3500, q: 0.8, level: -22.7,
        amp: { A: 0.5, d: 0.3, v: 1.7 }, pitch: { v: 0.1 }, flutter: { rate: 0.5, depth: 0.2, sharp: 0 } },
      { fallbackOnly: true, id: 'top', noise: 'pink', filter: 'highpass', fc: 7000, q: 0.5, level: -44.7,
        amp: { A: 0.5, d: 0.2, v: 2 } }
    ]},

    //FITTED 2026-10-05 to Bow River in winter (freesound 261225, lwdickens) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 8.6 → 1.2 dB. Rendered through the
    //recipe bank at drivers {"v":0.8,"d":1.2,"A":400,"e":0.2}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    river: { id: 'river', name: 'River glide', gain: -6, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.river, select: { v: 1 }, play: 'loop', speed: { d: -0.1 }, speedRef: { d: 0.9 }, filter: 'none', level: -20.7, amp: { A: 0.5, d: 0.8, v: 0.8 } },
      { fallbackOnly: true, id: 'body', noise: 'brown', filter: 'lowpass', fc: 160, q: 0.7, level: -55.4,
        amp: { A: 0.5, d: 1, v: 0.5 }, pitch: { d: -0.2 } },
      { fallbackOnly: true, id: 'low', noise: 'pink', filter: 'bandpass', fc: 220, q: 1.4, level: -27.4,
        amp: { A: 0.5, d: 0.8, v: 0.8 }, pitch: { d: -0.15 }, flutter: { rate: 0.7, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'wash', noise: 'white', filter: 'bandpass', fc: 500, q: 1, level: -0.7,
        amp: { A: 0.5, d: 0.5, v: 1.2 }, pitch: { d: -0.1 }, onset: { on: 'v', at: 0.15, width: 0.2 }, flutter: { rate: 1.5, depth: 0.3, sharp: 0.2 } },
      { fallbackOnly: true, id: 'mid', noise: 'white', filter: 'bandpass', fc: 1100, q: 0.9, level: -21.4,
        amp: { A: 0.5, d: 0.3, v: 1.4 }, onset: { on: 'v', at: 0.3, width: 0.3 }, flutter: { rate: 1, depth: 0.25, sharp: 0 } },
      { fallbackOnly: true, id: 'air', noise: 'white', filter: 'bandpass', fc: 3000, q: 0.8, level: -29.3,
        amp: { A: 0.5, v: 1.7 }, onset: { on: 'v', at: 0.4, width: 0.4 } }
    ]},

    //FITTED 2026-10-05 to rushing rapids (freesound 607824, postproddog) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 10.2 → 3.6 (the recording has almost no 63 Hz,
    //likely high-passed, so the residual sits there) dB. Rendered through the
    //recipe bank at drivers {"v":2.2,"d":0.6,"A":300,"e":1}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    rapids: { id: 'rapids', name: 'Rapids', gain: -6, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.rapids, select: { v: 1 }, play: 'loop', speed: { d: -0.1 }, speedRef: { d: 0.5 }, filter: 'none', level: -19.7, amp: { A: 0.5, d: 0.7, v: 1.2 } },
      { fallbackOnly: true, id: 'churn', noise: 'brown', filter: 'lowpass', fc: 110, q: 0.7, level: -53.2,
        amp: { A: 0.5, d: 1.25, v: 0.75 }, pitch: { d: -0.2 }, onset: { on: 'd', at: 0.4, width: 0.4 }, flutter: { rate: 1.5, depth: 0.4, sharp: 0.2 } },
      { fallbackOnly: true, id: 'low', noise: 'pink', filter: 'bandpass', fc: 220, q: 1.4, level: -20.6,
        amp: { A: 0.5, d: 0.9, v: 1 }, pitch: { d: -0.15 }, flutter: { rate: 1, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'rush', noise: 'white', filter: 'bandpass', fc: 450, q: 1, level: -10.6,
        amp: { A: 0.5, d: 0.5, v: 1.5, e: 1 }, pitch: { d: -0.15 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.8, depth: 0.25, sharp: 0 } },
      { fallbackOnly: true, id: 'mid', noise: 'white', filter: 'bandpass', fc: 1000, q: 0.9, level: -33.3,
        amp: { A: 0.5, d: 0.3, v: 1.6, e: 1 }, onset: { on: 'e', at: 0.3, width: 0.3 }, flutter: { rate: 0.6, depth: 0.2, sharp: 0 } },
      { fallbackOnly: true, id: 'air', noise: 'white', filter: 'bandpass', fc: 2500, q: 0.8, level: -50.3,
        amp: { A: 0.5, v: 1.8, e: 1.2 }, onset: { on: 'e', at: 0.4, width: 0.3 } }
    ]},

    //FITTED 2026-10-05 to Spokane Falls (freesound 636069, coalcon) by echo-engine/tools/breakwater/fit (fit-water.js on
    //targets.json): octave-band shape 63 Hz–8 kHz, rms error 5.5 → 0.3 dB. Rendered through the
    //recipe bank at drivers {"Q":30,"H":15}, then re-scaled to the loudness of the recipe it
    //replaced, so the world calibration holds. Every layer kept within 18 dB of the recording in its own
    //band, so each driver law stays alive. (Round 6 removed the chopped and hissing layers; this is the
    //shape under them, measured.)
    fall: { id: 'fall', name: 'Waterfall', gain: -8, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.fall, select: { Q: 1 }, play: 'loop', filter: 'none', level: -14.9, amp: { Q: 0.5, H: 0.5 } },
      { fallbackOnly: true, id: 'thunder', noise: 'brown', filter: 'lowpass', fc: 90, q: 0.7, level: -17.5,
        amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 } },
      { fallbackOnly: true, id: 'low', noise: 'pink', filter: 'bandpass', fc: 130, q: 0.7, level: -22.4,
        amp: { Q: 0.5, H: 0.5 }, pitch: { H: -0.15 }, flutter: { rate: 0.5, depth: 0.25, sharp: 0 } },
      { fallbackOnly: true, id: 'roar', noise: 'pink', filter: 'bandpass', fc: 300, q: 0.6, level: -14.5,
        amp: { Q: 0.5, H: 0.5 }, pitch: { Q: -0.1, H: -0.2 } },
      { fallbackOnly: true, id: 'body', noise: 'pink', filter: 'bandpass', fc: 800, q: 0.6, level: -15.5,
        amp: { Q: 0.45, H: 0.5 }, pitch: { H: -0.1 } },
      { fallbackOnly: true, id: 'upper', noise: 'pink', filter: 'bandpass', fc: 2200, q: 0.7, level: -19.8,
        amp: { Q: 0.4, H: 0.6 } },
      { fallbackOnly: true, id: 'air', noise: 'pink', filter: 'highpass', fc: 6000, q: 0.5, level: -25.8,
        amp: { Q: 0.4, H: 0.7 } }
    ]},

    //Level law COMPRESSED from the physics (W^1.25 overall) to ~W^0.9, as wind compresses U.
    //⚠ ROUND 5 (Dante): round 4 handed the WHOLE surf to the surge — boom, crash, wash and fizz
    //all keyed on S — and the ocean became "crash da crash" on each arrival, with no roll; its
    //fizz (white, 3.5 kHz) and clicky lap pulsing on every side voice read as RAIN ON A ROOF.
    //So it is two parts again:
    //  THE ROLL   round 3's sound, which Dante liked: boom, roar and wash swelling on their own
    //             slow random flutter at about the swell period. Never silent between waves.
    //  ARRIVAL    one `crash` layer on the surge S (a-water's breaker phase, averaged along the
    //             beach), sitting UNDER the roll as an accent, not on top of it.
    //Fizz and lap are softer and smooth (no sharp flutter: sharp knocks are the patter).
    //Scratch ear, real sholes east beach, Hs 0.5: 5 m in ≈ −14 dBFS, 100 m ≈ −25.
    surf: { id: 'surf', name: 'Surf on a beach', gain: 4, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.surf, select: { W: 1 }, play: 'loop', filter: 'none', level: -12.8, amp: { A: 0.5, W: 0.9 } },
      { fallbackOnly: true, id: 'boom',  noise: 'brown', filter: 'lowpass',  fc: 110, q: 0.7, level: -15,
        amp: { A: 0.5, W: 1.1 }, pitch: { W: -0.2 },
        onset: { on: 'W', at: 0.4, width: 0.5 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.8, sharp: 0.5 } },
      { fallbackOnly: true, id: 'roar',  noise: 'pink',  filter: 'bandpass', fc: 500, q: 0.6, level: -14,
        amp: { A: 0.5, W: 0.9 }, pitch: { W: -0.15 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.7, sharp: 0.3 } },
      { fallbackOnly: true, id: 'wash',  noise: 'pink',  filter: 'bandpass', fc: 1100, q: 0.5, level: -15,
        amp: { A: 0.5, W: 0.7 },
        flutter: { rate: 0.1, rateOn: 'T', rateExp: -1, depth: 0.5, sharp: 0.1 } },
      { fallbackOnly: true, id: 'crash', noise: 'pink',  filter: 'bandpass', fc: 700, q: 0.5, level: -16,
        amp: { A: 0.5, W: 0.9, S: 1 }, pitch: { W: -0.1 },
        onset: { on: 'W', at: 0.25, width: 0.3 } },
      { fallbackOnly: true, id: 'fizz',  noise: 'pink',  filter: 'highpass', fc: 3000, q: 0.5, level: -26,
        amp: { A: 0.5, W: 0.6 },
        flutter: { rate: 0.08, rateOn: 'T', rateExp: -1, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'lap',   noise: 'pink',  filter: 'bandpass', fc: 800, q: 1, level: -27,
        amp: { A: 0.5, W: 0.4 },
        flutter: { rate: 0.35, depth: 0.4, sharp: 0 } }
    ]},

    //A LAKE'S EDGE: wind chop slapping the bank. W is centimetres here (fetch-limited: a
    //4 m/s breeze over a 40 m pond makes ~1.3 cm), so levels quoted at the bundle's W = 1 m
    //read high; at 2 cm chop they are ~17 dB lower. Each wavelet is a slap (S), a small hollow
    //plop under it, and a trickle back. Quiet and close: ref distance 3 m in WaterLayer.
    lap: { id: 'lap', name: 'Lapping on a lake shore', gain: 0, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      //LOUDNESS AND PICK, 2026-11-24 ("I can't hear them"): the bed's W law was measured from the bundle's
      //1 m breaker, so a lake's centimetre chop sat ~40 dB under a beach and ~7 dB under a creek: inaudible.
      //ampRef W 0.1 measures it from a lake's own scale instead (+10 dB, about level with a creek). And the
      //recordings are tagged by the WIND they were made at (W = 0.0144 × 1…8 m/s), not by wave height, so
      //they are picked by WaterLayer's `Ws` (the wind on that bank in the same units); by the computed
      //wave height (a few mm to 3 cm) every lake sat on the two calmest recordings.
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.lap.map(function(c){ return { name: c.name, at: { Ws: c.at.W } }; }),
        select: { Ws: 1 }, play: 'loop', filter: 'none', level: -20.2, amp: { A: 0.5, W: 0.5 }, ampRef: { W: 0.1 } },
      //Round 5: rounder and quieter. A white 1.1 kHz slap on a fast clock was a patter.
      { fallbackOnly: true, id: 'slap',    noise: 'pink',  filter: 'bandpass', fc: 750, q: 1.2, level: -8,
        amp: { A: 0.5, W: 0.5, S: 1 }, pitch: { W: -0.1 },
        wobble: { cents: 200, rate: 1.5 } },
      { fallbackOnly: true, id: 'plop',    noise: 'pink',  filter: 'bandpass', fc: 320, q: 1.8, level: -11,
        amp: { A: 0.5, W: 0.5, S: 1 }, pitch: { W: -0.1 },
        wobble: { cents: 300, rate: 1 } },
      { fallbackOnly: true, id: 'trickle', noise: 'pink',  filter: 'highpass', fc: 2500, q: 0.5, level: -24,
        amp: { A: 0.5, W: 0.4, S: 0.4 } }
    ]},

    //FITTED to underwater (freesound 179927, yosarrian) by echo-engine/tools/breakwater/fit:
    //octave-band shape from 63 Hz to 8 kHz, rms error 3.6 → 3.6 dB, and TEXTURE (band kurtosis: events vs fused),
    //rendered through the recipe bank at drivers {} and re-scaled to the
    //loudness of the recipe it replaced, so the world calibration holds. Every layer was kept within 18 dB
    //of the recording in its own band, so each driver law stays alive. Re-fit after new recordings:
    //bands.py → fit-water.js → write-recipes.js.
    //THE OPEN SEA (2026-11-24, back): out over the water with no beach in range. WaterLayer plays it on
    //a ring of world-locked voices around the ear (see its THE OPEN SEA), at the plane-source law for
    //your height over the sea. It leads with the SAME 15 WaterSounds ocean recordings surf does, picked
    //and blended by W, which WaterLayer sets to half a-water's Hs (no shoaling out there: the sea is
    //gentler than the beach the same waves break on). ⚠ Those recordings are waves on a shore; whether
    //they read as open water is for the ear. The 2026-11-11 seeds are the fallback only (while the
    //recordings load, or on the node-graph path), as they are everywhere else now. Drivers: W, T as
    //surf; e whitecap coverage ½·(U/10)^3.41 (Monahan & O'Muircheartaigh 1980); d nearness of the ear
    //to the surface (1 swimming, 0 above ~3 m).
    sea: { id: 'sea', name: 'Open sea', gain: -6, layers: [
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.surf, select: { W: 1 }, play: 'loop', filter: 'none', level: -12.8, amp: { W: 0.8 } },
      { fallbackOnly: true, id: 'heave', noise: 'brown', filter: 'lowpass', fc: 140, q: 0.7, level: -24,
        amp: { W: 0.8 }, pitch: { W: -0.15 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.6, sharp: 0.1 } },
      { fallbackOnly: true, id: 'wash', noise: 'pink', filter: 'bandpass', fc: 420, q: 0.6, level: -22,
        amp: { W: 0.7 },
        flutter: { rate: 0.125, rateOn: 'T', rateExp: -1, depth: 0.5, sharp: 0 } },
      { fallbackOnly: true, id: 'whitecaps', noise: 'pink', filter: 'bandpass', fc: 1400, q: 0.5, level: -22,
        amp: { e: 0.5, W: 0.3 }, onset: { on: 'e', at: 0.06, width: 0.08 },
        flutter: { rate: 0.25, depth: 0.5, sharp: 0.1 } },
      { fallbackOnly: true, id: 'hiss', noise: 'pink', filter: 'highpass', fc: 3500, q: 0.5, level: -32,
        amp: { e: 0.5 }, onset: { on: 'e', at: 0.06, width: 0.08 },
        flutter: { rate: 0.2, depth: 0.3, sharp: 0 } }
    ]},

    underwater: { id: 'underwater', name: 'Under the surface', gain: 0, layers: [
      //WaterSounds loop clips (2026-11-21): the recorded, sim-timed bed. Variant by driver; level from
      //breakwater/clips/calibrate.js (as loud as the synthesis it replaces). The synthetic layers below
      //play only while it loads (fallbackOnly).
      { id: 'bed', clips: Echo.core.texture.WS_CLIPS.underwater, select: { K: 10, L: 1 }, play: 'loop', filter: 'none', level: -8.5 },
      { fallbackOnly: true, id: 'drone', noise: 'white', filter: 'lowpass', fc: 270, q: 4, level: -18.4 },
      { fallbackOnly: true, id: 'sub', noise: 'brown', filter: 'lowpass', fc: 60, q: 0.7, level: -17.5 },
      { fallbackOnly: true, id: 'press', noise: 'pink', filter: 'lowpass', fc: 180, q: 1, level: -7.4,
        flutter: { rate: 0.3, depth: 0.3, sharp: 0 } },
      { fallbackOnly: true, id: 'bubbles', level: -57.4,
        events: { kind: 'bubbles', rate: 12, rMin: 0.0015, rMax: 0.008, sizeExp: 1.5, chirp: 0.25, maxLive: 32 } },
      { fallbackOnly: true, id: 'trace', noise: 'pink', filter: 'bandpass', fc: 1800, q: 0.8, level: -49.7 }
    ]}
  }
};

if(Echo.core.texture.WaterRecipe) Echo.core.texture.WaterRecipe.install(Echo.core.texture.WATER_RECIPES);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WATER_RECIPES; }

//core/texture/WaterSplash — splashes, wading and the waterline, baked into one-shot buffers.
//
//WHY BUFFERS. Like WindCreak: a splash is a transient, synthesised ONCE per size class into an
//AudioBuffer and then played as an ordinary one-shot, so it needs no new DSP anywhere and runs
//identically in a node test. WaterLayer keeps a few variants per class so a run of footsteps
//does not repeat.
//
//THE PHYSICS. Almost everything a splash sounds like is BUBBLES, each one a damped, slightly
//rising sinusoid (van den Doel, "Physically based models for liquid sounds", 2005):
//
//    f0 = 3 / r  Hz (r in metres; Minnaert's 3.26, rounded)    a 3 mm bubble ≈ 1 kHz
//    d  = 0.13·f0 + 0.0072·f0^1.5   /s                         small bubbles die fast
//    f(t) = f0 · (1 + ξ·d·t)                                   the pitch rises as it rises
//
//A splash is an IMPACT (a short burst of noise: the slap itself, brighter the faster it hits)
//followed by a POPULATION of bubbles (many small, few large, p(r) ∝ r^-1.8), and for anything
//that goes in fast enough to open a cavity, ONE big late bubble when the cavity pinches off: the
//"plop". Bigger bodies entrain bigger bubbles (lower) and more of them; faster ones more.
//
//KINDS (the `kind` of a-water's WaterInteraction impact, plus the camera's waterline):
//  entry    a hand slap, a jump, a dropped rock: impact + bubbles + plop
//  float    a floating thing slapping or being slapped: as entry, softer impact
//  wade     moving sideways through the waterline: a swish of displaced water, few bubbles
//  plunge   the CAMERA going under: a low whoomp and a dense bubble cloud
//  surface  the camera coming up: water draining off, a few drips
//
//Pure: render() needs no Web Audio. splashBuffer() wraps it in an AudioBuffer.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  var S = {};
  S.KINDS = ['entry', 'float', 'wade', 'plunge', 'surface'];

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }

  //Minnaert frequency and van den Doel's damping, for one bubble of radius r (m).
  S.bubbleHz = function(r){ return 3 / r; };
  S.bubbleDamping = function(f0){ return 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5); };

  //Add one bubble into d[] starting at sample i0.
  function addBubble(d, sr, i0, r, amp, xi){
    var f0 = S.bubbleHz(r);
    if(f0 > sr * 0.45) return;
    var damp = S.bubbleDamping(f0);
    var n = Math.min(d.length - i0, Math.ceil(sr * 6.9 / damp));    //to −60 dB
    var ph = 0, rise = xi * damp;
    for(var i = 0; i < n; i++){
      var t = i / sr;
      ph += 2 * Math.PI * f0 * (1 + rise * t) / sr;
      d[i0 + i] += amp * Math.sin(ph) * Math.exp(-damp * t);
    }
  }

  //RBJ biquad, applied in place.
  function biquad(d, sr, type, fc, q){
    var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), sw = Math.sin(w);
    var al = sw / (2 * q), b0, b1, b2, a0, a1, a2;
    if(type === 'lowpass'){ b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
    else if(type === 'highpass'){ b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    else { b0 = al; b1 = 0; b2 = -al; }                               //bandpass, 0 dB peak
    a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for(var i = 0; i < d.length; i++){
      var x = d[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; d[i] = y;
    }
  }

  //A burst of filtered noise added into d[] at i0: `len` seconds, attack `att`, exponential
  //decay over the rest.
  function addBurst(d, sr, i0, len, att, amp, type, fc, q, rnd){
    var n = Math.min(d.length - i0, Math.max(8, Math.floor(sr * len)));
    var b = new Float32Array(n), na = Math.max(1, Math.floor(sr * att));
    for(var i = 0; i < n; i++) b[i] = rnd() * 2 - 1;
    biquad(b, sr, type, fc, q);
    for(i = 0; i < n; i++){
      var env = i < na ? i / na : Math.exp(-5 * (i - na) / Math.max(1, n - na));
      d[i0 + i] += amp * b[i] * env;
    }
  }

  //Radii from p(r) ∝ r^-β on [r0, r1] (inverse CDF).
  function radius(r0, r1, beta, u){
    var k = 1 - beta;
    return Math.pow(Math.pow(r0, k) + u * (Math.pow(r1, k) - Math.pow(r0, k)), 1 / k);
  }

  //A population of `n` bubbles starting at t0, onsets spread exponentially (mean `spread` s).
  function addBubbles(d, sr, t0, n, r0, r1, spread, gain, rnd){
    for(var j = 0; j < n; j++){
      var r = radius(r0, r1, 1.8, rnd());
      var t = t0 - Math.log(1 - rnd() * 0.98) * spread;
      var i0 = Math.floor(t * sr);
      if(i0 >= d.length - 16) continue;
      //Bigger bubbles are louder (∝ r^0.8, a first guess at van den Doel's r^α).
      var a = gain * Math.pow(r / 0.003, 0.8) * (0.5 + 0.5 * rnd());
      addBubble(d, sr, i0, r, a, 0.1);
    }
  }

  //spec: { kind, radius (m, the body at the contact), speed (m/s) }. Returns a Float32Array
  //normalised to a 0.9 peak: LEVEL is the caller's (WaterLayer scales by speed and size).
  S.render = function(sr, spec, rng){
    spec = spec || {};
    var rnd = rng || Math.random;
    var kind = S.KINDS.indexOf(spec.kind) >= 0 ? spec.kind : 'entry';
    var R = clamp(num(spec.radius, 0.08), 0.01, 1.5);
    var v = clamp(num(spec.speed, 2), 0.1, 20);
    var dur, d, n;

    if(kind === 'entry' || kind === 'float'){
      dur = clamp(0.35 + 0.6 * R + 0.04 * v, 0.3, 1.4);
      n = Math.floor(sr * dur); d = new Float32Array(n);
      //The slap: brighter and shorter the faster it hits. A float's is a duller wave-thump.
      var fc = kind === 'float' ? 250 + 120 * v : 500 + 450 * v;
      addBurst(d, sr, 0, 0.02 + 0.05 * R, 0.002, 1.0, 'lowpass', fc, 0.7, rnd);
      var nb = Math.round(clamp(4 + 10 * (v / 3) * Math.pow(R / 0.1, 0.7), 3, 48));
      var rMax = clamp(0.18 * R, 0.002, 0.035);
      addBubbles(d, sr, 0.006, nb, 0.0008, rMax, 0.05 + 0.25 * R, 0.25, rnd);
      //The plop: a cavity opened by a fast entry pinches off into one big bubble.
      if(kind === 'entry' && v > 1.2){
        var rc = clamp(0.3 * R * (0.8 + 0.4 * rnd()), 0.004, 0.06);
        addBubble(d, sr, Math.floor(sr * (0.04 + 0.25 * R + 0.02 * rnd())), rc, 0.45, 0.15);
      }
    } else if(kind === 'wade'){
      dur = clamp(0.3 + 0.3 * R, 0.25, 0.7);
      n = Math.floor(sr * dur); d = new Float32Array(n);
      addBurst(d, sr, 0, dur * 0.8, 0.03, 0.8, 'bandpass', 700 + 120 * v, 0.8, rnd);
      addBurst(d, sr, 0, dur * 0.5, 0.01, 0.25, 'highpass', 3000, 0.7, rnd);
      addBubbles(d, sr, 0.02, Math.round(2 + 3 * rnd()), 0.0008, 0.004, 0.08, 0.2, rnd);
    } else if(kind === 'plunge'){
      dur = 1.4;
      n = Math.floor(sr * dur); d = new Float32Array(n);
      //The whoomp: the head displacing a lot of water, a falling low sweep.
      var ph = 0;
      for(var i = 0; i < Math.floor(sr * 0.45); i++){
        var t = i / sr, f = 140 - 90 * Math.min(1, t / 0.3);
        ph += 2 * Math.PI * f / sr;
        d[i] += 0.8 * Math.sin(ph) * Math.min(1, t / 0.01) * Math.exp(-t * 7);
      }
      addBurst(d, sr, 0, 0.3, 0.01, 0.5, 'lowpass', 700, 0.7, rnd);
      addBubbles(d, sr, 0.01, 60, 0.0015, 0.02, 0.25, 0.18, rnd);
    } else {
      //surface: water sheeting off the head, then drips.
      dur = 1.2;
      n = Math.floor(sr * dur); d = new Float32Array(n);
      addBurst(d, sr, 0, 0.55, 0.12, 0.7, 'lowpass', 1600, 0.7, rnd);
      addBurst(d, sr, 0, 0.35, 0.05, 0.2, 'highpass', 3500, 0.7, rnd);
      for(var k = 0; k < 7; k++){
        var td = 0.2 + rnd() * 0.9;
        addBubble(d, sr, Math.floor(sr * td), 0.0015 + 0.003 * rnd(), 0.25 + 0.2 * rnd(), 0.12);
      }
    }

    //Fades at both ends so nothing clicks, then normalise.
    var fi = Math.floor(sr * 0.002), fo = Math.floor(sr * 0.05), pk = 0, m;
    for(m = 0; m < n; m++){
      if(m < fi) d[m] *= m / fi;
      if(m > n - fo) d[m] *= (n - m) / fo;
      var a = Math.abs(d[m]); if(a > pk) pk = a;
    }
    if(pk > 0 && pk === pk) for(m = 0; m < n; m++) d[m] = d[m] / pk * 0.9;
    return d;
  };

  //`ctx` is any AudioContext (or OfflineAudioContext), used only to allocate the buffer.
  S.splashBuffer = function(ctx, spec){
    var d = S.render(ctx.sampleRate, spec, spec && spec.rng);
    var buf = ctx.createBuffer(1, d.length, ctx.sampleRate);
    buf.getChannelData(0).set(d);
    return buf;
  };

  W.WaterSplash = S;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WaterSplash; }

//core/texture/WaterContact — a BODY IN WATER, from recordings: the stride of a leg through
//the waterline, a swim stroke, the push of a kick under the surface, coming up, going in,
//the breath let out under water and a foot in mud. WaterSounds' contact set
//(assets/water/contact/contact-clips.json, generated by WaterSounds/export_contact.py).
//
//WaterLayer is the WORLD's water (rivers, surf, lake laps, the bed under the surface). This is
//the water a BODY makes, and the body's owner decides when (a-loveable-avatar's SoundDirector:
//a stride per wade contact, a stroke per arm wheel, a release per held-breath leak). This file
//only answers "which recording, which stem, how loud", and keeps the decoded clips.
//
//THE MANIFEST. sets.<set> is a list of VARIANTS, each a recording condition (a child wading
//knee deep at a walk; an adult freediver's release) with up to four TAKES of STEMS:
//  above   heard with the CAMERA above the surface (the ear is the camera, as in WaterLayer)
//  under   heard with the camera under it (already the sound of the medium: inMedium, so echo's
//          underwater percept does not muffle it a second time)
//  pops    the entrained air bursting at the surface after a stride or an entry: a quiet tail
//          played WITH `above`
//  near    a swim stroke's near field under water (falloff 1/r², scale.swim.near): played
//          with `under` when the camera is within NEAR_M of the hand
//  mix     mud: one stem, no medium
//  above_cc0  an all-CC0 alternative to an `above` that carries a CC BY sample (credits):
//          `cc0: true` picks it
//Breath `aboveDelayS` (per take: takeAboveDelayS) is how long the released air takes to RISE
//to the surface: the under stem plays at the mouth now, the above stem at the surface later.
//
//LEVELS ARE PHYSICAL WITHIN A KIND (the manifest note): never normalise per clip, or a child's
//ankle-deep stroll would be as loud as an adult wading at the waist. One gain per set × stem
//family, from the median rmsDb of that family's clips, brought to REF_DB (dBFS at 1 m, the
//level a near-field event of that kind should sit at under a world). `pops` rides `above`'s
//gain and `near` rides `under`'s: they share a scale (manifest `scale`).
//
//  var lib = new WaterContact.Library(ctx, { base });       //base: the water clip folder
//  var hit = lib.request({ set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45, camera: 'above' });
//  hit  null while loading (the variant's takes are fetched then; ask again next time), or
//       { set, variant, take, layers: [{ stem, name, buffer, gain, delay, inMedium, at }] }
//       at: 'body' (the contact point) | 'surface' (breath: where the bubbles break)
//  lib.prefetch(req)     load a variant's takes ahead (entering the water, the next stride)
//  WaterContact.select(manifest, req)   the pure pick (node-tested)

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(){

  var WC = {};

  //dBFS at 1 m each kind is brought to (tunable by ear; WaterLayer's beds sit around −20…−30).
  WC.REF_DB = { stride: -26, swim: -24, breath: -34, entry: -18, mud: -28 };
  //Which stems a camera hears, in order, with the stems that ride along.
  WC.CAMERA_STEMS = { above: ['above', 'pops'], under: ['under', 'near'] };
  //Gain families: a stem takes the family leader's calibration.
  var FAMILY = { above: 'above', above_cc0: 'above', pops: 'above', under: 'under', near: 'under', mix: 'mix' };
  WC.NEAR_M = 2;
  WC.SIZE_K = { child: 0.7, adult: 1.0, large: 1.3 };

  //How a request is matched to a variant, per set: EXACT string keys (a style, a pose, a foot,
  //what kind of swim sound) must agree; NUMERIC keys cost weight·|ln(req / variant)| (sizes,
  //speeds and depths are ratio scales, as in RecipeBank VARIANTS).
  WC.MATCH = {
    stride: { exact: [], num: { sizeK: 2, speedMS: 1, waterM: 1.5 } },
    swim:   { exact: ['what'], num: { sizeK: 2, speedMS: 1 } },
    breath: { exact: ['style'], num: { sizeK: 1 } },
    entry:  { exact: ['pose'], num: { sizeK: 1 } },
    mud:    { exact: ['foot'], num: { massKg: 1 } }
  };
  var MISMATCH = 1e3;
  var EPS = 1e-3;

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }

  //A request may name a size ('child' | 'adult' | 'large') instead of sizeK.
  function sizeKOf(req){
    if(req.sizeK > 0) return +req.sizeK;
    if(req.size && WC.SIZE_K[req.size]) return WC.SIZE_K[req.size];
    return 1;
  }

  WC.distance = function(set, variant, req){
    var M = WC.MATCH[set] || { exact: [], num: {} }, d = 0, i, k;
    for(i = 0; i < M.exact.length; i++){
      k = M.exact[i];
      if(req[k] != null && variant[k] != null && String(req[k]) !== String(variant[k])) d += MISMATCH;
    }
    for(k in M.num){
      if(!M.num.hasOwnProperty(k) || variant[k] == null) continue;
      var want = k === 'sizeK' ? sizeKOf(req) : num(req[k], NaN);
      if(!(want === want)) continue;          //not asked: any is fine
      d += M.num[k] * Math.abs(Math.log((Math.max(0, want) + EPS) / (Math.max(0, +variant[k]) + EPS)));
    }
    return d;
  };

  //The variant index nearest a request, or -1 (unknown set, or every variant mismatched an
  //exact key: a style or pose this manifest has no recording of).
  WC.nearest = function(manifest, req){
    var list = manifest && manifest.sets && manifest.sets[req.set];
    if(!list || !list.length) return -1;
    var best = -1, bd = Infinity;
    for(var i = 0; i < list.length; i++){
      var d = WC.distance(req.set, list[i], req);
      if(d < bd){ bd = d; best = i; }
    }
    return bd >= MISMATCH ? -1 : best;
  };

  //Per set × family gain (linear), from the median rmsDb of the family leader's clips.
  WC.calibrate = function(manifest){
    var out = {}, sets = (manifest && manifest.sets) || {}, clips = (manifest && manifest.clips) || {};
    for(var set in sets){
      if(!sets.hasOwnProperty(set)) continue;
      var by = {};
      sets[set].forEach(function(v){
        (v.takes || [v.stems || {}]).forEach(function(t){
          for(var stem in t){
            if(!t.hasOwnProperty(stem) || FAMILY[stem] !== stem) continue;   //leaders only
            var c = clips[t[stem]];
            if(c && isFinite(c.rmsDb)) (by[stem] || (by[stem] = [])).push(+c.rmsDb);
          }
        });
      });
      out[set] = {};
      for(var fam in by){
        var a = by[fam].sort(function(x, y){ return x - y; }), med = a[a.length >> 1];
        var ref = WC.REF_DB[set] != null ? WC.REF_DB[set] : -26;
        out[set][fam] = Math.pow(10, (ref - med) / 20);
      }
    }
    return out;
  };

  //THE PICK. state (optional, per caller): { last: { variantKey: takeIndex } } so a take never
  //repeats back to back. req.camera 'above' | 'under' (default above); req.dist metres from the
  //camera (for `near`); req.cc0 prefers the all-CC0 alternatives; req.rand a [0,1) source.
  //Returns { set, variant, vi, take, ti, layers: [{ stem, name, gain, delay, inMedium, at }] }
  //(names only; the Library attaches buffers), or null.
  WC.select = function(manifest, req, state, cal){
    req = req || {};
    var vi = WC.nearest(manifest, req);
    if(vi < 0) return null;
    var v = manifest.sets[req.set][vi], takes = v.takes && v.takes.length ? v.takes : [v.stems || {}];
    var rand = req.rand || Math.random;
    var key = req.set + ':' + vi, last = state && state.last ? state.last[key] : -1, ti;
    if(takes.length === 1) ti = 0;
    else if(!(last >= 0 && last < takes.length)) ti = Math.min(takes.length - 1, Math.floor(rand() * takes.length));
    else { ti = Math.floor(rand() * (takes.length - 1)); if(ti >= last) ti++; ti = Math.min(takes.length - 1, ti); }
    if(state){ state.last = state.last || {}; state.last[key] = ti; }
    var take = takes[ti], cam = req.camera === 'under' ? 'under' : 'above';
    var gains = (cal || (manifest._cal || (manifest._cal = WC.calibrate(manifest))))[req.set] || {};
    var layers = [], stems = take.mix ? ['mix'] : WC.CAMERA_STEMS[cam];
    for(var i = 0; i < stems.length; i++){
      var stem = stems[i], name = take[stem];
      if(stem === 'above' && req.cc0 && take.above_cc0) name = take.above_cc0;
      if(!name) continue;
      var g = gains[FAMILY[stem]] != null ? gains[FAMILY[stem]] : 1;
      if(stem === 'near'){
        var r = num(req.dist, Infinity);
        if(!(r < WC.NEAR_M)) continue;
        //1/r² near field over echo's own 1/r, faded out toward NEAR_M
        g *= Math.min(2, 1 / Math.max(0.5, r)) * (1 - r / WC.NEAR_M);
      }
      var delay = 0, at = 'body';
      if(req.set === 'breath' && stem === 'above'){
        var td = v.takeAboveDelayS && v.takeAboveDelayS[ti];
        delay = Math.max(0, num(td, num(v.aboveDelayS, 0)));
        at = 'surface';
      }
      layers.push({ stem: stem, name: name, gain: g, delay: delay, inMedium: FAMILY[stem] === 'under', at: at });
    }
    if(!layers.length) return null;     //e.g. a push under water, heard from above: nothing
    return { set: req.set, variant: v, vi: vi, take: take, ti: ti, layers: layers };
  };

  //--- the library: fetch, decode, keep --------------------------------------------------------
  //Decoded clips are kept up to MAX_SAMPLES (≈ 4 minutes of mono at 48 kHz, ~46 MB of float),
  //least recently used out first. A variant is loaded WHOLE (all takes, every stem) on its first
  //miss, so the next one has its variety.
  WC.MAX_SAMPLES = 48000 * 240;
  //A failed download is asked for again after 5 s, 10 s, 20 s … up to 5 min (n = failures so far).
  function retryDelay(n){ return Math.min(300, 5 * Math.pow(2, n - 1)); }

  function Library(ctx, opts){
    opts = opts || {};
    this.ctx = ctx;
    this.base = opts.base || WC.clipBase();
    this.cc0 = !!opts.cc0;
    this.cameraUnder = opts.cameraUnder || null;     //() → bool, the default req.camera
    this.state = { last: {} };
    this.clips = {};          //name → { st: 'loading'|'ready'|'failed', buffer, used }
    this.samples = 0;
    this.manifest = null;
    this._mp = null;
    this.fetch = opts.fetch || (typeof fetch === 'function' ? fetch.bind(typeof window !== 'undefined' ? window : globalThis) : null);
  }

  Library.prototype.load = function(){
    var self = this;
    if(this._mpRetryAt != null && this._now() >= this._mpRetryAt){ this._mp = null; this._mpRetryAt = null; }
    if(this._mp) return this._mp;
    if(!this.fetch) return (this._mp = Promise.reject(new Error('no fetch')));
    this._mp = this.fetch(this.base + 'contact/contact-clips.json').then(function(r){
      if(!r.ok) throw new Error('contact-clips.json ' + r.status);
      return r.json();
    }).then(function(m){ self.manifest = m; m._cal = WC.calibrate(m); return m; });
    this._mp['catch'](function(e){
      self._mpFails = (self._mpFails || 0) + 1;
      self._mpRetryAt = self._now() + retryDelay(self._mpFails);
      if(self._mpFails === 1) console.warn('[echo] water contact clips unavailable (will retry):', e && e.message || e);
    });
    return this._mp;
  };

  Library.prototype._clip = function(name){
    var self = this, C = this.clips[name];
    var again = C && C.st === 'failed' && C.retryAt != null && this._now() >= C.retryAt;
    if(C && !again) return C;
    var e = this.manifest && this.manifest.clips[name], fails = C ? C.fails : 0;
    C = this.clips[name] = { st: e ? 'loading' : 'failed', buffer: null, used: 0, fails: fails, retryAt: null };
    if(!e) return C;
    this.fetch(this.base + e.url).then(function(r){ if(!r.ok) throw new Error(e.url + ' ' + r.status); return r.arrayBuffer(); })
      .then(function(b){ return new Promise(function(res, rej){ var p = self.ctx.decodeAudioData(b, res, rej); if(p && p.then) p.then(res, rej); }); })
      .then(function(buf){
        if(self.clips[name] !== C) return;          //evicted while it loaded
        C.buffer = buf; C.st = 'ready'; C.used = self._now();
        self.samples += buf.length;
        self._evict();
      })['catch'](function(){ C.st = 'failed'; C.fails++; C.retryAt = self._now() + retryDelay(C.fails); });
    return C;
  };
  Library.prototype._now = function(){ return this.ctx && this.ctx.currentTime || 0; };
  Library.prototype._evict = function(){
    if(this.samples <= WC.MAX_SAMPLES) return;
    var C = this.clips, ready = [], k;
    for(k in C) if(C.hasOwnProperty(k) && C[k].st === 'ready') ready.push(k);
    ready.sort(function(a, b){ return C[a].used - C[b].used; });
    for(var i = 0; i < ready.length && this.samples > WC.MAX_SAMPLES * 0.8; i++){
      this.samples -= C[ready[i]].buffer.length;
      delete C[ready[i]];
    }
  };

  Library.prototype._req = function(req){
    var r = {}, k;
    for(k in req) if(req.hasOwnProperty(k)) r[k] = req[k];
    if(r.camera == null) r.camera = this.cameraUnder && this.cameraUnder() ? 'under' : 'above';
    if(r.cc0 == null) r.cc0 = this.cc0;
    return r;
  };

  //Load every take and stem of the variant a request lands on.
  Library.prototype.prefetch = function(req){
    var self = this;
    if(!this.manifest){ this.load().then(function(){ self.prefetch(req); }, function(){}); return false; }
    var vi = WC.nearest(this.manifest, req || {});
    if(vi < 0) return false;
    var v = this.manifest.sets[req.set][vi], all = true;
    (v.takes || [v.stems || {}]).forEach(function(t){
      for(var s in t) if(t.hasOwnProperty(s)){ if(self._clip(t[s]).st !== 'ready') all = false; }
    });
    return all;
  };

  //The layers to play now, with buffers, or null (not loaded yet: it is being fetched).
  Library.prototype.request = function(req){
    if(!this.manifest){ this.load(); return null; }
    var r = this._req(req || {});
    var pick = WC.select(this.manifest, r, this.state, this.manifest._cal);
    if(!pick) return null;
    var now = this._now(), ok = true, i;
    for(i = 0; i < pick.layers.length; i++){
      var C = this._clip(pick.layers[i].name);
      if(C.st !== 'ready'){ ok = false; continue; }
      C.used = now;
      pick.layers[i].buffer = C.buffer;
    }
    if(!ok){
      this.prefetch(r);
      //play what is ready of the main stem's variety rather than nothing? No: a half-loaded
      //layer set would play `pops` without its stride. All or nothing, this time.
      return null;
    }
    return pick;
  };

  //--- a convenience player over echo's adapter (for callers without their own voices) --------
  //Pushes each layer as a point emitter (at pos, or posSurface for an 'at: surface' layer), and
  //frees them when done. tick(ctx) each frame.
  function Player(adapter, lib){ this.adapter = adapter; this.lib = lib; this.live = []; this.n = 0; }
  Player.prototype.play = function(req, pos, posSurface, gain){
    var hit = this.lib && this.lib.request(req);
    if(!hit || !this.adapter) return null;
    var now = this.lib._now(), out = [], rate = req.rate > 0 ? req.rate : 1;
    for(var i = 0; i < hit.layers.length; i++){
      var L = hit.layers[i], P = L.at === 'surface' && posSurface ? posSurface : pos;
      var entry = { id: 'contact:' + req.set + ':' + (++this.n), kind: 'point', assetId: null, loop: false,
                    volume: L.gain * (gain == null ? 1 : gain), refDistance: 1, maxDistance: 80,
                    playbackRate: rate, inMedium: L.inMedium,
                    position: { x: P.x, y: P.y, z: P.z }, buffer: L.buffer };
      this.live.push({ entry: entry, at: now + L.delay, until: now + L.delay + L.buffer.duration / rate + 0.1, on: false });
      out.push(entry);
    }
    return out;
  };
  Player.prototype.tick = function(){
    var now = this.lib ? this.lib._now() : 0, arr = this.adapter && this.adapter.extraEmitters;
    if(!arr) return;
    for(var i = this.live.length - 1; i >= 0; i--){
      var l = this.live[i];
      if(!l.on && now >= l.at){ l.on = true; arr.push(l.entry); }
      if(now >= l.until){
        var k = arr.indexOf(l.entry); if(k >= 0) arr.splice(k, 1);
        this.live.splice(i, 1);
      }
    }
  };
  Player.prototype.clear = function(){
    var arr = this.adapter && this.adapter.extraEmitters;
    for(var i = 0; i < this.live.length; i++){ var k = arr ? arr.indexOf(this.live[i].entry) : -1; if(k >= 0) arr.splice(k, 1); }
    this.live = [];
  };

  //Where the water clips live: RecipeBank's answer (Echo.config.waterClipBase, else beside the
  //script), so the beds and the contacts always come from one folder.
  WC.clipBase = function(){
    var RB = Echo.core.spatializer && Echo.core.spatializer.RecipeBank;
    if(RB && RB.clipBase) return RB.clipBase();
    if(Echo.config && Echo.config.waterClipBase) return Echo.config.waterClipBase.replace(/\/?$/, '/');
    return '/echo-engine/assets/water/';
  };

  WC.Library = Library;
  WC.Player = Player;
  Echo.core.texture.WaterContact = WC;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.WaterContact; }

//core/texture/footstep-profiles: STEP PROFILES learned from recordings, for core/texture/Footstep. GENERATED by
//for_claub/footstep-demo/bake-profiles.py (local, not in git) from CC0 recordings David shared (2026-11-03); the recordings are not in the repo,
//only these measurements: per step, the energy in 27 third-octave bands every 2.5 ms from 10 ms before the impact,
//background subtracted, the median over every clean step (db: base64 Int8, frame-major, dB re the loudest cell,
//floor -80; spread: how much each band varies step to step, dB).
Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};
Echo.core.texture.FOOTSTEP_PROFILE_BANDS = [40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000];
Echo.core.texture.FOOTSTEP_PROFILE_HOP = 0.0025;
Echo.core.texture.FOOTSTEP_PROFILES = {
  stone_soft: { gait: 'walk', steps: 13, frames: 164, spread: [30.3, 34.8, 28.2, 23.9, 28.3, 8.4, 7.6, 9.4, 7.8, 8.3, 23.1, 10.2, 16.5, 7.9, 19.0, 25.6, 32.5, 29.3, 26.0, 28.3, 28.1, 24.5, 23.6, 26.7, 21.3, 25.4, 25.5],
    db: '3+ji6Ovq7/Hs57DjsLCwsLCwsLCwsLCwsLCw6efo7Ozz9PT18urk5NfX3NawsLCwsLCwsLCw6t/t6fDz9/b59/Ps5+Hh4NawsLCwsLCwsLCw6uPp7+/z+Pf7+fj38u7t6eja1rCwsLCwsLCw5+ro7vH2+Pj9+fn7+Pn5+/fx6OXg39jVx8rL4+fs7PH1+Pj9+f79+/v5/v387+/t5+bk4dvT6N7r8PD1+fj8+AD++vr59fPy7enk4dzg4NzS6ubq7PP2+Pf7+f/69vj18fPw6OTh4Nzc4trT6eru8PH3+Pb5+/309PT27u/06Onf4OHh4NnT6Ofs7/P09/T09/ru8fDt7ujt5+Tn4Nnf3tvS5N/q6/T39/L29fXs6Obs6uTj4uXf3Nfd3NfR5+bu8fT29/H49PHm5Ofj4OLf3+Hc3djb3NbS6ejt6/X19PP28u3n5OTf393h3Nzb3Nfc3NbP6Obo8fPz9PL19e3l2+fh397p5uDe3tvb2trT6OHt7vTz8u708vDo4+bc3uDm6N/f3Nze3NfS4+Pu7PHy8O3y7uzm5eXi2+Tf3NvY3dvd3djR5+fm8PHy7+7u7unq4+Xj39/c4NfY2drc2tbS5uTs6vDv7enj7efp4eLi39jd3NzY3dfW29bO5+Lt7e7u6+Pd5uTp4N3f2bDb2tjT2djb19PH5uHl6+3o6uPh4+LgsN3g397V1NbX2dbZ2NPN4uPp6+zn6eHb3bDh2snX3s/Y1t7Q0dSw1b7K5uPt6+jk6ODc4LCw17CwsNXb0tfV1NKw1s7B5eHl6Ojk497g3rCwsLCwsLDa1dTW07DM1cqw5N/m4+rj4tnisLCwsLCwsLDXzNiwz7DN1srH49zr5eXi4NbcsLCwsLCwsLDSsM+wzrCw1rDA4d/l5ebl4rDWsOHVsLDV17CwsNDTz7Cw1bDC5d/l4N3k4LDfsLCwsLDVsLCwsNWwzrCw1MDF4uPp5t7ksLDYsLCwsLCwsLDU1bDO1bCw08jI4bDk5NjhsLCwsLCwsLCwsLDQ0M7P09Kw0c/K4dvh5OLgsLCwsLCwsNDP1bDUstLQ1Mqw19TO3+Dl5+DgsLCwsLCwsLCw2dza0czR07DQ19PP4+Xh4eOw3bCwsLCwsLCw1d7W1tLU1czX1dTQ4N7e6ODh5LCwsLCwsLDJ1NXQ2NfW2M/V2NbQ287e4trg4bCwsLCwsLCw1NPY1s3W1NTX2NTR3eDi4t3k2bCwsLCwsNiw1tfX2djU1dLU2NfR2uLd4rDksLCwsLCwsNOw1djZ1tXX2dbU2tXR39nc4bDhsLCwsLCwsLDb09aw1NLW18/T2NTQ17Di5rDisLCwsLCwsLDW0syw09XV1s7X2NPPsODf3bDbsLCwsLCwsLCwsLCw0bCwyLCw09HN19/e4bDWsLCwsLCwsLCwsLCw1c+wzbDM087JsNfZ3LCwsLCwsLCwsLCwsLCwsMqwz7CwsLDH2LDd27CwsLCwsLCwsLCwsLCwsLDTzrCwsM/AsNTb4LCwsLCwsLCwsLCwsLDIsLDRz7CwsM2wsNGwsLCwsLCwsLCwsLCwsLCwsMfSzLCwsLCwsLDT2LCwsLCwsLCwsLCwsLCwsLDQzbCwsLCwsLDbsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDbsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMOwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMiwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDOsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw27CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw3bCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1LCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2tKwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw4d6wsLCwsNiwsLCwsLCwsLCwsLCwsLCwsLCw4dresMuwsNmwsLCwsLCwsLCwsLCwsLCwsLCw2Nuw3LCwsNewsLCwsLCwsLCwsLCwsLCwsLCw2t/f0N+wsNKwsLCwsLCwsLCwsLCwsLCwsLCw4OLk3trkzbCwsLCwsLCwsLCwsLCwsLCwsLCw5OHc4uDi4dqwsLCwsLCwsLCwsLCwsLCwsLCw5Nzi3eLc4eCwsLCwsLCwsLCwsLCwsLCwsLCw2+Ho5+De4OOwsLCwsLCwsLCwsLCwsLCwsLCwtd7h5t7h2t61sLCwsLCwsLCwsLCwsLCwsLCw3Nne4d/h3t+wsLCwsLCwsLCwsLCwsLCwsLCw4+Pm6OTk47DcsLCwsLCwsLCwsLCwsLCwsLCw5tjj5eHp5+HesLCwsLCwsLCwsLCwsLCwsLCw4OPj6+fs7eqwsLCwsLCwsLCwsLCwsLCwsLCwt7Tq6+fv7OnntbfZsLCwsLCwsLCwsLCwsLCw5OXi5eTn7NXY3rCwsLCwsLCwsLCwsLCwsLCw6OXl7Onr7+rm37CwsLCwsLCwsLCwsLCwsLCw6uXg4+rx7+u8uLm2sLCwsLCwsLCwsLCwsLCw7LDm5OPu7OrZsOPYsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw' },
  stone_hard: { gait: 'walk', steps: 37, frames: 164, spread: [15.7, 17.9, 20.1, 21.9, 19.6, 22.1, 23.3, 20.9, 20.7, 20.0, 21.6, 17.5, 13.0, 12.0, 10.3, 12.3, 6.8, 6.7, 9.5, 6.2, 6.2, 5.3, 5.1, 5.5, 5.7, 6.5, 6.9],
    db: 'trfGzdDT19TQzsjJzsvLsMawsLCwsLCwsLCwub7Hzdba29rX2NLR1NPQzs3PsLCwsLCwsLCwt8DJ0djb3drb3NrY19fX09XW09HKsLCwsLCwur/K0Njc39ze39/h4uPf3t7g3t/b2drY0bCwvb/Jztnc4Nzf4OPl6Ovs7e/w7+7x8fPy7/HzucDI0tnd4d3g4OPl7O/v8fX6+vv7/QD+/P79uMHKztrd4t3g4OPj6uvo6u709fDx9fb08/X2trzI0dnc4d3h3uHg4+Pi5Ojr7evv8PHy8PLyusDI0Nrd4t3g3N/e3d7d3+Pp6+jp7O7u7e3tu8HKz9rd4drf2t3f3tzf3uPn5+fn6Orp6OrptcDI0trc4Nvd2tve3tzf3uTo6ejo6evs6uvrubzFzdrc39rc2tzd39vc3+Tn6erq6evr6Ozqtb7J0dra39nZ2dvb3t3a3uPo6Oro6evp6Orpur3HztnZ3tjW2djY3Nra3eLm5ufl6Onr5+jot7/Dz9rZ3NjU19fZ2djc3eLk5+Xm6erq6OfmsLnI0NnX29bW1NbY2dnb3OLl5+Tm6Ojo5ubmub3Gz9nW2tfU1dXY2tnb3t/l5+bm5ujp5+botL7Ez9jU2NfV19bY2trc3d/l6Ofn6Orp6Ojnub7DztnV19bW1tbX2trd3eHl6eXn6ejp5ufnsLDEzdfT1tXV1dfX29vc3eDk6OXn6Oro5+fmsLbCy9jT19XU0tXZ2dra29/j5ufm6Ojn5uTlt7q/0NXS1tTT0tTZ2Nfb2+Dk5ubm5+jo5eTks77BzNfR1tXT0tTZ19ja3eHl5ufn5+jo5ufmtbC+ztTR1dXU0tLW19jZ3eDk5eTm5+jn5ebksLC6zNbS1tbT0dLX1djX29/j5OXk5ubm5ePksLa6y9TQ1tfU0NLU1tfa2t7j5+bm5+jm5OXjtby7ztTR1tbUz9HV1tbZ2d/j5eTm5efm5OPjsLC5ydPP19TVzNDW1djY2uDi5eTj5ujm5eTisLKwzNLO1dPVytLX2NjY297k5ePk5ufm5OTksLC2zNPQ0dPU0NLX2NjY2t3k5OTl5ubm5eXjsLm2ydHM0dPT09HX19fY2tzh4+Lj4+Xl5ePjsLCwyNLNzdPS09HW19bW2dzh5OHi5Obl4+LisLC7yNDPzNPS0s/V19TW2tzi4+Li5Obk4uHhsLCwydLOztHR0s7U19PW2Nvi4uLh4+Tk4uHhsLa7x9HQ0NDQ0NDU1dXV19zf4uHj5OLj4uHhsLCzyNLR0dDPzs7T1dPV2Nzh4uHh4+Pi4eDfsLC7w9LQ0tHPzc7S1dLW2N3g4+Hg4+Ti4ODfsLC5wtHS0dLOzMrR1NPW2Nvg4eDh4+Pj39/esLCwx9HQ0tDOysnQ0tLT2Nzf4uDh4uPi4ODesLCwsNDQ0NHPysrS0tHU1dvg4d/g4uLi4N7dsLCwxdDS0dDOxsvS0dLS1dvf39/e4ePi4d/csLCwws/O0tLPyMvT09HT19zf397g4ePg39/esLCwsM7Q0tLPy8vR0tPT1dzf3+Dh4eLi4ODdsLCwws7P0NLNzM7T09TT19rf4N/i4uDh39/dsLCwwsvMz9PMzs3P09LR1dvd4N3g4uLf3t7csLCwu8rPztHNzc3R0c7S1Nvd4ODf4uHg3t3dsLCwu8vKzdDNzc/Mzs7T1dnd397f4OLg3N3csLCwvsnKzM7PzM7Oz83S1Nrd3t3e3+Df3dzdsLCwvcjMzM/Py8zN0M7S09jd393e4ODg3NrasLCwwsfJytDOysjPz87Q1Nnb393e3uHf3NvasLCwsMnGx87Ny8HMz87R1dnc3t3c3+He3dzasLCwxcjIxM/MycfKy87Q1Njd3dzd3d/f3NvasLCwwsmwxc7MyMnFy87O09nd3tzc39/f29vasLCwsLuwxszMycfKys7N1dna3Nzd39/f3NvasLCww8mwyMvLysPKzsvN1tna3Nzc39/e3NvbsLCwsLCwsMbKxLvKzczQ09nb3dzd3t/e29nYsLCww8WwsMjKycTIzMzQ0Nbb3Nvb3d7e3NfasLCwsLCwsMnKx8fMyczP0Nba3Nrc3d7f29nXsLCwsLCwsMzHxcfMy8zP0dXc3Nrc3t7e2NvZsLCwsLCwwcvFx8fJzMvP0dXb3Nvc3t3e2tnZsLCwsLCwsMrHwsnKzcrL0tXb29rd3N7d2tvbsLCwsLCwsMvHxcfKzM3M1Nba29vd3d7e3NnbsLCwsLCwsMbHxsfGx8vO1Njc3Nrc2+De3NrZsLCwsLCwsMXJwcTFx8rO1NXa3djc3t/e3dvesLCwsLCwsMXIx8LJycvOz9bb29rc3dze3d3dsLCwsLCwsMHGwrDIxsvNz9Tb3Nvc3ODf3dzdsLCwsLCwsMnJsL7Dw8nOz9Ta3Nrc3uDe3NzcsLCwsLCwsMjGsMTCx8fP0dbZ29nd3eDd3dzesLCwsLCwsMfCsLC9x8rOz9bY3Nnd3t/f3dzdsLCwsLCwsMPDsL6/wMrLzdTZ29nd3t7d3t7esLCwsLCwsLDGwbDDxsfKzNPZ2trc3N/c29zdsLCwsLCwsLDFsMS8xsfM0NPa29nb3N/e3NzbsLCwsLCwsLCwsLDCxsfNzdHZ2trZ3t3e2tvcsLCwsLCwsLDCsLDExcfMzNLa2tja3Nzd3dzYsLCwsLCwsLCwsLDGysnMztTa3Nba3N7c3NnYsLCwsLCwsLCwsLDGy8jKztLa29ja29zd2tvZsLCwsLCwsLCwsLDGxcnMzdHX2tna297b2dvYsLCwsLCwsLCww7DDsMrLzdHY2tra3N3d2dvZsLCwsLCwsLCwxLCwxMrKzc/Y2tjZ3d3d297dsLCwsLCwsLCwxbCwwsfKytPX2dfb2t3d3NzcsLCwsLCwsLCwsrCwxLDGzNLY2dfZ3d3d297fsLCwsLCwsLCwsLDDxMDJy9HY2tfZ2dzd2t7esLCwsLCwsLOwsLDFxcXMzdLV2NbZ29rd3dzdsLCwsLCwsLCwsLDHwsjGytLW2Nba29zb3N7csLCwsLCwsLCwsLDIvsLGxtDT19ja2tzc2tvdsLCwsLCwsLCwsLDJvcLJxtDU1tbb3Nvc29zcsLCwsLCwsLCwsLDCx7rHys/V19TZ2dzb2djZsLCwsLCwsLCwvbCwxcfHx9HV2dXb2dvb19nZsLCwsLCwsLCwsLDGwcbHxtHU1dPX2dza2dbWsLCwsLCwsLCwsLC+xcHCwtDU1dTV2dva2djZsLCwsLCwsLCwsMCwycXIxM3T1dPW1tra1dXUsLCwsLCwsLCwsLC7wsHIsM3S1NDY1tvb1tXUsLCwsLCwsLCwsLCwsMHGw8vU1dLX2Nja19fWsLCwsLCwsLCwsLCwsLDBx8vT09LW2NjZ19jVsLCwsLCwsLCwsLCwsLXBvcrP09LT1tfY1NXUsLCwsLCwsLCwsLDBsLCwsM3S0tDW1trZ09HSsLCwsLCwsLCwsLDCsLCwsMzRz9LV1tnX1NTOsLCwsLCwsLC+sLDAsL/FsMvS0tLT1dfW09OwsLCwsLCwsLDBsLDBsLDDwcvP0M3Q0dbZ0tHSsLCwsLCwsLCwsLC+sLCwsMjPy9DR0NXX0LCwsLCwsLCwsLCwsLCwsLCwsMvOy87NzdbWz7CwsLCwsLCwsLCwsLCwsMG5sMnNzs7IztTTzbCwsLCwsLCwsLCwsLCwsL+wsMfMzMzNzdTQurCwsLCwsLCwsLCwsLCwsLDBsMfOsMuwsNDTsLCwsLCwsLCwsLCwsLCwsLDBsLTNx8nMv9PQsLCwsLCwsLCwsLCwsLCwsLCwsLDKsMnGzNHJsLCwsLCwsLCwsLCwsLCwsLCwsMfHsMbOzM3OsLCwsLCwsLCwsLCwsLCwuLCwsL3CsLDLztKwsLCwsLCwsLCwsLCwsLCwsLCwsLnMsLCwsNGwsLCwsLCwsLCwsLCwsLCwsLCwsMHKsMSwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDFsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDDsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLqwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwtbCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLKwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwurC9sLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwt7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwtrS+sLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsrrCsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDAsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwu7XCsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwubnFwrCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwub3FwbCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwtrvExLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwtrrGyMfDsLCwsLCwsLCwsLCwsLCwsLCwsLCwvLzHyMvIsLCwsLCwsLCwsLCwsLCwsLCwsLCwvMDHzM/MsMKwsLCwsLCwsLCwsLCwsLCwsLCwu7/Iy8/SycvKsLCwsMKwsLCwsLCwsLCwsLCwtb7JzdLS0M3Ix7DDvcKwsLCwsLCwsLCwsLCwub7HztPX09HGzMnIxcSwsLCwsLCwsLCwsLCwvcHJy9TX19TOzs3KyszJsLCwsLCwsLCwsLCw' },
  bare_stone: { gait: 'run', steps: 8, frames: 164, spread: [11.1, 6.5, 6.1, 7.4, 7.5, 47.0, 12.9, 10.0, 9.9, 7.9, 8.8, 8.7, 7.7, 7.4, 7.5, 7.5, 7.7, 9.0, 8.5, 9.2, 9.9, 10.1, 11.1, 12.7, 12.5, 11.8, 13.7],
    db: '5/H08fmw8O/n6+bp6env7enq7+rv7erl4+Th6/X29vnK9vbt7+/q7u3u7uvq6urs6+fm5OLe5vHz9vzs9vXw8PDv7Ojp7e7s7Ors6ufn5eHf5+/39vn69/Xy8vHx7u7x8Ozw7O/w7Ovn5ePg6vP49vz69/Xy8vLz7PLz9/f38vTx9vb07+3o6fTz9Pn4+PXx8vLy7vH1+vj29fHy9PXy7+7r6PH39fv9+fbw8fTv8Ozz8fT08vf1+vfz8fHp5u769Pr5+Pbw8vPw8u/t7PXy9vb29PPz8/Dr5/P2+Pn79/b19PDv7/Dx8PXz9vX39vX18u3p6vT28/v++fb39PDv8PLy7/D08fr59vbu6+vl6PH7+fr4+vb39u/p7/Dx7/Tt8vX49vbu6+3j5fD39v3/+vb29vDn7e7w7/D19fv8+Pv57vDp5/H3+fv6+fb09fLq8Ozu8fHz9Pj69fTz7e3o6PP7+v/8+Pb08/Hu7ezu6/Px8vj7+vjz7u3l6/L5+Pr9+PXz8vHt7ezw7vLp9fj5+Pjx7+3m6e/3+wD5+PTx8vHt7+7y8e/v8vX49/Pv6+vk5+769vn8+Pbv8/Ds7+vw7/H19PL2+PPu6enj6PH7+QD6+fXu9PHs6uzs8O/y8/P39vTs5+Xg6PH1+fn6+vXt8+7r6+/t8u729PT29fXx6ebg6/D59/77+/Xt8uvu7e/r8fHy7/T3+fft6Ojh6O37+fv5+/Tu7+vu6e/s7u/y8/b49PLv6+jf6fD19v78+vXu7eru6+3s7PHy9fX49vTu6eXe4/D49vz6+fbw7evo6+3w7u308fb28fHu5eXi6/D6+P769/bw7u7r6u7t7vH19fr6+vb28e/k6vH29v379fXv7O7u6urt8PLy8/n3+Pf28e7l5/D3+QD68/Pw6u/u7uvt7u/u8/Ty8vXx6urk5+759f359fTw6+/o7evs7O/z8fT29fPt6+vi5PD39wD49fXv7uzk6Ofo7u3y8Pb49PPx7erj7PL2+v368/bw7uvm6uXo7/Py8PT29fTt5+jh5/H48v/28/Xx7u7n6ujr7O7y8vL18vDw6+ri5e/3+P359fXx7e/p7Ozs7PD08/f29e7u7urh4/D38/749PPw7u7o6+rq7uzu9PT18u/u6ubf5/P48vz59fHw7u7o6ejp7+/v8PT28+/u6ubf6vL48v369vHx7+zq5+3v7fDx7/Ty8u/p5+bg5fL28fv69/Hx7urq6e3r7vHx7fT19O3t6OXh4vH58/z79/Lw7uzp6uvu7O/w8PPw9O7u5+Xf6fP38/n69vXz8Ozp7Onu7PHs8fT28vDr5eTe6PL09Pn29PT08u3r7+zu7PDy7/H28Ozr5uPf6PP69vf99PPz9O7r8e3t7/Dv8PLz8O/t5+Pc6fL49vn17vPx9PHu7urs8e7v8fb6+ff27ujg5/Ly+vX97PTx9PHw6unp7fPz8Pj19vXx7Oji7PL59vb88PXz9PLu7enp6/Hw7/T08+/s5ufh6PT5+PT38/X18vTt6ujr7Ovx6fL18fTy7Ofg6fLx+fP+9fT18PPu6uvq6uzw7vX09PPx6uXg6/D59fX69PP18PHt6Ojq6+/w7/X49/Xv6uXg6fL4+vb78/P18u3t5+nn6+/v8fT19vHu6Obg7PXw9/b99PDz8u3q7ujs7+7w8vP08/Hx7ebc5/H49fr29PHv7/Hq7erw5e7s8/Pz8O7u6OXf6u/19/f99fTx8PLt7Onr7Ovu8PHz8vPu6eTe7fHv9fv79fX08PHt6+rr6erv8vP08u7u6uPc6vT29ff39Pb18e7r6+rt5uzu7PP08PHt6OLb6/Dz9/z98vb18uzr6+nr5uru7PLx7/Ds6OLc6O7u8ff18fb18+vr7Ozo5u3s6vPy8PDu6OTc6/D09Pv78fXz8ezq7Ovn6u3t7PHy8PHo5OLc7PD09ff68PLz7u3t6+rm6uzu8O7y8ezs5+La6u3t8fvJ7uzy7u/q6+fk6+vv7fHz7u/s5+HX6ezz9vb77O/y7+7o6enl7PDu7u3y8Ozp5eHZ6+/08vn57/Hy8Ovo5+bo6+zp7PDy7+zs5OHd6/Du9PX07/Dw8Ovo6erl5u3u7O/y7/Ds6eDb6uzz8vf58O/t8Ovm6u7q6u3y7/T19O7v6uLc6un28/Pv8ezr7ezq6+zo7vDw8/L29fHs5uDb5ezw8vXJ8+vv7ent6efp6+3s6/Hz7+zq5OLb7O/x9fTI9evv7uzt6+rp7ezw7vT28O7u6uHX7O318fPE9Ort7+7r7Ovr7Ovt7fHx7vHs5+Hc6+f08vOw8urs7u/p7unq6uzv8O3w8e/s5+PV6e7v9fLH8evt7u7o6+jq5+3u7fHx8u/p5ODZ5+7z7fPI8u3v7e3m7eTp6evt7/Lz7u3q5uHW6+z28/G38+/t7O3o7uXr6ezq7uvw7O7s5eHY7e707/Ow8/Do7O3p6+fr6ezv7Ozx7u7q5N7Y6vDy8PCw8vHm6e7m6ejp6uju7fLz8u7q6OLZ6O338/Gw8PDk7O7n5Ojh6+vs7fHw8ezt5d/Z6u717e6w7+/l7e7q5ujn7Orr7PLw7u3o4eDb6u/w8vKw7+3k7e7q7ujp6+zs7+/y7uvp5eDX7PL29O2w68Tm7+/q7uro7O3s7e/y7u3s4+Da6u707vCw5uPn7vDp7Onp6evr7PHt7uvo4d/W5u3x8uuw7Ozq8O/q6evn6uvp7vDy8O3p4N/Z7PDy9Oyw7urq7u3p6Obn5/Dt6/Dw7Orm4dzY7/Pz7uyw8erq7Ofq5urn7O3v6+/v8Orm497X7O718u3H8uvr7eTr4enq6+vt7+vw7Ojp49zX6+zu8O3D9Ozp7+zr6Ojq5+ru7+zx7evo4tzX5/Dz8O6w9e/p7vDp6efl6ezt7u3w8Ovq4dzY7fP37++w9u7o7PDm6efn5+3u7O3v7+zm4tvY8e3x8fPH9uzo7e7o5Ono6u3p7e/u6uvm39zZ6+3y8PDG9evq7Ovq5+fo6O7p8Ozv7efn4NzV6u/18/Ow9O/r7err6Onr5+rt7Ozu7unp4NvY6PLw8fLI8+3s7ezs5uno5u7s7e7v7ujl4tzX7u3z8/PD8e3t7Ovq5Orm6u7r6+zw7Ofp393X8u708fSw7e3u7Ozq5Oro5uvp7PHu8Onm4tzU6u7z8fbI7e7s7uzo4+Xn5u/t5+/u7erm4NrW7PD18vWw7fDs7urp5uTn5+3n6u3x7ern493V6e307/fF7PDs7Ofk5ufm5uvr6e7u6Ovq493Z7+307/aw7e/p7ero6OPo3urs6urt6+rn4d3Z8e3z8Paw7u3m7evq6OTn5Ojt7Ovs6uvp4t3Y5+vy7/bs7u3j8Onq5+jn5Ozt6u7v7u7m5du47ezz8PWw7enj8Ofp6ebq6uvr6e7t7uzq4t7U6+3z8PXG7enh8Oro6ujm6ern6e/t7urm4tzY7+zz8POw7+zj7uzp6+Xm5erp6+zt7e3q4tzT7+vx8vWw7+3j6+7q5+fn5+vp6u/t7/Du497R5unz7vGw7u3l7O7q4+zp6O3u7O3w7+3q5uDV7uzy8PWw7uzn7evr6Ovm6+fp7fDw7O7p4t/U6+3w8PCw7uvl7uvq6+fq6+Tn7O7v6ero4uHY8O3z7/Kw7urp7Orq7Onl5eft7e7s7Ozq5eHW6urw8e+w7Oro6Orq7ebm6e3r6u7t7+rp493R5ur38fKw7urn6efj6efp6ujr6O3q6uvq497b7e728vCw6+vk6+Ll5+bo6+nr7Ozq6unn4+DW7Ort8fGw7u3h7OPl4uXk6Orq7evu7+vn4uDa7ury8vCw7+zd6+Pp5uTo6unq6ujq6ujl5NzW5ur18u+w7+zf6ubp5+jq5+js6vDu6+fq49/P6e3x7vCw7O3f7Onr5+rp6Onr6uzu6Ovm4+Db7+7s8u6w6O7X6+zp4unk6Onn6erq7ujn4djV7+3y8fCw6u7d6u3s6ebo5OTq6u7q7ujo4dvY7uzy7+6w7evg6Ozs5ujp6enr6+vu6erl4d7X5Orv8fCw7Orj5Ons5+fm5+rm6+rq6erl497a7e7y8e6w6ufk2ezr3ujo6enj6uvr7Ojm4N7X7vHy9PGw67Dm4+rp5OXm5ubq6evr5urk4d7a7u718u+w7OHp5+zq5ubn5uft5eru6eTo4NjZ6+f09vKw6+To7evq5ujn5ejs6ert6Ono5NnZ5ezy8vSw6Onm7Ozp5+rn6OPr6erv7Orp4trb6e/y8PKw7une7u7p6evn6enq6O3v6ero4NjZ7e/29/Ww7uvn7+rn4uTj4uzq6urp6+np4drc7e3y9fKw7+3r8OTl3Obm5enp6e3p7+zm3tzb5+z08/ew7u7o7eXf5Ono5urp6Onq6ujo4t3Z6e709fWw7/Dq7ePn4+jo5+rp5urt6+vo4dvb6PDz8vew8fHp6+no4uLp5Ojo5urp6Onp4t/c7fD39PWw8vHp7e7o4+bl5unl6enp5+jn4+Hd6O308vew9/Lm7O3o4unj6OTr5ufr6ubm4uDd5ev38PKwyvHt7ujo4OHl4eDk5unt7e3r5uLg5uz38/CwyfDw7eLq3+Lp4Ojp6+zu7e/t5eTd6vP47+7vsOvv7bDr5+bp5unq7PDt7vLr6OXe6PX28uyw5ujv6uTn5uPi6ejr6ejo6u3t5uTc3+/w8PD26eLv7Orq4eLk5Ozn6O7q6e7s5N/f5On57e+w6bDt7+/m6+bn6ezs6ufr6e7m5eHZ5vH07vLz6+fq7vDc7ubi6eTr4urp7Ovm5ODd6/Ds6sXHw8Lo7+7r7+Tk5Obr7O7z8/Dp5d/c5fDq4MawxMPl7+7r7ebm4sbs7e/z7e/q5ODY5Ory7cbIw8TB7O3p6eXr6cTo7vDx7u/r4+Ha5ubv6Maw48TA5+rm4sTt7Ojs8e7t6+3p5ODT6+/F78bD5cS/wu7l48bn6Ovsxunq7Ozp4dzS6/Dw7sbF4+G/vvDo5Ont6MXt6fDx7O/p4t/a5e3w7OuwvcG/4PHqwuXr5+ns7PDu6+3o5N/Z4OPG8sbDsMC+6PDo5O3p6O3r5uzt6u3q3tvY6O7t7e6wsMDA7O3o4u3p7evj5+7v7uzn4tq56/Hr8sSwv8Lj7enq5Ovs6Ojp6e3m7ezj4drM6+/J8u6wwcPC8Ozp6Ofpxezo5u7t7evj4uDV5OfJ7sOww8XC7u3s5ersxOju2+7t7e7p39fQ4O3M9O2w6enD7+zr6OTs5enp7O/u7evm3dfV6fLL8MOw6+3D7ejs6evn48LD7fHt7Ozl29S36/Hr8euwx+/C7cLr5ejh6Ojf7ers7Onl3NrN6erx9MWwyO/i6+vq1sbjxcPo5O7u7Obm4NbT4ezM8sOwx+/m6u/p3uvp6Mbt4+/p7Ofk1Lq43e7o7LDxsOrU6+3n5vDx7PLp7/X49e7j4N7Y5+vr8bCwsOew5evp5+/27+vt7/Tz9ezo4N7W6eLj6uKwsN6wsOfp5PH28u/r7/bx8Oro4drW6Ozs8bCwsLCwsOXo4/Dz6fLt9vb19e/p3dnS4e/v8uywsLCw5+bn7PH25PHp8vL28urs2Niw3uvo6uawsOSw7Ojl7+716uzw8/fz8Ozp39qw5+Lu9PCwsOjk6+qw7uTv6uny8vHz7ero3tmw6u3y8uuwsOrp7Omw5+Lu8ezx8Pf08O/o4tjJ6O/s8fKwsOzq6Ofj4uHs8O3w7/P68u/k2dGw4uvw9u6wsO/p5+Hl4+fp8PTu8/P29u3n3dew3+P07/SwsPLq6d/j6eLo7vTt8fX59ezk37Cw6O7v9u+w4vTn7ubi7+np8u/p7PDx7erl39aw6vDw9vWw7/bs8ujm8erq8PDx7vXv7e3o5Naw6Oz28e+w8/jx9ebs7+rw7+7t5+3y8Ozk3c7O' },
  bare_wood: { gait: 'walk', steps: 9, frames: 164, spread: [28.1, 28.0, 8.8, 7.4, 22.1, 27.1, 27.2, 26.4, 28.9, 31.0, 30.2, 25.6, 26.5, 24.7, 24.5, 26.3, 25.6, 25.4, 25.2, 26.5, 23.2, 23.6, 23.1, 22.1, 20.2, 19.0, 18.7],
    db: '7Pnx5+jj2N7X4d/f4eDg39zf3t7c3N7b2dvW7vz48ero5+Li5OHg4+De29ja293b1NXV1dTO9ff58u3o6OTj4+Df4Nza29bV1dvW1NXU1NDN9ff88Ovq5+Xi4+Dc1dzc2tnV2tzV08zU1dLN9v349PDo5uXj49jX3trd2+Hd3NvY19jU0tPQ8v378e7p6OTg5t3d3tzd3OLe4N7h2uDa2dfP8/r99fHo6uTh49zg39zg2N7f4uXl3t7b29zO9vn78vDq6ePk4+Hi3uLc3eLk4+fj4N7d3trU9//58/Lo6OLn5eTi4uLe3uDk5uTh4ODc29rR9/389vHp6OPn6OXj4uDh3t3d4+fk4uLg3dvX8Pz98/Lr6Obm5+Xk3dzc3eDh4eLj4uLf29rV9Pr49fLp5uTl6OTj3dne3t3i3+Hk4+Hi3tzY9wD79fLu5uTg5+Hj3N3g39/l4uXg5eTj397Z9/3+9fPr5+Tn5t3f3Nvi3eLk4OPh4uHj3t3X9v759/Ls5+Tq6dze3drg2t3f4eTi3N7g39zV8vv59fPs6+Pm6eLg2tnb297a5OLh3eLf4NvX9wD99fHs6+fl4+jg49Dd2tzd3+Lk4N7f3NrK9vz78/Ls6ebl4+Xd5dnc4Nrb3t/g3trc3tjT9/369u7r6ejq5Ofk4OLe2trd39vf393d3dfS9vz79PHo6Onr6N/l4uXe3Nne19/d2t7e29bR8wD89Orr5unr69/j4eLj3tvj4uLe3Nzc29bT+Pv69fDp6ebi7ODi4ODe39/d4+Li4uLe4NnT9vr38uvo5ubk7N7g397l3t3h3uXh4t7g39zU9vz99u3q3+Pl6t7k4uDk3+Pi4eLj4t7j3NzV9v/58u3l59vj5uHk4+Lm3d3i5ufj4OPf3tnZ9vj18+3p4eDk4OHk4uHh29zk5ebk4d7e3dnU+Pb89O3k4ePhsN/f49bd39Xd4OLg493g3dnV9fz48evm4+Xf29ve3tvi2tvi3+Hi293e3NrU8v739O3l4+XasN3i4N3j39zh4OTg5d7e3NrU9fX68evj4uXR3N/e5OHm5+Pl4uXo5eHg4d3U9/b47+zk4OTQ2uDd4uHj3+Pk4+fl5OXj4dzU9Pz28eri4eLV19zd3d3f4t/i4Obn5ePk4d7T8/337+rk4t3V2N3d2dvd4d/j5Obm6Ojm5t/Z6vX18Ofm4trPsNzd2t/j4t/k4ufn5ebl5OHV9Pf28ejj4t3PsNre2uDh4d/k4ubn4uPj5N/X9/vz7ebk49zZsNrc2uPf4d/f4eXk4+Xl5tzY9Pj18efk49vbsNjd2N/d3uDg4ebh4uTj5N3W8fT27efi4tzb1tXY2N7c0t/i4uLj5OLk4t7U7Pnx7Ojk4dvb3dXU3N7e2tvd4OLi5OPh497V9Pn07uji4dna3N6w3+Db3Nva4OPg4+Xi4trW9fP07Obe3tXa3dnY3t3f2Nrc4+Pi4eTg4dzU8/Tt7unf3rDb2dbc1tva1trd3uHg3+Li4N7V7/rx6+fe3rDZ1szX3NvZ2N/f3uTh4+Pi4dzV7Pbz7Oni37DUsNnT2dXc2drb4OPi4eLg3trV8/Py7efh3tTQ1trR2dbY2dnc3d/g3+Hg3tjU8/fq6+rh3bDN2tvasNfY2tfa4N/g3t/g3trU8fnt7ujc3bDL3djc2dPa2Nba397h3d7f39vU6fTy6Ord3M6w39vc2tTb29bZ3+Dd3+Hi4dnS7PPt7efW3NWw4NvZ2tfd2Nbc3Nzf3d/e39rS8vfj6+rg3Niw3drb3dzQ2dfZ3N/g393f3drT8Pft6ejc3tqw29nY2NXY19bY2+Dg3d/d3tfU8PPv7ejh39yw2rDJ1dfU19bX2uHa3t3d3NjNsPPu5+jf39yw1bCw19fT1NbZ3N7f3t7e3djQ6/fn6uTi4NmwsNLK0NnWz9ba29rc3tve3NnR6fTw6efi39GwsLDT0NrX1cXZ29zd3dvf3NfP8O7q5+Pc4LCw1M+w0dfX1djW2Nvd3t3b3djU7u7p7Ofh3rCw0Naw1NbX2NjW3Nna3Nzc3NfPsPXp5OLf3LCw1tSw2dbB2NDX29zf393f19jQ5/Ht5ubZ27CwsLCw3NfR2dLa19zb3Nrc2tfQ4+rr5eDf2rCwsLDW2dLW1M7b2dna2tvZ2tfS7/Do6OPW0LCwzbDX3MXUzMza2d7W2tnd2dfO6/Ht593bybCw1bDQ2rDTztXY2tnc19jb2dfOsO7m4eDWy7Cw1LCw19LW1c3S19rc2dva2tXRsObr4d3bsLCw1bDU1tPQ1dbW09ra29rb2dTP6+3m4eDRsLCwsLCwz7DG0c/X3NfY2dvZ2tbL7Onh59uwx7CwsLCwsLDR0tXG2NrX2Nna2NPN6Obp5N/XsLCwsLCwsNDTzbDQydPX19jY2dLLsOjp4tywsLCwsNGwsNHRsMaw0dLT19fX2dTGsOzn5dqwsLCwsLCwsM/Syc7N1tDW09fX19PL4ujc5NqwsLCwsLCwyM2wsMHR1NXX2NPX1tLB6bDq47CwsLDRsNGwsM2wsNPO1bDT19XY2dHN1uew4tuwsLCwsMywsNWwsNWw1dPT09bX1dLL4+uw4LCwsLC9sLCwsLCw0bDJ1NXW1NfT1NLGsLDq49ywsLCwsLCwsLCwsLCw0rDV09XT1NKwsLDp2bCwsLCwsLCw0rDJsMSwy9bR0dTY1NKw4uWw2dywsLCwsLCwsLCwsMrMsMzUz9bT1crJ5eXp5NmwsLCwsLDKsLCwsNHOy83Rz9LT09DJ6eTqsNiwsLCwsLCwsLCwsLCw0cnQ0dPN1NPIsLCw4d2wsLCwsLCwsLCwsLDOzdHR0dPT0M/HsLDn3rDVsLCwsLCwsLDKsLCwsLDOzdPU0s/FsOPqsLCwsLCwsLCwsMuwsLCwsLCwsNLS1dGw5eaw5LCwsLCwsLCwsLCwsLCwsMqw0MrO0cmw6bCwsLDZsLCwsLCwsLCwsLCwsLCwyM7R0czHsLDl4LDbsLCwsLCwsLCwsLCwsM3H0LDQz8ywsLDhsLDWsLCwsLCwsLCwsLCwsMzSsM7Hzc6wsLCwsLCwsLCwsLCwsLCwsLCwsLDPsM3Ozs3L47Cw3rDUsLCwsLCwsLCwsLCwsLCwys3Ry7C94LCwsLCwsLCwsLCwsLCwsLDKsLCwsLDSz8y7sLCw1rCwsLCwsLCwx7CwzrCwzbDHz83S0M6wsLCw3bCwsLCwsLCwsLCwsLCwsM7Ox8bMycmwsLCwsLCwsLCwsLCwsMiwsLCwsLDMsM3NzsfF4bDjsLCwsLCwsLCwxLCwsLCwsLCwx8vQzsqwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMfRzciwsLDksLCwsLCwsLCwsLDKsLCwsLCwsLDUysywsLDhsLCwsLCwsLCwsLCwsLCwsLCwsM7Q0c2wsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDQz87D3bCwsLDSsLCwsLCwsLCwsLCwsLCwsMKwzrCzsLDisLCwsLCwsLCwsLCwsLCwsLCwsLCwzMfDsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDLz7CwsLCwsLDSsLCwsLCwsLCwsLCwsLCwsMfJz8qwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLTPsMywsN6wsLDQsLCwsLCwsLCwsLCwsLCwsLCwy7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDFsLCwsLCwsLCwsLCwsM6wsLCwsLCwsLCwx7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMnQsNDFsLDksLCwsLCwsLCwsLCwsLCwsLCwsLDN0LCw37CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwzsCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDRxcnGsLDmsLCwsLCwsLCwsMiwsLCwsLCwsMDLybDAsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw0LCwsLDnsLCwsLCwsLCwsLCysLCwsLCwsLC0tbCxwLDnsLCwsLCwsLCwsLCwsLCwsLCwsLCws7SwsMHBsLCwsLCwsLCwsLSwsLCwsLCwsLOwsLSwsMXmsL6wsLCwsLCwsLCwsLCwsLCwsLGwsLawsL7msLmwsLCwsLCwsLSwsLCwsLCwsLawtrKysLDDsL2wsLCwsLCwsLCwsLCwsLCwsLLO0LjKwcLjsL2wsLCwsLCwsLCwsLCwsLCwsLCwsL6ysMbnsLywsLCwsLCwsLCwsLCwsLCwsM3JsLCwsLDlsL2wsLCwsLCwsLCwsLCwsLCwsLW0t7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDqsNmwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsOHlsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwusKwsLmwsLCwsLCwsLCwsLCwsLCwsLCwsLCwwLDnsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLSwsLDmsLC3sLCwsLCwsLCzsLCwsLCwsLCwsLC2sOrisLCwsLCwsLCwsLC0sLCwsLCwsLCwsLCwsMXovbCwsLCwsLCwsLSwsLCwsLCwsLCwsLCwsLDksLCwsLCwsLCwsMWwsLCwsLCwsLCwsrCxwrDjsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsO3kv7CwsLCwsLCwsLCwsLCwsLCwsLCwsMSwsMXnsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLOwwt3EsLCwsLCwsLCwsLCwsLCwsLCwsLC1uMmxsL/ou7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCw5uvpsLqwsLCwsLCwsLCwsLCwsLCwsLCwsLCx6rDDsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw68LovbCwsLCwsLCwsLCwsLCwsLCwsLCwtrawsMHrsLCwsLCwsLCwsLCwsLCwsLCwsLCysMnEsMDDwLCwsLCwsLCwsLCwsLCwsLCwsLCwsraw6bDj3rCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw7ufssLC7sLCwsLCwsLCwsLCwsLCwsLCwtbCw7sHqwbCwsLCwsLCwsLCwsLCwsLCwsLCwsLKw4sC/4rC1sLCwsLCwsLCwsLCwsLCwsLCwsbCw7Oru3bCwsLCwsLCwsLCwsLCwsLCwsLCwxLOw7Ofq3rCwsLCwsLCwsLCwsLCwsLCwsLCwsLDJ87DA47CwsLCwsLCwsLCwsLCwsLCwsLCwsLKw8MPD4bCwsLCwsLCwsLCwsLCwsLCwsLCwsrSw5/Hv4rCwsLCwsLCwsLCwsLCwsLCwsLCwtrSw8O7p47CwsLCwsLCwsLCwsLCwsLCwsLCwsLCw8u3t5bCwsLCwsLCwsLCwsLCwsLCwsLCwsLCx9u/q37uwsLCwsLCwsLCwsLCwsLCwsLCwsLCw8PXy6L2wsLCwsLCwsLCwsLCwsLCwsLCwsLCw7O7y6L6wsLCwsLCwsLCwsLCwsLCwsLCwsLCw8fLw5sG9sLCwsLCwsLCwsLCwsLCwsLCwsLCw9/b07uHZsLCwsLCwsLCwsLCwsLCwsLCwsLCw+Pn17cG/07CwsLCwsLCwsLCwsLCwsLCzyLCw8PH56uO9urCwsLCwsLCwsLCwsLCwsLCwsLCw8Pb27+G+27CwsLCwsLCwsLCwsLCwsLCwsLCw8fr58OXA3bCwsLCwsLCwsLCwsLCwsLCwsLCw+v378OLe3bmwsLCwsLCwsLCwsLCwsLCwsLCw+fP27ufl3L2wsLCwsLCwsLCwsLCwsLCwsLCw8fn88Ofj3b7MsLCwxLCwsLCwsLCwsLCwsLCw8/779enj4dna2djUsLOwsLCwsLCwsLCwsLCw8f/68+vm5Nzd4ODe2bewsLCwsLCwsLCwsLSw+vb87+nj4d7d4uPi4d/d3NW4sLCwsLCwsLCw' },
  gravel: { gait: 'walk', steps: 39, frames: 164, spread: [27.3, 28.0, 31.0, 32.4, 33.9, 32.8, 29.9, 26.1, 27.9, 27.9, 28.6, 26.2, 26.8, 25.0, 27.3, 28.6, 30.1, 30.2, 29.5, 30.3, 30.1, 27.6, 26.7, 25.0, 21.8, 20.5, 22.6],
    db: 'sLCwsLDk5enp6uvs7Ozv7ezt7Oro5uXk4N3XsLCw4+bp7e3u7+/v7/L08fP07/Ds7Oro5d7TsLDgsOnq7O7w8u/v7/Pz8/Hy8fLt7Ovp5t7VsLCw4uTo7vDy9PHz8/b39vb08PDx6+vo5ODV1rCw4+rp7fDx9PP39vn+/v379/f18u7u6OLasLDd0ejp7fHy9PT29/v+APz9+vn28u/w6uTcsLDc4+no7vDy8vP09ff6+vn39PX17+3s5uDasLCwsOPn7u/y8fPz8vf1+ff39fLx7evq5+LasLDh4+jq7u/w8PHz8/b1+fj29/Ty7+7s6OLZsLDb4+Pp7+/w8/L29ff3+fj49fPx7Ovq5+HbsLDO4Ojp7vDw9fT29vn4+fn39e/y7erp5ODZsLDj5eXp7fDz9vb29vn3+fr29PTx7uzs5+DZsLDcsOLp7fHy9fX19vn6+vv59vf28O/s5+LZsLDa4+bp7fHy9Pf29vn5/Pz69vXz7+vs5+DasLDksOTp7fHz8/f19vv7/vv69fX07u3s5+LasLDZ3OXq7fDz9PL0+Pj5/Pv39/Tw7e3r5ODZsLDdsOLr7e/z8fH09vb7/Pv39PTx7u7r5uHZsLDksOLq7u/x7fHx9fb6/fv59PPw7e3r5N/XsLCw4+bq7vDu7fDy8vX3+fn28/Dw7erq49/YsLDcsLDo7O/u7vPw8vT19/b28/Px7urr5uDZsLDi4eXq6u7u7PDw8PH09/j28fDw6+rq5N7VsLDYsLDp6ezs7e7w8PL19vX08/Hu6+jm4tzTsLCwsOHp6Ovr7O3u7/H09vj18fDu6ebo5d3UsLDd3bDo6err7Ozu7/P19vf18vHu6urn497WsLDdsOPn6Ovu7u3u8PP2+PTz8vPy6uno5N/UsLCw3bDn6Oru7e3s8fP39/by8PDv5ufn4tzRsLCwyd7i6eju7Ozs8fP2+Pb18fHu6erp4tzSsLDe39iw6ujs6+3s8PDz9vb18fHy6+jp493XsLCwsOLi5+np6+7s7+/z9vXz8O7u6ejm4tvUsLCwsLDe6Onn6+3r8PL19fbz7/Dt5+fn4tzRsLDh2rDh5urn6Ozq8O/x9/f08u/s6Obp49zSsLCwsLDh5evo7Ovq6+7x9PTz7vDs5eXl4NrRsLCwsLCw5+ro6Ovr6u3v8/Hu8O3r5+jm4NnSsLCwsLDi5urn6Orr7e3w8/Ty8Ozr5OXl4NzQsLDPsLCw5unp6efp7PDy8vLy7u7t5+bl4NzTsLCw4rDi5ujm6OXo7O/w7/Ty7O7s6eXl4dvTsLCwsLDh5uvo5ufm6u/t8PLy7e3p5+Xm39vOsLCwsLDm5eno5+Xm6Ovr8fPw7Ofm5OXk3tvPsLCw5bDk5Onp5+Xo5+fu8fPv7Ovp5uXj39fQsLCwsLDh4ujp5+bn6e7t8O/u6+rp5OLm4dfRsLCw4rDl4+fo5eXn5+3q7+7v6Onn5OPi3tjQsLCw2LDW5efq5ubn6Ozr7+/v6Ojo5Obi39nNsLCw2rDe5ebq5ebm6O3t7u3u6ujm5ePj3tbM0rCw5LDf5uXo5ebo6eru8vLw7Ovo4+Lj3dfK1rCwsLCw5eXn4uXn4+rr7u7s7Ona4uDg1tjNsLCw5LCw5OTk3+blsOvr7uvr6eng4N/e2dbLsLCwsLDV4OPh3+Xk4ebp7u3s6eXh3Nni3NbLsLDZsLCw3OLi4uXh3+bp6+vesNqw3Nzc1tPJsLCw1uDd2uTl5OXh5Ofm6u/l4OKw4ODg2dewsLCwsOHQ1+Xj4Obe5OTu7O7p5ePh4d3d29WwsLCwsODc3+Xk4uPi5efr7ezs5+bh39/b2tTMsLCwsLDb2+fk4+Pk4+fp7ezs7Ojk4d7e2NWwsLCwsNfisOjj4uPj5eXo7u7r5+ni29va2NTFsLCwsLDfsObj4uTi4+no7evp5ujm4d/d3dXQsLCwsLDisOTi4uXj5Obj6O3n5LDl3Nrc2NjNsLCwsLDesOTk4eLi4+Xm5N7gsLCwsLDf2NSwsLCwsNuwsOPj4t3h5ebl493gsLCwsLDd2M6wsLCwsLDesN/n4OLk5ejn6LDg5d+wsNvb1tXKsLCwsLDi3d3l3uLj5+Pm6Ojm4uDesMzd29ewsLCwsLDZ4N3j4+Pl59/j6Nrq5+Lf3d/g2NfKsLCwsLDi1t/i4eHj4eLl6LDnsLDcsNbc1NOwsLDWsLDk2uHj4d3i4ePj5uuw5LCw3tWw0NGwsLCwsLDh4eLj4eDd4+Dk6uri2rDcsLDS0tKwsLCwsLDk4uHh3t3j4N/n5LDisLDdsNbY2dKwsLCwsLDi4tnesOHj4eXm5+fmz9vfsLDd1tSwsLCwsLDl4LDbsN/l2ePl6Oew4LDjsNfV0dXGsLCwsLDk27DisN3ksN/g4LDlsLCwsNnX09TLsLDYsLDhsLDgsLDg397h6OXlsLCwsLDC1M2wsLCwsLDjsLDfsNvc4dzd6uOw2rCwsLCw2NSwsLCwsLDi2NvXsLDg3+Lg3rDjsLCwsNiwsM2wsLDdsLDi2eGwsNze27Dd4t7msLCwsLCwsLCwsLDasLCwsOPZsN7j3trhsLCwsLCwsLCw0dOwsLCwsLCw3ePh393i4uDj3OCwsLCwsLCw1dOwsLDdsLCw3+Kw4d7j5OLg57Cw37CwsLCw1tOwsLDZsLCw4eHb4dzg4eLj47Cw4LCwsLCw08+wsLCwsLCw3uHf3tvg2t/m5N+wsLCwsLDX1dKwsLDYsLCw39vf2rDfsNfisNewsLCwsLCw0NO4sLDfsLCw3N3e3s3a0bDe4LCwsLCwsLCwsNGwsLCwsLCwsNzhsN/hsNKw5bCwsLCwsM6w1tOwsLCwsLCwsLDgsODlztrb5bDjsLCwsLCw0MmwsLDb0rCwsLDdsN/lsLCw27CwsLCwsLCw1LC3sLCwsLCwsLDc2dzj3rDh2rCwsLCwsLCwsNGwsLCwsLDbsLDW1N/g37DZsLCwsLCwsLCwsMmwsLDdsLCw0bDX3uHdsLCwsLCwsLCwsLCwsMKwsLCwsLDesLDc3dqwsOHXsLCwsLCwsLCwsLCwsLCwsLCwsM+w1bCwsLDVsLCwsLCwsLCwsLCwsLDdsLDg2bCw2bCwsLDd2bCwsLCwsLCwsLCwsLCwsLCw2bCw29/SsN7h3rCwsLCwsLCwsMywsLCwsLDh3bDZ192wsN7ZsLCwsLCwsLCwsLCwsLDdsLCwsLDc4NqwsOGwsLCwsLCwsLCwsMawsLDTsLCwsLDb4bCwsLCwsLCwsLCwsLCwsLCwsLCwsLDjsLDg4bDZ2+CwxrCwsLCwsLCwsLCwsLCwsLCwzrDU3bDYsLDfsLCwsLCwsLCwsLCwsNTasLCwsLCwzrDZzbCw2LCwsLCwsLCwsLCwsLCwsLDjsLDZsLCw3NuwsLCwsLCwsMuwsLCwsLCwsLCwsLCwsLCw2bDh492wsLCwsNewsLCwsLDfsLCwsLCwsLCwsN/f3bCwsLCwsLCwsLCwsNOwsNiwsLCwsLCwsNjZzbCwsLCwsLCwsLCwsLCwsLCwsLCwsNWwsLCwsLCwsLCwsLCwsLCwsLDcsLCwsLCwsLCwsLDfsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDTsLCwsLCwsNWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNyw3LDZsLCwsLCwsLCwsLCwsLCwsLCwzrCwsNGw3LDfsLCwsLCwsLCwyLCwsLCwsLCwsLCwsNmw3rDesLCwsLCwsLCwsLCwsLCwsLDR1bCwsNSwsLCwsLCwsLCwsLCwsLCwsLCwsLDX2bCwsLCwsLDbsLCwsLCwsLCwsLCwsLCwsLDYsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDbsLCwsLCwsLDdsLCwsLCwsLCwsLCwsLCw2LCwsNCwsLCwsLDTsLCwsLCwsLCwsLCwsLCwsLDbsLCwsNSwsLCwsLCw5LCwsLCwsLCwsLCwsLDesLCwsLDbsLDcsLCwsLCwsLCwsLCwsLDcsLDWsNew2tffsLDgsLCwsLCwsLCwsLCwsLCwsLDdsOGw3NHe4LCwsLCwsLCwsLCwsLCwsLCw3bDfsOKw29yw3LCwsLCwsLCwsLCwsLCwsLCwsLDdsOKwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsN/TybCwsLCwsLCwsLCwsLCwsLCwsLCwsLDhsN6wsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDhsN6wsLCwsLCwsLCwsLCwsLCwsLCwsLCw3LDa2NywsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDgsLCwsLCwsLCwsLCwsLCwsLCwsLCwzrCwsLCw2LCw07CwsLCwsLCwsLCwsLCwsLCwsLCwsLDe17Cw3dGwsLCwsLCwsLCwsLCwsLCwsLCwsLDesLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDd2LCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1bCwsLCwsLCwsLDX3NWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDbsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDZsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1rCwsLCwsLCwsLCwsLCw17DcsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNewsLCw1rCwsLCwsLCwsLCwsLCwsLCwsLCwsNHPsLCwsLCwsLCwsLCwsLCwsLCwsLDXsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDSsLCwsLCwsLCw2LCw17CwsLCwsLCwsLCw0LCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDOsLCwsLCwsN6wsLCwsLCwsLCwsLCwsLCwsLDUsLCwsLCwsN2wsLCwsLCwsLCwsLCwsLCw1LCwsLCwsLCw07CwsLCwsLCwsLCwsLCwsLCwsLDZsLCwsLCw17CwsLCwsLCwsLCwsLCwsLCw1rCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDWsLCwsLCwsLDYsLCwsLCwsLCwsLCwsLCwsLDQsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2bCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDcsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDcsNuwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDMsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDdsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2rCwsLCwsLCwsLCwsLCwsLDZ3bDEsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsOOwsN2wsNywsLCwsLCwsLCwsLCwsLCwsLCwwLDisN2wsNvesLCwsLCwsLCwsLCwsLCwsLDcsOTm3uLisN7TsLCwsLCwsLCwsLCwsLCwsLC+sLDo4+Xm4eDU3b+wsLCww7CwsLCwsLCwvrCw4Obo5ujp5OTi4bDhv7Cwv8LZsLCwsLCwvLDCsMTq6erp5+np6efp59+wsLCwsLCwsMiw' },
  mud: { gait: 'walk', steps: 45, frames: 244, spread: [14.9, 18.0, 23.3, 27.2, 27.9, 31.1, 32.3, 32.7, 33.3, 33.1, 31.5, 32.6, 31.0, 30.9, 28.8, 27.2, 26.2, 25.1, 23.2, 21.8, 18.7, 18.9, 20.9, 20.7, 18.5, 21.1, 18.4],
    db: 'xLCwsLCwsLCwsLCwsLDd4uLh5eXo6e7v7OTcyMbKsLCwsLCw1uHf3+Hh5ebn6urr7vPz8OvgwLCwsLCwsLCw3eHi4+Pj5Ofp6+vt8PLy8ezhv8WwsLCwsLCw4OPl5ujm6Orq6+7u7/T18uzjxcLIsLCwsLCw4OXm6Ors7e/w9PX3+vz7+PPpycGwsLCwsNmw4ebm6uvt8PL09/b6/QD9+/XpyLCwsLCwsNuw4Obm6Ont7u7x8vT2+vv7+PLov7CwsLDVsLCw4uTm6uzt7e7x8vP2+vz7+PTovMOwsLCwsLDZ4uPm6O3s7u/t9fP5/v/8+fLoxLCwsLCwsLDa4uLl5+zo7PDv8vX0+Pz8+fLnx7CwsLCwsNmw3+Pk5efp6+3w8fDy9fv6+PLnxrCwsLCwsNSw3+Hl5ubo6uzu7/L1+Pj6+PLosMWwsLCwsLCw3+Pm5+np7Ozx7vLz9fn49u/osLCwsLCwsLCw3+Pk6Orq6u7w8fX09/v8+fTqw7CwsLCwsLCw3+Pi5+np7Ozu8fX29/r6+PLnxrCwsLCw17Cw3ePk6Onp6Ovs7vLx9Pj69e/kxLCwsLCw1rDX2+Hm5ufo6evr7u/09fr59vDlsLCwsLCwz7Db3eTl4ufp6Ort7fP19vj49fHmsLCwsLCwsLDd1+Pm5ejn6enr7PDx8/f49vDlvrCwv7CwsLDe0+Ll4ejn6urr7O7v8vX49O7lxLCwsLCwsLDa2ePj5ebp6uns7e7w8/X18u/lvLCwsLCwsLCw4OHg5OTp6Onr6+3v8fT08vDlsLCwsLCwsLCw3eLi4ebl6Ofs7e3v8vX19+/isLCwsLCwsLCw3eHj4uXl5uXp6uzt7/X18+zisLCwsLCwsLCw3uDj4+Xl5+jr6u3s8vX18+zhvLCwsLCwsLCw3N3b4+Xl5unq6+3u8PX08O7ksLCwsLCwsLCw3+Dg4eTk5+jr7O3s8fTz8e3jsLCwsLCwsNqw1t7f4+Tl5+jq6uzu8PL18OrisLCwsLCwsNOw1N3i5OXn5+fq6Ovv7/L28OrhsLCwsLCwsLCw0t3d5eXn5+jq6uru8fP08OrhsLCwsLCwsLCw3eDf4uLl5ubm6Oru8PP08urhsLCwsLCwsLDZ3uHe4+Xk6Obp6Ons7fHz8OvhsLCwsLCwsLDe29/e4ebm5OXp6evt8PLy8erhsLCwsLCwsLCwsNrh4eLl5eXq6+rw8PP18u3isLCwsLCwsLDY3Nbk4eLk6OXq6u3t7vHz8OvgsLCwsLCwsLDa1dvh4+Pm5efo5+rr7vDv8OnesLCwsLCwsLDasNvf3+Lk5ebp6Ort7vDw7ungsLCwsLCwsLDR1tne4+Th4eTn6uju7e7v7urgsLCwsLCwsLCw193f4uTh5OXn6ert7vDx7+ngsLCwsLCwsLCw3N3W4OLl5Obo5urt7fHx7+fesLCwsLCwsNuw3NTg3d/l5uTm5ujq7vDw7+nfsLCwsLCwsLCw29Xg3uDl4+bo6uns7/Ly7+rfsLCwsLCwsLCw3bDg4uLl4+Xn6Onr7PDx7unfsLCwsLCwsLCw3bDh1+Th5eTn6Onr7PDw7+nesLCwsLCwsLCw39vW0OTe5OPm5uns7e/w7urgsLCwsLDSsLCw4Nqw3eTi5OTm5ebq7u7v7enesLCwsLCwsLCw29mw2OHj5eXj5ujq7vDw7OjesLCwsLCwsLCw3tiw1N/i5OHj4+fp6+7w7OjesLCwsLCwsLCw3NmwsOTi4+Tj5+jr7O/w6+jesLCwsLCwsLCw3NzesOPj5OTn5unq6+/v7ujesLCwsLCwsLCw3t/f3uDj5uTm5Ofp6u7u7ebesLCwsLCwsLCw3N7e4t/j4+To5Ofp6+zt7ejgsLCwsLCwsLCw0Nng4OLk5eXo5+fp7e3u7efesLCwsLCwsLCw0t3f2+Lj4+bk5efo7evt6ubdsLCwsLCw1bCw1tjf4d7f4uXm5+jo6+/v7+bdsLCwsLCwsLCw2Nvf39zg4ePl5ejq7e/v7ejesLCwsLCwsLCw1tvf3N/g4+Xm4ubq7O7w7OXesLCwsLCw1bCwsNna0d7h5eXm5Ojq6+3v7+XesLCwsLCwsLCwytvR3Nvi5OPk5unp6u/v7+bdsLCwsLCwsLCwsNqw3bDe5eXn5ujr7e7w7+bfsLCwsLCwsLCwsNew3N7e3+Pl5+jo7fDu7ObdsLCwsLCwsLCwsLCw2uDg4eHj4ubo7O3u7ebdsLCwsLCwsLCwsNrY1+Df4uPj4uPq7Ozt6ufasLCwsLCwsLCwsN/hsNzd4uLk4ubp6+zr6eXcsLCwsLCwsLCw2NrfsNfY4d/j4OXn6+rr6+TdsLCwsLCwsLCw2trfsNzf2+Lm5OTm6+vu6ufcsLCwsLCwsLCw1tzbsNTe2uPi4ubo6uvs6ebZsLCwsLCwsLCw1tiwsNba3d/i4uPm6urs7ObdsLCwsLCwsLCwydPXsLDe2+Hi4uTn5+rr6+XasLCwsLCwsLCwsLDZsLDN29zj4uTl6uzt6uPcsLCwsLCwsLCwsLDV2rCw19zj4OPl6Ont6uTZsLCwsLCwsLCwsLCwsLCw4ODk4+Pl6ezu6ubcsLCwsLCwsLCwsLCwsNyw3trh5Obn5efo6eTZsLCwsLCwsLCwsLCw09iw3t/h4+Xl6urr6uDZsLCwsLCwsLCwsLCwsN3c3uPh4uLm6evq5+HasLCwsLCw2bCwsM+w19za3+Lk5OLn6uzt7OjasLCwsLCw27CwsLCw1bDd3uLi5OHm6Ojq6uTasLCwsLCwsLCw3bCw09vc3N/i4eDi6OXq59zYsLCwsLDXsLCw3LCw2LDY3d7h4N7h6Ojr6uDVsLCwsLCwsLCw3MywsNLa2N/k4OLj5ers6OLZsLCwsLCwsLCw3NzPsLDN2eLk4OLj5eno5+HUsLCwsLCwsLCw2t3Y3Naw2eLi4uDj5ejp5uHasLCwsLCwsLCwsM7YsLDd3uHg4ebn6Ozs6OLZsLCwsLCwsLCwsLCwsNbg3+Lj4uXn6uzq6uXXsLCwsLCw2LCw0bCwsLDf1ODg3+Pl5uzt6+bWsLCwsLCw1rCwsLCwsNjc3d7h4uLj6Ovu7OTZsLCwsLCw2rCw2bCwsLDbsOHh4OLl5+jr6OLYsLCwsLCw2rCwzrCwsLDT1uTf4ODl5uns6OLbsLCwsLCw3bCwsLCwsLCw3Nzh3eLm6Onr6uXYsLCwsM2w27CwsLCwsLCw3+Db4Nnl5ebp6eTZsLCwsLCw3rCwsLCwsLCw4N/f4eHj5eHr49/XsLCwsM6w37CwsLCwsLCw2dzf2+Hi4ubq6ODTsLCwsLCw4LCw1bCwsLCwsN/f4ODl5Obm6ODYsLCwsLCwsLDX1NnV1bCw2NDZ4ODi5+Lq5uPYsLCwsLCwsLCw1d2wsLDW2uDf39/m5eTp5uLbsLCwsLCw0LCwsN7asLDg3uHh3+Ll5ubp5OLasLCwsLCw17DY1ODZsNre3d/c4OHk5efr5eLZsLCwsLCw07DY0N3eybDe1+Hd4N/k5Ofp5dvZsLCwsLCwsLCw2NvesLCw39/d3t7k4ufo5uDYsLCwsM+wsLDU19ywsLDW3ODi4Nvl5Obk5ODZsLCwsLCwsLDcsNuwsLDd39zc3dzj4uXn5OHYsLCwsLCwsLCwsLCw1rCw4dyw4N3d4uLm5+LXsLCwsLCwsLCwsNSwsLDX3NWw3Nmw4eTj3+HQsLCwsMuwsLCwsLCwsLDe0rCwsNDX283gsLDVsLCwsLCwsLDQsLCwsLCw2dyw0tzbsN7i4NbQsLCwsLCwsLCwsLCwsLCwsNzd4N6w3t7fsLDOsLCwsLCwsLCwsLCwsLCw3tzb29Pf4eLf39vRsLCwsLCwsLCwsLCwsLDV3dqw3LDf4N/l3rDCsLCwsLCwsNqwsLCwsLCwsNyw3d3g3uLe37DPsLCwsLCwsNmwsLCwsLDY09uw2+Dk4uTk5ODQsLCwsLCwsNawsLCwsLCw1bDT2bDh5ODj3bCwsLCwsLCwsNqwsLCwsLDWsLCw2tze3dng1rCwsLCwsLCwsNuw17CwsLDesLCwsNzg0t2wsLCwsLCwsLCwsLCw3LCwsLCwsNywsNrc5ODjsLCwsLCwsLCwsLCw2rCwsLCwsLDasN3d49ywsM6wsLCwsLCwsLCw2rCwsLCwsLCwsLDUsOLisLCwsLCwsLCwsLCw27CwsLCwsN/b3Nve497h4NvPsLCwsLCwsLCwsLCwsLCwsN6w3dTc3+Tl4t3QsLCwsLCwsLCwsLCwsLCwsLC02LDW3+Tg3dzOsLCwsLCwsLCwsLCwsLCwsLCwt7De3rCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2rDV27CwvdiwsLCwsNCwsLCwsLCwsLCwsLCwsNO6vd/jsLCwsLCwsLCwsLCwu7CwsLCwsLu31tW/29uwurCwsLCwsLewsLCwubCwsLCw3NuwsNHd2r7VvbCwsLCwsLCwsLCwsLCwsLCwsNmw2Mva3uDjsLCwsLCwsLCwsLCwsLCwsLCwsMzb2tvcsNWwsNTPsLCwsLCwsLCwsLCwsLCwytbf19Pf4bDn2rCwsLCwsLCwsLCwsLCwsLCw4Nvg3uHa4OPm3rCwsLCwsLCwsLCwsMqwsLCw2tbb3dGw4LDc4LCwsLCwsLCwsLCwsLCwsLCw2tqw1tjd4bDe37CwsLCwsNSwsLCwsLCwsLCwsNTb3tfX3+Dc3bDEsLCwsLCwsLCwsLCwsLCwsNjV29TQ3bCw2LCwsLCwsNiwsLCwsLCwsLCwsNuwsLDcsN6wsLCwsLCwsLCwsLCwsLCwsLCwsNvd29rb3tywsLCwsLCwsNewsLCwsLCwsLCwsODb3NjW4Nyw19nTsLCwsLCwsLCwsLCwsLCwsNza0bDVsLDd3dbPsLCwsNiwsNuwsLCwsLCw293R3LCw27CwsLCwsLCwsLCwsNawsM6wsLCw2drbsLDd3d3e2bCwsLCwsLDBsLCwsLCwsNawsNfcsNje1rDYsLDGsLCwsLCwsLCwsLCwsNiwsLCwsNrf3bCwsLCwsLCwsLCwsLCwsLCwsLCwsNPUsNqw3LCwsLCwsLCwsLCwsLCwsLCwsLDSsNzb3bCw17CwsLCwsLCwsLCwsLCwsLCwsLCwsN3f3dKw0tawsLCwsLCwsLCwsLCwsLCwsLCwsN/esLDX17CwsLCwsLCwsLCwsLCwsLCwsLCw2N2w1Niw17CwsLCwsLCwsLCwsLCwsLCwsLCwsNaw1dzd3OGwsLCwsLCwsLCwsLCwsLCwsLCwsNqw186wsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1dvY3LCwsLCwsLCwsLCwsLCwsLCwsLCwsNvIsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2rDZsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1LDVsLCwsLCwsLCwsLCwsLCwsLCw0rCwsLCwsNDa3LCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsODdsNmwzLCwsLCwsLCwsLCwsLCwsLCwsLCwsNuwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM+w2dWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDa2trO296wsLCwsLCwsLCwsLCwsLCwsLDXsNnR3bDZydiwsLCwsLCwsLCwsLCwsLCwsLCwsNjV19LZ3LCwsLCwsLCwsLCwsLCwsLCwsLCwsNiw1tiw3LCwsLCwsLCwsLCwsLCwsLCwsLCw3N7e1rCwz7CwsLCwsLCwsLCwsLCwsLCwsLCwsLDa2rCw3eDk2tiwsLCwsLCwsLCwsLCwsLCwsN3Y29ne4eCwsLDQsLCwsLCwsLCwsNiwsLDOsNvSsLDe3uTe3bCwsLCwsLCwsLCwsNWwsLCwsLDXsNbesLDhsLCwsLCwsLCwsLCwsNWwsLCwsNWwsLCwsLCw3LCwsLCwsLCwsLCwsNGwsLCwsNSwsLCwsNiwsLCwsLCwsLCwsLCwsLCwsLCwsLDS29ewsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1tmwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw07CwsLCwsLCwsLDRsLCwsLCwsLCwsLCw17CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNqwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1tmw3LCwsLCwsLCwsLCwsLCwsLCwsLCwsLDY1dTRsLDfsLCwsLCwsLDTsLCwsLCwsLCwsLDXsNKwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsN2wsLCwsLCwsLCwsLDcsLCwsLCwsLCwsLCw2bCw37CwsLCwsLCwzbCwsLCwsLCwsLCwsLCw2bCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDQ4LDa2duwsLCwsLCwsLCwsLCwsLCwsLCwsLDa29DZ2bDdsLCwsLCwsLCwsLCwsLCwsLCwsLDPsLCwsLDXsLCwsLCwsLCwsMuwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDEsLCwsLCwsLCwsNqwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw2M6wsLDZsLDQsLCwsLCwsLCwsLCwsLCwsNjb19Ow3LCwzbDSsLCwsLCwsLCwsLCwsLCwsNvb2t3f3bDisLDQsLCwsLCwsLCwsLCwsLCwsLDX297e3t3k5bCwsLCwsLCwsLCwsLC6sLCwsNSw29rav77b4rC6sLCwsLCwsLDcsLCwsLCwsLCw1ry+sN+w1rCwsLCwsLCwsLCwsLCwsLCwsNqw1LCwsLCwsLDQsLCwsLCwsLCwsNewsLCwsLuwsLCw2rDfsLC2sLCwsLCwsLCwsLqwsLCwsLC717Db48G7sLDNsLCwsLewsLCwsLCwsLCwsLu93LDcveDj473PsLCwsLCwsLCwsNKwsLCwsLyw1rC92NzlvtrTsLCwsLCwsLCwsLCwsLCwsM/Y27fQsOSw4LDOsLCwsLCwsLCwsLCwsLCwuNXb1Nrc2ebf5rDSsLCwsLCwsLCwsLCwsLCwsNmw37DXt7fAsLjRsLCwsLCwu7CwsLCwsLCwvtXTsNjZ4OTlsLDQsLCwsLCwsLmwsNawsLCwsLC309vc093BvdrVsLCwsLCwsLCwsNuwsLCwsNuw1t/e3t/B38DYsLCwsLCwsLCwsLiwsLCwsNjd393g4OTh1NLVsLCwsLCwz7CwsLCwsLCwsNq33eDh4ejm5bDSsLCwsLCwsLCwsLCwsLCwut7c2Nzc1uHk377VsLCwsLCwsLCwsLCwsLCw2LDVsLzc4LDhwNqzsLCwsLCwsNCwsLCwsLCwsLDZvLDb1+Dd3rDTsLCwsLCwsLmwsLCwsLCwsLzW29jd4eHd5N/NsLCwsLCwvLCwsLCwsLCwsNmw29fg5ebm4eDXsLCwsLCwsLCwsLCwsLmwsL2+1t7d4trf4dvSsLCwsLCwsLCwsLCwsLCwsNu919uw2bDa3dfVsLCwsLCwsLCwsLCwsLCwsOC729nc3sDh49vWsLCwsLCwsLCwsLCwsLCwsOHc393f4Obl49vXsLCwsLawsLCwsLCwsLCwsN+82t3h4eLjvt7XsLCwsLCwsLCwsLCwsLCwsN+w2t/e17DX4LPWsLCwsLCwsLCwsLCwsLCw0N3X1+Hd37/l4tXSsLCwsM+w1rCwsLCwsLCwsNDc273e3eLiwdPTsLCwsMiwsLCwsLCwsLCwsNOw3t3h1dfk4dewsLCwsNawsLCwsLCwsLCw2N+w1dqw2+CwsLDOsLCwsLDWsLCwsLCwsLCw2N3a29iwsLCwsNrQsLCwsNSwsLCwsLCwsLCwsOKw1drY19yw3LDOsLCwsLCwsLCwsLCwsLCwsNiw2Nyw3New3NzSsLCwsM+wsLCwsLCwsLCwsN/e19nYsLCw3bDTsLCwsLCwsLCwsLCwsLCwsN/g4c7f4eLi4N7TsLCwsLCwsLCwsLCwsLCwsNnd1eHd3+Ti3tfPsLCwsLCwsLCwsLCwsLCwsN3csNjh3eDh3tzOsLCwsLCwsLCwsMqwsLCwsNawsLDd3LDP4+LUsLCwsLCwsLCwsLCwsLCwsLDe3Nvc4t3g4tnSsLCwsLCwsLCwsLCwsLCwsNTe2bDd3daw29XTsLCwsLCwsLCwsLCwsLCw2c+w19/g3+Lc3tbWsLCwsLCwsLCwsLCwsLCw3NvV1uHf3+Pm4t/XtbCwsLCwsLCwsLCwsLCwsNqw2LCw1uLe4dzWw7CwsLCwsLCwsLCwsLCwsLDe1MvW2ePn5N3TwrCwsLCwsLCwsLCwsLCw2N7h3t3c4N3c4NzUsMOwsLCwsLCwsLCwsLCwsNLb4N3Y2+Lm3tXVsMGwsLCwsLCwsLCwsLCwsNzb3t/Vws3k4uDSwb+wsLCwsLCwsLCwsLCw1tvf3tnh4uHh4dzVx7CwsLCwzrCwsLCwsLCw1bDd3tHh3d6w49rTxbywsLCwsLCwsLCwsLCwsODa2tng4eLi39zVsMWwsLCwsLCwsLCwsNWw193A3uDi4eTg5N3ZvMOwuLCwsLCwsLqwsLCwsN3e4N/j5Nzg4d3XxLCwsNCwsLCwsNGwsLCwsN+w1Nzi4+Cw2djXxrCwsLCwsLCwsLCwsNKwsNfc2tvg4eXd49rYx8WwsLCw2bCwsNiwsLCwsNvd1N3l4ePm5eHZu8ewsLCwsLCwsNqwsLCwyt3e3OHi4+bl5eHYv8WwsLCwsLCwsNuwsLCwsODi4ODg4uTi5tvVxcKwsLCwsLCwsN/bsNzc3eHf39/k4+Xm4t/V' },
  water: { gait: 'walk', steps: 20, frames: 244, spread: [28.5, 31.7, 32.4, 31.9, 35.7, 36.8, 36.6, 36.9, 37.0, 37.1, 35.1, 38.0, 38.7, 36.3, 32.7, 31.2, 29.7, 29.7, 31.9, 30.6, 30.3, 27.8, 29.7, 31.7, 33.0, 28.8, 32.7],
    db: 'sLCwsLCwsLCwsLCwsNDc3t/huePcurawsLC1xMWwsLDV27Sw29bdtbTe37ewsLW6urCwsLCwxMuwsLCw27PZ3N3f2Nzd2bC3uLnd4LCwvN2wyrCwsLCw2dXb3N/i3+Ll4uLk4uXj4uXl4efgybCwsLCw3NTa2+Hk5Ovu7+rs7u3t7fH3+O3nsLDHsrCw2rTd2uLj5e3w8uvv8vPu8vX6/vPusM3OsLCw2tDc4OHk4+zw8O/y8/Px8PX7//TxsMrOsLCw2bXd3t/k5env8Ozy8/Ls8PP7APPrxbDNsLCw19nc2N3h3+nw8Ovt7+/u7/P7//PqyMnOsLCw1NnYsNvg4OXq7ezs7e7t6/D2/PDnwM3NsLCw09TNsNnf4uHp7uvs7O7t7O72+PDmsMzOsLCwtdjWsN3b4uPp6ers7O3u7fD1++3msMXRsLCw1dOwsN+03uTq5+nv7e7w7/D3+e/lsM7OsLDT3bSw0+C04eXm6Orx7fX07/P1+u3oyMrOsLOw3c7Z1eHd3+Tn7Orv8PLy8fH3+u3pyc7OsLCw3LPb2OLd4ubp6+rs7/Px8fP6+vDpsLDMsLPY29ba3OHi5Ovt7Ozv8e/v8PT5/PDosNCysLCw3LHW2uHi5ejp7u3y8e7t7vP5/fDnsMjLsLDS2tjWsuLg4uXo6evz8u7v7fP4+/Hnvc7KsLC12raw2eDe4Obo6+3q7e3s7PT1++/msMqxsLCw2LbQ3OPg4ubm6+rs8O7s6/D2+fDksM+wsLDXtNq22uPg4+jo7urp7+3s7vD1+e7lsLCwsLDL0trc3N/i4Obr6erp7Ozs6/D09+3ksNDKsLCwz9nX297g4d/r7Ovr7ezq7e/z9evmsMuwsLDS1dmys9ze4OPn7enr7+7v7vDz9u3mw9CwsLCw19Ow2N7R4OLo7erp8O7t8O719u7nsMy/sNGwtNSx3eCw4eTp6+rr7+7t7O7z8+7lsNCwsLDVzLS12+Cy4uPr7Ojs7e3u7e7z9urmsNDHsNGwsLPZ2eDY4eTp6+nr7u/u7u/19uzksNCwsLCw1tLX3N/c2+Tq6uru7fDx7/L29u3ksMuwsLDQ2rKwsN3Z3eTq6ejs7O/u7u30+OvjsNDMsLDU2dKwsN6w1uTm5+jt6+rs7O709unhsNGwsLCx2LawsNy12+Tp6Orn7O3t6u709uvisMzGsLDY0rCwsN20tOPo6ujp7Ozt7O309+3isMuwsLDWsLWwsNzateHm6ejm5+zq6u3y9uvhsNDIsLDTsLCwsNrb1+Ll6ubr6+rq6Ozz9OfcsNPIsLDYsLCwsNrf3uDh6Ojq6efn6ury9unfsMywsLDWsLGwsNvht+Dg5+bo6Onm5+ry9OrdsLCwsLDXsLCwsN7ZsODj5ujq6Orh6urv8+fdsM7OsLCwsLCwsN3Y1uLh5OXk5ufo6Ovv8erdsNSwsLCwsLCwsNywteDi4+bn5Orp5+vw9OnfsMywsNPRsLCwsNnYt+Le4uPm6uvo6ezz9encsMuwsNGwsLCwstTe1uLj4uTr6unj6Orv7+nfsM2wsNSwsLDPsLfV2+Dk4+Xo5+fl5+nu8ObYsNOwsNKwsLCxsNTa3Nzj4+Lp6enk6Orx8+fesNGwsNewsLDWsNm1397X5uTm6Ofn6Ort7efasM6wsNWwsLC0sNuw3OLg5efl5uHp5unt7+bdsNKwsNaw0rCwsNqw2t7h4uTo5eLh5+fv7uPdsNOwsNSzsLCwsNncsNrg4eTj6Obk5+ju7eTgsNCwsLOwsLCwsNvbsNrg3uHh4ubh4+fs7d/esM6wsNPPs7CwsNzXsN/h4d/k4+Pg4uru7+XesNOwsLDXsLCwsNjb1N7j2N7i4d/k5Onr7OLbsNOwsNeztrCwsNLY1Nvb497j1d3j4+fs8ebasMuwsM3atrCwsLSw2N3b5eDk2ubi4ebt7+fZsM3PsNTVtbCwsNrTsNrV5eHj4+Di4eDq7OHXsNKwsNTYsLCwsLXUsLTf4N/i4d7j5OPs7+XXsNOwsNTZsLCwsLDWsdXd2tzh2uPf4OLo6d3XsMzSsNXTsLCwsLDXsLTZ2tza1+LZ4eDj69nYsM2wsNbYsLCwsLKwsN2w1t3fsOGz29zn6N/ZsNCwsLTVsNKws9mwsN3P39zd3trj29vn6eHasNLOsNaxsM6ysLSw2tjQ3Nzh39/j4tzo69zdsMuwsM7TsLCzsLCxuNvW39zV3t/f39/o5ePXsM+wsNew0bCwtrCwsNnbud2w293e2drmsN7bsMvMsMvRsLCysNOwsNng39ra3uHgt+Ho6d/ZsNLDsNe2sLDWsNjWsNvi39zi3+Hg4ODp693esM6wsLCx1bDWsNjUsNzh3eDk3d7e4N3r4+PasNDLsNew17DVsLCxsN/c4t7h4LDg3dro8OXdsMywsLDX0bDXsLC0tN7f1rDb29yw3d3l6uDYsNLFsNfOsLDVsLCwsNrgtd3g493V3ODp6eHTsM+ysLKwsLC0sLCwsNqw2Nvf2uPf4d/qsOCwsNHBsNS007CwsNKwsLC33OC34OLd3eDlvbCwsM7MsLCwsLCwsNKwtrDh3Nuw2+HhutzlsLDOsM/OsLPSsLCwsLSwtLDf3duzsLDa3+PqvLW1sM7PsLCwsLCwsLCwsd22sLewsLPe3eLm593XsNHOsLLWsLCwsLOwsNndsLSwsN204eDp6d3bsNGwsLC0sLCwtbCwsNba2+DYuLjg4eTo7+bZsM3QsLGwsLCw1LCws9TZsNTe4tm4vbfk8LvbsMzKy7TYs7OwsLCw09fc4Lfc3uDV2+To6bDbsNCwsLGysLGwsLCw0Le139y4sN6wuN/m6d/asNLKsLXWsLCwsNew1NuwsbCw3uDZudrr7+bfsM3QsLDYsrDQsNWxsrDW2bCwtd+23bbn6uLcsMiwsLa0sLDVsNLZ1LDat7OwsLCw4eLg7uTesNCwsbDTsLTWsNbNtbDbsLCwsLGw4+Lp7uHdsNHRsLXVsLKzsLKxsLC01LCw2eC42tfm5N3bsMawsLDNsLGwsLCwsLaw3bG0sOCw3t3fuLDcsMvJsM7VsLCw2LCwsLSw4LCwtbCw4LnjvbDWsM7RsM6wsLCwtLCwsLDb27WwsNyw29y84rDbsM6wsLCwsLCwsLCw1LCysLfc49614N3h5LbVsLCwsLOwsLDNsLCw1rC0293et7Hd4OS5sNvWsM3OsLCwsLC1sLCw2LDe2rDjuN/b2+Pf5LC1sNCwsLSwsLDVsLDU2rDd3d3h2eHX4eTk496wsMuwsLCwsLCwsLC0t9bYuNe25Ofj5+To6eTasMzJsLCwsbC0sLDc3NzX2LTc6eDj4Ors67WxsMmwsLCwtLCwsLCwzrDasLDh4dre4uXpsNq2sNGwsLCwzrCwsLCw2tiw3bDg49+23+XqsLC3sMuwsLDRz7GwsLLczdDUsNvY4+Pd3t7psLDWsMywsLDUs7CwsLCysLC52Nyw4t3c4OHqsN/YsMuwsLCw1bCwsLCwsrLZsNiwsOXf4eHosNq0sNCwsLDS1bCwsLCwttfb292wsrjh4uXm4+DXsM2wsLC21rCwsLDVstreuNmwuuDf6Ono5t6wsMewsLDN2rCwsLCzsNjW3dawsOTi5+fo7OOwsMmwsLDT2LCwsMqwsLDg3dqw2OHi4ufq4tqwsMewsLCw07DUsNOw2tXg4uDZ3uTh4eTm3rDXsM6wsMzR1LHZsLDM2t3d5Lvd4bvj5efq6eDXsMuwsLDQ1bDbsLCw3dfT293huuHj4+Lq6+DVsMywsLCw1LTdsLCw39rZ4rDh3eLh4+K8u7awsM2wsLCwybTds7Cw3dbd4t3k4N+53+LnvNjNsM2wsLCw1c/csLCw1bDa4t3j5uDh3ePk6N/XsNCwsLCwsLDasLCwsNjg49ni3N7f3uWw6OHTsNOwsLCwsLDZsLCwsNzd3+Tl37Dg4ODk6+PcsMywsLCwsLDXsNPZsN/c3t/e37Dc3OHp2t/YsM+wsLCwsLCwsNnd2N3h4uTh5eXZ4OHm597asNLMsLDIsNOwsNTb2NXb3taw4t7b1eTk6t/XsNSwsLC0sNbZsLDbsLDZ3N7esrjTuOPo6dywsLCwsLDXsLPZsLCzsNTc2LCw27CzsN3fsLnYsMvIsLCwsM7YsLDbsLDd2tmwsLCwsLDisNywsLCwsLDWsLDXsLDX2NbY39jZ3rCwsLDlsLDTsNLKsLDY1LDasLDY19rc4N7ZsLCwsNrfsLDQsMrKsLCwsLDasLDX1dTbsN6wsLCw1t6wsLCwsLCwsLDbs7DZsLDS2bC228+wt7O22tvpsOGwsLGwsLDSs7DXsLCwsLC3td214dSw2t3l8NywsLCwsLG2s7DZsNOwsLKw3dywsN+wsLDi7NmwsNGwsMfZsLDZsLCwsLCw27DdsLCwsLDW6d+wsLCwsLDUsLCwsLCwsLCwsLDSsLCwsN6wsN6wsNGwsLCwsLCw09mwsLCwsN6wsLDJsNWwsNLVsMSwsLDZsLDQsNmwsLCwsNuwsLDbsN2wsNuwsNKwsLDTsLDYsNawsLCw1N/isNuwsOHk6N3dsLCwsLDQsLDYsLCwsLCwsNrbsLCwsN+w2t6wsM+wsLDasLDbsLCwsLCw2Njd2dbQ3uHjsLDYsM6wsLCwsLDYsLCwsLDasNvisLDJsLDl7rDasMuwsLDVy7DWsLCwsLCwsLDesLDesOTg6bDRsLmwsLCwx7CwsLCwsLCwsLCwsLDdsODosLCwsMqwsLCw0bCwsLCwsLCwsLCwsNmw3d7l6bCwsM6wsLDa1LCwsLCwsLCwsLCw4c2w2bDq47CwsL+wsLDa1LCwsLCwzrCwsNGwsLDasLCwsLCwsLCwsLCw07CwsLCwsLCw0NjcsN+wsLCwsLCwsMywsLDZsLCwsLCwsLDc1LDNsN2wsLCwsLCwsM6wsLCwsLCwsLCwsLDdsLCwsLCwsLCwsLCwwLCwsLCwzLCwsLCwsLCwsLCwsLCwsNqwsLCwsLCwsLCwzbCwsLCwsLCwsLCwsLCw17CwsLCwsLCwsLCwsLCwsNCwsLCwy7CwsLCwsLCwsLCwsM+wsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMqwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDbsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws7C0sLCwsLCwsLCwsLCwsNCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMiwsLKwsLCwtLCwsLCwsLCwsLCwsLCwsLCwxLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMawsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLOwsMywsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCysLCwsLWwsLCwsLCwsLCwsLCwsLWwsLC6sLCwsLGwsLCwsLCwsLCwsLCwsLC0sLCwsLCwsLCwsMywsLSwsrCwsLCwsLWwsLWwsLCwsLCwsLCwsLCwsLCw2bCwsLCwsLCwtbawsLqwsLCwubCwsMqwsLCw2LCwsLCwsLCwsLCwsLCwsLCwsLCxsLCwsLCw1rCwsLCwsLCwsLCwsLCwsLCwsLCwsMqwsLCwtbCwsLCwtLCwsLWwsLCwsLCwsLCwsMHMsLCwt7CwsLCwsLCwsLCwsLCwsLSwt7CwsLKwsLCwtrCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCw1LCwsLCwsLCwsLCwsLCwsLCwsLCwsLHOsLKwsrCwsLCwsLCwsLCwsLCwsLCwsLC1sLCwsLCws7CwsLCwsLCwsLCwsLCwsLCwsLCwsLOwsLGwsLCwsLCwsLCwsLCwsLCwsLCwsLCxsLCxsLCwsLCwsLCwsrCwsLOwsLCwsLCwsLCxsM+wsM2wsLCwsLCwsLCwsLCwsLCwsLCwuLCwsLCwsLCwsLCwsrCwsLCwsLCwsLCwsLCwsLWwsLSxsLWwsLCwtrCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwt7CwsLCwsLCwsLCwsLCwsLCwsLGwsLawsLCwt7CwsLCwsLCwsLCwsLCwsLCwsLCysLCwsLCw1LCwsLCwsLCwsLCwsLCwsLCwsLSwsLWwsLCwtrCwsLCwsLCwsLCwsLCwsLCwsMmwsLCwsLLJsrCwsLCwsLCwsLCwsLCwsLC0sMewsLWwsLOzsLCwsLCwsLCwsLCwsLCwsLC0sMewsLCwsLKwsLCwsLCwsLCwsLCwsLCwsLqwsLSwsNWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM2wsLC2sLCwsLSwsLCwsLCwsLCwsLCwsLCwsMywsNawsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMfEsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLOwsNOwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLOwsLCwsLCwsLCwsLCwsLCwsMuwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMWwsLCxsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLGwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMzNsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM+wsLCzsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLDMsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCysLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM+wsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCxsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCysLSwsLCwsLOwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM6wsLCwsLCwsLCwsLCwsLCwsM6wsLOwsLCwsLOwsLCwsLCwsLCwsLCwsLCwsLCxsLCwsLCwsLGwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMmwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNKwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsMWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM+ws7CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM6wsNGzsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLC1sLCwsLCwsLCwsLCwsLCwsLCwsLCwstWwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNGwsNOysLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCzsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLSwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLKwtbCzs7CwsLCwsLCwsLCwsLCwsLCwsLCwsNKwsLKysbCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsbLRtbCw17CwsLCwsLCwsLCwsLCwsLCwsLCwsLC3t7CzsLCwsLCwsLCwsLCwsLCwsLCwsNCwtNCw2bC2s7CwsLCwsLCwsLCwsLCwsLCwsNKwsLC12rC2sLCwsNSwsLCwsLCwsLCwsLCwsLCwsNS10rCysLCwsLOwsLCwsLCwsLCwsLCwsMqwsLDUsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNKw0bDPsLCwsLCwsLCwsLCwsLCwsLCwsLCwsNCwsbCxsLCwsLS0sLCwsLCwsLCwsLCwsLCwsLCwsLDWsLCwsLCwsLCwsLCwsLCwsLCwsLCwsM6w1bCwsLC0sLCwsLiwsLCwsLCwsLCwsLCwsNSwtbCzsLC3sLCwsLCwsLCwsLCwsLCwsLCyx9CwsLC2sLDY0rCwsLCwsLCwsLCwsLCwsLKzyrCwz7CytLDZtrCwsNWwsLCwsLCwsLCwsLCwy9Cwx7Db17Da3LCwsLCwsLCwsLCwsLCwsLCwydfM17DR27Da1rCwsLDWsLCwsLCwsLCwsLCwsNHOsLDZsLDT1rCwsLDTsLCwsLCwsLCwsLCwzrDEsLDasLCw0tWwsLDcsLCwsLCwsLCwsLCwytHL1s7csLCwsNuwsLCwsLCwsLCwsM+wsLCwz9fSsLmzsLC2sNy0sLCwsLCwsLCwsLCwsLCwy9DPs9S30LCzsN3Wzd6wsLCwsLCwsLCwsLCwsLDMsLjYuLCwsN223LawsLCwsLCwsLCwsLCwzNHUsNWwuLOwsNu23Ni0sLCwuLCwsLiwsLCwsdjSsLfbt7WwsNK3sLrcsLCwsLawsLCwsLCwz9CxsNW41rW1sLewsNm7sLCwsLCwsLCwsLCwsrDUsLS219XXsLKwsLW4sLCwsLCwsLCwsLCwsM/TsNPS1rXYsLaw0bCwsbCwsLCwsLCwsLCwytewsLC12bPctLWw2rC2sLCwsLOwsLCwsLCwsNLRsLCw3bDbs7Kw37i5t7CwsLCwsLCwsLCwzbC1sLCw37O5srew293dsLCwsLCwsLCwsLCwy8zKsLCw39TXuLmwsN6z2LCwsLCwsLCwsLCwy9nKsLCw3NCw2d7U3tqwsNqwsLCwsLCwsLCwxdOwsLDV3bDS393asLDdsNuwsLCwsLCwsLCwsLCwsLDS3rCw3rDZsLCwsLCwsLCwsLCwsLCwydawsLCw3LCw4LDZsLDcsLCwsLCwsLCwsLCwydmw2LCw3dqw3dXZsLCwsLCwsLCwsLCwsLCwydSwsLCw3dGw29mw1bDdsLCwsLCwsLCwsLCw' }
};
if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.FOOTSTEP_PROFILES; }

//core/texture/Footstep — a footstep, synthesised from what the foot and the ground are made of.
//
//WHY SYNTHESIS. A footstep library is surfaces x gaits x footwear x body weights, and every one of them needs
//several takes or a walk turns into a drum machine. The world already knows what each surface IS (a-faraway-land's
//movement table: restitution, squish, sink depth, suction) and the walker knows its weight, its speed and whether
//it is wearing shoes. So, like WaterSplash and WindCreak, a step is synthesised once per kind into an AudioBuffer
//(a few variants each, seeded) and played as an ordinary one-shot. Recordings stay the better sound wherever
//someone has made one: callers use this where they have none.
//
//WHAT A STEP IS MADE OF: SHAPED NOISE, NOT TONES. The first version built hard floors from ringing modes and
//grains from tiny decaying sinusoids, and every one of them read as something else (Dante, 2026-11-03: "water
//dripping on hollow plastic", "a bamboo pipe", "an ice cube in a glass", "a candy wrapper", "chiptune sand",
//"boiling grease"). Ground does not ring: what a foot makes is AIR pushed out from under it, the GIVE of foot and
//ground spreading that out in time, and whatever the ground is made of moving (grit scraping, stones knocking,
//sand settling, leaves snapping, mud closing back). So every part below is filtered noise with an envelope;
//the only tones left are the ones that are really there: a wooden floor's flex, a creak, bubbles in mud and water.
//
//THE STEP. A foot does not land, it rolls: heel strike, roll, toe push-off, heelToToe apart (~110 ms walking,
//~45 ms running: forefoot first, push-off the stronger). Under it, the BODY: the walker's weight arriving through
//the leg as a low thud whose pitch falls and whose share grows with mass, and the AIR pushed out, more and lower
//for a bigger foot. The ATTACK is the give: a shoe on stone pushes the air out at once (under a millisecond), bare
//skin or a ground that yields spreads it over several (squish, moss, soft earth: slower still). A landing's impact
//speed sharpens the attack and adds energy; the walker's weight sets how much air moves.
//
//  hard      stone, rock, concrete, tile, ice: a deep, dry contact (no ring: a mountain does not resonate) and, in
//            shoes, the dust and grit of the sole scraping; barefoot, a low slap of escaping air and no high end.
//            Ice: as stone, smoother (no grit), with a faint liquid edge. Metal (a grate, a plate) does ring.
//  wood      a board FLEXES: a low, broad resonance under a softer contact, and now and then a creak, likelier the
//            heavier the walker.
//  granular  gravel: clean clicks of grit plus the lower knocks of bigger stones rolling. Sand: a hiss that keeps
//            re-settling after the foot has landed. Snow: a compression crunch, deeper and longer the further the
//            foot sinks. Leaves: crisp snaps of dry leaves breaking over a smooth paper-on-paper rustle.
//  soft      grass: the wisp of blades parting (smoother on bare skin); soil: a low, soft thud with a little
//            crumble; moss: almost nothing, it swallows the step; mud: the plunge, big low gloops of air escaping,
//            the mud closing back, and the suction as the foot lifts (stickier barefoot).
//  water     a puddle: a quick slap, discrete droplets, the water closing back. Little hiss.
//
//THE WORLD'S NUMBERS (spec.material, a-faraway-land's resolved movement struct, all optional) refine the class:
//restitution → how lively a hard floor's contact is, squish → how soft the attack, suction → mud's grip,
//sinkDepthM → how deep snow crunches. An unknown surface tag is classed from them.
//
//Pure: render() needs no Web Audio. footstepBuffer() wraps it in an AudioBuffer. LEVEL is the caller's: render()
//normalises to a 0.9 peak and level(spec) says how loud that step is next to others (surface, footwear, weight).

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  var F = {};

  //surface tag → class (a-faraway-land's surfaceType set; 'default' is ordinary ground)
  F.CLASS = {
    rock: 'hard', stone: 'hard', ice: 'hard', metal: 'hard', tile: 'hard', concrete: 'hard',
    wood: 'wood',
    gravel: 'granular', sand: 'granular', snow: 'granular', foliage: 'granular', leaves: 'granular',
    grass: 'soft', soil: 'soft', moss: 'soft', mud: 'soft', default: 'soft', dirt: 'soft',
    water: 'water'
  };
  //How loud each kind of step is next to the others (a PEAK gain: every render is peak-normalised), for a 70 kg walker
  //in hard-soled shoes. Wood, gravel, snow, mud and water are what LISTENERS chose while walking: Turchet, Moffat,
  //Tajadura-Jimenez, Reiss & Stockman, "What do your footsteps sound like? An investigation on interactive footstep
  //sounds adjustment", Applied Acoustics 111 (2016) 77-85, Table 3: the mean peak level each was set to, re dress shoes
  //on concrete (= hard, 1.0): wood +0.9 dB, gravel +3.85, snow -4.2, mud -5.6, water -7.1. (Their spread between
  //listeners is wide, SD ~7-12 dB: these are means.) The rest were not in the study and keep their earlier values.
  //IN A WORLD (David, 2026-11-09: "the gravel and rocky bits often times are a bit loud in comparison and
  //distracting"): the study's listeners tuned steps while attending to nothing else; walking through a world they sit
  //under it. Gravel back to its level before the study (0.85, was the study's +3.85 dB), rock a touch under paving.
  //Then, in a desert world, gravel was still "way too loud compared to the others. It needs to be much softer": a dense
  //crunch carries far more energy than one thud at the same peak (measured, K-weighted, as a world plays it: gravel -20
  //LU, rock -23, sand -26, soil -29). 0.38 (-7 dB, ~-27 LU) was a touch far ("might be a little bit louder?"): 0.5,
  //~-25 LU, between rock and sand.
  var LEVEL = { hard: 1.0, rock: 0.8, wood: 1.11, metal: 1.0, gravel: 0.5, snow: 0.62, foliage: 0.75, leaves: 0.75, sand: 0.4,
                grass: 0.45, soil: 0.45, dirt: 0.45, default: 0.45, moss: 0.3, mud: 0.52, water: 0.44 };
  //A SOFT sole (trainers) next to a hard one on the same ground, from the same Table 3: much quieter on hard floors
  //(concrete -13.9 dB, wood -7.6), a little on aggregates (gravel -3.2, snow -1.4), no difference in mud or water.
  //how far under the mud the puddle's water sits (dB re the puddle's own profile)
  var MUD_WATER_DB = -15;
  //the ramped low-pass on that water: open at the impact, closing to (Hz)
  var MUD_SPLASH_OPEN = 7000, MUD_SPLASH_CLOSED = 1600;
  var SOFT_SOLE = { hard: 0.2, wood: 0.42, gravel: 0.69, snow: 0.85 };

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }

  //A seeded generator, so a variant is the same sound every time it is rendered (mulberry32).
  F.rng = function(seed){
    var s = (seed >>> 0) || 1;
    return function(){
      s = (s + 0x6D2B79F5) >>> 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  //RBJ biquad, in place (the same filter WaterSplash uses).
  function biquad(d, sr, type, fc, q){
    var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), sw = Math.sin(w);
    var al = sw / (2 * q), b0, b1, b2, a0, a1, a2;
    if(type === 'lowpass'){ b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
    else if(type === 'highpass'){ b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    else { b0 = al; b1 = 0; b2 = -al; }
    a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for(var i = 0; i < d.length; i++){
      var x = d[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; d[i] = y;
    }
  }

  //Shaped noise added into d at i0: len s, attack att s (the GIVE: how spread out the push is), then an
  //exponential decay. type/fc/q filter it; fc2 (optional) glides a band-pass's centre to fc2 (a squelch).
  //am (0..1) adds a granular flutter to the envelope (sand, a crunch), at amRate bumps per second.
  function noise(d, sr, i0, o, rnd){
    if(i0 >= d.length || i0 < 0) return;
    var n = Math.min(d.length - i0, Math.max(8, Math.floor(sr * o.len)));
    var b = new Float32Array(n), na = Math.max(1, Math.floor(sr * (o.att || 0.001)));
    for(var i = 0; i < n; i++) b[i] = rnd() * 2 - 1;
    if(o.fc2){
      //a sweep, its filter state KEPT (v7 restarted the filter every ~10 ms: each restart clicked, and soil's sweep
      //came out as gravel, David: "closer to gravel now?")
      glideBP(b, sr, o.fc, o.fc2, o.q || 0.7);
    } else {
      biquad(b, sr, o.type || 'lowpass', o.fc, o.q || 0.7);
      if(o.steep) biquad(b, sr, o.type || 'lowpass', o.fc, o.q || 0.7);   //twice: 24 dB/octave skirts, a grain stays in its band
      if(o.hp) biquad(b, sr, 'highpass', o.hp, 0.7);
    }
    var am = o.am || 0, rate = o.amRate || 120, flutter = 1, target = 1, prevT = 1, step = Math.max(1, Math.floor(sr / rate));
    var decay = o.decay || 5;
    for(i = 0; i < n; i++){
      if(am && i % step === 0){ prevT = target; target = 1 - am + am * 2 * rnd(); }
      if(o.smooth && am){ flutter = prevT + (target - prevT) * ((i % step) / step); }
      else{ flutter += (target - flutter) * 0.02; }
      var env = i < na ? i / na : Math.exp(-decay * (i - na) / Math.max(1, n - na));
      d[i0 + i] += o.amp * b[i] * env * flutter;
    }
  }

  //A damped sinusoid (a board's flex, a body thump, a bubble) added into d at i0. rise: relative glide per second.
  function ring(d, sr, i0, f, decay, amp, rise, ph0){
    if(i0 >= d.length || i0 < 0 || f >= sr * 0.45) return;
    var n = Math.min(d.length - i0, Math.ceil(sr * 6.9 / Math.max(decay, 1)));
    var ph = ph0 || 0;
    for(var i = 0; i < n; i++){
      var t = i / sr;
      ph += 2 * Math.PI * f * (1 + (rise || 0) * t) / sr;
      d[i0 + i] += amp * Math.sin(ph) * Math.exp(-decay * t) * Math.min(1, i / (sr * 0.0015));
    }
  }
  //A bubble (mud's gloop, a droplet): Minnaert pitch for radius r (m), van den Doel's damping, rising as it rises.
  function bubble(d, sr, i0, r, amp, rnd, rise){
    var f0 = 3 / r, damp = 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5);
    ring(d, sr, i0, f0, damp, amp, rise != null ? rise : 0.1 + 0.1 * rnd(), rnd() * 6.283);
  }
  //A creak: stick-slip, a train of tiny jerks at a slowly wandering rate, through the board's band.
  function creak(d, sr, i0, len, rate, fc, amp, rnd){
    var n = Math.min(d.length - i0, Math.floor(sr * len));
    if(n < 32) return;
    var c = new Float32Array(n), t = 0, r = rate;
    while(t < n){
      c[t] += (0.6 + 0.4 * rnd()) * (rnd() < 0.5 ? 1 : -1);
      r *= 1 + (rnd() - 0.5) * 0.08;
      t += Math.max(1, Math.floor(sr / r));
    }
    biquad(c, sr, 'bandpass', fc, 4);
    for(var i = 0; i < n; i++){ d[i0 + i] += amp * c[i] * Math.sin(Math.PI * i / n); }
  }
  //Clean grit: `count` short noise clicks spread by the foot's pressure (heel crowd, toe crowd).
  function clicks(d, sr, i0, iT, count, o, rnd){
    for(var j = 0; j < count; j++){
      var atToe = rnd() < o.toeShare;
      var t = (-Math.log(1 - rnd() * 0.97)) * o.spread;
      var at = (atToe ? iT : i0) + Math.floor(sr * t);
      var fc = o.f0 + (o.f1 - o.f0) * rnd();
      noise(d, sr, at, { len: o.ms0 / 1000 + (o.ms1 - o.ms0) / 1000 * rnd(), att: 0.0002, amp: o.amp * (0.3 + 0.7 * rnd()) * (atToe ? o.toeA : 1),
        type: 'bandpass', fc: fc, q: o.q, decay: 4, steep: o.steep }, rnd);
    }
  }

  //A band-pass whose centre glides from f0 to f1 over the buffer, its state kept (no restarts: restarting a filter
  //every block clicks, and a train of clicks is fizz). In place.
  function glideBP(x, sr, f0, f1, q){
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0, b2, a1, a2, n = x.length;
    for(var i = 0; i < n; i++){
      if(i % 32 === 0){
        var w = 2 * Math.PI * clamp(f0 * Math.pow(f1 / f0, i / n), 20, sr * 0.45) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al;
        b0 = al / a0; b2 = -al / a0; a1 = -2 * Math.cos(w) / a0; a2 = (1 - al) / a0;
      }
      var xi = x[i], y = b0 * xi + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y; x[i] = y;
    }
  }

  //A low-pass that RAMPS: open at fOpen from sample i0, closing toward fClosed with time constant tau (s), its state
  //kept (in place, 12 dB/oct). The splash's bright impact stays; what follows it gets duller and duller.
  function rampLP(x, sr, i0, fOpen, fClosed, tau){
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0 = 0, b1 = 0, a1 = 0, a2 = 0, n = x.length, s0 = Math.max(0, i0 - 64);
    for(var i = s0; i < n; i++){
      if((i - s0) % 32 === 0){
        var t = Math.max(0, i - i0) / sr, fc = fClosed + (fOpen - fClosed) * Math.exp(-t / tau);
        var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * 0.707), a0 = 1 + al;
        b0 = (1 - cw) / 2 / a0; b1 = (1 - cw) / a0; a1 = -2 * cw / a0; a2 = (1 - al) / a0;
      }
      var xi = x[i], y = b0 * xi + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y; x[i] = y;
    }
  }

  //A CRACK in ice (any brittle sheet): a SNAP. Brittle fracture is broadband and over in a few ms, a dry "tk" like a
  //twig, with the sheet knocking dully under it. Not a tone and not a glide: v6's falling sines were "a space phaser
  //from the 70s", v7's falling narrow band "grinding gears on a music box". size 0..1: bigger, duller, more knock.
  function crack(d, sr, i0, size, amp, rnd){
    if(i0 >= d.length || i0 < 0) return;
    noise(d, sr, i0, { len: 0.002 + 0.004 * size, att: 0.0001, amp: amp, type: 'bandpass', fc: (2600 + 1400 * rnd()) * (1 - 0.35 * size), q: 0.45, decay: 6 }, rnd);
    noise(d, sr, i0, { len: 0.0012, att: 0.0001, amp: 0.4 * amp, type: 'highpass', fc: 3000, decay: 6 }, rnd);
    noise(d, sr, i0, { len: 0.02 + 0.03 * size, att: 0.001, amp: (0.3 + 0.5 * size) * amp, type: 'lowpass', fc: 380 - 120 * size, decay: 6 }, rnd);
  }

  //--- STEP PROFILES: surfaces learned from recordings (core/texture/footstep-profiles, baked by
  //for_claub/footstep-demo/bake-profiles.py (local, not in git)). v4 fitted each surface to one number, its A-weighted centroid, and lost the
  //rest (David: stone "wet meat", bare feet "palm fronds", mud "a skin drum"). A profile is the recording's whole
  //shape: 27 third-octave bands x 2.5 ms frames, median over many steps. It is rendered by shaping FRESH noise, band
  //by band, to follow it, so every step is new and none is the recording.
  function decodeB64(str){
    if(typeof atob === 'function'){
      var bin = atob(str), a = new Int8Array(bin.length);
      for(var i = 0; i < bin.length; i++){ a[i] = (bin.charCodeAt(i) << 24) >> 24; }
      return a;
    }
    return new Int8Array(Buffer.from(str, 'base64'));
  }
  function profileOf(id){
    var P = W.FOOTSTEP_PROFILES, p = P && P[id];
    if(!p) return null;
    if(!p._db){ p._db = decodeB64(p.db); }
    return p;
  }
  //Render profiles (summed in power: [[profile, gain dB], ...]) into d from sample `at` (the impact; the profile's
  //10 ms lead-in comes before it). o: { stretch (time), tilt(fHz) -> dB, jitter (0..1 of the step-to-step spread,
  //capped 4 dB), amp }.
  function profileStep(d, sr, at, list, o, rnd){
    var B = W.FOOTSTEP_PROFILE_BANDS, hopS = W.FOOTSTEP_PROFILE_HOP || 0.0025, nb = B.length;
    var stretch = o.stretch || 1, hop = sr * hopS * stretch, frames = 0;
    list.forEach(function(e){ frames = Math.max(frames, e[0].frames); });
    var start = Math.round(at - 0.01 * sr * stretch), len = Math.min(d.length - Math.max(start, 0), Math.ceil(frames * hop));
    if(len <= 32) return;
    //per-band variation this step: random, smoothed across neighbouring bands, scaled to how much that band varied
    var jit = [], raw = [];
    for(var b = 0; b < nb; b++){ raw.push((rnd() * 2 - 1) * 1.7); }
    for(b = 0; b < nb; b++){
      var sm = (raw[Math.max(0, b - 1)] + 2 * raw[b] + raw[Math.min(nb - 1, b + 1)]) / 4;
      var sp = 0; list.forEach(function(e){ sp = Math.max(sp, e[0].spread[b] || 0); });
      jit.push(sm * Math.min(4, sp * 0.25) * (o.jitter == null ? 1 : o.jitter));
    }
    var x = new Float32Array(len), env = new Float32Array(frames + 2);
    for(b = 0; b < nb; b++){
      var fc = B[b];
      if(fc > sr * 0.42) continue;
      var g = jit[b] + (o.tilt ? o.tilt(fc) : 0), any = false;
      for(var f = 0; f < frames; f++){
        var pw = 0;
        for(var q = 0; q < list.length; q++){
          var pr = list[q][0];
          if(f < pr.frames){ pw += Math.pow(10, (pr._db[f * nb + b] + list[q][1] + g) / 10); }
        }
        env[f] = Math.sqrt(pw);
        if(env[f] > 1e-4) any = true;
      }
      if(!any) continue;
      //o.lowSharpen (dB per ms, at 150 Hz, none from 600 Hz): the bake measured each band through a third-octave filter,
      //and a band that narrow at 200 Hz (~46 Hz) responds over ~20-40 ms: it SMEARED the low bands' decays. The stone
      //profile's 200-250 Hz fall 20 dB in 33-35 ms where every real step does it in 17-22 ms (tmp ring.py), and a low-mid
      //that hangs on is "hollow, like wood" (David, v18). After each low band's peak, give the speed back.
      if(o.lowSharpen && fc < 600){
        var cS = o.lowSharpen * Math.min(1, (600 - fc) / 450), fpk = 0, e0 = 0, e1 = 0;
        for(f = 0; f < frames; f++){ e0 += env[f] * env[f]; if(env[f] > env[fpk]) fpk = f; }
        for(f = fpk + 1; f < frames; f++){ env[f] *= Math.pow(10, -cS * (f - fpk) * hopS * 1000 * stretch / 20); }
        //the smear spread the band's energy out, it did not add any: keep it, gathered into the impact
        for(f = 0; f < frames; f++){ e1 += env[f] * env[f]; }
        var kS = e1 > 0 ? Math.sqrt(e0 / e1) : 1;
        for(f = 0; f < frames; f++){ env[f] *= kS; }
      }
      //a band of fresh noise at unit RMS. Above ~800 Hz a third-octave, filtered twice (24 dB/oct skirts: a grain stays
      //in its band). BELOW it, wide and gentle (Q 1.4, once): noise squeezed into a narrow LOW band is no longer noise
      //but a wobbling near-tone (~30 Hz wide at 200 Hz: it holds for ~30 ms), and a few of those at once are a hollow
      //box. Measured against the stone recording (David, v18: rock "sounds almost like wood ... a hollow echo", in shoes,
      //barefoot and ice): 150-700 Hz was 8 dB peakier than the real step (15.2 vs 7.2 dB) and 200-500 Hz rang ~2x as long.
      for(var i = 0; i < len; i++){ x[i] = rnd() * 2 - 1; }
      //(a wide band's skirts are shallow: the strong bass bands leaked up into 1-4 kHz, ~30 % brighter; a low-pass an
      //octave up keeps each one wide but closes its top)
      if(o.lowSharpen && fc < 400){ biquad(x, sr, 'bandpass', fc, 1.4); biquad(x, sr, 'lowpass', fc * 2, 0.7); }   //(hard-ground profiles only: gravel and puddles were approved as they are)
      else if(o.lowSharpen && fc < 800){ biquad(x, sr, 'bandpass', fc, 2.6); biquad(x, sr, 'lowpass', fc * 2, 0.7); }
      else { biquad(x, sr, 'bandpass', fc, 4.3); biquad(x, sr, 'bandpass', fc, 4.3); }
      var ss = 0; for(i = 0; i < len; i++){ ss += x[i] * x[i]; }
      var norm = ss > 0 ? 1 / Math.sqrt(ss / len) : 0;
      for(i = 0; i < len; i++){
        var ff = i / hop, f0 = Math.floor(ff), t = ff - f0;
        var a = env[f0] + (env[Math.min(f0 + 1, frames - 1)] - env[f0]) * t;
        if(o.fadeAt && i > o.fadeAt){ a *= Math.exp(-(i - o.fadeAt) / (sr * 0.02)); }   //the room's tail: echo adds the world's own
        var j = start + i;
        if(j >= 0 && j < d.length){ d[j] += (o.amp || 1) * a * x[i] * norm; }
      }
    }
  }

  //The class of a surface: its tag, else what its movement numbers say it is.
  F.classify = function(surface, m){
    if(F.CLASS[surface]) return F.CLASS[surface];
    m = m || {};
    if(num(m.suction, 0) > 0.3 || num(m.squish, 0) > 0.5) return 'soft';
    if(num(m.restitution, 0) > 0.25 && num(m.squish, 0) < 0.1) return 'hard';
    if(num(m.sinkDepthM, 0) > 0.01) return 'granular';
    return 'soft';
  };

  //How loud this step is next to others: the surface, bare skin on a hard floor (quiet), the walker's weight
  //(more mass, more air moved), a landing (by its impact speed).
  F.level = function(spec){
    spec = spec || {};
    var s = spec.surface, c = F.classify(s, spec.material);
    var l = LEVEL[s] != null ? LEVEL[s] : (LEVEL[c] != null ? LEVEL[c] : 0.45);
    if(spec.shod !== false && spec.sole === 'soft'){ var ss = SOFT_SOLE[s] != null ? SOFT_SOLE[s] : SOFT_SOLE[c]; if(ss != null){ l *= ss; } }
    if((c === 'hard' || c === 'wood') && spec.shod === false) l *= (c === 'hard' ? 0.24 : 0.6);   //(0.3 in v18-v19; v19: "a little softer")   //(on hard ground -10.5 dB: between hard soles and trainers (-13.9, Turchet et al. 2016), David v17: "barefoot should be softer"; it carries a slap trainers don't. 0.45 + no slap was "super quiet", v8)
    if(s === 'grass' && spec.shod === false) l *= 1.1;
    //(David, in a world: "our footsteps sound loud without shoes"): until now a bare foot was quieter only on hard
    //ground and wood; on loose and soft ground too it has no edge to strike with
    if(spec.shod === false && c !== 'hard' && c !== 'wood' && c !== 'water' && s !== 'mud') l *= 0.75;   //(barefoot grass is sand's old fuzz now: sand's level, 0.5)
    l *= Math.pow(clamp(num(spec.massKg, 70), 10, 400) / 70, 0.4);
    if(spec.kind === 'land') l *= 0.9 + 0.12 * clamp(num(spec.impactMS, 4), 0, 12);
    return l;
  };

  //spec: { surface: animTag, material: movement struct?, massKg = 70, speed (m/s) = 1.4, shod = true,
  //        kind: 'step' | 'land', impactMS (land), seed }. Returns a Float32Array normalised to a 0.9 peak.
  F.render = function(sr, spec, rng){
    spec = spec || {};
    var rnd = rng || (spec.seed != null ? F.rng(spec.seed) : Math.random);
    var surface = spec.surface || 'default', m = spec.material || {};
    //MUD PLAYS AS DIRT (2026-11-09). Twenty-odd tries at a mud synth (noise profiles, a voice-like squelch, bubble
    //gurgles, Turchet's wet grains, layered and ramped splashes) never quite became mud to David's ear, and nothing
    //published does better (Turchet's own mud scored ~2/10 as mud). So by default a step in mud is a step on soil
    //(David: soil "Good"), at mud's level; a recording of mud in the Sounds tab overrides it as always. The mud synth
    //stays for the next attempt: spec.mudStyle = 'wet' (v23, see for_claub/footstep-demo/NOTES.md (local, not in git)).
    if(surface === 'mud' && spec.mudStyle !== 'wet'){ surface = 'soil'; m = {}; }
    var cls = F.classify(surface, m);
    var mass = clamp(num(spec.massKg, 70), 10, 400), k = mass / 70, speed = clamp(num(spec.speed, 1.4), 0, 12);
    var shod = spec.shod !== false, land = spec.kind === 'land', impact = clamp(num(spec.impactMS, 4), 0, 15);
    //what the shoe's sole is: 'hard' (leather, heels, boots: a crisp click on stone) or 'soft' (trainers, rubber:
    //a dull tock). Two of Dante's stone recordings are one each (2026-11-03): a hard sole indoors, A-weighted
    //centroid ~5.9 kHz, 2-8 kHz carrying ~72 %; a soft one ~950 Hz, 250 Hz-2 kHz.
    var hardSole = shod && spec.sole !== 'soft';
    var running = speed > 2.6;
    var squish = clamp(num(m.squish, cls === 'soft' ? 0.3 : 0), 0, 1);
    var rest = clamp(num(m.restitution, 0.35), 0, 1);
    var suction = clamp(num(m.suction, surface === 'mud' ? 0.8 : 0), 0, 1) * (shod ? 1 : 1.3);
    var sink = clamp(num(m.sinkDepthM, surface === 'snow' ? 0.3 : 0), 0, 0.6);

    //the roll: heel, then toe
    var h2t = land ? 0.02 : clamp(0.13 - 0.03 * speed, 0.04, 0.12);
    var heelA = running ? 0.7 : 1, toeA = land ? 0.7 : (running ? 1 : 0.45);
    //THE GIVE: how spread out the push of air is. A shoe on stone: instant. Skin, a yielding ground, a heavier
    //(softer-landing, larger) foot: spread. A hard landing sharpens it again.
    var give = (shod ? 0.0007 : 0.006) + 0.012 * squish + 0.0015 * (k - 1);
    if(land) give /= 1 + 0.15 * impact;
    give = clamp(give, 0.0004, 0.03);
    var punch = (land ? 0.7 + 0.1 * impact : 0.8 + 0.12 * speed);
    var tail = { hard: 0.12, wood: 0.3, granular: 0.3, soft: 0.22, water: 0.4 }[cls];
    if(surface === 'mud') tail = 0.6;
    if(surface === 'sand') tail = 0.4;
    if(surface === 'ice') tail = 0.5;
    if(surface === 'snow') tail += 0.4 * sink;
    if(surface === 'metal') tail = 0.5;
    //SURFACES WITH A RECORDING: the profile is the step (see profileStep). Footwear picks which recording; the rest
    //(weight, pace, a landing) bends it: time stretch, a low tilt.
    var plist = null, pid = function(id, g){ var pr = profileOf(id); return pr ? [pr, g || 0] : null; };
    if(surface === 'stone' || surface === 'rock' || surface === 'concrete'){
      //Shoes on stone: David's first stone recording (a shoe on rock, the low dull tock); a hard sole adds a little of
      //the indoor recording's click. Barefoot: a child running barefoot on stone (a low thud with a slap in it).
      plist = shod ? (hardSole ? [pid('stone_soft'), pid('stone_hard', -22)] : [pid('stone_soft')]) : [pid('stone_soft')];
      //barefoot: the SAME recording as shoes, softened (David, v7: shoes on stone "could work as barefoot ... the two
      //shouldn't be this much apart"). The barefoot recordings were "bigfoot" (v5), "a bag of ice" (v6); a synthesised
      //pat was "chopping wood" (v7).
    } else if(surface === 'tile' && hardSole){ plist = [pid('stone_hard')]; }
    else if(surface === 'gravel'){ plist = [pid('gravel')]; }
    //(mud is NOT a profile any more: shaped noise made it fizz, v5. It is synthesised below.)
    else if(surface === 'ice'){ plist = [pid('stone_soft'), pid('stone_hard', -5)]; }   //ice: hard ground first (stone in shoes, "great"), harder and slicker so crisper; then its own sounds, below
    else if(surface === 'water'){ plist = [pid('water')]; }
    if(plist && plist.some(function(e){ return !e; })){ plist = null; }   //no profiles loaded: the synthesis below
    var stretch = 1;
    if(plist){
      var pg = plist[0][0].gait;
      stretch = (running && pg === 'walk' ? 0.8 : (!running && pg === 'run' ? 1.15 : 1)) * Math.pow(k, 0.1) * (land ? 0.9 : 1) * (0.95 + 0.1 * rnd());
      var pf = 0; plist.forEach(function(e){ pf = Math.max(pf, e[0].frames); });
      tail = pf * (W.FOOTSTEP_PROFILE_HOP || 0.0025) * stretch;
      if(/^(stone|rock|concrete|tile|gravel)$/.test(surface) || (!shod && (surface === 'wood' || surface === 'grass'))){ tail = Math.min(tail, 0.3 * stretch); }
      if(surface === 'grass') tail += 0.15;
      if(surface === 'water') tail = Math.max(tail, 0.55);
      if(surface === 'ice') tail = Math.max(tail, 0.45);   //room for the crackle's chain
    }
    var dur = h2t + tail + 0.04, n = Math.floor(sr * dur), d = new Float32Array(n);
    var i0 = Math.floor(sr * 0.004), iT = i0 + Math.floor(sr * h2t);

    //THE BODY: weight arriving through the leg (lower and fuller the heavier) and the air pushed out (more, lower).
    var fTh = clamp(105 * Math.pow(1 / k, 0.5), 45, 220);
    //NOT a ringing tone: a sine thump here was most of the energy (63-87 % in 63-125 Hz, ~40 ms) and read as
    //"meat dropped on a surface" and "hollow" soil. Measured on a real step on stone (Dante's CC0 recording) the
    //low end is a short push of noise: ~30 % below 250 Hz, gone within ~10 ms. A LANDING carries the body's real
    //weight, so it gets a fuller, longer low push (by impact speed).
    var bodyA = Math.pow(k, 0.8) * (cls === 'hard' ? 0.8 : (cls === 'granular' ? 0.15 : 0.6)) * punch;
    var earthy = surface === 'soil' || surface === 'default' || surface === 'dirt';
    if(!plist && cls !== 'wood'){   //(a profile carries its own body; wood has v2's, below)
      noise(d, sr, i0, { len: 0.024 + 0.006 * k, att: give * 1.5, amp: bodyA * heelA * (cls === 'hard' ? (shod ? 0.8 : 0.3) : (earthy ? 0.5 : (surface === 'mud' ? 0.3 : 1))), type: 'lowpass', fc: fTh * 2.4, decay: 6, steep: true }, rnd);
      if(toeA > 0.5) noise(d, sr, iT, { len: 0.015, att: give * 1.5, amp: bodyA * (shod || cls !== 'hard' ? 0.6 : 0.25) * toeA, type: 'lowpass', fc: fTh * 2.4, decay: 6 }, rnd);
    }
    if(land) noise(d, sr, i0, { len: 0.06 + 0.012 * impact, att: give * 2, amp: Math.pow(k, 1.0) * (1.1 + 0.25 * impact), type: 'lowpass', fc: fTh * 1.8, decay: 5, steep: true }, rnd);
    var fAir = clamp(480 * Math.pow(1 / k, 0.3), 200, 900) * (shod ? 1 : 0.7);
    var airA = Math.pow(k, 0.6) * punch;
    //BARE SKIN, measured (a child running barefoot on stone, walking barefoot on wood: CC0, Dante): not dull at all.
    //A bright SLAP of skin meeting the surface, 2-8 kHz carrying ~55-70 % of what is heard (A-weighted centroid
    //~2.7-3.6 kHz), its attack spread by the skin's give, over a small low push.
    //v6 (David): the barefoot PROFILES were "bigfoot" with their lows and "a bag of ice" without them: their texture
    //does not survive being remade as noise. So skin is synthesised again, as a PAT: flesh, not grit. A soft low push
    //(not a thump), the fleshy mid where most of it is, and a SHORT, quiet slap on top (v4's long bright slap was
    //"palm fronds"). Smooth: no flutter, nothing granular.
    var skin = function(at, a, bright, body){
      var att = clamp(give * 1.2, 0.003, 0.012), b = body == null ? 1 : Math.min(body, 1.3);
      noise(d, sr, at, { len: 0.045, att: att, amp: 0.55 * b * a * airA, type: 'lowpass', fc: 300 * Math.pow(1 / k, 0.2), decay: 6 }, rnd);
      noise(d, sr, at, { len: 0.035, att: att, amp: 0.6 * a * punch, type: 'bandpass', fc: 850 * Math.pow(1 / k, 0.1), q: 0.8, decay: 6 }, rnd);
      noise(d, sr, at, { len: 0.012, att: Math.min(att, 0.004), amp: 0.25 * a * punch, type: 'bandpass', fc: (bright || 2400) * 0.85 * Math.pow(1 / k, 0.15), q: 0.9, decay: 6 }, rnd);
    };

    if(plist){
      //weight: a heavier walker fuller and lower (+6 dB per doubling at the bottom, nothing above ~500 Hz); a landing
      //lower still; bare feet or soft soles on gravel a little duller
      var dull = surface === 'gravel' && (!shod || !hardSole) ? (shod ? -3 : -6) : 0;
      //A recording carries the ROOM it was made in, and echo-engine adds the world's own: the dry surfaces fade out
      //after the step itself (when that is, from the profile: ~-20 dB plus a margin). Mud and puddles keep their tails:
      //there the tail IS the pull-back and the splash.
      var DRY = { stone_soft: 0.07, stone_hard: 0.05, bare_stone: 0.12, bare_wood: 0.2, gravel: 0.14 };
      var dryS = null; plist.forEach(function(e){ for(var key in DRY){ if(profileOf(key) === e[0]){ dryS = Math.max(dryS || 0, DRY[key]); } } });
      var lively = (rest - 0.35) * 16;   //restitution: a lively floor brighter, a dead one duller (dB above 1 kHz)
      //BARE FEET: the barefoot recordings are dominated by lows (a child on stone 42 % in 80-125 Hz, on wood 88 % below
      //63 Hz) that read as the mic being bumped or the floor right at it, not as what is heard a few metres off (David,
      //v5: "bigfoot", "smacking the head of a microphone"): cut them below ~150 Hz (-15 dB, easing out by 300 Hz),
      //and add no weight lows on top.
      var bare = !shod;
      var hardP = plist.some(function(e){ return e[0] === profileOf('stone_soft') || e[0] === profileOf('stone_hard'); });
      //(barefoot on hard ground: NOT the shoe's recording, see the slap below)
      if(!(bare && cls === 'hard')) profileStep(d, sr, i0, plist, { stretch: stretch, jitter: 1, amp: punch, lowSharpen: hardP ? 1.0 : 0, fadeAt: dryS ? Math.round((dryS + 0.01) * sr * stretch) : 0,
         tilt: function(f){
        var low = f <= 120 ? 1 : (f >= 500 ? 0 : 1 - Math.log(f / 120) / Math.log(500 / 120));
        var hi = cls === 'hard' && f > 1000 ? lively * Math.min(1, Math.log2(f / 1000) / 2) : 0;
        if(bare){
          //skin is softer than a sole: the top eased off a little (from ~1 kHz, -4 dB by ~4 kHz; -9 by 2.8 kHz in v10 was
          //duller than skin), a lighter low end; and a softer ATTACK, below (v10: "sandal on stone? a bit softer, brighter")
          var soft = -1 * clamp(Math.log2(f / 1000) / 2, 0, 1);   //(v19: "a bit brighter": -1 dB, was -4)
          return 3 * Math.log2(k) * low - 2 * low + (land ? (2 + 0.5 * impact) * low : 0) + soft;
        }
        //a puddle's recording is mostly hiss up top (David, v5: "bright and noisy"): take ~16 dB off above 6 kHz (22 in v9: "a little more in the brighter tones", v9), easing in from 3.5 kHz
        var spray = surface === 'water' ? -16 * clamp(Math.log2(f / 3500) / Math.log2(6000 / 3500), 0, 1) : 0;
        return 6 * Math.log2(k) * low + (land ? (3 + 0.6 * impact) * low : 0) + (f > 2000 ? dull : 0) + hi + spray;
      } }, rnd);
      var P = 15;   //a layer added over a profile needs ~10-20x a plain noise() layer's amp to be heard next to it
      if(bare && cls === 'hard'){
        //v21: NO SHOE UNDER IT. Since v14 a bare foot was the shoe-on-stone recording eased in and softened, and from v18
        //the slap rode on top of it: "the slap sounds right for barefoot on rock, but the echo secondary sounds like a
        //shoe. So it's like foot-shoe, foot-shoe" (David, v20). Now: the slap, and under it only the weight and the air
        //pushed out from under the foot, soft and short (a low push, no tock, nothing after).
        noise(d, sr, i0, { len: 0.04 + 0.01 * k, att: 0.004, amp: 1.6 * P * Math.pow(k, 0.6) * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.3), decay: 6 }, rnd);
        noise(d, sr, i0, { len: 0.03, att: 0.003, amp: 0.3 * P * punch, type: 'bandpass', fc: 800, q: 0.8, decay: 6 }, rnd);   //the flesh between
        //THE SLAP (David, v17: "the skin itself makes that 'slap slap slap' against something like stone you won't get
        //with a shoe"). The weight lands soft (above, eased in), but the skin meets the stone all at once: a short, bright
        //smack (~2.4 kHz, a few ms, a sharp front), and the thin film of air between sole and stone squeezed out under it
        //(~1.2 kHz, a little longer). The child running barefoot on stone (CC0) carried ~55-70 % of what is heard in 2-8 kHz:
        //that is this slap. Lighter feet slap brighter.
        var fSl = 2900 * Math.pow(1 / k, 0.1) * (0.9 + 0.2 * rnd());   //(2.4 kHz in v18-v19; v19: "a bit brighter"; lighter feet less bright since v21: a child's "pip pip pip" mids were "a bit high")
        noise(d, sr, i0, { len: 0.006, att: 0.0003, amp: 0.9 * P * punch, type: 'bandpass', fc: fSl, q: 0.8, decay: 6 }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.0008), { len: 0.012, att: 0.001, amp: 0.6 * P * punch, type: 'bandpass', fc: fSl * 0.5, q: 1, decay: 6 }, rnd);
        //ONE impact, nothing after (David, v15: "I'm not sure we hear two distinct slaps on rock. It's just the impact of
        //the foot against it ... the rock itself [doesn't] resonate or grind. It's solid rock so the impact just gets
        //absorbed. It's just the air escaping"). v9-v13's hissing toe peel was the "dry", too-loud tail; v14's second
        //toe contact was a slap too many.
      }
      if(surface === 'ice'){
        //Ice has been a crunch (v5, "slush"), sine chirps (v6, "a 70s space phaser"), a gliding band (v7, "music box
        //gears"), snaps (v8, "kids' feet on rocks"), a hollow sheet (v9, "wood with bare feet overlaid"), and plain crisp
        //stone (v10, "just stone?"). v11: crisp stone plus what only ice has on top: a FROSTED skin of tiny crystals
        //crushing under the sole (a brief, very fine, very high crackle: shorter and far finer than snow's crunch, which
        //read as slush), the sole SKIDDING on the slick, and now and then a quiet snap. A recording would settle it.
        clicks(d, sr, i0, iT, 10 + Math.round(8 * rnd()),
          { toeShare: 0.35, toeA: toeA, spread: 0.012, f0: 4500, f1: 9500, ms0: 0.3, ms1: 0.8, q: 1.4, amp: 0.4 * P * punch, steep: true }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.008), { len: 0.05 + 0.02 * rnd(), att: 0.012, amp: 0.3 * P * punch, type: 'bandpass', fc: 3200 + 800 * rnd(), q: 0.9, decay: 4 }, rnd);   //the skid
        if(rnd() < 0.25){ crack(d, sr, i0 + Math.floor(sr * (0.02 + 0.08 * rnd())), 0.3 + 0.3 * rnd(), 0.5 * P * punch, rnd); }
        //(David, v11: "starting to sound like ice! Some of those cracks might want to CHAIN with a pause, like lightning
        //does"): on most steps the crackle runs on in bursts, each a small cluster of the same frost clicks, with pauses
        //between (30-110 ms, irregular), fading, sometimes led by a tiny snap: the fracture finding its way out
        if(rnd() < 0.7){
          var tCh = 0.03 + 0.04 * rnd(), aCh = 0.75;
          for(var ch = 0, nCh = 1 + Math.round(2.4 * rnd() * Math.min(1.3, k)); ch < nCh; ch++){
            tCh += 0.03 + 0.08 * rnd();
            var iCh = i0 + Math.floor(sr * tCh);
            if(rnd() < 0.4){ crack(d, sr, iCh, 0.15 + 0.2 * rnd(), 0.35 * aCh * P * punch, rnd); }
            clicks(d, sr, iCh, iCh, 4 + Math.round(6 * rnd()),
              { toeShare: 0, toeA: 1, spread: 0.006 + 0.006 * rnd(), f0: 4000, f1: 9000, ms0: 0.3, ms1: 0.8, q: 1.4, amp: 0.4 * aCh * P * punch, steep: true }, rnd);
            aCh *= 0.6 + 0.25 * rnd();
          }
        }
      }
      if(surface === 'water'){
        //what the hiss was standing in for: the SLAP of the sole on the surface, the water SLOSHING back round the foot,
        //and real DROPS coming down, each a small bubble whose pitch rises as it closes (r ~0.8-2.5 mm: ~1.2-3.7 kHz)
        noise(d, sr, i0, { len: 0.025, att: 0.001, amp: 0.35 * punch, type: 'bandpass', fc: 1100, q: 0.8, decay: 5 }, rnd);
        //(David, v7: "missing some of the lower and mid tones"): the foot PLUNGING in, water pushed aside (a low, soft
        //bloomp that grows with the walker), and the body of the splash in the mids
        noise(d, sr, i0, { len: 0.1 + 0.02 * k, att: 0.008, amp: 4 * Math.pow(k, 0.7) * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.2), decay: 5 }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.01), { len: 0.12, att: 0.015, amp: 4 * punch, type: 'bandpass', fc: 800, q: 0.6, decay: 4, am: 0.4, amRate: 50, smooth: true }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.03), { len: 0.18, att: 0.04, amp: 0.3 * punch, type: 'bandpass', fc: 650, fc2: 420, q: 1.2, decay: 3 }, rnd);
        bubble(d, sr, i0 + Math.floor(sr * (0.03 + 0.03 * rnd())), (0.01 + 0.006 * rnd()) * Math.pow(k, 0.3), 0.12 * punch, rnd, 0.5);
        for(var dr = 0; dr < 4 + Math.round(4 * rnd()); dr++){
          var tDr = i0 + Math.floor(sr * (0.07 + 0.22 * rnd() * rnd()));
          bubble(d, sr, tDr, 0.0008 + 0.0017 * rnd(), (0.05 + 0.08 * rnd()) * punch, rnd, 4 + 6 * rnd());
          noise(d, sr, tDr, { len: 0.003, att: 0.0003, amp: 0.05 * punch, type: 'bandpass', fc: 2500, q: 0.8, decay: 5 }, rnd);   //its tick on the surface
        }
        //(David, v8: "they end too fast ... no trail of bubbles to the end ... a boulder ... splattered on rock"): the
        //water does not stop when the foot does. It sloshes back, slower and quieter, and the air churned into it comes
        //up as a trail of bubbles (r ~1.5-5 mm: ~0.6-2 kHz, each rising as it frees itself), thinning out to the end.
        noise(d, sr, i0 + Math.floor(sr * 0.08), { len: 0.4, att: 0.08, amp: 1.6 * punch, type: 'bandpass', fc: 520, fc2: 380, q: 1, decay: 3, am: 0.5, amRate: 9, smooth: true }, rnd);
        var nB = 10 + Math.round(8 * rnd());
        for(var bb = 0; bb < nB; bb++){
          var tB = 0.06 + 0.44 * Math.pow(rnd(), 1.4);
          bubble(d, sr, i0 + Math.floor(sr * tB), 0.0015 + 0.0035 * rnd(), P * (0.03 + 0.05 * rnd()) * punch * (1 - tB / 0.6), rnd, 1 + 3 * rnd());
        }
      }
      //bare feet on grass: the skin under a quiet wisp of blades parting
      if(surface === 'grass'){ noise(d, sr, i0, { len: 0.15, att: 0.045, amp: 0.12 * punch, type: 'bandpass', fc: 2100, q: 0.6, decay: 3.5 }, rnd); }
    } else if(cls === 'hard'){
      var ice = surface === 'ice', gritty = surface === 'stone' || surface === 'rock' || surface === 'concrete';
      //restitution: a lively floor (bare stone) gives a crisp, brighter contact; a dead one (a mat) mostly thuds
      var lively = 0.5 + 1.0 * rest;
      var contact = function(at, a){
        //Fitted to a real step on stone: ~41 % of it in 250-500 Hz, centroid ~430-590 Hz, a ~2 ms attack, down
        //20 dB within ~3-13 ms. A brief TOCK of pushed air, not a long thud.
        if(hardSole){
          //the click of a hard sole (the indoor recording: ~3 ms attack, ~8 ms decay, 2-8 kHz)
          //restitution: a lively floor lets the click's top through, a dead one (a mat) damps it
          noise(d, sr, at, { len: 0.014, att: 0.0006, amp: 1.0 * a * punch, type: 'bandpass', fc: 3800 * (0.75 + 0.5 * rest), q: 0.8, decay: 5, steep: true }, rnd);
          noise(d, sr, at, { len: 0.01, att: 0.0004, amp: 0.55 * a * punch * (0.3 + 1.6 * rest), type: 'highpass', fc: 7000, decay: 5 }, rnd);
          noise(d, sr, at, { len: 0.012, att: 0.001, amp: 0.3 * a * punch, type: 'bandpass', fc: 1500, q: 0.9, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.015, att: give, amp: 0.25 * a * airA, type: 'bandpass', fc: 380 * Math.pow(1 / k, 0.15), q: 1.0, decay: 6 }, rnd);
        } else if(shod){
          //a soft sole: the dull tock (the first recording)
          noise(d, sr, at, { len: 0.02 + 0.006 * rest, att: give, amp: 1.0 * a * punch, type: 'bandpass', fc: 390 * Math.pow(1 / k, 0.15), q: 1.0, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.009, att: give, amp: (0.22 + 0.25 * rest) * a * punch * lively, type: 'bandpass', fc: 750 + 600 * rest, q: 0.9, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.012, att: give, amp: 0.3 * a * airA, type: 'bandpass', fc: fAir * 0.6, q: 0.8, decay: 6 }, rnd);
        } else {
          skin(at, a, 2700, 2.6);
        }
      };
      //ice gives way where stone does not (Dante): a weaker impact under a louder crinkle
      var hit = ice ? 0.8 : 1;
      contact(i0, heelA * hit);
      contact(iT, toeA * hit);
      if(shod && gritty){
        //dust and grit between sole and stone: fine, clean, short
        clicks(d, sr, i0, iT, Math.round((surface === 'rock' ? 14 : 8) * (0.8 + 0.4 * rnd())),
          { toeShare: 0.45, toeA: toeA, spread: 0.008, f0: 1500, f1: 4500, ms0: 0.6, ms1: 1.6, q: 1.2, amp: 0.025 * punch, steep: true }, rnd);
        noise(d, sr, iT, { len: running ? 0.03 : 0.02, att: 0.002, amp: (running ? 0.06 : 0.03) * punch, type: 'bandpass', fc: 2200, q: 0.8, decay: 4 }, rnd);   //the scuff
      }
      if(surface === 'tile') noise(d, sr, i0, { len: 0.025, att: 0.0005, amp: 0.25 * punch * (shod ? 1 : 0.3), type: 'bandpass', fc: 1900, q: 5 }, rnd);
      if(surface === 'metal'){
        //a grate or plate really does ring
        var mf = [330, 760, 1640, 2900], md = [6, 9, 12, 16];
        for(var q2 = 0; q2 < 4; q2++){ ring(d, sr, i0, mf[q2] * (0.97 + 0.06 * rnd()), md[q2] * (shod ? 1 : 2), (shod ? 0.35 : 0.08) * punch * Math.pow(0.7, q2), 0, rnd() * 6.283); }
      }
    } else if(cls === 'wood'){
      //a board flexes: a low, broad resonance under a contact softer than stone's
      //the board answers the WEIGHT on it (a child barely flexes it, an adult makes it boom, a little lower as it
      //bends further); a small foot's contact is quicker and brighter
      //weight as v2 had it (David: v2's child / adult were better; 70 kg is the same either way)
      var fB = 150 + 30 * rnd();
      var boardA = (shod ? 0.8 : 0.55) * Math.pow(k, 0.7) * punch;   //a bare foot sets a board booming a little less
      var tap = 1;
      //a wooden floor carries the walker's weight as a tone (v2 had it everywhere, and on stone it was "meat"; on a
      //floor it is what told a child from an adult, Dante: v2's child / adult were better): lower and fuller the heavier
      //v2's body, exactly (David preferred v2's child and adult on v3, v4 and v5)
      var bodyW = Math.pow(k, 0.8) * 0.8 * punch * (shod ? 1 : 0.7);
      {   //(David, v7: bare wood without it, a synthesised pat, was "chopping wood": barefoot is the shoe's step, softened)
        ring(d, sr, i0, fTh * (0.95 + 0.1 * rnd()), 26 + 4 * speed, bodyW * heelA, -0.3);
        if(toeA > 0.5) ring(d, sr, iT, fTh * 1.1, 32, bodyW * 0.5 * toeA, -0.3);
      }
      noise(d, sr, i0, { len: 0.05 + 0.02 * k, att: give * 1.5, amp: bodyW * 0.7 * heelA, type: 'lowpass', fc: fTh * 2.5 }, rnd);
      [[i0, heelA], [iT, toeA]].forEach(function(e){
        if(shod){ noise(d, sr, e[0], { len: 0.03, att: give * 1.8, amp: 0.8 * e[1] * punch, type: 'lowpass', fc: 1200 * tap, decay: 6 }, rnd); }
        else{ noise(d, sr, e[0], { len: 0.04, att: Math.max(give * 1.5, 0.006), amp: 0.75 * e[1] * punch, type: 'lowpass', fc: 650, decay: 6 }, rnd); }   //skin: the shoe's contact, slower and duller
        noise(d, sr, e[0], { len: 0.16, att: give * 2, amp: boardA * e[1], type: 'bandpass', fc: fB, q: 2.5, decay: 4 }, rnd);
        noise(d, sr, e[0], { len: 0.09, att: give * 2, amp: 0.35 * boardA * e[1], type: 'bandpass', fc: fB * 2.3, q: 3, decay: 5 }, rnd);
      });
      //now and then a creak, likelier and lower the heavier the walker
      if(rnd() < clamp(0.12 + 0.3 * (k - 0.6), 0.05, 0.8)){
        creak(d, sr, iT + Math.floor(sr * 0.01), 0.08 + 0.06 * rnd(), 260 + 160 * rnd() - 40 * (k - 1), 600 + 300 * rnd(), 0.2 * Math.pow(k, 0.5), rnd);
      }
    } else if(cls === 'granular'){
      var tread = Math.pow(k, 0.5) * (land ? 1.5 : 1) * (shod ? 1 : 0.8);
      if(surface === 'gravel'){
        //Fitted to a real gravel walk: ~65 % of the energy in 1-4 kHz (centroid ~1.7 kHz), ~11 % in 500 Hz-1 kHz,
        //and real air all the way up (-40 dB only at ~15-17 kHz: a band stopping at 4-5 kHz read as "a sharp cutoff,
        //as if we hit the mic's upper range"). Bigger stones knocking: sparse, mid.
        clicks(d, sr, i0, iT, Math.round(9 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.035, f0: 450, f1: 1100, ms0: 3, ms1: 8, q: 1.2, amp: 0.7 * punch, steep: true }, rnd);
        //the grit: the body of it
        clicks(d, sr, i0, iT, Math.round(22 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.03, f0: 850, f1: 1800, ms0: 1.8, ms1: 4.5, q: 1.1, amp: 0.8 * punch, steep: true }, rnd);
        //and its air: the finest grains, high and quiet, so the top is not cut off
        clicks(d, sr, i0, iT, Math.round(20 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.03, f0: 4500, f1: 11000, ms0: 0.6, ms1: 1.5, q: 1.2, amp: 0.025 * punch }, rnd);
        noise(d, sr, i0, { len: 0.07, att: give * 3, amp: 0.2 * punch, type: 'lowpass', fc: 380, decay: 4, steep: true, am: 0.5, amRate: 60 }, rnd);   //stones shifting under the heel
      } else if(surface === 'sand'){
        //SAND = v12's barefoot grass (David, v12: it "sounds like better sand than our sand ... swap this sound and sand").
        //Sand gives under the foot like soft earth (the slow low push), with a muted pat and a faint, low, slow hush of
        //grains shifting round it. (The hissing sands before it: "a broom" v5, "tall grass" v6-v7, "towards gravel" v8;
        //v9-v12's fuzz was "good", and moves to barefoot grass.)
        noise(d, sr, i0, { len: 0.14, att: Math.max(give * 3, 0.03), amp: 0.55 * Math.pow(k, 0.8) * tread * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.3), decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.1, att: 0.025, amp: 0.2 * tread * punch, type: 'bandpass', fc: 750, q: 0.7, decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.2, att: 0.07, amp: 0.14 * tread * punch, type: 'bandpass', fc: 1400, q: 0.5, decay: 3, hp: 450 }, rnd);
        noise(d, sr, iT, { len: 0.12, att: 0.05, amp: 0.07 * tread * punch * toeA, type: 'bandpass', fc: 1500, q: 0.5, decay: 3 }, rnd);
      } else if(surface === 'snow'){
        //compression crunch: deeper and longer the further the foot sinks
        var deep = clamp(sink / 0.3, 0.2, 2);
        noise(d, sr, i0, { len: 0.1 + 0.25 * deep, att: 0.01 + 0.02 * deep, amp: 0.8 * tread * punch, type: 'bandpass', fc: 900 - 250 * Math.min(1, deep), q: 0.9,
          am: 0.75, amRate: 140, decay: 3, smooth: true }, rnd);
        clicks(d, sr, i0, iT, Math.round(40 * tread * deep),
          { toeShare: 0.35, toeA: toeA, spread: 0.04 * deep, f0: 800, f1: 2400, ms0: 2, ms1: 5, q: 1.4, amp: 0.25 * punch, steep: true }, rnd);
        noise(d, sr, i0, { len: 0.08, att: 0.015, amp: 0.45 * deep * punch, type: 'lowpass', fc: 260 }, rnd);
      } else {
        //leaves: dry ones snap crisply as they break, the whole layer rustles paper on paper
        clicks(d, sr, i0, iT, Math.round(28 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.06, f0: 1500, f1: 6000, ms0: 2, ms1: 12, q: 0.8, amp: 0.55 * punch }, rnd);
        noise(d, sr, i0, { len: 0.24, att: 0.03, amp: 0.35 * tread, type: 'bandpass', fc: 2400, q: 0.5, am: 0.35, amRate: 40, decay: 3 }, rnd);
      }
    } else if(cls === 'soft'){
      if(surface === 'grass'){
        //blades parting: a wisp, smoother on bare skin
        if(shod){
          var wisp = { len: 0.15, att: 0.02, amp: 0.45 * punch, type: 'bandpass', fc: 3200, q: 0.6, decay: 3.5 };
          noise(d, sr, i0, wisp, rnd);
          noise(d, sr, iT, { len: 0.12, att: wisp.att, amp: wisp.amp * 0.7 * toeA, type: 'bandpass', fc: wisp.fc * 1.1, q: 0.6, decay: 3.5 }, rnd);
          noise(d, sr, i0, { len: 0.05, att: give * 2, amp: 0.35 * airA, type: 'lowpass', fc: 350 }, rnd);
        } else {
          //BAREFOOT GRASS = the sand fuzz of v9-v12, swapped in (David, v12: barefoot grass "sounds like better sand
          //than our sand ... swap"). Blades crushed under skin: a dense, rough, soft hush (the envelope roughened ~900x a
          //second: texture, not a swish), a trace of crunch, the low push. (Before: a lower copy of the shoe's swish,
          //"the above at a lower frequency" v8; the press alone "gravelier dirt" v9; the shoe's blades "the same" v10.)
          //(v18: "more gravelly": the roughening was grain. Gentler now, and slower in: a soft press, not a crunch)
          noise(d, sr, i0, { len: 0.17, att: 0.02, amp: 0.75 * punch, type: 'bandpass', fc: 1400, q: 0.5, hp: 300, am: 0.22, amRate: 900, decay: 4 }, rnd);
          noise(d, sr, i0, { len: 0.15, att: 0.025, amp: 0.25 * punch, type: 'bandpass', fc: 1000, q: 0.8, am: 0.25, amRate: 260, decay: 3.5, smooth: true }, rnd);
          noise(d, sr, i0, { len: 0.09 + 0.02 * k, att: 0.012, amp: 0.6 * Math.pow(k, 0.8) * punch, type: 'lowpass', fc: 280 * Math.pow(1 / k, 0.2), decay: 4, steep: true }, rnd);
        }
      } else if(surface === 'mud' || suction > 0.35){
        //MUD, v19 = v11 ("This has the water and the mud now, but the mud is short and doesn't have the deep squelches")
        //plus only what it lacked: LENGTH (the gurble thins out over ~0.4 s, the lift later, with more blops) and a DEEP
        //SQUELCH (below). Everything after v11 lost it: v12 noise ("white noise"), v13-v16 pure low gurgling ("a tube"),
        //v18 Turchet's wet grains ("static on squish, we lost the mud entirely"; his own scored ~2/10 as mud).
        var blop = function(at, r, amp){
          //a bubble in mud: Minnaert pitch, damped ~3x water's, barely rising, and SWELLING in (~5 ms), not struck: v10's
          //blops started in 1.5 ms with a burst of noise on each, and a crowd of those was "gravel with a gurgle"
          //THICK (David, v19: "more of that rumbly tummy sound than mud ... the gurgles, just not thick or viscous enough"):
          //a gurgle whose pitch SLIDES and rings is a tummy (gas moving through a soft tube); in a viscous mud a bubble can
          //barely oscillate, so it is damped almost at once and does not glide: a blop, one at a time. Damping 5x water's
          //(was 3x), no glide (was a rise of 0.5-1.5 per second), a slower swell in (8 ms)
          var f0 = 3 / r, dec = 5 * (0.13 * f0 + 0.0072 * Math.pow(f0, 1.5)), nb = Math.min(d.length - at, Math.ceil(sr * 6.9 / dec)), ph = rnd() * 6.283, rise = 0.08 * rnd();
          for(var q = 0; q < nb; q++){
            var t = q / sr; ph += 2 * Math.PI * f0 * (1 + rise * t) / sr;
            d[at + q] += amp * Math.sqrt(5 / 3) * Math.sin(ph) * Math.exp(-dec * t) * Math.min(1, t / 0.008);   //(x sqrt(5/3): the same energy as before, in less time)
          }
        };
        var deepM = clamp(Math.pow(k, 0.5) * (land ? 1.4 : 1), 0.6, 1.8);
        //THE WATER UNDER IT (David, v20: "we also have the ... splash for the mud, but not the water under it - I almost
        //wonder if we should layer the two on top of each other?"): the puddle (David: "Perfect!"), its own recording's
        //profile with its hiss cut the same way, quieter, under the mud's squish and blops
        var wpM = profileOf('water');
        if(wpM){
          //THE SPLASH, RAMPED. v22 cut the splash's top everywhere and stopped it at ~90 ms: "that just sounds like only the
          //white noise of impact ... there is a bit more bubbles than that" (David). v21 had the whole puddle under the
          //mud, too bright. Death Stranding's approach, as David describes it: a ramp that cuts some of the higher
          //frequencies of the water splash. So: the puddle's whole sound, bubbles and all, through a low-pass that RAMPS:
          //open (~7 kHz) at the impact, closing to ~1.6 kHz with a ~80 ms time constant. The bright slap of water stays;
          //what falls back and bubbles up after it sounds as if through the mud.
          var wTmp = new Float32Array(d.length);
          profileStep(wTmp, sr, i0, [[wpM, MUD_WATER_DB]], { stretch: 1, jitter: 1, amp: punch, tilt: function(f){
            return -16 * clamp(Math.log2(f / 3500) / Math.log2(6000 / 3500), 0, 1);
          } }, rnd);
          rampLP(wTmp, sr, i0, MUD_SPLASH_OPEN, MUD_SPLASH_CLOSED, 0.08);
          for(var wi = 0; wi < d.length; wi++){ d[wi] += wTmp[wi]; }
        }
        noise(d, sr, i0, { len: 0.08 + 0.02 * deepM, att: Math.max(give * 2, 0.008), amp: 0.35 * Math.pow(k, 0.7) * punch, type: 'lowpass', fc: 230 * Math.pow(1 / k, 0.2), decay: 5 }, rnd);   //the plunge
        noise(d, sr, i0 + Math.floor(sr * 0.005), { len: 0.2, att: 0.02, amp: 0.35 * punch * deepM, type: 'bandpass', fc: 650, q: 0.8, decay: 4 }, rnd);   //the squish
        var nG = Math.round((3 + 3 * rnd()) * deepM);   //fewer, slower: thick (v19: 5-9)
        for(var g = 0; g < nG; g++){   //the gurble: a cluster under the foot, thinning out
          var tg = 0.01 + 0.4 * Math.pow(rnd(), 1.5);
          blop(i0 + Math.floor(sr * tg), 0.0045 + 0.007 * rnd(), 0.18 * punch * (0.5 + 0.5 * rnd()) * (1 - 0.8 * tg));
        }
        //THE DEEP SQUELCH (v11's only lack: "short and doesn't have the deep squelches"): as the foot sinks, a run of LOW
        //blops (r 12-20 mm: ~150-250 Hz) damped twice as hard as the gurble's, so each is a thud with a pitch, not a ring
        //(ringing low blops were "gurgling through a tube", v15), and NO noise (v12's noise squelch was "white noise ...
        //blocking out the mud")
        for(var dq = 0, tD = 0.02 + 0.02 * rnd(), nD = 3 + Math.round(2 * rnd() * deepM); dq < nD; dq++){
          var rD = 0.012 + 0.008 * rnd(), fD = 3 / rD, dD = 6 * (0.13 * fD + 0.0072 * Math.pow(fD, 1.5));
          ring(d, sr, i0 + Math.floor(sr * tD), fD, dD, 0.5 * punch * deepM * (1 - 0.15 * dq), 0.05 * rnd(), rnd() * 6.283);   //(no glide)
          tD += 0.03 + 0.04 * rnd();
        }
        var iLift = iT + Math.floor(sr * (0.1 + 0.04 * rnd()));
        noise(d, sr, iLift, { len: 0.12 + 0.06 * suction, att: 0.04, amp: 1.2 * suction * punch, type: 'bandpass', fc: 300, fc2: 650, q: 1.5, decay: 4 }, rnd);   //the suck (louder than v11's: "the enter, but not the exit", v13)
        for(var g2 = 0; g2 < 2 + Math.round(2 * suction * rnd()); g2++){
          blop(iLift + Math.floor(sr * (0.04 + 0.18 * rnd())), 0.005 + 0.007 * rnd(), 0.8 * suction * punch * (0.6 + 0.4 * rnd()));
        }
        blop(iLift + Math.floor(sr * (0.16 + 0.04 * rnd())), 0.01 + 0.003 * rnd(), 0.9 * suction * punch);   //the last, thick one as it lets go
      } else if(surface === 'moss'){
        //it swallows the step: a muffled push, shod or not
        noise(d, sr, i0, { len: 0.1, att: Math.max(give * 1.5, 0.018), amp: 0.5 * airA, type: 'bandpass', fc: 380, q: 0.6, decay: 4 }, rnd);
        noise(d, sr, i0, { len: 0.06, att: 0.015, amp: 0.15 * punch, type: 'bandpass', fc: 1400, q: 0.6, decay: 4, steep: true }, rnd);   //a hint of its fronds (David: fewer highs)
      } else {
        //soil and ordinary ground: a low, soft thud with a little crumble, no hiss
        //(Dante: "conforming to the feet as if we're pushing into it ... like grass but without the grass")
        //(David, v4: "not quite that soft earth feel, more like a bunch of rocky ground"): no band of crunch, only a soft
        //low push the ground takes up, and a little give on the roll
        //v5 was "hollow, like wood": a steep (boomy) low filter. Soft earth: a gentle low push, the give of the ground in
        //the mids, a breath of grit-free scuff
        //v6 was "dry and chalky ... not enough give": the 700 Hz and 2.2 kHz layers were the chalk. Earth that gives:
        //a slower push, its band SINKING as the soil compresses under the heel, and the roll pressing it again
        var giveS = Math.max(give * 3, 0.025);
        noise(d, sr, i0, { len: 0.14, att: giveS, amp: 0.6 * Math.pow(k, 0.8) * punch, type: 'lowpass', fc: 300 * Math.pow(1 / k, 0.3), decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.12, att: giveS, amp: 0.35 * punch, type: 'bandpass', fc: 520, fc2: 300, q: 0.9, decay: 4 }, rnd);
        noise(d, sr, iT, { len: 0.1, att: 0.02, amp: 0.22 * punch * toeA, type: 'bandpass', fc: 450, fc2: 300, q: 0.9, decay: 4 }, rnd);
        if(!shod){ skin(i0, 0.25 * heelA, 2200); }   //skin on earth: a muted pat
      }
    } else {
      //Measured (walking through puddles, CC0, Dante): what is heard is SPRAY, ~50 % above 8 kHz, the rest spread
      //down to ~500 Hz (A-weighted centroid ~6.7 kHz), a ~34 ms attack, ~25 ms decays: water thrown up and coming
      //back down in drops. Under it, smaller than before: the foot's air pocket closing (one low plop).
      noise(d, sr, i0, { len: 0.08, att: 0.03, amp: 0.8 * punch, type: 'highpass', fc: 7000, decay: 4, am: 0.7, amRate: 90 }, rnd);   //spray
      noise(d, sr, i0, { len: 0.08, att: 0.02, amp: 0.9 * punch, type: 'bandpass', fc: 1400, q: 0.5, decay: 4, am: 0.6, amRate: 60 }, rnd);
      noise(d, sr, i0, { len: 0.03, att: 0.002, amp: 0.4 * punch, type: 'bandpass', fc: 900, q: 0.7, decay: 5 }, rnd);   //the slap
      bubble(d, sr, i0 + Math.floor(sr * (0.04 + 0.03 * rnd())), (0.014 + 0.008 * rnd()) * Math.pow(k, 0.3), 0.25 * punch, rnd, 0.6);   //the plop
      for(var b2 = 0; b2 < 5 + Math.round(4 * rnd()); b2++){
        var td = i0 + Math.floor(sr * (0.06 + 0.2 * rnd()));
        noise(d, sr, td, { len: 0.006 + 0.008 * rnd(), att: 0.0008, amp: 0.3 * punch, type: 'highpass', fc: 3500 + 3000 * rnd(), decay: 4 }, rnd);  //drops coming down
      }
    }

    //below hearing, out: a gentle cut under ~35 Hz (12 dB/octave) takes away the DC the layers leave (up to ~4e-3) and
    //the sub-rumble no one hears at low volume, but loud speakers do (David, v14: "perfect at low volume, but if I turn
    //up the volume it suddenly changes")
    biquad(d, sr, 'highpass', 35, 0.6);
    //fades at both ends so nothing clicks, then normalise
    var fi = Math.floor(sr * 0.001), fo = Math.floor(sr * 0.04), pk = 0, z;
    for(z = 0; z < n; z++){
      if(z < fi) d[z] *= z / fi;
      if(z > n - fo) d[z] *= (n - z) / fo;
      var a = Math.abs(d[z]); if(a > pk) pk = a;
    }
    if(pk > 0 && pk === pk) for(z = 0; z < n; z++) d[z] = d[z] / pk * 0.9;
    return d;
  };

  //`ctx` is any AudioContext (or OfflineAudioContext), used only to allocate the buffer.
  F.footstepBuffer = function(ctx, spec){
    var d = F.render(ctx.sampleRate, spec, spec && spec.rng);
    var buf = ctx.createBuffer(1, d.length, ctx.sampleRate);
    buf.getChannelData(0).set(d);
    return buf;
  };

  W.Footstep = F;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.Footstep; }

//core/texture/WindCreak — a tree trunk's stick-slip groan, baked into a one-shot buffer.
//
//Moved here out of the retired WindVoice (the statistical wind model) unchanged: the creak was
//never part of that model's problem, and WindLayer still plays it.

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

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

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture; }

//bake/probe-contract — the FROZEN data contract for baked acoustics (Phase 4).
//
//Following the bake-offline thesis: the expensive acoustics (reverb decay, occlusion,
//arrival direction, EQ per location) are computed OFFLINE at a grid of probe points and
//stored; the runtime just trilinearly interpolates the nearest probes and drives the
//existing params. This mirrors a-faraway-land's erosion bake exactly — heavy compute in a
//worker/native tool, cheap lookups at runtime.
//
//v0.1 ships ONLY the contract + the runtime trilerp (pure, testable). The baker itself
//(voxelize scene → place probes → simulate) is deferred to C++/WASM, but freezing the
//artifact shape now means the runtime and the editor's save format are stable and the
//native baker slots in later without breaking anyone. Versioned + additive, like map.json.

Echo.core = Echo.core || {};
Echo.core.bake = Echo.core.bake || {};

(function(B){

  B.PROBE_FORMAT_VERSION = 2;

  //A baked probe field. Shape (the contract):
  //  {
  //    version, bounds:{min:{x,y,z}, max:{x,y,z}}, dims:{nx,ny,nz},   //regular grid
  //    probes: Float32Array | [ ProbeData, … ]  // length nx*ny*nz, x-fastest then y then z
  //  }
  //Fields per cell (v2 — the ABRDF-lite fingerprint the runtime interpolates):
  //  rt60Low/Mid/High  per-band reverb decay (s) — a soft room dies fast up top
  //                    (rt60High < rt60Low), a stone room rings everywhere
  //  preDelay          first-reflection delay (s)
  //  reverbGain        room wetness 0..1 (open field ≈ 0, cave ≈ 1)
  //  echoDensity       reflection character 0..1: 0 = specular walls → sparse slapback
  //                    taps in the IR's early section, 1 = diffusing surfaces → dense wash
  //  occLow/Mid/High   per-band enclosure/occlusion 0..1 — transmission-aware, so a thin
  //                    wooden wall reads occLow < occHigh (bass leaks through)
  //  arrivalX/Y/Z      dominant open direction (out of the cave mouth); zero = isotropic
  //v1 (rt60/lpfCutoff/scalar occlusion) was replaced wholesale pre-release; loaders
  //version-check and degrade to "no baked acoustics" on mismatch.
  B.PROBE_FIELDS = ['rt60Low', 'rt60Mid', 'rt60High', 'preDelay', 'reverbGain', 'echoDensity',
                    'occLow', 'occMid', 'occHigh', 'arrivalX', 'arrivalY', 'arrivalZ'];

  //Validate a probe field's basic shape. Returns {ok, error}.
  B.validate = function(field){
    if(!field) return { ok: false, error: 'no field' };
    if(field.version !== B.PROBE_FORMAT_VERSION) return { ok: false, error: 'version mismatch' };
    if(!field.dims || !field.bounds) return { ok: false, error: 'missing dims/bounds' };
    var n = field.dims.nx * field.dims.ny * field.dims.nz;
    if(!field.probes || field.probes.length < n) return { ok: false, error: 'probe count < grid size' };
    return { ok: true };
  };

  //Map a world position to fractional grid coordinates. Returns {ix,iy,iz, fx,fy,fz}
  //(base cell + interpolation fractions), clamped to the grid.
  B.gridCoords = function(field, p){
    var b = field.bounds, d = field.dims;
    function ax(v, lo, hi, n){
      if(hi <= lo || n <= 1) return { i: 0, f: 0 };
      var t = (v - lo) / (hi - lo) * (n - 1);
      t = t < 0 ? 0 : (t > n - 1 ? n - 1 : t);
      var i = Math.min(Math.floor(t), n - 2 < 0 ? 0 : n - 2);
      return { i: i, f: t - i };
    }
    var X = ax(p.x, b.min.x, b.max.x, d.nx);
    var Y = ax(p.y, b.min.y, b.max.y, d.ny);
    var Z = ax(p.z, b.min.z, b.max.z, d.nz);
    return { ix: X.i, iy: Y.i, iz: Z.i, fx: X.f, fy: Y.f, fz: Z.f };
  };

  //Trilinear interpolation of one scalar field across the 8 surrounding probes.
  //`get(ix,iy,iz)` returns the scalar at a grid cell. Pure; the heavy bake is elsewhere.
  B.trilerp = function(field, p, get){
    var g = B.gridCoords(field, p);
    var d = field.dims;
    function c(dx, dy, dz){
      var ix = Math.min(g.ix + dx, d.nx - 1);
      var iy = Math.min(g.iy + dy, d.ny - 1);
      var iz = Math.min(g.iz + dz, d.nz - 1);
      return get(ix, iy, iz);
    }
    var x0 = lerp(c(0,0,0), c(1,0,0), g.fx), x1 = lerp(c(0,1,0), c(1,1,0), g.fx);
    var x2 = lerp(c(0,0,1), c(1,0,1), g.fx), x3 = lerp(c(0,1,1), c(1,1,1), g.fx);
    var y0 = lerp(x0, x1, g.fy), y1 = lerp(x2, x3, g.fy);
    return lerp(y0, y1, g.fz);
  };

  function lerp(a, b, t){ return a + (b - a) * t; }

  B.lerp = lerp;
})(Echo.core.bake);



//bake/probe-field — CONSUME a baked acoustic probe field (probe-contract's other half).
//
//probe-contract.js froze the artifact shape + the trilerp math; this module is the
//runtime consumption seam, now that a-faraway-land's SoundProbeBake actually produces
//fields (packed Float32: PROBE_FIELDS.length floats per probe, probe index x-fastest
//then y then z — see the bake's header). Three jobs, all pure (no Web Audio, no DOM),
//so both the main-thread SceneAdapter and the physics Worker use the SAME logic:
//
//  fromPacked(header, floats)  manifest `probeField` header + the .bin bytes → a field
//                              probe-contract.validate accepts (null if it doesn't).
//  sampleAt(field, p)          trilerp EVERY contract field at a world position — the
//                              acoustic fingerprint of standing at p (drives the reverb
//                              bus + ambience coloring at the listener).
//  occlusionDelta / applySlot  per-SOURCE occlusion, folded into one frozen param slot.
//
//OCCLUSION HEURISTIC (worth being honest about): the bake stores per-PROBE enclosure —
//"how sealed-in is this spot" — not pairwise listener↔source visibility. We approximate
//pairwise occlusion as |occ(source) − occ(listener)|: listener and source in the SAME
//cave → both ~1, delta ~0, unmuffled (correct — you're in the room with it); source in
//a cave while you stand outside (or vice versa) → delta ~1, muffled (correct); both in
//the open → 0 (correct). The one case it misses is two DIFFERENT enclosures with equal
//enclosure values — acceptable for v0.1, and strictly better than no occlusion at all.
//Head-locked ambience/UI has no meaningful world position, so it is EXEMPTED HERE rather
//than by every caller: applySlot leaves any slot carrying thread.FLAG_DRY untouched. The
//emitter owns that decision (ListenerAttachedEmitter/AreaEmitter set it by default), which
//is why there is no kind check in this file — a dry point source is equally valid.

Echo.core = Echo.core || {};
Echo.core.bake = Echo.core.bake || {};

(function(B){

  var PF = B.probeField = {};

  //Occlusion strength → how hard a fully-occluded source is muffled/quieted. Tuned, not
  //physical: −85% gain and an LPF slide toward 1.2 kHz reads as "behind a wall" without
  //losing the source entirely.
  var OCC_GAIN_CUT = 0.85;
  var OCC_LPF_FLOOR = 1200;   //Hz
  var OCC_WET_CUT = 0.7;      //occluded sources also reach the room's reverb less

  //Build a runtime field from the manifest's probeField header + the fetched Float32
  //payload. Returns null (never throws) when the pieces don't add up — a missing/corrupt
  //bin must degrade to "no baked acoustics", not break the soundscape.
  PF.fromPacked = function(header, floats){
    if(!header || !floats) return null;
    var stride = header.stride || B.PROBE_FIELDS.length;
    var field = {
      version: header.version,
      bounds: header.bounds,
      dims: header.dims,
      probes: floats,
      stride: stride,
      fields: header.fields || B.PROBE_FIELDS.slice()
    };
    var v = B.validate(field);
    if(!v.ok) return null;
    var n = field.dims.nx * field.dims.ny * field.dims.nz;
    if(floats.length < n * stride) return null;   //validate() only checks ≥ n
    //Precompute field name → packed offset once (sampleAt runs per frame).
    field._offset = {};
    for(var i = 0; i < field.fields.length; i++) field._offset[field.fields[i]] = i;
    return field;
  };

  //Trilerp ONE named field at world position p (probe-contract's own trilerp).
  PF.valueAt = function(field, p, name){
    var f = field._offset ? field._offset[name] : B.PROBE_FIELDS.indexOf(name);
    if(f == null || f < 0) return 0;
    var probes = field.probes, stride = field.stride, nx = field.dims.nx, ny = field.dims.ny;
    return B.trilerp(field, p, function(ix, iy, iz){
      return probes[(ix + nx * (iy + ny * iz)) * stride + f];
    });
  };

  //The full acoustic fingerprint at p (v2 fields). `out` is reused when given (per-frame,
  //no GC).
  PF.sampleAt = function(field, p, out){
    out = out || {};
    out.rt60Low     = PF.valueAt(field, p, 'rt60Low');
    out.rt60Mid     = PF.valueAt(field, p, 'rt60Mid');
    out.rt60High    = PF.valueAt(field, p, 'rt60High');
    out.preDelay    = PF.valueAt(field, p, 'preDelay');
    out.reverbGain  = PF.valueAt(field, p, 'reverbGain');
    out.echoDensity = PF.valueAt(field, p, 'echoDensity');
    out.occLow      = PF.valueAt(field, p, 'occLow');
    out.occMid      = PF.valueAt(field, p, 'occMid');
    out.occHigh     = PF.valueAt(field, p, 'occHigh');
    out.arrivalX    = PF.valueAt(field, p, 'arrivalX');
    out.arrivalY    = PF.valueAt(field, p, 'arrivalY');
    out.arrivalZ    = PF.valueAt(field, p, 'arrivalZ');
    return out;
  };

  //Pairwise-ish occlusion between the listener (pre-sampled) and a source position —
  //the |Δ enclosure| heuristic documented in the header, now PER BAND (the bake's
  //occlusion is transmission-aware, so a thin wooden wall gives dLow < dHigh: bass
  //passes, hiss doesn't). `out` is reused when given (per-source per-frame, no GC).
  PF.occlusionDelta = function(field, listenerSample, sourcePos, out){
    out = out || {};
    if(!field || !listenerSample || !sourcePos){ out.low = out.mid = out.high = 0; return out; }
    var l = PF.valueAt(field, sourcePos, 'occLow')  - listenerSample.occLow;
    var m = PF.valueAt(field, sourcePos, 'occMid')  - listenerSample.occMid;
    var h = PF.valueAt(field, sourcePos, 'occHigh') - listenerSample.occHigh;
    if(l < 0) l = -l; if(m < 0) m = -m; if(h < 0) h = -h;
    out.low = l > 1 ? 1 : l; out.mid = m > 1 ? 1 : m; out.high = h > 1 ? 1 : h;
    return out;
  };

  //Fold baked acoustics into ONE resolved param slot (after Emitter.toSlot, before/with
  //the medium percept — same idiom as medium.applySlot). occ = {low,mid,high} deltas:
  //  · gain duck from the mean of the LOW+MID deltas — a bass-transparent wall ducks
  //    less overall (the leaking lows carry the level)…
  //  · …while the LPF slides toward 1.2 kHz by the HIGH delta — highs die first, so the
  //    same wall reads as a muffled bassy thump, not just "quieter".
  //  · room wetness: the listener's baked reverbGain raises the source's reverbSend
  //    (occluded sources reach the room's reverb less — they're not in the room).
  //The slot schema is untouched (still gain + one LPF per source) — the bands collapse
  //here, so the thread contract doesn't change.
  PF.applySlot = function(floats, base, occ, listenerSample){
    var T = Echo.core.thread, F = T.FIELD;
    //Dry sources sit outside the room entirely — no duck, no LPF slide, no wetness raise.
    if(floats[base + F.flags] & T.FLAG_DRY) return floats;
    var oGain = occ ? (occ.low + occ.mid) * 0.5 : 0;
    var oHigh = occ ? occ.high : 0;
    //IN DECIBELS, not amplitude. Occlusion is a dB-like quantity (terrain LOS writes Maekawa's
    //dB / MAX_ATT_DB into it), so the duck is (1 − OCC_GAIN_CUT)^o: the same −16.5 dB when fully
    //occluded as before, but HALF the dB at half occlusion. The linear 1 − 0.85·o gave only
    //−1.6 dB at Maekawa's 5 dB shadow edge and −3.8 dB for a 10 dB hill: diffraction squashed.
    if(oGain > 0) floats[base + F.gain] *= Math.pow(1 - OCC_GAIN_CUT, oGain);
    //And the LPF slides in LOG frequency (geometric lerp). A linear Hz slide from 20 kHz to
    //1.2 kHz sat at 10.6 kHz at half occlusion — inaudibly dull — and did all its muffling in
    //the last tenth; per octave it is 4.9 kHz, the middle of the ramp the ear hears.
    if(oHigh > 0){
      var lpf = floats[base + F.lpfCutoff];
      if(lpf > OCC_LPF_FLOOR) floats[base + F.lpfCutoff] = lpf * Math.pow(OCC_LPF_FLOOR / lpf, oHigh);
    }
    if(listenerSample){
      var oMid = occ ? occ.mid : 0;
      var send = floats[base + F.reverbSend], room = listenerSample.reverbGain * (1 - OCC_WET_CUT * oMid);
      if(room > send) floats[base + F.reverbSend] = room > 1 ? 1 : room;
    }
    return floats;
  };

})(Echo.core.bake);



//worker/PhysicsResolver — the per-frame "physics" pass, factored out of any thread.
//
//This is the producer half of the thread spine: given the current emitter set, the
//listener position, and the medium, it RESOLVES every emitter into the frozen param
//schema (gain/filter/position/cone …) and publishes one consistent snapshot. It is
//exactly the work the SceneAdapter does inline today on the main thread — lifted into a
//pure, framework-free class so it can run on a Worker (physics-worker.js) OR on the main
//thread as a fallback when threading is unavailable. The Worker is therefore an
//OPTIMISATION, not a requirement; the resolution logic is identical either way and is
//unit-testable with plain `node` (no Web Audio, no real Worker).
//
//Coordinate convention (see Emitter.js): the AudioListener sits at the origin carrying
//world ORIENTATION; emitters emit positions TRANSLATED by the listener position but kept
//in world axes, so for a placed source only the listener's POSITION matters: orientation is the
//main-thread AudioListener's job. The one exception is a head-locked source, whose offset is in
//the head's own axes and needs the orientation to become a world one (ListenerAttachedEmitter).

Echo.core = Echo.core || {};
Echo.core.worker = Echo.core.worker || {};

(function(W){

  function PhysicsResolver(opts){
    opts = opts || {};
    this.maxSources = opts.maxSources || 64;
    this.emitters = [];                                   //live Emitter instances
    this.listener = { position: { x: 0, y: 0, z: 0 } };
    this.env = opts.env || { air: (Echo.core.medium && Echo.core.medium.DEFAULTS) };
    this.medium = null;                                   //global percept preset (e.g. UNDERWATER)
    this.mediumAmount = 1;
  }

  //Accept either ready Emitter instances (anything exposing toSlot) or plain authoring
  //descriptors (the cross-thread form — functions don't survive structured clone), which
  //we rebuild via the shared factory so the Worker reconstructs them exactly as the
  //adapter would.
  PhysicsResolver.prototype.setEmitters = function(list){
    var EM = Echo.core.emitters, MK = Echo.core.masks, out = [];
    for(var i = 0; i < list.length; i++){
      var e = list[i];
      var em = (e && typeof e.toSlot === 'function') ? e : EM.fromEntry(e);
      //Painted-region beds: bind the sampler the descriptor could not carry (functions do
      //not structured-clone). Unbound area emitters stay silent by design.
      if(em && em.kind === 'area' && MK && this.maskSet) em.sampler = MK.makeSampler(this.maskSet);
      out.push(em);
    }
    this.emitters = out;
    return this;
  };

  //The painted mask set (core/masks.fromHeader output). Plain data — Uint8Array + POJOs — so
  //it structured-clones to the worker intact; only the SAMPLER has to be rebuilt this side.
  PhysicsResolver.prototype.setMasks = function(set){
    this.maskSet = set || null;
    //Rebind anything already live, or a mask arriving after the emitters would never attach.
    if(this.emitters && this.emitters.length) this.setEmitters(this.emitters);
    return this;
  };

  //One streamed mask tile. Masks are TILED and arrive over time, so the set posted at load is
  //only a header — without this the worker would keep sampling a set that never gains a
  //single tile and every painted bed would be silent on the threaded path specifically. (The
  //main-thread path shares the object and would have worked, which is exactly the kind of
  //"works in the editor, silent in the build" split worth spelling out.)
  PhysicsResolver.prototype.putMaskTile = function(maskId, tileIdx, pixels){
    var MK = Echo.core.masks;
    if(!this.maskSet || !MK) return this;
    MK.putTile(this.maskSet, maskId, tileIdx, pixels);
    return this;
  };

  PhysicsResolver.prototype.setListener = function(pose){
    //Accept {x,y,z}, [x,y,z], or {position:{...}} — be liberal about the producer side.
    var p = pose && pose.position ? pose.position : pose;
    if(Array.isArray(p)) p = { x: p[0], y: p[1], z: p[2] };
    if(p) this.listener.position = { x: p.x || 0, y: p.y || 0, z: p.z || 0 };
    if(pose && pose.orient) this.listener.orient = pose.orient;   //{fx,fy,fz,ux,uy,uz}; kept when absent
    return this;
  };

  PhysicsResolver.prototype.setEnv = function(env){ this.env = env || this.env; return this; };

  //A global medium PERCEPT applied to every slot AFTER per-emitter resolution — the
  //underwater preset (steep LPF, spatial collapse, wetter) is the canonical case. Pass
  //null to clear (back to air). `amount` 0..1 lets the host crossfade in/out.
  PhysicsResolver.prototype.setMedium = function(preset, amount){
    this.medium = preset || null;
    this.mediumAmount = amount == null ? 1 : amount;
    return this;
  };

  //Baked acoustic probe field (bake/probe-field.fromPacked output). The packed floats
  //structured-clone across the thread boundary intact, so the host posts the field once
  //and every subsequent resolve() folds per-source occlusion + room wetness in. After
  //each resolve() this.probeSample holds the LISTENER's fingerprint (rt60/preDelay/
  //reverbGain/…) for the host to drive the reverb bus with — the bus lives with the
  //AudioContext, never in this worker.
  PhysicsResolver.prototype.setProbeField = function(field){
    this.probeField = field || null;
    this.probeSample = null;
    return this;
  };

  //Pairwise line-of-sight inputs (core/los) — the "what's between us" answer the baked field
  //structurally cannot give: it stores per-probe ENCLOSURE, so a hill between two open-air
  //points reads as Δ0 and does nothing.
  //
  //NOTE `heightAt` is a FUNCTION and functions do not structured-clone. On the real worker
  //path the host must instead post a sampled height grid and hand in a closure over it (or
  //leave terrain LoS to the main thread); `boxes` are plain data and cross freely. This is
  //why the setter takes both separately.
  PhysicsResolver.prototype.setLineOfSight = function(opts){
    opts = opts || {};
    this.heightAt = typeof opts.heightAt === 'function' ? opts.heightAt : null;
    this.losBoxes = opts.boxes || null;
    this.losSamples = opts.samples || 24;
    return this;
  };

  //Resolve every emitter into `snapshot` (a SabSnapshot or LocalSnapshot — both expose a
  //flat `.floats` and the beginWrite/endWrite seqlock bracket). Slots with no emitter are
  //zeroed (flags=0 ⇒ inactive) so the consumer reclaims their voices. Returns the source
  //count the consumer should scan (== maxSources; slot index IS sourceId, per schema).
  PhysicsResolver.prototype.resolve = function(snapshot){
    var T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, flagIdx = T.FIELD.flags;
    var floats = snapshot.floats, max = this.maxSources, ems = this.emitters;

    var MED = Echo.core.medium, med = this.medium, amt = this.mediumAmount;
    //Baked acoustics: sample the listener's fingerprint once per resolve, then fold
    //per-source Δ-occlusion + room wetness into each slot (see bake/probe-field). The
    //source's effective world position is read back off the slot (listener-local +
    //listener), which handles line emitters' closest-point and keeps head-locked
    //sources naturally un-occluded (they sit at the listener → Δ = 0).
    var PF = Echo.core.bake && Echo.core.bake.probeField, pf = this.probeField, probe = null;
    var lp = this.listener.position, F = T.FIELD, src = this._srcScratch || (this._srcScratch = { x: 0, y: 0, z: 0 });
    if(PF && pf){
      probe = this.probeSample = PF.sampleAt(pf, lp, this.probeSample || {});
      //Room's dominant open direction, for AreaEmitter's bed aim (see its toSlot).
      var av = this._arrival || (this._arrival = { x: 0, y: 0, z: 0 });
      av.x = probe.arrivalX; av.y = probe.arrivalY; av.z = probe.arrivalZ;
      if(this.env) this.env.arrival = av;
    }

    //Wall clock for what eases over time (line of sight): resolve runs on the host's timer.
    var now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    var dt = this._lastResolve ? now - this._lastResolve : 0.016;
    this._lastResolve = now;
    if(dt > 0.25) dt = 0.25;

    snapshot.beginWrite();                                //→ odd seq (SAB); no-op (local)
    for(var s = 0; s < max; s++) floats[s * fps + flagIdx] = 0;   //mark all inactive
    for(var i = 0; i < ems.length; i++){
      var e = ems[i];
      if(e.id < 0 || e.id >= max) continue;              //out-of-range id ⇒ skip
      var base = e.id * fps;
      e.toSlot(floats, base, this.listener, this.env);
      //Line of sight needs NO bake, so this runs whenever either input is present.
      var LOS = Echo.core.los, losOn = LOS && (this.heightAt || (this.losBoxes && this.losBoxes.length));
      if((probe || losOn) && floats[base + flagIdx] && !(floats[base + flagIdx] & T.FLAG_DRY)){
        src.x = floats[base + F.posX] + lp.x; src.y = floats[base + F.posY] + lp.y; src.z = floats[base + F.posZ] + lp.z;
        var occ = PF.occlusionDelta(pf, probe, src, this._occScratch || (this._occScratch = {}));
        if(losOn){
          //Cached and smoothed per slot, exactly as SceneAdapter does (LineOfSight.track).
          LOS.applyBands(occ, LOS.track(this._los || (this._los = {}), e.id, lp, src,
            { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples }, now, dt));
        }
        PF.applySlot(floats, base, occ, probe);
      }
      if(med && MED && MED.applySlot) MED.applySlot(floats, base, med, amt); //global percept
    }
    snapshot.endWrite(max);                               //→ even seq + publish count
    return max;
  };

  //Drain the discrete-event ring (spawn/free/trigger/listener/medium) into caller
  //handlers. Param STATE rides the seqlock above; this is for things that must not be
  //coalesced. handlers is keyed by opcode name: { spawnSource, freeSource, triggerOneshot,
  //setMedium, setListener }. Returns the number of events dispatched.
  PhysicsResolver.prototype.drainEvents = function(ring, handlers){
    var OP = Echo.core.thread.OP, n = 0;
    ring.drain(function(rec){
      n++;
      switch(rec[0]){
        case OP.SPAWN_SOURCE:    if(handlers.spawnSource)    handlers.spawnSource(rec[1], rec[2], rec[3]); break;
        case OP.FREE_SOURCE:     if(handlers.freeSource)     handlers.freeSource(rec[1]); break;
        case OP.TRIGGER_ONESHOT: if(handlers.triggerOneshot) handlers.triggerOneshot(rec[1], rec[2]); break;
        case OP.SET_MEDIUM:      if(handlers.setMedium)      handlers.setMedium(rec[1]); break;
        case OP.SET_LISTENER:    if(handlers.setListener)    handlers.setListener(rec); break;
        default: n--; break;                              //NOOP / unknown
      }
    });
    return n;
  };

  W.PhysicsResolver = PhysicsResolver;
})(Echo.core.worker);



//worklet/SnapshotReader — the consumer half of the thread spine: read the latest
//consistent param snapshot, and NEVER stall on a writer.
//
//This is the reference implementation of the "graceful underflow" the research doc
//mandates: the audio side must produce a frame every quantum, so if the producer is
//mid-write (a torn seqlock read), the reader keeps its LAST-KNOWN values rather than
//blocking or reading garbage. A momentary param staleness is inaudible; a stalled audio
//thread is a click.
//
//It is pure (no Web Audio) so it unit-tests with plain `node`. The real AudioWorklet
//(echo-processor.js) cannot import this module — the worklet global scope has no module
//system — so it inlines the same tiny read loop; this file is the tested source of truth
//that copy must mirror.

Echo.core = Echo.core || {};
Echo.core.worklet = Echo.core.worklet || {};

(function(WL){

  function SnapshotReader(snapshot, opts){
    opts = opts || {};
    var T = Echo.core.thread;
    this.snapshot = snapshot;
    this.maxSources = opts.maxSources || snapshot.maxSources;
    this.fps = T.FIELDS_PER_SOURCE;
    this.retries = opts.retries || 4;

    var size = this.maxSources * this.fps;
    this.frame = new Float32Array(size);    //last-known: what the consumer should apply
    this._scratch = new Float32Array(size); //torn reads land here, never in `frame`
    this.num = 0;                           //last-known source count
    this.stats = { reads: 0, underflows: 0, num: 0 };
  }

  //Refresh `frame`/`num` from the snapshot. On a clean read, commits the new values and
  //returns the source count. On a torn read (SAB writer mid-write), leaves `frame`/`num`
  //untouched (last-known), bumps the underflow counter, and returns the prior count.
  //
  //Critical: SabSnapshot.read() copies into the scratch buffer BEFORE it knows the read
  //was clean, so we MUST read into _scratch and only promote to `frame` on success — never
  //let a torn copy reach the buffer the consumer applies.
  SnapshotReader.prototype.read = function(){
    this.stats.reads++;
    var n = this.snapshot.read(this._scratch, this.retries);
    if(n < 0){                              //torn: keep last-known
      this.stats.underflows++;
      return this.num;
    }
    this.frame.set(this._scratch);
    this.num = n;
    this.stats.num = n;
    return n;
  };

  WL.SnapshotReader = SnapshotReader;
})(Echo.core.worklet);



//runtime/adapters/three-adapter — the per-frame bridge from a scene to the Engine.
//
//Despite the name it is framework-AGNOSTIC and duck-typed: it accepts any "listener
//object" exposing a world position + orientation (a THREE.Camera, an A-Frame entity's
//object3D, or a plain {position, forward, up}), and any emitter manifest entries. It owns
//the per-frame loop:
//   1. push the listener pose into the Engine,
//   2. diff the streamer's in-range emitter set against what's live (spawn new / free gone),
//   3. resolve every live emitter into the frozen param snapshot and call engine.update().
//
//Coordinate convention (see emitters/Emitter header): the AudioListener sits at the ORIGIN
//carrying the world orientation, and emitters emit positions TRANSLATED to the listener but
//in world axes — so HRTF rotation is handled by the AudioListener and the adapter only
//tracks the listener's world position to translate against. No THREE import; if the object
//offers getWorldPosition/getWorldDirection we use them, otherwise we read fields directly.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(A){

  function SceneAdapter(opts){
    opts = opts || {};
    this.engine = opts.engine;
    this.streamer = opts.streamer || null;
    this.ecotope = opts.ecotope || null;
    this.envProvider = opts.envProvider || null; //(listenerPos) → {air, material, biome}
    //Pairwise line-of-sight (core/los). The baked field only knows per-probe ENCLOSURE, so a
    //hill or a lone wall between listener and source registers as nothing; these give the
    //"what's between us" answer the bake structurally cannot. Both optional — absent, the
    //behaviour is exactly the pre-LoS behaviour.
    this.heightAt = opts.heightAt || null;       //(x,z) → y terrain sampler
    this.losBoxes = opts.losBoxes || null;       //[{x,y,z,sx,sy,sz,yaw}] acoustic boxes
    this.losSamples = opts.losSamples || 24;
    //Painted soundscape masks (core/masks). AreaEmitter carries only a maskId; the HOST owns
    //the mask set and injects the sampler, because functions can't cross a thread boundary.
    this.maskSet = opts.maskSet || null;
    var T = Echo.core.thread;
    this.maxSources = opts.maxSources || (this.engine && this.engine.pool ? this.engine.pool.capacity : 24);
    this.floats = new Float32Array(this.maxSources * T.FIELDS_PER_SOURCE);

    this.listenerPos = { x: 0, y: 0, z: 0 };
    this.live = Object.create(null);  //manifestId → { id (slot), emitter, entry }
    this.extraEmitters = [];          //hand-placed (echo-emitter) entries, positions live
    this.oneShots = [];               //ecotope transients: { id, emitter, age, ttl }
    this.playlistVoices = [];         //sequenced-bed voices: { id, assetId, emitter }
    this.freeIds = [];
    for(var i = this.maxSources - 1; i >= 0; i--) this.freeIds.push(i);

    //Baked acoustics (bake/probe-field): set explicitly, or picked up automatically from
    //the streamer once its manifest names one. _probeSample is the per-frame listener
    //fingerprint (reused, no GC); _roomT throttles reverb retunes to ~4 Hz.
    this.probeField = opts.probeField || null;
    this._probeSample = {};
    this._roomT = 1e9;
  }

  //Is pairwise line-of-sight available? It needs NO BAKE — that is the whole point, since a
  //hill occludes whether or not anyone has pressed Bake — so it gates the per-source fold
  //independently of the probe field.
  SceneAdapter.prototype._losActive = function(){
    return !!(Echo.core.los && (this.heightAt || (this.losBoxes && this.losBoxes.length)));
  };

  //--- emitter factory from a manifest entry ---------------------------------
  //A clip's authored loudness (assets[].gain, linear; 1 when unstated). Songs and scattered
  //one-shots never pass through buildEmitter, so their hosts ask for it through a port.
  SceneAdapter.prototype._assetGain = function(assetId){
    var R = Echo.runtime && Echo.runtime.streaming;
    if(!R || !R.assetVolume || !this.streamer || !this.streamer.assetIndex) return 1;
    return R.assetVolume({ assetId: assetId }, this.streamer.assetIndex());
  };

  SceneAdapter.prototype.buildEmitter = function(entry){
    //Delegates to the shared emitter factory so the adapter, the physics Worker, and
    //soundscape.json load all reconstruct emitters identically. id is assigned by the
    //caller after build (sync() sets it from the slot), so force -1 here.
    var em = Echo.core.emitters.fromEntry(entry);
    em.id = -1;
    //Fold the clip's authored loudness (assets[].gain) into the emitter volume. Done here
    //rather than in sync() so it survives every later re-resolve, and via the shared helper
    //so the editor's audition folds it identically.
    var R = Echo.runtime && Echo.runtime.streaming;
    if(R && R.assetVolume && this.streamer && this.streamer.assetIndex){
      em.volume = R.assetVolume(entry, this.streamer.assetIndex());
    }
    //Bind the mask sampler onto area emitters — without it AreaEmitter.toSlot marks the slot
    //inactive and the bed is silent (which is what every area emitter did before this).
    this._bindMask(em);
    return em;
  };

  //Mask set for painted regions; picked up from the streamer once its manifest names one.
  SceneAdapter.prototype.setMasks = function(set){ this.maskSet = set || null; return this; };
  SceneAdapter.prototype._bindMask = function(em){
    if(!em || em.kind !== 'area') return em;
    var MK = Echo.core.masks;
    var set = this.maskSet || (this.streamer && this.streamer.masks) || null;
    if(MK && set) em.sampler = MK.makeSampler(set);
    return em;
  };

  //--- listener pose (duck-typed) --------------------------------------------
  SceneAdapter.prototype.setListenerFromObject = function(obj){
    var pose = readPoseMatrix(obj);
    var pos = pose ? pose.pos : readWorldPos(obj);
    var fwd = pose ? pose.fwd : readForward(obj);
    var up  = pose ? pose.up  : readUp(obj);
    this.listenerPos = pos;
    //Kept, not just forwarded. Anything head-relative needs to know which way the head is
    //pointing — wind on the ears is the obvious one, and it is not derivable from the pose
    //the Engine was handed because that is expressed in the listener's own frame.
    this.listenerFwd = fwd;
    this.listenerUp = up;
    this.listenerOrient = { fx: fwd.x, fy: fwd.y, fz: fwd.z, ux: up.x, uy: up.y, uz: up.z };
    this.engine.setListener({ x: 0, y: 0, z: 0 }, this.listenerOrient);
  };

  //Start (or restart) the audio for one entry on slot `id`. Returns false only when the clip
  //has not finished loading, which is the caller's signal to hand the slot back and try again
  //on a later sync. Factored out because it is needed in TWO places now — a first spawn and a
  //re-spawn after the engine reclaimed the voice — and those must not drift apart.
  SceneAdapter.prototype._startVoice = function(id, entry){
    //`entry.buffer` is an AudioBuffer the caller made itself, with no asset and no manifest —
    //the one-shot twin of `textureDesc` below. A creak has no recording to name because it is
    //synthesised at load from the tree's own height.
    var buf = entry.buffer ||
      ((entry.assetId != null && this.streamer) ? this.streamer.cache.get(entry.assetId) : null);
    if(entry.assetId != null && !buf) return false;
    //Endless audio: `synth` asks for the clip to be re-synthesised rather than looped. The
    //descriptor is fetched lazily, so the first pass through here usually has none — the
    //bed loops until it lands, and the next sync() that re-spawns it picks up the texture.
    //Looping meanwhile is the right failure; silence would not be.
    //An entry may carry its descriptor INLINE rather than naming one in the manifest. That is
    //how a DERIVED source works — the wind layer builds a descriptor from the wind field and
    //the surface under it, and there is no asset to name because there is no recording. The
    //object is shared by reference on purpose: TextureStats' generator re-reads it every
    //block, so the owner retunes a running voice by writing into the same descriptor.
    var tex = entry.textureDesc ||
      ((entry.synth && this.streamer && this.streamer.texture)
        ? this.streamer.texture(entry.assetId, entry.synth) : null);
    if(tex && this.engine.spawnTexture){
      this.engine.spawnTexture(id, tex, { buffer: buf, playbackRate: entry.playbackRate || 1 });
    }
    else if(buf) this.engine.spawn(id, buf, { loop: !!entry.loop, playbackRate: entry.playbackRate || 1 });
    return true;
  };

  //The author changed a live entry (volume, distances …): rebuild its emitter from it and leave the
  //voice playing. Position needs no call, update() re-reads it every frame.
  SceneAdapter.prototype.refresh = function(entry){
    var L = this.live[entry.id];
    if(!L) return;                       //not live yet: it will be built from the entry as it is
    var em = this.buildEmitter(entry);
    em.id = L.id;
    L.emitter = em; L.entry = entry;
  };

  //_startVoice, if the source is loud enough to have a voice (Engine.admits). Refused, it stays live
  //and silent, its slot still resolved, and is asked about again each frame. Its gain is the slot's:
  //last frame's, or for a new entry the one sync() has just resolved. False only while loading.
  SceneAdapter.prototype._startIfHeard = function(id, entry){
    var E = this.engine, T = Echo.core.thread, b = id * T.FIELDS_PER_SOURCE;
    var gain = this.floats[b + T.FIELD.gain], dry = !!(this.floats[b + T.FIELD.flags] & T.FLAG_DRY);
    if(E.admits && !E.admits(gain, dry, entry.textureDesc)) return true;
    if(!this._startVoice(id, entry)) return false;
    //Ranked at its real level at once; at 0 the next newcomer in this same pass would evict it.
    var v = E.pool && E.pool.get && E.pool.get(id);
    if(v){ v._lastGain = gain; v._dry = dry; }
    return true;
  };

  //--- spawn/free diff against the active set --------------------------------
  SceneAdapter.prototype.sync = function(activeEntries, env){
    var nowSet = Object.create(null), i;
    for(i = 0; i < activeEntries.length; i++){
      var entry = activeEntries[i], key = entry.id;
      nowSet[key] = true;
      var L = this.live[key];
      if(L){
        //Already live — but the ENGINE may have taken its voice away underneath us. An
        //AreaEmitter whose coverage falls to zero marks its slot INACTIVE, and Engine.update
        //frees any voice whose slot is inactive. Both halves are right on their own (a bed
        //you are not standing in must not hold one of 24 voices), but nothing gave the voice
        //back: walking out of a painted region and back in left it silent for the rest of the
        //session, because this branch only ever asked whether the ENTRY was live, never
        //whether it still had a voice. Same for a source that simply ended, or was stolen.
        var hasV = this.engine.hasVoice ? this.engine.hasVoice(L.id) : (this.engine.pool && this.engine.pool.get && this.engine.pool.get(L.id));
        if(this.engine.pool && !hasV){
          this._startIfHeard(L.id, L.entry || entry);
        }
        continue;
      }
      var id = this.freeIds.pop();
      if(id == null) continue;                 //voice budget exhausted
      var em = this.buildEmitter(entry); em.id = id;
      if(this._los) Echo.core.los.forget(this._los, id);   //a new voice on this slot: no inherited occlusion
      em.toSlot(this.floats, id * Echo.core.thread.FIELDS_PER_SOURCE,
                { position: this.listenerPos, orient: this.listenerOrient }, env);
      if(!this._startIfHeard(id, entry)){
        this.floats[id * Echo.core.thread.FIELDS_PER_SOURCE + Echo.core.thread.FIELD.flags] = 0;
        this.freeIds.push(id); continue; } //asset still loading
      this.live[key] = { id: id, emitter: em, entry: entry };
    }
    //Free emitters that left the active set.
    for(var k in this.live){
      if(nowSet[k]) continue;
      this.engine.free(this.live[k].id);
      this.freeIds.push(this.live[k].id);
      delete this.live[k];
    }
  };

  //--- ecotope transients (optional) -----------------------------------------
  //`env` is the frame's environment/condition context. It used to be just the biome string,
  //which is why pools tagged timeOfDay/weather fired unconditionally — nothing ever supplied
  //those values. A bare string is still accepted so existing callers keep working.
  //DELEGATES to runtime/EcotopeHost — the same glue the editor's audition runs, so scatter
  //behaves identically whether you're authoring it or shipping it. This used to be a second,
  //adapter-only implementation, which is why interval/jitter settings were inaudible in the
  //editor (it drives ThreadedEngine, never this adapter).
  SceneAdapter.prototype.tickEcotope = function(dt, env, assetResolver){
    if(!this.ecotope) return;
    //Same ground the line of sight reads, so a spawn is never buried in it.
    if(!this.ecotope.heightAt && this.heightAt) this.ecotope.heightAt = this.heightAt;
    var self = this, EM = Echo.core.emitters;
    if(!this._ecoHost){
      this._ecoHost = new Echo.runtime.EcotopeHost({
        engine: this.ecotope,
        ports: {
          allocId:   function(){ var id = self.freeIds.pop(); return id == null ? null : id; },
          releaseId: function(id){ self.freeIds.push(id); },
          spawn:     function(id, buf, o){ self.engine.spawn(id, buf, { playbackRate: o.playbackRate }); },
          free:      function(id){ self.engine.free(id); },
          resolve:   function(assetId){ return self._ecoResolve ? self._ecoResolve(assetId) : null; },
          gainOf:    function(assetId){ return self._assetGain(assetId); },
          //oneShots stays the adapter's own list (update() resolves each into a slot), so
          //the emitter objects are rebuilt here from the host's live records.
          publish:   function(liveList){
            var out = [];
            for(var i = 0; i < liveList.length; i++){
              var o = liveList[i];
              if(!o.emitter){
                o.emitter = new EM.PointEmitter({ id: o.id, position: o.position,
                  volume: o.volume, playbackRate: o.playbackRate,
                  refDistance: o.refDistance != null ? o.refDistance : 1,
                  maxDistance: o.maxDistance, distanceModel: o.distanceModel });
              }
              out.push(o);
            }
            self.oneShots = out;
          }
        }
      });
    }
    this._ecoResolve = assetResolver;
    var ctx = (typeof env === 'string' || env == null) ? { biome: env || null } : env;
    this._ecoHost.tick(dt, ctx, this.listenerPos);
  };

  //Sequenced beds (music / radio). Lazily built from the streamer's manifest, and DELEGATES
  //to runtime/PlaylistHost — the same glue ThreadedEngine runs, so a playlist behaves
  //identically whether you are authoring it or shipping it. Writing this glue adapter-side
  //only is exactly how ecotope scatter ended up inaudible in the editor.
  SceneAdapter.prototype.tickPlaylists = function(dt, env){
    var self = this, MK = Echo.core.masks, EM = Echo.core.emitters;
    if(!this._playlistHost){
      var entries = this.streamer ? this.streamer.playlists() : [];
      if(!entries.length) return;
      this._playlistHost = new Echo.runtime.PlaylistHost({
        ports: {
          allocId:   function(){ var id = self.freeIds.pop(); return id == null ? null : id; },
          releaseId: function(id){ self.freeIds.push(id); },
          play:      function(id, buf, o){ self.engine.spawn(id, buf, { playbackRate: o.playbackRate, fadeInSec: o.fadeInSec, loop: false }); },
          release:   function(id, fade){ self.engine.free(id, fade); },
          //playlistVoices is the adapter's own list, resolved into slots by update() —
          //the same shape oneShots takes for ecotope. WITHOUT THIS the voices have no
          //parameter slot, Engine.update frees them after the 0.25 s spawn grace, and the
          //music plays for an instant and stops. See PlaylistHost's header.
          publish: function(liveList){
            var out = [];
            for(var i = 0; i < liveList.length; i++){
              var v = liveList[i];
              var rec = self._plRecs && self._plRecs[v.id];
              //Rebuild only when the voice is new or now playing a different track — an
              //AreaEmitter holds the mask sampler binding, and rebuilding one per frame
              //would rebind it 60 times a second for nothing.
              if(!rec || rec.assetId !== v.assetId){
                var em = new EM.AreaEmitter({ id: v.id, maskId: v.maskId, bedRadius: v.bedRadius,
                                              dry: v.dry, volume: v.volume });
                self._bindMask(em);
                rec = { id: v.id, assetId: v.assetId, emitter: em };
              }
              rec.emitter.id = v.id;
              out.push(rec);
            }
            var byId = Object.create(null);
            for(var j = 0; j < out.length; j++) byId[out[j].id] = out[j];
            self._plRecs = byId;
            self.playlistVoices = out;
          },
          resolve:   function(assetId){ return self.streamer ? self.streamer.cache.get(assetId) : null; },
          gainOf:    function(assetId){ return self._assetGain(assetId); },
          prefetch:  function(assetId){ if(self.streamer) self.streamer.ensureAsset(assetId); },
          coverageAt: function(maskId){
            var set = self.maskSet || (self.streamer && self.streamer.masks);
            return (set && MK) ? MK.sampleAt(set, maskId, self.listenerPos.x, self.listenerPos.z) : 0;
          },
          durationOf: function(assetId){
            var b = self.streamer ? self.streamer.cache.get(assetId) : null;
            return b && b.duration ? b.duration : 0;
          }
        }
      });
      this._playlistHost.setPlaylists(entries);
    }
    this._playlistHost.tick(dt, env);
  };

  //--- the medium ------------------------------------------------------------
  //A global PERCEPT laid over every resolved slot after occlusion — the underwater preset
  //(medium/underwater.js) is the case it exists for. ThreadedEngine/PhysicsResolver have had
  //this all along; the main-thread adapter (what echo-soundscape runs) never applied it, so a
  //host calling setMedium on it got nothing. `preset` is a preset object or its name on
  //Echo.core.medium ('UNDERWATER'); null clears to air. `amount` 0..1 crossfades.
  SceneAdapter.prototype.setMedium = function(preset, amount){
    var MED = Echo.core.medium;
    if(typeof preset === 'string') preset = MED ? MED[preset] : null;
    var a = +amount;
    a = (a === a) ? (a < 0 ? 0 : (a > 1 ? 1 : a)) : 1;
    this._medium = (preset && a > 0.001) ? preset : null;
    this._mediumAmount = a;
    return this;
  };

  SceneAdapter.prototype._applyMedium = function(base){
    var MED = Echo.core.medium, F = Echo.core.thread.FIELD;
    if(!this._medium || !MED || !MED.applySlot || !this.floats[base + F.flags]) return;
    MED.applySlot(this.floats, base, this._medium, this._mediumAmount);
  };

  //--- isolating a sound (debugging by ear) ------------------------------------
  //"Something is clicking — what is it?" Mute or solo live voices by any piece of their id
  //('wind:', 'water:w:trickle', 'creak', 'surf'…), case-insensitive. Applied after every other
  //gain, so a muted voice keeps its place and comes straight back. isolate(null) clears it.
  //  spec: { mute: [strings], solo: [strings] } — solo wins: with any solo, only matches play.
  SceneAdapter.prototype.isolate = function(spec){
    function list(v){ return (v == null ? [] : [].concat(v)).map(function(x){ return String(x).toLowerCase(); }).filter(Boolean); }
    var mute = list(spec && spec.mute), solo = list(spec && spec.solo);
    this._isolate = (mute.length || solo.length) ? { mute: mute, solo: solo } : null;
    return this._isolate;
  };
  SceneAdapter.prototype._isolated = function(id){
    var I = this._isolate, s = String(id).toLowerCase(), i;
    if(I.solo.length){
      for(i = 0; i < I.solo.length; i++) if(s.indexOf(I.solo[i]) >= 0) return false;
      return true;
    }
    for(i = 0; i < I.mute.length; i++) if(s.indexOf(I.mute[i]) >= 0) return true;
    return false;
  };

  //Every live voice as the ear hears it THIS frame, loudest first: id, what plays it (recipe or
  //asset), the resolved gain in dB (distance × occlusion × medium × volume — what actually
  //reaches the panner), distance, and whether it is muted by isolate().
  SceneAdapter.prototype.who = function(limit){
    var T = Echo.core.thread, F = T.FIELD, fps = T.FIELDS_PER_SOURCE, out = [], k;
    var bank = this.engine && this.engine.bank;
    for(k in this.live){
      var L = this.live[k], b = L.id * fps, e = L.entry || {}, td = e.textureDesc;
      var g = this.floats[b + F.gain], x = this.floats[b + F.posX], y = this.floats[b + F.posY], z = this.floats[b + F.posZ];
      var what = td ? ((td.model || 'WindRecipe') + ':' + ((td.recipe && td.recipe.id) || td.kind) + (td.cls ? ' (' + td.cls + ')' : ''))
                    : (e.buffer ? 'one-shot' : (e.assetId != null ? 'asset ' + e.assetId : '?'));
      var rec = bank && bank.records ? bank.records[L.id] : null;
      out.push({ id: k, what: what, dB: g > 0 ? +(20 * Math.log10(g)).toFixed(1) : -Infinity,
                 dist: +Math.sqrt(x * x + y * y + z * z).toFixed(1),
                 voice: rec ? (rec.rendered ? (rec.direct >= 0 ? 'bank·direct' : 'bank') : 'virtual') : (this.engine.pool && this.engine.pool.get(L.id) ? 'node' : '—'),
                 muted: !!(this._isolate && this._isolated(k)) });
    }
    out.sort(function(a, b){ return b.dB - a.dB; });
    return limit > 0 ? out.slice(0, limit) : out;
  };

  //--- the frame -------------------------------------------------------------
  SceneAdapter.prototype.update = function(dt, listenerObj, opts){
    opts = opts || {};
    //The frame's clock, for what eases over time (line of sight).
    this._dt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    this._clock = (this._clock || 0) + this._dt;
    if(listenerObj) this.setListenerFromObject(listenerObj);
    var env = this.envProvider ? this.envProvider(this.listenerPos) : { air: Echo.core.medium.DEFAULTS };

    //env doubles as the condition context: emitters whose authored condition doesn't match
    //the current time/weather/biome never enter the active set (and so fade out, not click).
    var active = this.streamer ? this.streamer.update(this.listenerPos, env, this.extraEmitters) : [];
    if(opts.emitters) active = active.concat(opts.emitters);
    if(this.extraEmitters.length) active = active.concat(this.extraEmitters);
    this.sync(active, env);

    if(this.ecotope) this.tickEcotope(dt, env, opts.ecotopeAsset);
    this.tickPlaylists(dt, env);

    //Baked acoustics: adopt the streamer's probe field when it lands, then sample the
    //listener's acoustic fingerprint once per frame. The reverb bus retunes at ~4 Hz
    //(setRoom self-guards small drifts); per-source occlusion applies every frame below.
    var PF = Echo.core.bake && Echo.core.bake.probeField;
    if(!this.probeField && this.streamer && this.streamer.probeField) this.probeField = this.streamer.probeField;
    var probe = null;
    if(PF && this.probeField){
      probe = PF.sampleAt(this.probeField, this.listenerPos, this._probeSample);
      //Hand the room's dominant open direction to the emitters — AreaEmitter aims its bed
      //along it so a forest heard from a cave comes from the cave mouth.
      var av = this._arrival || (this._arrival = { x: 0, y: 0, z: 0 });
      av.x = probe.arrivalX; av.y = probe.arrivalY; av.z = probe.arrivalZ;
      env.arrival = av;
      this._roomT += dt;
      if(this.engine.setRoom && this._roomT > 0.25){
        this._roomT = 0;
        this._roomBands = this._roomBands || {};
        this._roomBands.low = probe.rt60Low; this._roomBands.mid = probe.rt60Mid; this._roomBands.high = probe.rt60High;
        this.engine.setRoom(this._roomBands, probe.preDelay, probe.reverbGain, probe.echoDensity);
      }
    }

    //Resolve every live emitter + one-shot into its slot; age out finished one-shots.
    var num = 0, T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, listener = { position: this.listenerPos, orient: this.listenerOrient };
    for(var k in this.live){
      var L = this.live[k];
      //Refresh position from the (possibly moving) entry each frame — static manifest
      //emitters are unchanged; hand-placed/attached entries track their entity.
      //
      //⚠ TWO ENTRY SHAPES ARE IN THE WILD and Emitter.fromEntry's vec() treats them
      //OPPOSITELY, so this has to as well:
      //  array [x,y,z] (soundscape.json, echo-emitter) — vec() COPIED it into a new {x,y,z},
      //    so the copy has to be re-read from the entry every frame or the source never moves.
      //  object {x,y,z} (WindLayer and its creaks) — vec() kept the SAME object, so the
      //    emitter's position IS the entry's, and WindLayer pans a voice by writing into it.
      //Indexing [0]/[1]/[2] into the object form wrote `undefined` straight into the live
      //emitter (and, being the same object, destroyed the entry's copy too), which is a NaN
      //distance, a NaN gain, and an AudioParam throw on the first frame a wind voice was live
      //— on the first world that ever mounted echo-soundscape and the wind layer together.
      //
      //IDENTITY IS THE TEST, not the shape: if they are already the same object there is
      //nothing to copy, and copying is exactly what breaks it.
      var ep = L.entry && L.entry.position, P = L.emitter.position;
      if(ep && P && ep !== P){
        if(Array.isArray(ep)){ P.x = ep[0]; P.y = ep[1]; P.z = ep[2]; }
        else { P.x = ep.x; P.y = ep.y; P.z = ep.z; }
      }
      //A line source's length is live too (WaterLayer glides a beach's as its bin regroups).
      if(L.entry && L.entry.sourceLength != null) L.emitter.sourceLength = L.entry.sourceLength;
      L.emitter.toSlot(this.floats, L.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(L.id * fps, probe);
      if(this._medium) this._applyMedium(L.id * fps);
      if(this._isolate && this._isolated(k)) this.floats[L.id * fps + T.FIELD.gain] = 0;
      if(L.id + 1 > num) num = L.id + 1;
    }
    //Ageing/freeing belongs to EcotopeHost (tickEcotope above already ran it this frame);
    //here we only resolve whatever is still live into its slot.
    for(var i = 0; i < this.oneShots.length; i++){
      var o = this.oneShots[i];
      if(!o.emitter) continue;
      o.emitter.toSlot(this.floats, o.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(o.id * fps, probe);
      if(this._medium) this._applyMedium(o.id * fps);
      if(o.id + 1 > num) num = o.id + 1;
    }
    //Sequenced beds. Same treatment: PlaylistHost owns starting and releasing them, this
    //only states each frame that the voice is still there and where in the world it sits —
    //which for an area bed means "scaled by the painted coverage under the listener".
    for(var pi = 0; pi < this.playlistVoices.length; pi++){
      var pv = this.playlistVoices[pi];
      if(!pv.emitter) continue;
      pv.emitter.toSlot(this.floats, pv.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(pv.id * fps, probe);
      if(this._medium) this._applyMedium(pv.id * fps);
      if(pv.id + 1 > num) num = pv.id + 1;
    }

    this.engine.update(this.floats, num);
    return num;
  };

  //Fold baked occlusion + room wetness into one resolved slot. The source's EFFECTIVE
  //world position is read back off the slot (listener-local + listener) — kind-agnostic:
  //a line emitter's closest point comes out right, and a head-locked (listener-attached)
  //source sits AT the listener, so its Δ-occlusion is naturally 0 (no self-muffling).
  SceneAdapter.prototype._applyProbe = function(base, probe){
    var T = Echo.core.thread, F = T.FIELD, PF = Echo.core.bake.probeField, LOS = Echo.core.los;
    if(!this.floats[base + F.flags]) return;   //slot inactive (e.g. pointless line skeleton)
    if(this.floats[base + F.flags] & T.FLAG_DRY) return; //dry: no room, no occlusion (cheap out)
    var s = this._srcScratch || (this._srcScratch = { x: 0, y: 0, z: 0 });
    s.x = this.floats[base + F.posX] + this.listenerPos.x;
    s.y = this.floats[base + F.posY] + this.listenerPos.y;
    s.z = this.floats[base + F.posZ] + this.listenerPos.z;
    var occ = PF.occlusionDelta(this.probeField, probe, s, this._occScratch || (this._occScratch = {}));
    //Terrain/object line of sight, folded per band on top of the Δ-enclosure answer.
    if(LOS && (this.heightAt || this.losBoxes)) LOS.applyBands(occ, this._losFor((base / T.FIELDS_PER_SOURCE) | 0, s));
    PF.applySlot(this.floats, base, occ, probe);
  };

  //Line of sight per source, cached at ~10 Hz and smoothed — see LineOfSight.track.
  SceneAdapter.prototype._losFor = function(id, s){
    return Echo.core.los.track(this._los || (this._los = Object.create(null)), id, this.listenerPos, s,
      { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples }, this._clock || 0, this._dt);
  };

  //--- duck-typed pose readers ----------------------------------------------
  //Real THREE/A-Frame objects: read the pose straight off matrixWorld. This sidesteps two
  //getWorld*() traps — they require a THREE.Vector3 target (a plain {x,y,z} throws), and
  //Object3D.getWorldDirection returns +Z while cameras/A-Frame entities FACE −Z (only
  //THREE.Camera overrides it) — and it yields the true rotation-aware up vector, which
  //Object3D.up (the static lookAt hint) is not. Column-major basis: X=[0,1,2],
  //Y(up)=[4,5,6], Z=[8,9,10], position=[12,13,14]; forward = −Z basis.
  function readPoseMatrix(obj){
    if(!(obj && obj.matrixWorld && obj.matrixWorld.elements)) return null;
    if(typeof obj.updateWorldMatrix === 'function') obj.updateWorldMatrix(true, false);
    var m = obj.matrixWorld.elements;
    return {
      pos: { x: m[12], y: m[13], z: m[14] },
      fwd: norm({ x: -m[8], y: -m[9], z: -m[10] }),
      up:  norm({ x: m[4], y: m[5], z: m[6] })
    };
  }
  //Plain-object fallbacks ({position, forward, up} duck listeners, e.g. tests).
  function readWorldPos(obj){
    if(!obj) return { x: 0, y: 0, z: 0 };
    if(obj.position) return { x: obj.position.x, y: obj.position.y, z: obj.position.z };
    return { x: obj.x || 0, y: obj.y || 0, z: obj.z || 0 };
  }
  function readForward(obj){
    if(obj && obj.forward) return norm(obj.forward);
    return { x: 0, y: 0, z: -1 };
  }
  function readUp(obj){
    if(obj && obj.up) return norm({ x: obj.up.x, y: obj.up.y, z: obj.up.z });
    return { x: 0, y: 1, z: 0 };
  }
  function norm(v){ var m = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) || 1; return { x: v.x / m, y: v.y / m, z: v.z / m }; }

  A.SceneAdapter = SceneAdapter;
})(Echo.runtime.adapters);



//runtime/adapters/a-sound — A-Frame components: the deployed runtime surface.
//
//This is echo-engine "living above a-faraway-land": drop <a-scene echo-soundscape="src:…">
//into a world and it boots the AudioContext + Engine + SoundscapeStreamer + SceneAdapter,
//ties the listener to the active camera, and client-pulls + spatialises sound as the user
//moves. Entity-level <a-entity echo-emitter="…"> hand-places a source that tracks its
//object3D. No server, no SharedArrayBuffer required.
//
//a-faraway-land coupling is DUCK-TYPED and null-safe (the engine works standalone). Four
//reads, all optional, all off the same `comp.api`:
//
//  getMaterialMaskAt(x,z)  the painted splat under the listener -> material absorption + biome
//  getWind()               the mean wind state -> env.wind, which every wind GATE is judged on
//  getTimeOfDay()          'dawn'|'day'|'dusk'|'night' from a-land's sun -> env.timeOfDay
//
//⚠ This header used to say getMaterialMaskAt was "currently a stub returning null". It has
//not been a stub for some time — it is a real splat-tile read with a resident-LOD cascade —
//and the stale sentence is why the wind read below took until now to be written at all.
//
//Guarded by `if(AFRAME)`, so the file is inert (registers nothing) under Node/headless.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(){
  if(typeof AFRAME === 'undefined') return; //headless / non-A-Frame: no-op

  var S = Echo.core.spatializer, MED = Echo.core.medium, ECO = Echo.core.ecotope,
      RA = Echo.runtime.adapters;

  //⚠ RESOLVED LAZILY, AND IT HAS TO BE. `runtime/streaming/SoundscapeStreamer.js` is the file
  //that creates `Echo.runtime.streaming`, and the concat order (make-combined.py) puts it
  //AFTER this one — so capturing it up here alongside the others binds `undefined`, and
  //`new RS.SoundscapeStreamer(...)` throws on the first world that mounts the component.
  //
  //Nothing caught it: the guard above returns before the capture under Node, so every
  //headless test loads this file and reaches none of it, and until now no world had ever
  //mounted `echo-soundscape` at all. `three-adapter.js:75` already does the lazy read for
  //exactly the same namespace; this is the same fix in the sibling file.
  function streaming(){ return (Echo.runtime && Echo.runtime.streaming) || null; }

  AFRAME.registerComponent('echo-soundscape', {
    schema: {
      src: { type: 'string', default: '' },           //soundscape.json manifest URL
      //Least distance a clip streams at; an emitter that carries further keeps playing further out.
      streamRadius: { type: 'number', default: 64 },
      //Decoded clips kept in memory. What is in range is always kept, even past this.
      maxAssets: { type: 'number', default: 32 },
      //THE BUDGET, three numbers (2026-10-05). It used to be ONE — `maxVoices` sized both the
      //adapter's source ids and the node-graph voice pool — and at 24–48 the adapter ran out of
      //ids and silently skipped whatever came last (island-sholes' waterfalls).
      //  maxSources   ids: every live emitter, virtual or sounding. Cheap (15 floats each).
      //  maxVoices    node-graph voices: buffers, streams, grain/stat textures. ~2.3 % of an
      //               audio core EACH for a recipe, so recipes no longer live here…
      //  bankVoices   …they render in the recipe bank (one AudioWorklet, ~0.14 % each): the
      //               loudest this many sound, the rest stay virtual until they are loud enough.
      //  bankDirect   of those, how many get their own HRTF panner (the rest share 16 buses):
      //               ~0.65 % of a core each, at most 32. 24 covers every close voice in a dense
      //               spot (sholes' riverbank had 12 within 35 m, the 13th at 85).
      maxSources: { type: 'number', default: 512 },
      maxVoices: { type: 'number', default: 32 },
      bankVoices: { type: 'number', default: 256 },
      bankDirect: { type: 'number', default: 24 },
      ecotope: { type: 'boolean', default: true },
      defaultBiome: { type: 'string', default: '' },
      terrainSelector: { type: 'string', default: '[land-terrain]' },
      masterGain: { type: 'number', default: 1 },
      //THE WIND LAYER. On by default: a world that mounts this component and stands in a
      //wind field should hear it without a second decision. `windGain` is the one knob —
      //the layer normalises its own internal balance, so this is "how loud is wind here".
      wind: { type: 'boolean', default: true },
      windGain: { type: 'number', default: 0.6 },
      //THE WATER LAYER (runtime/WaterLayer). Same contract as wind: on by default, silent when
      //the sibling has nothing to say. Moving water comes from a-land (getWaterSourcesAt);
      //splashes and the camera's waterline from a-water, when it is on the page.
      water: { type: 'boolean', default: true },
      waterGain: { type: 'number', default: 0.8 },
      splashGain: { type: 'number', default: 0.9 },
      //Wades (a limb moving through the waterline) as splash one-shots. Off: walking in water
      //is footsteps, and footsteps are the avatar's (a-land's contact bus carries evt.water).
      waterWade: { type: 'boolean', default: false },
      //Splash one-shots (hands, kicks, floats) and the camera's waterline plunge/surface. OFF
      //for now: they came out as "odd blurping noises" (Dante, 2026-10-05).
      waterSplashes: { type: 'boolean', default: false },
      waterLine: { type: 'boolean', default: false },
      //THE OPEN SEA: a ring of recorded ocean around the ear out over open water, wherever no beach
      //is in range (which was silence). From a-water's sea state; silent with no ocean on the page.
      waterSea: { type: 'boolean', default: true },
      //Body-in-water recordings (WaterContact) whose `above` stem has a CC BY sample in it have an
      //all-CC0 alternative; true picks those (no attribution needed, a little less splash).
      waterContactCC0: { type: 'boolean', default: false },
      //The body-in-water recordings themselves, independent of the world's water layer (a page may
      //turn its rivers off and still want the avatar to splash).
      waterContact: { type: 'boolean', default: true },
      //TERRAIN LINE OF SIGHT (core/los) from the land's own heights: a hill between you and a
      //source muffles it by Maekawa diffraction. The code was always here; nothing handed the
      //adapter a height sampler, so outdoors only the baked enclosure occluded — and on an open
      //island that is ~nothing (island-sholes' probes peak at 0.22).
      terrainOcclusion: { type: 'boolean', default: true }
    },

    init: function(){
      var self = this, sceneEl = this.el.sceneEl;
      this.ready = false;

      var Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.engine = S.Engine.create(this.ctx, { maxVoices: this.data.maxVoices, masterGain: this.data.masterGain,
                                                bankVoices: this.data.bankVoices, bankDirect: this.data.bankDirect });
      this.ecotope = this.data.ecotope ? new ECO.EcotopeEngine() : null;
      var RS = streaming();
      this.streamer = RS ? new RS.SoundscapeStreamer({ audioContext: this.ctx, streamRadius: this.data.streamRadius, maxAssets: this.data.maxAssets }) : null;
      this.adapter = new RA.SceneAdapter({
        engine: this.engine, streamer: this.streamer, ecotope: this.ecotope,
        maxSources: Math.max(this.data.maxSources, this.data.maxVoices), envProvider: this._envProvider.bind(this)
      });
      Echo.runtime.adapters._active = this; //let echo-emitter find us
      //CONSOLE TOOLS for finding a sound by ear (any page with echo-soundscape):
      //  echo.who()            the 25 loudest voices at your ear right now, as a table
      //  echo.mute('creak')    silence every voice whose id contains it (several: mute('a','b'))
      //  echo.solo('wind:')    hear ONLY those
      //  echo.all()            everything back
      //Ids: 'wind:…' (wind layer; 'wind:ear:*' at your ears, 'wind:creak:*' tree creaks),
      //'water:w:<class>:…' (rivers: trickle/creek/river/rapids), 'water:fall:*', 'water:s:*'
      //(surf), 'water:l:*' (lake laps), 'water:underwater', 'water:sea:*' (the open sea ring).
      var self = this;
      this._console = window.echo = {
        who: function(n){ var w = self.adapter.who(n || 25); console.table(w); return w; },
        mute: function(){ var a = self.adapter.isolate({ mute: [].slice.call(arguments) }); console.log('echo: muted', a && a.mute); return a; },
        solo: function(){ var a = self.adapter.isolate({ solo: [].slice.call(arguments) }); console.log('echo: solo', a && a.solo); return a; },
        all: function(){ self.adapter.isolate(null); console.log('echo: everything back'); }
      };

      //Wind, if the sibling offers it and this build carries the layer. Both are optional and
      //both degrade to silence rather than to an error: echo runs standalone, and a-land
      //without a wind field answers an empty list.
      this.wind = (this.data.wind && Echo.runtime.WindLayer)
        ? new Echo.runtime.WindLayer({ adapter: this.adapter, gain: this.data.windGain })
        : null;
      this.water = (this.data.water && Echo.runtime.WaterLayer)
        ? new Echo.runtime.WaterLayer({ adapter: this.adapter, gain: this.data.waterGain,
                                        splashGain: this.data.splashGain, wade: this.data.waterWade,
                                        splashes: this.data.waterSplashes, line: this.data.waterLine,
                                        sea: this.data.waterSea })
        : null;
      //A BODY IN WATER (core/texture/WaterContact): the recorded strides, strokes, kicks, entries,
      //breath releases and mud steps a body's owner asks for (a-loveable-avatar's loveable-sounds).
      //Lazy: nothing is fetched until the first request. The camera's side of the surface is the
      //water layer's own (eye = ear). Reach it as Echo.runtime.adapters._active.contact (the
      //library: request/prefetch, for callers with their own voices) or .contactPlayer.play(req, pos).
      var WCm = Echo.core.texture && Echo.core.texture.WaterContact;
      this.contact = (this.data.waterContact && WCm) ? new WCm.Library(this.ctx, {
        cc0: this.data.waterContactCC0,
        cameraUnder: function(){ return !!(self.water && self.water.submerged >= 0.5); }
      }) : null;
      this.contactPlayer = this.contact ? new WCm.Player(this.adapter, this.contact) : null;

      //AudioContext needs a user gesture; resume on interaction (and on enter-vr). The listeners
      //STAY: iOS puts the context in 'interrupted' for a call or a locked screen, any number of
      //times, and each time it takes another resume. (iOS counts touchend as a gesture, not
      //touchstart.) Once running, this is one comparison per event.
      var resume = function(){
        var st = self.ctx.state;
        if(st === 'running' || st === 'closed' || document.hidden) return;
        var p = self.ctx.resume();
        if(p && p['catch']) p['catch'](function(){});       //not a gesture after all: the next one will do
      };
      this._offResume = [];
      var listen = function(target, ev){
        target.addEventListener(ev, resume, { passive: true });
        self._offResume.push(function(){ target.removeEventListener(ev, resume); });
      };
      ['click', 'touchstart', 'touchend', 'keydown'].forEach(function(ev){ listen(window, ev); });
      listen(document, 'visibilitychange');
      listen(sceneEl, 'enter-vr');

      if(this.data.src && !this.streamer){
        console.error('[echo] echo-soundscape: src given but runtime/streaming/SoundscapeStreamer.js ' +
                      'is not loaded — the manifest cannot be fetched. Add its script tag.');
        this.ready = true;   //still useful: echo-emitter, ecotope and the wind layer need no manifest
      } else if(this.data.src){
        this.streamer.load(this.data.src).then(function(m){
          if(self._removed) return;
          self._applyManifest(m);
          self.ready = true;
          console.info('[echo] soundscape ready: ' + m.assets.length + ' assets, ' + m.emitters.length + ' emitters');
        })['catch'](function(err){ console.error('[echo] soundscape load failed:', err); });
      } else {
        this.ready = true; //manifest-less: echo-emitter / ecotope only
      }
    },

    //Changes on a running scene. A-Frame also calls this once straight after init, with everything
    //already applied. What sizes the engine (maxSources, maxVoices, bankVoices, bankDirect), `src`
    //and the on/off switches of whole layers are read at init only: remove and re-add for those.
    update: function(old){
      if(!old || old.masterGain === undefined) return;
      var d = this.data;
      if(d.masterGain !== old.masterGain) this.engine.setMasterGain(d.masterGain);
      if(this.streamer){ this.streamer.streamRadius = d.streamRadius; this.streamer.cache.maxEntries = d.maxAssets; }
      if(this.wind) this.wind.gain = d.windGain;
      if(this.water){ this.water.gain = d.waterGain; this.water.splashGain = d.splashGain; }
      if(d.terrainSelector !== old.terrainSelector) this._api = null;
    },

    //Register manifest-provided ecotope pools + material/biome overrides.
    _applyManifest: function(m){
      //materialAcoustics is the fuller per-material struct ({absorption, scattering,
      //transmission}) a-faraway-land has been exporting all along; materialAbsorption is the
      //absorption-only block older consumers read. Our own MATERIALS table already carries
      //scattering and transmission, so prefer the richer one and fall back per name.
      var rich = m.materialAcoustics || null;
      if(m.materialAbsorption || rich){
        var seen = {}, name;
        if(rich) for(name in rich){ MED.registerMaterial(name, rich[name]); seen[name] = 1; }
        if(m.materialAbsorption) for(name in m.materialAbsorption){
          if(!seen[name]) MED.registerMaterial(name, m.materialAbsorption[name]);
        }
      }
      var RS = streaming();
      this._biomeMap = m.biomeMap || (RS && RS.DEFAULT_BIOME_MAP) || null;
      if(this.ecotope && Array.isArray(m.ecotope)){
        this.ecotope.clear();
        for(var i = 0; i < m.ecotope.length; i++) this.ecotope.addPool(m.ecotope[i]);
      }
    },

    //The world situation the GAME owns and echo cannot derive: what time it is, the weather,
    //whether the player is underwater, wind speed. Conditions authored on emitters, ecotope
    //pools and music playlists are all evaluated against this. Call it whenever the value
    //changes (a day/night tick, a weather transition); until it is called, conditions on
    //those categories stay permissive — see core/conditions' null-context note.
    //
    //⚠ `wind` is METRES PER SECOND at the listener. From a-faraway-land that is
    //`ALand.core.WindField.state(t).speedMs`. See core/conditions/Conditions.js's header for
    //why an unlabelled speed here is worth this much comment.
    setContext: function(ctx){
      this._ctx = this._ctx || {};
      for(var k in ctx) if(ctx.hasOwnProperty(k)) this._ctx[k] = ctx[k];
      return this._ctx;
    },

    //env at the listener: medium air + (if terrain exposes it) material absorption + biome,
    //merged with whatever the host told us via setContext.
    _envProvider: function(listenerPos){
      var env = { air: MED.DEFAULTS, biome: this.data.defaultBiome || null };
      var api = this._terrainApi();
      if(api && typeof api.getMaterialMaskAt === 'function'){
        var weights = api.getMaterialMaskAt(listenerPos.x, listenerPos.z); //a-faraway-land Phase D
        if(weights){
          var names = Object.keys(weights), w = names.map(function(n){ return weights[n]; });
          env.material = MED.blend(names, w);
          var RS = streaming();
          if(RS && RS.biomeFromMaterial) env.biome = RS.biomeFromMaterial(weights, this._biomeMap) || env.biome;
        }
      }
      //THE WIND, read rather than waited for. Every wind gate in Conditions is judged on
      //env.wind, so a host that never calls setContext({wind}) has every one of them sitting
      //at a default forever — and nothing anywhere errors. Reading it here means a world only
      //has to MOUNT this component to have weather-aware sound.
      //
      //⚠ METRES PER SECOND, both ends. See ALand.core.WindField.state() and AmbienceLibrary's
      //WIND_UNIT — the unit was undefined on both sides once, and every gate fired wrong.
      //
      //⚠ null means UNKNOWN, not calm: a-land allocates its wind field lazily on the first
      //frame anything in the world sways, so before that there is no answer. Leaving env.wind
      //undefined keeps gates permissive, which is the documented contract; writing 0 would
      //silently mean "dead still" and mute every wind-gated sound at load.
      if(api && typeof api.getWind === 'function'){
        //Named `wind`, not `w`: `w` is already the weights array a few lines up, and `var` is
        //function-scoped in ES5, so reusing it would silently be the same binding.
        var wind = api.getWind();
        if(wind && typeof wind.speedMs === 'number'){
          env.wind = wind.speedMs;
          env.windDirDeg = wind.dirDeg;
          env.gustFactor = wind.gustFactor;
        }
      }
      //TIME OF DAY and WATER ZONE, read rather than waited for, for the same reason as wind:
      //nothing ever called setContext with them, so every Dawn/Day/Dusk/Night and Above/Below
      //water Situation authored in a-land played regardless.
      //  timeOfDay — a-land's api.getTimeOfDay() ('dawn'|'day'|'dusk'|'night'), from its sun.
      //              null = unknown, left undefined so the gate stays permissive.
      //  waterZone — the water layer's smoothed submersion (the same value that fades the
      //              underwater medium in and out), split at half way. Only once a-water has
      //              reported a camera state at all: with no water on the page there is no
      //              answer, and "above" would be a guess.
      if(api && typeof api.getTimeOfDay === 'function'){
        var tod = api.getTimeOfDay();
        if(tod) env.timeOfDay = tod;
      }
      if(this.water && this._camWater && this._camWater.valid !== false){
        env.waterZone = this.water.submerged >= 0.5 ? 'below' : 'above';
      }
      //Host context merges LAST so an explicit setContext({biome:'cave'}) beats the biome
      //inferred from the painted ground — the game knows things the splat can't express.
      if(this._ctx) for(var k in this._ctx){
        if(this._ctx.hasOwnProperty(k) && this._ctx[k] != null) env[k] = this._ctx[k];
      }
      return env;
    },

    _terrainApi: function(){
      //Cache only a FOUND api. land-terrain may initialise after our first tick (A-Frame
      //components race init), so while it's missing we re-query — caching the null would
      //permanently disconnect material absorption + biome for the session.
      if(this._api) return this._api;
      var el = this.el.sceneEl.querySelector(this.data.terrainSelector);
      var comp = el && el.components && el.components['land-terrain'];
      this._api = (comp && comp.api) || null;
      if(this._api) this._adoptTerrain(this._api);
      return this._api;
    },

    //Once, when the land is found: its heights become the terrain line of sight's sampler, the
    //water layer's (surf reads depth off them) and the wind layer's (the lee at your ears).
    //⚠ NaN for unstreamed ground, NOT the default 0: 0 is sea level, and a wall of "sea-level
    //ground" at every unloaded tile edge would occlude half the island.
    _adoptTerrain: function(api){
      if(typeof api.getHeightAt !== 'function') return;
      var heightAt = function(x, z){ return api.getHeightAt(x, z, NaN); };
      if(this.data.terrainOcclusion && this.adapter && !this.adapter.heightAt) this.adapter.heightAt = heightAt;
      if(this.water) this.water.heightAt = heightAt;
      if(this.wind) this.wind.heightAt = heightAt;   //the near-ground lee at your ears
      if(this.ecotope) this.ecotope.heightAt = heightAt;   //one-shots stay out of the ground
    },

    //Asset resolver for ecotope one-shots (cached buffer, kick a fetch if missing).
    _ecotopeAsset: function(assetId){
      if(!this.streamer) return null;
      var buf = this.streamer.cache.get(assetId);
      if(!buf) this.streamer.ensureAsset(assetId);
      return buf;
    },

    //Wind is pulled, not pushed: a-land answers "what is audibly blowing around this point"
    //and the layer turns that into voices. Two different clocks on purpose — the SOURCE LIST
    //changes slowly (it is a world scan behind a movement gate) while the DESCRIPTORS are
    //rewritten every frame, because a gust arrives long before anything moves.
    _tickWind: function(dtMs){
      if(!this.wind) return;
      var api = this._terrainApi();
      if(!api || typeof api.getWindSourcesAt !== 'function') return;
      var p = this.adapter.listenerPos;
      //A world's own tuned recipes (its wind-recipes.json), merged over echo's defaults ONCE,
      //when a-land has them. The layer re-resolves recipes on every setSources/setEar, so the
      //very next call already plays the world's versions.
      var WRc = Echo.core.texture && Echo.core.texture.WindRecipe;
      if(WRc && typeof api.getWindRecipes === 'function'){
        var wr = api.getWindRecipes();
        if(wr && wr !== this._windRecipesSeen){ this._windRecipesSeen = wr; WRc.merge(wr); }
      }
      //How enclosed the head is, from the baked probes the adapter already sampled this frame.
      //No probe field → 0: open air, which is the right default for a world never baked.
      var pr = this.adapter.probeField ? this.adapter._probeSample : null;
      this.wind.setShelter(pr && pr.occMid > 0 ? pr.occMid : 0);
      this.wind.setSources(api.getWindSourcesAt(p.x, p.z));
      if(typeof api.getWind === 'function'){
        var st = api.getWind();
        //⚠ null is UNKNOWN, not calm — a-land builds its field lazily. Leaving the ear voice
        //unbuilt is right; building it at zero would be a silent voice holding a slot.
        //
        //⚠⚠ AND THE LOCAL WIND TOO, WHICH IS THE ONLY ONE THAT GUSTS. `getWind()` is the free
        //stream — the synoptic + diurnal mean, which moves by fractions of a percent over a
        //minute — while `getWindAt()` is the advected field at this point, sd ~22% with its
        //energy under half a Hz. The ear needs BOTH: the local one to breathe on, the free one
        //for the layer's level compression to divide by. Driving it from the mean alone is a
        //steady roar, which is exactly what it sounded like.
        var loc = typeof api.getWindAt === 'function' ? api.getWindAt(p.x, p.z) : null;
        if(st) this.wind.setEar(st, this.adapter.listenerFwd, loc && loc.speed >= 0 ? loc.speed : null, loc);
      }
      this.wind.tick(dtMs);
      //The creak needs the audio clock (to know when a one-shot has finished) and the context
      //(to allocate its buffers), which is why it is a separate call rather than part of tick.
      this.wind.tickCreaks(this.ctx, (dtMs || 16) / 1000);
    },

    //Water: four inputs from two siblings, each optional.
    //  a-land   getWaterSourcesAt — the moving water near the listener (its baked water-env)
    //           and the sea's edge (its live shore scan)
    //  a-water  getCameraWaterState — the camera's own submersion (eye = ear),
    //           getSeaState — how big the waves are that reach those beaches, and
    //           WaterInteraction.onImpact — every splash it decides on (hands, feet, floats)
    //⚠ a-water may finish loading after us, so the impact subscription is retried each tick
    //until it exists, then made exactly once.
    _tickWater: function(dtMs){
      if(!this.water) return;
      var dt = (dtMs || 16) / 1000;
      var ARO = window.ARestlessOcean;
      if(!this._offImpact && ARO && ARO.WaterInteraction && ARO.WaterInteraction.onImpact){
        var layer = this.water;
        this._offImpact = ARO.WaterInteraction.onImpact(function(e){ layer.impact(e); });
      }
      if(ARO && typeof ARO.getCameraWaterState === 'function'){
        this._camWater = ARO.getCameraWaterState(this._camWater || {});
        this.water.setCamera(this._camWater, dt);
      }
      if(ARO && typeof ARO.getSeaState === 'function'){
        this._sea = ARO.getSeaState(this._sea || {});
        this.water.setSeaState(this._sea);
      }
      if(ARO && typeof ARO.getSurfAt === 'function' && !this.water.surfAt) this.water.surfAt = ARO.getSurfAt;
      if(this.wind && this.wind.setSubmerged) this.wind.setSubmerged(this.water.submerged);
      var api = this._terrainApi();
      if(api && typeof api.getWaterSourcesAt === 'function'){
        var WTc = Echo.core.texture && Echo.core.texture.WaterRecipe;
        if(WTc && typeof api.getWaterRecipes === 'function'){
          var wr = api.getWaterRecipes();
          if(wr && wr !== this._waterRecipesSeen){ this._waterRecipesSeen = wr; WTc.merge(wr); }
        }
        var p = this.adapter.listenerPos;
        if(typeof api.getWind === 'function') this.water.setWind(api.getWind());
        this.water.setSources(api.getWaterSourcesAt(p.x, p.z));
      }
      this.water.tick(dt);
      this.water.tickOneShots(this.ctx);
    },

    tick: function(time, dtMs){
      if(!this.ready) return;
      //Pass the THREE camera itself: its matrixWorld composes the entity AND camera
      //transforms, and the adapter's matrix pose reader handles the −Z-forward convention.
      //(The entity's object3D would also work, but misses any camera-local offset.)
      var cam = this.el.sceneEl.camera;
      this.adapter.update((dtMs || 16) / 1000, cam || null, { ecotopeAsset: this._ecotopeAsset.bind(this) });
      //AFTER the adapter's update, which is what sets listenerPos and listenerFwd. Before it
      //they are last frame's, and on the first frame they are the origin — which would spawn
      //every wind voice against a listener at 0,0,0 and then move it, audibly.
      this._tickWind(dtMs);
      this._tickWater(dtMs);
      if(this.contactPlayer) this.contactPlayer.tick();
    },

    remove: function(){
      if(this.wind) this.wind.clear();
      if(this._offImpact){ this._offImpact(); this._offImpact = null; }
      if(this.water) this.water.clear();
      if(this.contactPlayer) this.contactPlayer.clear();
      if(this.engine) this.engine.dispose();
      if(Echo.runtime.adapters._active === this) Echo.runtime.adapters._active = null;
      if(window.echo === this._console) delete window.echo;
      this._removed = true;
      this._offResume.forEach(function(off){ off(); });
      //Browsers allow only a handful of open contexts; a scene that comes and goes runs out.
      if(this.ctx.state !== 'closed'){ var p = this.ctx.close(); if(p && p['catch']) p['catch'](function(){}); }
    }
  });

  //Hand-placed emitter on an entity; its world position tracks the object3D each frame.
  AFRAME.registerComponent('echo-emitter', {
    schema: {
      assetId: { type: 'string', default: '' },
      kind: { type: 'string', default: 'point' },
      volume: { type: 'number', default: 1 },
      loop: { type: 'boolean', default: true },
      refDistance: { type: 'number', default: 1 },
      maxDistance: { type: 'number', default: 10000 }
    },

    init: function(){ this._entry = null; this._scene = null; this._attach(); },

    //⚠ A-Frame initialises CHILDREN BEFORE THE SCENE'S OWN COMPONENTS, so in the ordinary page (the
    //README's) there is no echo-soundscape yet when this runs. tick keeps looking, and finds a new
    //one if the soundscape is removed and put back.
    _attach: function(){
      var scene = Echo.runtime.adapters._active || null;
      if(scene === this._scene) return;
      this._detach();
      this._scene = scene;
      if(!scene) return;
      this._entry = {
        id: 'emitter-' + this.el.id + '-' + Math.random().toString(36).slice(2),
        kind: this.data.kind, assetId: this.data.assetId || null,
        volume: this.data.volume, loop: this.data.loop,
        refDistance: this.data.refDistance, maxDistance: this.data.maxDistance,
        position: [0, 0, 0]
      };
      this._place();
      //The adapter hands extraEmitters to the streamer each frame, which fetches the clip (once the
      //manifest is in) and keeps it.
      scene.adapter.extraEmitters.push(this._entry);
    },

    _detach: function(){
      if(this._scene && this._entry){
        var arr = this._scene.adapter.extraEmitters, i = arr.indexOf(this._entry);
        if(i >= 0) arr.splice(i, 1);
      }
      this._entry = null; this._scene = null;
    },

    //Where the entity is in the WORLD, parents and all. Read off the matrix: getWorldPosition wants
    //a THREE.Vector3.
    _place: function(){
      var o = this.el.object3D, p = this._entry.position;
      o.updateWorldMatrix(true, false);
      var m = o.matrixWorld.elements;
      p[0] = m[12]; p[1] = m[13]; p[2] = m[14];
    },

    update: function(old){
      var e = this._entry, d = this.data;
      if(!e || !old || old.kind === undefined) return;      //first call: init has just built it
      if(d.assetId !== old.assetId || d.kind !== old.kind || d.loop !== old.loop){
        this._detach(); this._attach();                     //another sound: a new voice
        return;
      }
      e.volume = d.volume; e.refDistance = d.refDistance; e.maxDistance = d.maxDistance;
      this._scene.adapter.refresh(e);
    },

    tick: function(time){
      this._attach();
      if(this._entry){ this._place(); return; }
      //Still none after a few seconds: probably forgotten, so say so (once).
      if(this._since == null) this._since = time;
      if(!this._warned && time - this._since > 5000){
        this._warned = true;
        console.warn('[echo] echo-emitter needs an echo-soundscape on the scene');
      }
    },

    remove: function(){ this._detach(); }
  });
})();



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
    }
    this._replayState();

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
    this._replayState();
    this._loop();
    return this;
  };

  //Hand the current producer (worker or resolver) everything the caller has already said: state
  //set before start(), before a stop()/start() cycle, or before a worker failed. Through the
  //setters themselves, so every path gets the same list — the worker used to get none of it.
  ThreadedEngine.prototype._replayState = function(){
    this.setListener(this._lastListenerPos, this._lastOrient);
    if(this._lastEnv) this.setEnv(this._lastEnv);
    if(this._lastMedium) this.setMedium(this._lastMedium.name, this._lastMedium.amount);
    if(this._lastMasks) this.setMasks(this._lastMasks);
    if(this._lastEmitters) this.setEmitters(this._lastEmitters);
    if(this._lastProbeField) this.setProbeField(this._lastProbeField);
    if(this._lastLos) this.setLineOfSight(this._lastLos);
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
    if(this.worker) this.worker.postMessage({ cmd: 'listener', position: [worldPos.x, worldPos.y, worldPos.z], orient: orient || null });
    else if(this.resolver) this.resolver.setListener({ position: worldPos, orient: orient });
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
    var eco = this._ecoHost.engine;          //spawns stay above the ground (EcotopeEngine.heightAt)
    if(eco && !eco.heightAt && this._lastLos && this._lastLos.heightAt) eco.heightAt = this._lastLos.heightAt;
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



//runtime/EcotopeHost — the one implementation of "turn ecotope spawns into playing voices".
//
//EcotopeEngine is pure: it decides WHAT to fire and WHERE. Something still has to allocate a
//voice slot, resolve the asset, spawn it, age it out and give the slot back. That glue used
//to live inside SceneAdapter.tickEcotope, which meant it existed on exactly one deployment
//path — and the editor is not on that path. a-faraway-land's audition drives ThreadedEngine
//directly, so scatter was invisible while authoring: you could set an interval and a jitter
//radius and hear absolutely nothing until you shipped.
//
//That matters more than it sounds. Randomness you cannot audition is worse than no randomness
//— you can't tune what you can't hear, so you guess, and the guess is wrong.
//
//So the glue moved here, behind injected PORTS, and SceneAdapter now delegates to it. Same
//code, two hosts, one behaviour:
//
//  ports = {
//    allocId()            → slot id, or null when the budget is spent
//    releaseId(id)        → hand a slot back
//    spawn(id, buf, opts) → start playing (host's engine)
//    free(id)             → stop
//    resolve(assetId)     → decoded buffer | null (null = not ready; the spawn is skipped)
//    publish(transients)  → hand the live one-shot list to the host each tick
//  }
//
//Pure of Web Audio itself (everything real is a port), so it tests against a fake engine.

Echo.runtime = Echo.runtime || {};

(function(R){

  //Fallback lifetime for a one-shot whose buffer doesn't declare a duration. Streams never
  //do (they are open-ended), so the host MUST be able to state a ttl rather than have one
  //inferred from a buffer that may not exist.
  var DEFAULT_TTL = 2.0;

  function EcotopeHost(opts){
    opts = opts || {};
    this.engine = opts.engine || null;      //EcotopeEngine (the decision half)
    this.ports = opts.ports || {};
    this.live = [];                          //[{ id, assetId, poolId, age, ttl, position }]
    this.defaultTtl = opts.defaultTtl == null ? DEFAULT_TTL : opts.defaultTtl;
  }

  EcotopeHost.prototype.setEngine = function(engine){ this.engine = engine; return this; };
  EcotopeHost.prototype.clear = function(){
    for(var i = 0; i < this.live.length; i++){
      if(this.ports.free) this.ports.free(this.live[i].id);
      if(this.ports.releaseId) this.ports.releaseId(this.live[i].id);
    }
    this.live.length = 0;
    return this;
  };

  //Advance one frame. `ctx` is the ecotope context ({biome, timeOfDay, weather, listener,
  //coverageAt, …}); the host injects `listener` so callers can't forget it.
  EcotopeHost.prototype.tick = function(dt, ctx, listenerPos){
    if(!this.engine) return this.live;
    var P = this.ports;

    //Age out finished one-shots FIRST, so their slots are available to this tick's spawns.
    var kept = [];
    for(var i = 0; i < this.live.length; i++){
      var o = this.live[i];
      o.age += dt;
      if(o.age >= o.ttl){
        if(P.free) P.free(o.id);
        if(P.releaseId) P.releaseId(o.id);
        continue;
      }
      kept.push(o);
    }
    this.live = kept;

    ctx = ctx || {};
    var prevListener = ctx.listener;
    if(listenerPos) ctx.listener = { position: listenerPos };
    this.engine.setLiveCount(this.live.length);
    var spawns = this.engine.tick(dt, ctx);
    ctx.listener = prevListener;             //don't mutate the caller's context object

    for(var s = 0; s < spawns.length; s++){
      var sp = spawns[s];
      var buf = P.resolve ? P.resolve(sp.assetId) : null;
      //No buffer yet (still decoding) — skip rather than burn a slot. The pool will fire
      //again shortly; a missed chirp is invisible, a stuck slot is not.
      if(!buf && buf !== true) continue;
      var id = P.allocId ? P.allocId() : null;
      if(id == null) break;                  //voice budget spent for this frame
      //The clip's own loudness (assets[].gain), folded here as it is for placed emitters.
      var cg = P.gainOf ? P.gainOf(sp.assetId) : null;
      var vol = cg == null ? sp.volume : (sp.volume != null ? sp.volume : 1) * cg;
      if(P.spawn) P.spawn(id, buf, { playbackRate: sp.playbackRate, volume: vol });
      var rate = sp.playbackRate > 0 ? sp.playbackRate : 1;   //pitched down = longer
      this.live.push({
        id: id, assetId: sp.assetId, poolId: sp.poolId,
        age: 0, ttl: (buf && buf.duration) ? buf.duration / rate + 0.05 : this.defaultTtl,
        position: sp.position, volume: vol, playbackRate: sp.playbackRate,
        refDistance: sp.refDistance, maxDistance: sp.maxDistance, distanceModel: sp.distanceModel
      });
    }

    if(P.publish) P.publish(this.live);
    return this.live;
  };

  R.EcotopeHost = EcotopeHost;
})(Echo.runtime);



//runtime/PlaylistHost — the one implementation of "turn playlist descriptors into playing
//voices".
//
//Playlist is pure: it decides WHAT plays next, on WHICH of its two crossfade slots, and when.
//Something still has to sample the mask to know whether the listener is in the region,
//allocate voice ids, resolve assets, start and release them, and ask the streamer to prefetch
//the lookahead. That glue lives here, behind injected PORTS.
//
//IT LIVES HERE FOR THE SAME REASON EcotopeHost DOES, and that lesson cost real time: glue
//written inside SceneAdapter exists on exactly ONE deployment path, and the editor is not on
//it — a-faraway-land's audition drives ThreadedEngine directly. Ecotope scatter was inaudible
//while authoring for exactly that reason. So both hosts must bind this, or a music bed will
//be silent in the editor and fine in the shipped build, which is the worst way to find out.
//
//  ports = {
//    allocId()                 → voice slot id, or null when the budget is spent
//    releaseId(id)             → hand a slot back
//    play(id, buf, opts)       → start playing (opts: volume, playbackRate, fadeInSec,
//                                maskId, bedRadius, dry, loop)
//    release(id, fadeSec)      → fade out and stop
//    resolve(assetId)          → decoded buffer | null (null = not ready; the play is
//                                DEFERRED, not dropped — see _apply)
//    prefetch(assetId)         → optional; ask the streamer to warm the next track
//    coverageAt(maskId)        → 0..1 at the listener; > 0 means "in the region"
//    durationOf(assetId)       → seconds, or 0 when unknown (undecoded, or a live stream)
//    gainOf(assetId)           → optional; the clip's own loudness (assets[].gain), linear.
//                                Multiplies the track volume, exactly as a placed emitter's
//                                volume is folded by streaming.assetVolume
//    publish(live)             → the live voice list, each tick (see `live` below)
//  }
//
//⚠ `publish` IS NOT OPTIONAL on a spatialized host, and the reason is worth stating plainly
//because it cost a shipped bug. A voice only stays alive while something writes its PARAMETER
//SLOT: PhysicsResolver zeroes every slot's flags each frame and re-writes only the slots its
//emitter list covers, and Engine.update frees any voice whose slot has been inactive past the
//spawn grace (0.25 s). A playlist voice that nothing publishes is therefore started, held for
//a quarter of a second, and silently freed — the music plays for an instant and stops. Worse,
//if the ids come from a private counter rather than the host's own pool, they collide with
//placed emitters and the playlist inherits a bird's position and gain.
//
//So the host must merge these descriptors into the emitter list it posts to the resolver,
//exactly as it does for ecotope transients (ThreadedEngine.playlistEmitters). Doing that also
//gets per-track volume, coverage-scaled gain, occlusion, line-of-sight and the AreaEmitter
//arrival aim for free — the same pipeline a `mix` bed already runs through.
//
//Pure of Web Audio itself (everything real is a port), so it tests against a fake engine.

Echo.runtime = Echo.runtime || {};

(function(R){

  //A track is "in the region" above this coverage. Not 0, so the feathered rim of a painted
  //region doesn't start and stop the music as you walk along its edge.
  var ENTER_COVERAGE = 0.02;

  function PlaylistHost(opts){
    opts = opts || {};
    this.ports = opts.ports || {};
    this.lists = [];        //[{ playlist, voices:{slot:id}, pending:{slot:desc} }]
    //The currently-sounding voices, as AREA-EMITTER descriptors. Republished every tick and
    //merged into the host's emitter list — see the ⚠ in the header.
    this.live = [];         //[{ id, assetId, maskId, bedRadius, dry, volume, playbackRate }]
    this.enterCoverage = opts.enterCoverage == null ? ENTER_COVERAGE : opts.enterCoverage;
  }

  //Replace the whole set from a manifest's `playlists[]`. rng is injectable for tests.
  PlaylistHost.prototype.setPlaylists = function(entries, rng){
    this.clear();
    var P = Echo.core.playlist, self = this;
    var durationOf = this.ports.durationOf || function(){ return 0; };
    this.lists = (entries || []).map(function(e){
      return {
        playlist: P.fromEntry(e, { rng: rng, durationOf: durationOf }),
        //voices: slot → voice id.  desc: slot → the play descriptor that voice is running,
        //kept so _publish can re-state each frame what the voice IS (asset, volume, rate).
        //Without it the descriptor is only known at the instant of the play op.
        voices: {}, desc: {}, pending: {}
      };
    });
    return this;
  };

  PlaylistHost.prototype.clear = function(){
    for(var i = 0; i < this.lists.length; i++) this._stopAll(this.lists[i]);
    this.lists.length = 0;
    return this;
  };

  PlaylistHost.prototype._stopAll = function(L){
    for(var slot in L.voices){
      if(!L.voices.hasOwnProperty(slot)) continue;
      var id = L.voices[slot];
      if(this.ports.release) this.ports.release(id, 0);
      if(this.ports.releaseId) this.ports.releaseId(id);
    }
    L.voices = {}; L.desc = {}; L.pending = {};
  };

  //Advance one frame. `ctx` is the condition context ({timeOfDay, weather, waterZone, wind,
  //biome}) — the same object every other conditional consumer sees.
  PlaylistHost.prototype.tick = function(dt, ctx){
    var cov = this.ports.coverageAt;
    for(var i = 0; i < this.lists.length; i++){
      var L = this.lists[i], pl = L.playlist;
      var c = cov ? cov(pl.maskId) : 0;
      pl.setActive(c > this.enterCoverage, ctx);
      var ops = pl.tick(dt);
      for(var k = 0; k < ops.length; k++) this._apply(L, ops[k]);
      this._retryPending(L);
    }
    this._publish();
    return this;
  };

  //Track volume × the clip's own loudness. Undefined when neither is stated, so a plain
  //track's descriptor stays as small as it was.
  PlaylistHost.prototype._volume = function(op){
    var g = this.ports.gainOf ? this.ports.gainOf(op.assetId) : null;
    if(g == null) return op.volume;
    return (op.volume != null ? op.volume : 1) * g;
  };

  //Rebuild the live descriptor list. Rebuilt rather than diffed: at most two voices per
  //playlist are ever sounding (the two crossfade slots), so there is nothing to save.
  PlaylistHost.prototype._publish = function(){
    var out = this.live;
    out.length = 0;
    for(var i = 0; i < this.lists.length; i++){
      var L = this.lists[i], pl = L.playlist;
      for(var slot in L.voices){
        if(!L.voices.hasOwnProperty(slot)) continue;
        var d = L.desc[slot];
        if(!d) continue;
        var e = {
          kind: 'area', id: L.voices[slot], assetId: d.assetId,
          maskId: pl.maskId, bedRadius: pl.bedRadius, dry: pl.dry, loop: false
        };
        var vol = this._volume(d);
        if(vol != null) e.volume = vol;
        if(d.playbackRate != null) e.playbackRate = d.playbackRate;
        out.push(e);
      }
    }
    if(this.ports.publish) this.ports.publish(out);
    return out;
  };

  PlaylistHost.prototype._apply = function(L, op){
    var p = this.ports;
    if(op.op === 'prefetch'){ if(p.prefetch) p.prefetch(op.assetId); return; }

    if(op.op === 'release'){
      var rid = L.voices[op.slot];
      delete L.pending[op.slot];
      if(rid == null) return;
      if(p.release) p.release(rid, op.fadeSec);
      if(p.releaseId) p.releaseId(rid);
      delete L.voices[op.slot];
      delete L.desc[op.slot];
      return;
    }

    if(op.op !== 'play') return;
    //A track whose buffer hasn't decoded yet is DEFERRED, not dropped. Dropping it would
    //skip a track silently and — worse — leave the playlist's cursor past it, so a slow
    //fetch would permanently remove a song from the rotation. Retried each tick until the
    //scheduler moves on of its own accord.
    var buf = p.resolve ? p.resolve(op.assetId) : null;
    if(!buf){
      L.pending[op.slot] = op;
      //ASK FOR IT. Only the lookahead track is ever prefetched by the scheduler, so the track
      //that is due NOW — the first one after entering a region, or any whose lookahead was
      //skipped — was deferred and never requested: the bed stayed silent for good on any host
      //that streams on demand (the editor decodes every clip up front, which hid this).
      if(p.prefetch) p.prefetch(op.assetId);
      return;
    }
    delete L.pending[op.slot];
    this._start(L, op, buf);
  };

  PlaylistHost.prototype._start = function(L, op, buf){
    var p = this.ports;
    //Reuse the slot's id if one is somehow still held (a play onto a live slot), so the pool
    //can't leak an id per track for the lifetime of the world.
    var id = L.voices[op.slot];
    if(id == null) id = p.allocId ? p.allocId() : null;
    if(id == null) return;                    //budget spent: stay silent rather than steal
    L.voices[op.slot] = id;
    L.desc[op.slot] = op;
    if(p.play) p.play(id, buf, {
      volume: this._volume(op), playbackRate: op.playbackRate, fadeInSec: op.fadeInSec,
      maskId: op.maskId, bedRadius: op.bedRadius, dry: op.dry,
      //A sequenced track must NOT loop — looping is what `mix` beds do. A track that looped
      //here would never reach its own end and the playlist would never advance.
      loop: false
    });
  };

  PlaylistHost.prototype._retryPending = function(L){
    for(var slot in L.pending){
      if(!L.pending.hasOwnProperty(slot)) continue;
      var op = L.pending[slot];
      var buf = this.ports.resolve ? this.ports.resolve(op.assetId) : null;
      if(!buf){
        //Still not here (a fetch that failed, or was dropped, would otherwise never be retried).
        //ensureAsset is idempotent while a load is in flight and negative-caches real failures.
        if(this.ports.prefetch) this.ports.prefetch(op.assetId);
        continue;
      }
      delete L.pending[slot];
      this._start(L, op, buf);
    }
  };

  R.PlaylistHost = PlaylistHost;

})(Echo.runtime);



//runtime/WindLayer — turns a list of wind sources into a set of living, retuned voices.
//
//The third of three halves. a-land decides WHAT is blowing where (its instancer and its splat
//know that, and nothing here does); core/texture/WindRecipe decides what a given surface in a
//given wind SOUNDS like; this file keeps a voice alive for each source, moves it, and rewrites
//its drivers as the wind changes.
//
//HOW IT RETUNES. Each voice holds a `{kind:'recipe', recipe, drivers}` descriptor BY REFERENCE.
//SourceVoice re-reads `drivers` at control rate and glides the graph there, so writing a new
//local wind speed into it is the whole of a gust. Recipes come from WindRecipe.bundle, which
//the bench (webland/wind-breaker) exports — tune by ear there, nothing here changes.
//
//THE SPLIT BETWEEN SLOW AND FAST, which is the one thing to get right here:
//
//  slower than ~1 Hz — gusts, the sun going down, walking into a hollow — is carried by the
//     drivers, here, once per tick, from the LOCAL wind at each emitter.
//  faster than ~1 Hz — flutter, leaves slapping — runs at audio rate inside the recipe graph
//     and is never touched per tick.
//
//⚠ RATES ARE REAL SECONDS, NEVER WORLD SECONDS. a-land's wind clock can run at 8× so the day
//passes quickly, and its own field makes exactly this split: `state(t)` follows the calendar
//(a breeze that builds through the afternoon), the advection follows real time (5 m/s is 5 m/s
//whatever the calendar is doing). Sound is advection's side of that line.

Echo.runtime = Echo.runtime || {};

(function(){

  //Distance model for a wind source. `refDistance` is generous because these are not point
  //sources at all — a cluster voice stands for forty trees spread over fifty metres — and a
  //tight inverse law on a big diffuse thing makes it lurch as you walk.
  var REF_DIST_M = 8;
  var MAX_DIST_M = 400;
  //A source that joins or leaves the list FADES (equal power) rather than starting on a 20 ms
  //ramp and stopping on a 40 ms one; one that returns while fading keeps its voice. The keys are
  //stable, but the list is still a budget around a moving listener, and its edge moves with you.
  //Same rule as WaterLayer's CONTINUITY, where it was measured.
  var PRESENCE_IN_S = 1.0;
  var PRESENCE_OUT_S = 1.0;

  //THE LEE OF THE NEAR GROUND, for the wind on your head (2026-10-17). a-land's field shelters
  //at its own scale — shelterAt looks 60–240 m upwind — so a road cut, a bank or a wall a few
  //metres from you was invisible to it: in greenfield's 5 m cuts the ear roared as on a ridge.
  //Here: march UPWIND along the local wind, find ground standing above the ear, and measure it
  //the way windbreaks are measured — distance in barrier heights. Full shelter within
  //LEE_FULL_H heights, recovered by LEE_RECOVER_H (a solid barrier's wake). Two things are
  //NOT barriers, and both fall out of the geometry rather than a special case:
  //  · the hillside's own slope (measured LEE_BASE_M upwind and subtracted): a constant slope,
  //    or a road climbing at 8 %, shelters nothing;
  //  · a cut with the wind running ALONG it: the upwind march runs down the road and never
  //    meets a bank, so a channelled wind keeps its full speed, as it does in a street canyon.
  //And between the two, only the part of the wind blowing INTO the bank is sheltered: a bank
  //is found along the upwind march, its face's orientation read off the terrain gradient, and
  //the along-face component passes untouched. Without that, a wind 15° off a cut's axis (97 %
  //of it running down the road) came out half-sheltered on greenfield's roads.
  //The wind's direction swings with every gust, so the answer is eased (LEE_TAU_S).
  var LEE_REACH_M = 40, LEE_BASE_M = 60, LEE_FULL_H = 2, LEE_RECOVER_H = 12;
  //The ear's speed in full lee, as a fraction: the floor of a street canyon in a cross wind runs
  //0.3–0.5 of the speed above it.
  var LEE_MAX = 0.6;
  var LEE_PERIOD_S = 0.25, LEE_TAU_S = 1.0;

  function WindLayer(opts){
    opts = opts || {};
    this.adapter = opts.adapter || null;
    //ONE master gain for "how loud is wind in this world". The recipes carry their own
    //balance, so this is the only number a world should ever need to touch.
    this.gain = opts.gain == null ? 0.6 : opts.gain;
    //⚠ THE PHYSICS HAS FIFTY DECIBELS OF RANGE AND A LISTENER DOES NOT. That compression now
    //lives in WindRecipe (`bundle.compress`), because the bench must hear exactly what the game
    //plays and the bench has no WindLayer. This layer only has to keep `Ufree` — the free
    //stream — separate from each source's LOCAL speed, so a hollow stays quieter than a ridge
    //by the full physical amount while "how loud is weather" is tamed.
    this._freeU = 0;
    this.entries = {};                 //key -> { entry, desc, src }
    this.enabled = true;
    //TWO of them, left and right. See setEar.
    this._ears = null;                 //[{ entry, desc }] or null
    this._n = 0;
    //Terrain sampler (x, z) → y, NaN unknown: the near-ground lee (see leeAt). Optional.
    this.heightAt = opts.heightAt || null;
    this._lee = 0; this._leeTarget = 0; this._leeAt = -Infinity; this._clock = 0;
  }

  function WR(){ return Echo.core.texture && Echo.core.texture.WindRecipe; }

  //The free-stream wind. Told rather than derived: a source's own `speedMs` is its LOCAL wind,
  //and compressing against that would flatten exactly the differences the layer exists to carry.
  WindLayer.prototype.setState = function(state){
    this._freeU = (state && state.speedMs > 0) ? state.speedMs : 0;
    return this;
  };

  //HOW ENCLOSED THE LISTENER IS, 0..1 — from the baked acoustic probes (occMid at the head).
  //The ear voices are DRY on purpose (the sound is made at the microphone, so it must not
  //take a room's reverb), which also meant they never heard the room at all: standing in a
  //cave or a stone hut, the wind on your head roared exactly as in an open field. Air in an
  //enclosure is calm, so the ear's wind SPEED drops — which darkens it as well as quietening
  //it, because every recipe's pitch follows the speed — and its level eases off on top.
  WindLayer.prototype.setShelter = function(enclosure){
    var e = +enclosure;
    this._shelter = (e === e && e > 0) ? (e > 1 ? 1 : e) : 0;
    return this;
  };

  //HOW FAR UNDER THE SURFACE THE EAR IS, 0..1 (WaterLayer's smoothed medium amount). Air does
  //not blow across an ear in water: the ear voices fade out with it. Sources in the world are
  //left alone — the UNDERWATER medium already muffles every voice, so trees on the bank are
  //heard faintly from below, as they should be.
  WindLayer.prototype.setSubmerged = function(amount){
    var a = +amount;
    this._submerged = (a === a && a > 0) ? (a > 1 ? 1 : a) : 0;
    return this;
  };

  //How sheltered an ear at (x, earY, z) is from a wind arriving from (upx, upz) (unit, pointing
  //UPWIND), 0 open … 1 full lee. Pure apart from the sampler. See THE LEE at the top.
  WindLayer.prototype.leeAt = function(x, earY, z, upx, upz){
    var H = this.heightAt;
    if(typeof H !== 'function') return 0;
    var h0 = H(x, z);
    if(!(h0 === h0)) return 0;
    var e = earY - h0;
    if(!(e > 0.3)) e = 0.3;
    var hb = H(x + upx * LEE_BASE_M, z + upz * LEE_BASE_M);
    //Only a RISING hillside is subtracted: ground falling away upwind would otherwise turn the
    //near side of a rounded hilltop into a "barrier".
    var g = (hb === hb && hb > h0) ? (hb - h0) / LEE_BASE_M : 0;
    var best = 0, faceD = 0, faceStep = 0, hPrev = h0, dPrev = 0, bestFace = 0;
    for(var d = 1; d <= LEE_REACH_M; d += d < 10 ? 1 : 2){
      var h = H(x + upx * d, z + upz * d);
      if(!(h === h)) continue;
      //The face: the steepest climb on the way out (where the bank actually stands).
      var step = (h - hPrev) / (d - dPrev);
      if(step > faceStep){ faceStep = step; faceD = (d + dPrev) * 0.5; }
      hPrev = h; dPrev = d;
      var rise = h - h0 - g * d - e;            //metres the barrier stands above the ear
      if(!(rise > 0)) continue;
      var xh = d / rise;
      var b = xh <= LEE_FULL_H ? 1 : 1 - (xh - LEE_FULL_H) / (LEE_RECOVER_H - LEE_FULL_H);
      if(!(b > 0)) continue;
      b *= rise / (rise + 1);                   //a lip a hand above the ear is not a wall
      if(b > best){ best = b; bestFace = faceD; }
    }
    if(!(best > 0)) return 0;
    //How squarely the wind meets that face: |upwind · face normal|, the normal being the
    //terrain's uphill direction there.
    var fx = x + upx * bestFace, fz = z + upz * bestFace;
    var gx = H(fx + 1, fz) - H(fx - 1, fz), gz = H(fx, fz + 1) - H(fx, fz - 1);
    var gl = Math.sqrt(gx * gx + gz * gz);
    var c = (gl === gl && gl > 1e-6) ? Math.abs(upx * gx + upz * gz) / gl : 1;
    //Only the component INTO the face is slowed; the speed that is left, as a lee 0..1.
    var slow = 1 - LEE_MAX * best;
    var left = Math.sqrt(1 - c * c + c * c * slow * slow);
    return (1 - left) / LEE_MAX;
  };

  //Write a source's current wind into its descriptor's drivers. In place: the running voice
  //holds this very object.
  //`Umean` is the source's local MEAN (shelter, no gust) when a-land sends one; without it the
  //whole local deviation counts as gust (see WindRecipe.ampOf).
  WindLayer.prototype._drive = function(drv, U, gain, Umean){
    var R = WR(), num = R ? R.num : function(v, d){ v = +v; return v === v ? v : d; };
    drv.U = Math.max(0, num(U, 0));
    drv.Ufree = this._freeU > 0 ? this._freeU : drv.U;
    drv.Umean = num(Umean, 0) > 0 ? num(Umean, 0) : drv.Ufree;
    drv.gain = Math.max(0, num(gain, 0)) * this.gain;
    return drv;
  };

  //Replace the source set. Diffed by KEY: a source that is still there keeps its voice, one
  //that has gone is removed, a new one is spawned. Re-keying is what makes a voice click, so
  //a-land guarantees these keys are stable and this file relies on it.
  WindLayer.prototype.setSources = function(sources){
    if(!this.adapter) return this;
    var R = WR();
    if(!R) return this;
    var seen = Object.create(null), i, s, k, rec;

    for(i = 0; i < sources.length; i++){
      s = sources[i];
      k = s.key;
      seen[k] = true;
      rec = this.entries[k];
      var recipe = R.recipeFor(s.cls);
      if(rec){
        //Still here — move it and let tick() re-drive it. Position is shared BY REFERENCE with
        //the live emitter (Emitter.fromEntry keeps an {x,y,z} object rather than copying it),
        //so writing here is what pans the voice.
        rec.entry.position.x = s.x; rec.entry.position.y = s.y; rec.entry.position.z = s.z;
        rec.src = s;
        //A re-installed bundle (the bench, a world override) lands on the next control tick.
        rec.desc.recipe = recipe;
        rec.leaving = false;            //back before it faded out: the same voice, no restart
        continue;
      }
      var desc = { kind: 'recipe', cls: s.cls, recipe: recipe,
                   drivers: this._drive({}, s.speedMs, s.gain, s.speedMeanMs) };
      desc.drivers.gain = 0;            //presence 0: tick() fades it in
      var entry = {
        id: 'wind:' + k,
        kind: 'point',
        assetId: null,                 //nothing to fetch: there is no recording
        loop: true,
        volume: 1,                     //level lives in the drivers — see tick()
        refDistance: REF_DIST_M,
        maxDistance: MAX_DIST_M,
        position: { x: s.x, y: s.y, z: s.z },
        textureDesc: desc
      };
      this.entries[k] = { entry: entry, desc: desc, src: s, presence: 0, leaving: false };
      this.adapter.extraEmitters.push(entry);
    }

    //Gone from the list: fade out (tick drops it at silence) rather than cut.
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k) || seen[k]) continue;
      this.entries[k].leaving = true;
    }
    this._n = sources.length;
    return this;
  };

  //THE WIND ON YOUR OWN HEAD. Head-locked, dry, no distance attenuation — it is the one voice
  //that plays wherever you are, so in open ground it IS the mix.
  //
  //`localSpeed` is the LOCAL, GUSTING wind at the listener (`windAt`); `state` is the free
  //stream. ⚠ Passing only `state` makes a steady roar: the synoptic mean moves 0.26% over a
  //minute while windAt at the same point has sd ~22% with its energy at 0.05–0.5 Hz. The
  //gust is the local speed; the compression is against the free stream. Never feed the local
  //speed to both, or it divides straight back out.
  //
  //`facing` is the listener's forward vector; `dirDeg` the bearing the wind comes FROM.
  //`localDir`, optional, is the local wind VECTOR at the ear ({x, z}, blowing toward it —
  //a-land's getWindAt): channelled by the terrain and swinging with each gust, so it is the
  //better answer to "which way is the wind going here" whenever it is there.
  WindLayer.prototype.setEar = function(state, facing, localSpeed, localDir){
    if(!this.adapter || !state) return this;
    var R = WR();
    if(!R) return this;
    this.setState(state);
    var U = localSpeed > 0 ? localSpeed : (state.speedMs > 0 ? state.speedMs : 0);

    //Where the wind is going. a-land's field blows TOWARD (−sin θ, −cos θ) for a FROM-bearing θ
    //(core/wind-field windAt), and this has to agree with it or the windward ear is the wrong one.
    //⚠ It used +cos: z mirrored, so any wind not due east or west roared in the wrong ear.
    var rad = state.dirDeg * Math.PI / 180;
    var wx = -Math.sin(rad), wz = -Math.cos(rad);
    if(localDir){
      var ll = Math.sqrt(localDir.x * localDir.x + localDir.z * localDir.z);
      if(ll > 1e-3){ wx = localDir.x / ll; wz = localDir.z / ll; }
    }
    //The near-ground lee (see THE LEE): re-marched at LEE_PERIOD_S on tick's clock, eased there.
    var lp = this.adapter.listenerPos;
    if(this.heightAt && lp && this._clock - this._leeAt >= LEE_PERIOD_S){
      this._leeAt = this._clock;
      this._leeTarget = this.leeAt(lp.x, lp.y, lp.z, -wx, -wz);
    }
    U *= 1 - LEE_MAX * this._lee;
    var fx = facing ? facing.x : 0, fz = facing ? facing.z : -1;
    var fl = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= fl; fz /= fl;
    var dot = wx * fx + wz * fz;                //+1 = wind at your back, -1 = in your face
    //Broadside is the loud case: a flow ACROSS the pinna separates and roars, where a flow
    //straight at you or straight past the back of your head does so less. |dot| = 1 at both
    //ends, 0 broadside — so the loud case is the small |dot|.
    var across = 1 - Math.abs(dot);
    var shape = 0.55 + 0.45 * across;
    //Indoors / in a cave: calmer air at the head, and a little quieter on top (setShelter).
    var sh = this._shelter || 0;
    U *= 1 - 0.85 * sh;
    shape *= 1 - 0.5 * sh;
    //Under water, no wind on the ears at all (setSubmerged).
    shape *= 1 - (this._submerged || 0);

    //⚠⚠ TWO VOICES, because one head-locked mono voice at the top of the mix makes the whole
    //world sound mono. The windward ear roars and the lee ear is shadowed. With -Z forward,
    //right is (-fz, fx); wind travelling toward your right arrives on your LEFT, so +side =
    //left ear windward. ±0.35 is about 6 dB between ears at full broadside.
    var rx = -fz, rz = fx;
    var side = wx * rx + wz * rz;
    var K = 0.35;
    var EARS = [{ id: 'wind:ear:l', off: -0.09, w: 1 + K * side },
                { id: 'wind:ear:r', off:  0.09, w: 1 - K * side }];
    var recipe = R.recipeFor('ear');

    if(!this._ears){
      this._ears = [];
      for(var i = 0; i < EARS.length; i++){
        //A SEPARATE VOICE PER EAR, each with its own random carrier offsets — decorrelation is
        //what makes it wide rather than merely unequal.
        var d = { kind: 'recipe', cls: 'ear', recipe: recipe,
                  drivers: this._drive({}, U, shape * EARS[i].w) };
        var entry = {
          id: EARS[i].id, kind: 'listener', assetId: null, loop: true, volume: 1,
          //⚠ DRY. The sound is being made at the microphone, so a cave's tail on it would be a
          //cave with the wind inside your skull. ListenerAttachedEmitter sets FLAG_DRY.
          dry: true,
          position: { x: 0, y: 0, z: 0 },
          offset: { x: EARS[i].off, y: 0, z: 0 },
          textureDesc: d
        };
        this._ears.push({ entry: entry, desc: d });
        this.adapter.extraEmitters.push(entry);
      }
    } else {
      for(var j = 0; j < this._ears.length && j < EARS.length; j++){
        this._ears[j].desc.recipe = recipe;
        this._drive(this._ears[j].desc.drivers, U, shape * EARS[j].w);
      }
    }
    return this;
  };

  //--- creaks ------------------------------------------------------------------------------
  //
  //a-land stamps `creak` (0..1) on a near, tall source in the frame its trunk turns over. Here
  //that becomes a one-shot at the tree.
  //
  //⚠ BUDGETED AND REFRACTORY-CHECKED ON BOTH SIDES. a-land already refuses to fire the same
  //tree twice inside a second; this refuses to have more than a couple in the air at once,
  //because a wood full of trees that all creak is a haunted house, not a wood. The rule that
  //makes it read as scale rather than as a bug: a creak should be RARE.
  var CREAK_MAX_LIVE = 2;
  var CREAK_VARIANTS = 5;

  WindLayer.prototype._creakBuffers = function(ctx, heightM){
    var W = Echo.core.texture;
    if(!W || !W.creakBuffer || !ctx) return null;
    //Baked once per rounded height, because every 12 m tree groans alike and a buffer built
    //per event would allocate a second of audio in the middle of a frame.
    var key = Math.round(heightM / 3) * 3;
    this._creakCache = this._creakCache || {};
    var set = this._creakCache[key];
    if(!set){
      set = this._creakCache[key] = [];
      for(var i = 0; i < CREAK_VARIANTS; i++) set.push(W.creakBuffer(ctx, { heightM: key || 12 }));
    }
    return set;
  };

  //`ctx` is needed only to allocate buffers; the layer does not otherwise touch Web Audio.
  WindLayer.prototype.tickCreaks = function(ctx, dt){
    if(!this.adapter || !ctx) return this;
    var live = this._creaks || (this._creaks = []);
    var now = ctx.currentTime, i;
    //Age out finished ones and hand their entries back.
    for(i = live.length - 1; i >= 0; i--){
      if(live[i].until > now) continue;
      var at = this.adapter.extraEmitters.indexOf(live[i].entry);
      if(at >= 0) this.adapter.extraEmitters.splice(at, 1);
      live.splice(i, 1);
    }
    if(live.length >= CREAK_MAX_LIVE) return this;

    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k) || this.entries[k].leaving) continue;
      var s = this.entries[k].src;
      if(!(s.creak > 0)) continue;
      //⚠ CAPTURE BEFORE CONSUMING. `s.creak` is the event's STRENGTH and it is read again below
      //to set the volume; zeroing it first made that read a constant 0, so `0.5 + 0.5 * creak`
      //was permanently 0.5 and a gale creaked exactly as loud as a breeze. The one line that
      //makes the strength authorable at all was the line that threw it away.
      var strength = s.creak > 1 ? 1 : s.creak;
      s.creak = 0;                                //consume it: one event, one sound
      var set = this._creakBuffers(ctx, s.heightM);
      if(!set || !set.length) continue;
      var buf = set[(Math.random() * set.length) | 0];
      var entry = {
        id: 'wind:creak:' + k + ':' + (this._creakN = (this._creakN || 0) + 1),
        kind: 'point', assetId: null, loop: false,
        //Loud relative to the beds, because a creak is a near, structural sound and the whole
        //reason to have one is that it cuts through the wind rather than sitting inside it.
        volume: 0.9 * this.gain * (0.5 + 0.5 * strength),
        refDistance: REF_DIST_M, maxDistance: MAX_DIST_M,
        position: { x: s.x, y: s.y + s.heightM * 0.5, z: s.z },
        buffer: buf
      };
      this.adapter.extraEmitters.push(entry);
      live.push({ entry: entry, until: now + buf.duration + 0.1 });
      if(live.length >= CREAK_MAX_LIVE) break;
    }
    return this;
  };

  //Per frame: fade, and re-drive every live voice from its source's current wind. Allocation-
  //free — writes into the drivers object the running voice is already reading. `dtMs` is the
  //frame in MILLISECONDS (A-Frame's tick delta, which is what echo-soundscape passes).
  WindLayer.prototype.tick = function(dtMs){
    if(!this.enabled) return this;
    var dt = dtMs > 0 ? Math.min(0.25, dtMs / 1000) : 0.016;
    this._clock += dt;
    this._lee += (this._leeTarget - this._lee) * (1 - Math.exp(-dt / LEE_TAU_S));
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var rec = this.entries[k], s = rec.src;
      if(rec.leaving){
        rec.presence -= dt / PRESENCE_OUT_S;
        if(rec.presence <= 0){
          var arr = this.adapter.extraEmitters, at = arr.indexOf(rec.entry);
          if(at >= 0) arr.splice(at, 1);
          delete this.entries[k];
          continue;
        }
      } else if(rec.presence < 1) rec.presence = Math.min(1, rec.presence + dt / PRESENCE_IN_S);
      this._drive(rec.desc.drivers, s.speedMs, s.gain, s.speedMeanMs);
      rec.desc.drivers.gain *= Math.sin(rec.presence * Math.PI / 2);
    }
    return this;
  };

  //Everything off, and the voices handed back. Used when the layer is disabled at runtime, and
  //by `remove`.
  WindLayer.prototype.clear = function(){
    if(!this.adapter) return this;
    var arr = this.adapter.extraEmitters, k, at;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      at = arr.indexOf(this.entries[k].entry);
      if(at >= 0) arr.splice(at, 1);
    }
    for(var ci = 0; this._creaks && ci < this._creaks.length; ci++){
      at = arr.indexOf(this._creaks[ci].entry);
      if(at >= 0) arr.splice(at, 1);
    }
    this._creaks = [];
    this.entries = {};
    if(this._ears){
      for(var ei = 0; ei < this._ears.length; ei++){
        at = arr.indexOf(this._ears[ei].entry);
        if(at >= 0) arr.splice(at, 1);
      }
      this._ears = null;
    }
    return this;
  };

  //For a read-out: what is the layer actually doing? A wind system that is silently off looks
  //exactly like one that is on in a calm — this is how you tell them apart from a console.
  WindLayer.prototype.describe = function(){
    var out = [], k;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var s = this.entries[k].src;
      var dv = this.entries[k].desc;
      out.push({ key: k, cls: s.cls, recipe: dv.recipe && dv.recipe.id, tier: s.tier,
                 gain: +(+s.gain || 0).toFixed(3), speedMs: +(+s.speedMs || 0).toFixed(2),
                 stands_for: s.count });
    }
    out.sort(function(a, b){ return b.gain - a.gain; });
    var nEar = this._ears ? this._ears.length : 0;
    return { voices: out.length + nEar, ear: nEar, sources: out };
  };

  Echo.runtime.WindLayer = WindLayer;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.runtime.WindLayer; }

//runtime/WaterLayer — moving water, splashes and the waterline, as living voices.
//
//WindLayer's sibling, and the same three-way split:
//  a-land decides WHAT water is where (its water solve, baked into water-env.bin, reduced to a
//     bounded list of voices by core/water-voices);
//  core/texture/WaterRecipe decides what a creek, a river, rapids or a fall SOUNDS like;
//  this file keeps a voice alive per source, moves it, and rewrites its drivers.
//
//And four things wind does not have:
//  SPLASHES   a-water's WaterInteraction announces every contact it decides is a splash (a
//             hand slap, a body going in, a float slapping a wave). Each becomes a one-shot
//             from core/texture/WaterSplash at the contact point, budgeted.
//             ⚠ NOT WADES, by default (round 3, Dante 2026-10-05): a wade is a limb moving
//             THROUGH the waterline, announced on every cooldown, and as a string of one-shots
//             it was a rat-tat-tat on the sea. Walking in water is FOOTSTEPS, and footsteps
//             belong to the avatar: a-land puts the water under each footfall on its contact
//             bus (`evt.water`), and the avatar's footstep set picks the sound. `wade: true`
//             brings the old behaviour back.
//  ⚠ ROUND 4: SPLASHES AND THE WATERLINE ARE OFF BY DEFAULT (`splashes`, `line`). The camera
//             crossing the surface and Liam swimming made "odd blurping noises" (Dante); they
//             come back on with the options once WaterSplash sounds like water.
//  THE SEA    surf voices from a-land's shore scan (cls 'surf': where the beaches are, how
//             long, which way they face) and a-water's sea state (setSeaState: how big the
//             waves are and how often they come). Combined here into each beach's breaker
//             height W, so a lee shore is quieter than the one the waves are running at, and
//             into the SURGE S: a-water's own breaker phase at that beach (getSurfAt), so the
//             crash lands when the drawn wave does.
//  LAKES      lap voices (a-land: where the banks are and each lake's fetch) × the wind:
//             fetch-limited chop, slapping on its own irregular clock.
//  HEIGHT     each voice is placed where it RADIATES, not on the water surface: echo's terrain
//             line of sight is measured to it, and a river's surface sits below its own bank —
//             at the surface, the bank alone half-occluded island-sholes' rivers (median 0.59)
//             from 8 m away. +1 m clears an open bank and still shades a gorge.
//  THE MEDIUM the camera's own water state (a-water's getCameraWaterState). Its submersion
//             drives echo's UNDERWATER percept through SceneAdapter.setMedium, and a head-
//             locked bed of what is under the surface.
//  THE LINE   crossing the surface is an EVENT, not a fade: a plunge going under, water
//             draining off coming up. Keyed on a-water's own flip counter, which has the
//             hysteresis the visuals use, so the sound cannot machine-gun on a wave at the lens.
//
//  THE OPEN SEA (2026-11-24, back with recordings): out over the water with no beach in range,
//             where there was nothing: every sea voice was a surf voice, and those exist only
//             within a-land's shore scan (~420 m of a beach). A ring of world-locked voices
//             around the ear plays the 'sea' recipe (the WaterSounds ocean recordings, blended)
//             from a-water's sea state, each weighted by how much of its direction is open sea,
//             at the PLANE-SOURCE law for your height over it (seaHeightGain). `sea: false` off.
//
//⚠ THE EAR IS THE CAMERA, not the character. echo-soundscape hands SceneAdapter the scene
//camera, and a-water's submersion probe measures the same camera, so "under" means the same
//thing to the eye and the ear. Hearing from Liam's head while the camera floats above him
//would feel wrong, because the camera is what the player is.

Echo.runtime = Echo.runtime || {};

(function(){

  //Distance model. Moving water is big and diffuse like wind's clusters, so a generous
  //reference distance; falls carry further (they are the loudest thing in most valleys).
  //⚠ 10 m (round 2) held a creek at full level out to 10 m: beside a stream every near bin
  //played at its loudest at once. 4 m is the width of the water you are next to.
  var REF_DIST_M = 4;
  var FALL_REF_DIST_M = 12;
  //Surf: the breakers are a few tens of metres out from the waterline the voice sits on.
  var SURF_REF_DIST_M = 8;
  var LAP_REF_DIST_M = 3;
  var MAX_DIST_M = 600;
  //Emission height above the surface a source list gives (see HEIGHT in the header). A fall
  //radiates from its whole sheet and spray cloud, not the plunge pool's surface.
  var LIFT_M = { surf: 1, lap: 0.3 };
  //CONTINUITY. a-land's source lists are bins around the LISTENER, so they turn over as you
  //move: on island-sholes, running at 5 m/s from the hills to the sea, a surf voice was freed
  //and another spawned about once a second (a hit crossing a ring edge re-keys its bin; the
  //4-voice budget re-ranks), each a 40 ms cut against a 20 ms start, and every 3 m re-scan
  //moved a bin's centroid by up to 10 dB worth of distance in one frame. That is "sometimes you
  //hear it and sometimes you don't". So a voice FADES in and out (equal power, so a re-keyed
  //bin crossfades with its successor at constant level), one that comes back while fading
  //keeps its voice, and position and beach length GLIDE rather than snap.
  var PRESENCE_IN_S = 1.0;
  var PRESENCE_OUT_S = 1.0;
  var GLIDE_S = 0.5;
  //Surf and lap voices each stand for a stretch of shore (driver A, metres): a line source.
  var LINE_CLS = { surf: 1, lap: 1 };
  var LIFT_MOVING_M = 1;
  var FALL_LIFT_OF_DROP = 0.6;
  //Where the surge is read: seaward of the waterline a surf voice sits on (the inner surf zone,
  //where a-water's bores break and run up) × ALONG the beach either side of it. The voice stands
  //for tens of metres of shore whose waves do not break in step, so the surge is their MEAN:
  //⚠ round 4 took the single strongest probe, and every voice crashed hard on each arrival.
  var SURGE_SEAWARD_M = [6, 14];
  var SURGE_ALONG_M = [-15, 0, 15];
  //Sea state before a-water says anything (or with no a-water on the page): a small calm sea,
  //so a world with an ocean is never silent at its edge.
  var CALM_HS_M = 0.3;
  var CALM_TP_S = 5;
  //A lee beach still gets waves (refraction, diffraction, the swell that is not the wind sea).
  //0.3 → a lee beach sits ~5 dB under the windward one, not silent.
  var LEE_EXPOSURE = 0.3;
  //The WaterSounds lake recordings' tag per m/s of wind (lake_01 … lake_15 = 1 … 8 m/s).
  var LAKE_WS_PER_MS = 0.01444;

  //THE OPEN SEA. Four voices on a ring (decorrelated recordings all round you make a field diffuse
  //instead of a speaker; four, not the prototype's six, under the page's voice cap that wind, rivers
  //and surf share), world-locked so turning your head turns the sea. Each direction is probed for open
  //sea at a few ranges every SEA_PROBE_S.
  var SEA_VOICES = 4;
  var SEA_RING_M = 25;
  var SEA_PROBE_M = [20, 60, 150];
  var SEA_PROBE_S = 0.5;
  var SEA_OPEN_TAU_S = 1.5;
  //Plane-source law: I ∝ ½·ln(1 + R²/h²) out to the radius R the sea effectively sounds from.
  var SEA_PLANE_R_M = 400;
  var SEA_H0_M = 1.5;
  var SEA_MAX_DIST_M = 2000;
  var WHITECAP_EXP = 3.41;
  //Out at sea there is no shoaling: the recordings (waves on a shore) are picked at half the Hs.
  var SEA_W_OF_HS = 0.5;

  //The waterline. a-water fades its visuals over a 1 m band; an EAR is smaller than an eye's
  //view of the world, and a 1 m audio fade sounds like slowly sinking into mud. ±BAND_M around
  //the drawn surface, then smoothed: fast going under (a wave over the lens is a short muffled
  //glug), slower coming up (the water drains off your ears).
  var BAND_M = 0.12;
  var TAU_IN_S = 0.06;
  var TAU_OUT_S = 0.25;
  //A crossing within this long of the last one plays nothing: bobbing at the surface is one
  //event, not a stutter.
  var LINE_REFRACTORY_S = 0.4;

  //Splash budget. A swimming child is four limbs and a chest, each on its own cooldown; this
  //keeps the sum from becoming a wall of noise.
  var SPLASH_MAX_LIVE = 6;
  var SPLASH_VARIANTS = 4;

  function WRm(){ return Echo.core.texture && Echo.core.texture.WaterRecipe; }
  function SPm(){ return Echo.core.texture && Echo.core.texture.WaterSplash; }
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function smooth01(x){ x = x < 0 ? 0 : (x > 1 ? 1 : x); return x * x * (3 - 2 * x); }

  function WaterLayer(opts){
    opts = opts || {};
    this.adapter = opts.adapter || null;
    //ONE master gain for "how loud is water in this world".
    this.gain = opts.gain == null ? 0.8 : opts.gain;
    //One for splashes, separately: they are near and transient and sit on top of the beds.
    this.splashGain = opts.splashGain == null ? 0.9 : opts.splashGain;
    this.enabled = true;
    //Wades as one-shots: off (see the header). Footsteps in water are the avatar's.
    this.wade = opts.wade === true;
    //Splash one-shots and the waterline's plunge/surface: off for now (see the header).
    this.splashes = opts.splashes === true;
    this.line = opts.line === true;
    //Host samplers, all optional: terrain height (NaN unknown), and a-water's breaker at a
    //beach point (ARestlessOcean.getSurfAt's signature).
    this.heightAt = opts.heightAt || null;
    this.surfAt = opts.surfAt || null;
    //The wind over lakes: { speedMs, dirDeg (meteorological, FROM) } — a-land's getWind().
    this.windMs = 3; this.windToX = 0; this.windToZ = -1;
    this.sea = { valid: false, Hs: CALM_HS_M, Tp: CALM_TP_S, dirX: 1, dirZ: 0 };
    this.entries = {};          //key -> { entry, desc, src }
    this.submerged = 0;         //the smoothed medium amount, 0 air … 1 under
    this._flips = null;
    this._lineAt = -Infinity;
    this._clock = 0;
    this._pending = [];         //impacts waiting for tickOneShots (they need the AudioContext)
    this._live = [];            //one-shots in the air: { entry, until }
    this._bed = null;           //the underwater bed voice
    this.seaBed = opts.sea !== false;
    this._sea = null;           //[{ entry, desc, dx, dz, open, target }] once the sea is heard
    this._seaProbeAt = -Infinity;
    this._camOverWater = false;
    this._n = 0;
  }

  WaterLayer.prototype._drive = function(drv, s){
    drv.Q = Math.max(0, num(s.Q, 0));
    drv.v = Math.max(0, num(s.v, 0));
    drv.e = Math.max(0, num(s.e, 0));
    drv.H = Math.max(0, num(s.H, 0));
    drv.A = Math.max(0, num(s.A, 0));
    drv.d = Math.max(0, num(s.d, 0.3));
    if(s.cls === 'lap'){
      //Fetch-limited chop (JONSWAP): Hs = 1.6e-3·U·√(F/g), Tp = 0.286·(U/g)·(gF/U²)^⅓, on the
      //lake's size as its fetch, scaled like surf by how squarely the bank faces the wind.
      var U = Math.max(0.5, this.windMs), Fm = Math.max(5, num(s.fetch, 30));
      var hs = 1.6e-3 * U * Math.sqrt(Fm / 9.81), tp = 0.286 * U / 9.81 * Math.pow(9.81 * Fm / (U * U), 1 / 3);
      var lx = num(s.nx, 0), lz = num(s.nz, 0), le = 0.6;
      if(lx || lz){ le = -(lx * this.windToX + lz * this.windToZ); le = le > LEE_EXPOSURE ? le : LEE_EXPOSURE; }
      drv.W = Math.max(0.004, hs * Math.sqrt(le));
      drv.T = Math.max(0.25, tp);
      //Ws: what the lake's RECORDINGS are picked by, the wind they were made at, in their own units
      //(W = 0.0144 per m/s, 1…8 m/s). The wind on this bank: × √exposure (a lee bank is calmer), and
      //gently × fetch (a pond in a 7 m/s wind is not a big lake in one): (F / 200 m)^0.2, 0.6…1.2.
      drv.Ws = LAKE_WS_PER_MS * U * Math.sqrt(le) * Math.max(0.6, Math.min(1.2, Math.pow(Fm / 200, 0.2)));
    } else if(s.cls === 'surf'){
      //Breaker height at THIS beach: the deep-water Hs, scaled the way a-water scales its own
      //shore breakers (H ∝ √fDir) by how squarely the beach faces the waves. (nx, nz) is the
      //beach's seaward normal; waves arrive when they travel AGAINST it.
      var sea = this.sea, nx = num(s.nx, 0), nz = num(s.nz, 0), ex = 0.6;
      if(nx || nz){ ex = -(nx * sea.dirX + nz * sea.dirZ); ex = ex > LEE_EXPOSURE ? ex : LEE_EXPOSURE; }
      drv.W = Math.max(0, sea.Hs) * Math.sqrt(ex);
      drv.T = sea.Tp > 0.5 ? sea.Tp : CALM_TP_S;
    } else { drv.W = 1; drv.T = 8; }
    if(drv.S === undefined) drv.S = 1;
    drv.gain = Math.max(0, num(s.gain, 1)) * this.gain;
    return drv;
  };

  //a-land's getWind(): { speedMs, dirDeg } (null = unknown: keep the last).
  WaterLayer.prototype.setWind = function(w){
    if(!w || !(w.speedMs >= 0)) return this;
    this.windMs = w.speedMs;
    var r = num(w.dirDeg, 270) * Math.PI / 180;
    this.windToX = -Math.sin(r); this.windToZ = -Math.cos(r);
    return this;
  };

  //Where a voice radiates from (see HEIGHT in the header).
  function emitY(s){
    var y = num(s.y, 0);
    if(s.cls === 'fall') return y + FALL_LIFT_OF_DROP * Math.max(0, num(s.Hmax, num(s.H, 0)));
    return y + (LIFT_M[s.cls] !== undefined ? LIFT_M[s.cls] : LIFT_MOVING_M);
  }

  //THE SURGE of a surf or lap voice, 0..1, for this frame. Surf asks a-water for its own
  //breaker at a few points seaward of the waterline (needs both host samplers) and takes the
  //strongest foam: the crash is the bore's foam spiking as the front passes. Anything without
  //that — a lake, a page with breakers off, the open coast before tiles stream — runs a
  //synthetic clock: a wave every ~T (jittered), each with its own height, a fast rise and a
  //drain over a fifth of the period.
  WaterLayer.prototype._surge = function(rec, dt){
    var s = rec.src, d = rec.desc.drivers, st = rec.surge || (rec.surge = { t: Math.random() * 4, period: 0, peak: 0 });
    if(s.cls === 'surf' && this.surfAt && this.heightAt){
      var nx = num(s.nx, 0), nz = num(s.nz, 0), sy = num(s.y, 0), sum = 0, cnt = 0, off = false;
      var o = this._surfOut || (this._surfOut = {});
      if(nx || nz) for(var a = 0; a < SURGE_ALONG_M.length && !off; a++){
        var ta = SURGE_ALONG_M[a], bx = s.x - nz * ta, bz = s.z + nx * ta;
        for(var i = 0; i < SURGE_SEAWARD_M.length; i++){
          var r = SURGE_SEAWARD_M[i], px = bx + nx * r, pz = bz + nz * r;
          var g = this.heightAt(px, pz);
          if(!(g === g) || !(sy - g > 0.05)) continue;
          this.surfAt(px, pz, sy - g, r, nx, nz, o);
          if(!o.valid){ off = true; break; }
          sum += o.foam; cnt++;
        }
      }
      if(cnt > 0){ st.real = true; return Math.min(1, sum / cnt); }
      st.real = false;
    }
    var T = d.T > 0 ? d.T : 8;
    st.t += dt;
    if(st.t >= st.period){
      st.t = 0;
      st.waveN = (st.waveN || 0) + 1;
      //Lake chop is a fraction of a second, but what you hear is the groups that reach the bank:
      //a soft plop every second or few, not every wavelet (round 4's 0.3–0.8 s was a patter).
      st.period = s.cls === 'lap' ? Math.max(1.2, 3 * T) * (0.6 + 1.2 * Math.random()) : T * (0.75 + 0.5 * Math.random());
      st.peak = 0.55 + 0.45 * Math.random();
    }
    var rise = s.cls === 'lap' ? 0.15 : Math.min(0.12, 0.1 * st.period);
    return st.peak * (st.t < rise ? st.t / rise : Math.exp(-(st.t - rise) / (0.22 * st.period)));
  };

  //CRESTS, counted: the trigger a plunge event layer fires on (WaterRecipe `events.trigger: 'Sn'`)
  //— one crash per breaking wave, one slap per lap. The synthetic clock knows exactly when a wave
  //starts; a-water's foam is a ragged envelope, so it is read with HYSTERESIS against a slowly
  //decaying running peak: armed below 25 % of it, fires above 55 %.
  WaterLayer.prototype._crests = function(rec, S, dt){
    var st = rec.surge, c = rec.crest || (rec.crest = { n: 0, peak: 0, armed: true, lastWave: -1 });
    if(st && !st.real){
      if(st.waveN !== c.lastWave){ c.lastWave = st.waveN; c.n++; }
      return c.n;
    }
    c.peak = Math.max(S, c.peak * Math.exp(-dt / 10));
    if(c.peak < 0.02) return c.n;
    if(S < 0.25 * c.peak) c.armed = true;
    else if(c.armed && S > 0.55 * c.peak){ c.armed = false; c.n++; }
    return c.n;
  };

  //a-water's getSeaState(): { valid, Hs, Tp, dirX, dirZ }. Invalid or absent keeps the calm
  //default. Cheap: the drivers pick it up on the next tick.
  WaterLayer.prototype.setSeaState = function(st){
    var sea = this.sea;
    if(!st || !st.valid){ sea.valid = false; sea.Hs = CALM_HS_M; sea.Tp = CALM_TP_S; return this; }
    sea.valid = true;
    sea.Hs = Math.max(0, num(st.Hs, CALM_HS_M));
    sea.Tp = num(st.Tp, CALM_TP_S);
    var dx = num(st.dirX, 1), dz = num(st.dirZ, 0), l = Math.sqrt(dx * dx + dz * dz);
    sea.dirX = l > 1e-6 ? dx / l : 1; sea.dirZ = l > 1e-6 ? dz / l : 0;
    var wx = num(st.windX, 0), wz = num(st.windZ, 0);
    sea.U = Math.sqrt(wx * wx + wz * wz);
    sea.level = num(st.seaLevel, 0);
    return this;
  };

  //Replace the source set, diffed by KEY exactly as WindLayer does (a re-keyed voice restarts,
  //and a restart is a click). Source shape (a-land's getWaterSourcesAt):
  //  { key, cls: 'trickle'|'creek'|'river'|'rapids'|'fall', x, y, z, gain, Q, v, e, d, H, A, tier }
  //  { key, cls: 'surf', x, y, z, gain, A (metres of beach), nx, nz (seaward), tier }
  WaterLayer.prototype.setSources = function(sources){
    if(!this.adapter) return this;
    var R = WRm();
    if(!R) return this;
    sources = sources || [];
    var seen = Object.create(null), i, s, k, rec;
    for(i = 0; i < sources.length; i++){
      s = sources[i];
      k = s.key;
      seen[k] = true;
      rec = this.entries[k];
      var recipe = R.recipeFor(s.cls);
      if(rec){
        //Moved by tick(), which glides it there (see CONTINUITY).
        rec.src = s;
        rec.desc.recipe = recipe;
        rec.leaving = false;            //back before it faded out: the same voice, no restart
        continue;
      }
      var desc = { kind: 'recipe', model: 'WaterRecipe', cls: s.cls, recipe: recipe,
                   drivers: this._drive({}, s) };
      desc.drivers.gain = 0;            //presence 0: tick() fades it in
      var entry = {
        id: 'water:' + k,
        kind: 'point',
        assetId: null,
        loop: true,
        volume: 1,
        refDistance: s.cls === 'fall' ? FALL_REF_DIST_M : (s.cls === 'surf' ? SURF_REF_DIST_M : (s.cls === 'lap' ? LAP_REF_DIST_M : REF_DIST_M)),
        maxDistance: MAX_DIST_M,
        position: { x: s.x, y: emitY(s), z: s.z },
        textureDesc: desc
      };
      //Power-normalised line law at the bundle's reference length: the recipe's √A already
      //carries how much beach there is (see audio-math distanceGain).
      if(LINE_CLS[s.cls]){ entry.distanceModel = 'line'; entry.sourceLength = Math.max(0, num(s.A, 0));
                           entry.sourceRefLength = (R.bundle && R.bundle.ref && R.bundle.ref.A) || 100; }
      this.entries[k] = { entry: entry, desc: desc, src: s, presence: 0, leaving: false,
                          A: Math.max(0, num(s.A, 0)) };
      this.adapter.extraEmitters.push(entry);
    }
    //Gone from the list: fade out (tick drops it at silence) rather than cut.
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k) || seen[k]) continue;
      this.entries[k].leaving = true;
    }
    this._n = sources.length;
    return this;
  };

  WaterLayer.prototype._drop = function(entry){
    var arr = this.adapter.extraEmitters, at = arr.indexOf(entry);
    if(at >= 0) arr.splice(at, 1);
  };

  //Per frame: fade, glide and re-drive every live voice from its source (allocation-free).
  WaterLayer.prototype.tick = function(dt){
    if(!this.enabled) return this;
    var fdt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    var kg = 1 - Math.exp(-fdt / GLIDE_S);
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var rec = this.entries[k], s = rec.src, drv = rec.desc.drivers;
      if(rec.leaving){
        rec.presence -= fdt / PRESENCE_OUT_S;
        if(rec.presence <= 0){ this._drop(rec.entry); delete this.entries[k]; continue; }
      } else {
        if(rec.presence < 1) rec.presence = Math.min(1, rec.presence + fdt / PRESENCE_IN_S);
        //A leaving voice holds where it was; a live one glides to where its source now is.
        var P = rec.entry.position;
        P.x += (s.x - P.x) * kg; P.y += (emitY(s) - P.y) * kg; P.z += (s.z - P.z) * kg;
        rec.A += (Math.max(0, num(s.A, rec.A)) - rec.A) * kg;
        if(LINE_CLS[s.cls]) rec.entry.sourceLength = rec.A;
      }
      this._drive(drv, s);
      drv.A = rec.A;
      drv.gain *= Math.sin(rec.presence * Math.PI / 2);
      if(s.cls === 'surf' || s.cls === 'lap'){
        drv.S = this._surge(rec, fdt);
        drv.Sn = this._crests(rec, drv.S, fdt);
      }
    }
    this._tickSea(fdt);
    return this;
  };

  //--- the open sea --------------------------------------------------------------------------

  //Level of a sea of uncorrelated sources heard from h m above it, against an ear at SEA_H0_M:
  //√(ln(1 + R²/h²) / ln(1 + R²/H0²)). Gentle (~6 dB from 2 m to 100 m up, where a point source
  //loses 34): climbing trades loudness for MORE sea.
  WaterLayer.seaHeightGain = function(h){
    var H = h > SEA_H0_M ? h : SEA_H0_M, R2 = SEA_PLANE_R_M * SEA_PLANE_R_M;
    return Math.sqrt(Math.log(1 + R2 / (H * H)) / Math.log(1 + R2 / (SEA_H0_M * SEA_H0_M)));
  };
  WaterLayer.whitecaps = function(U){
    var e = 0.5 * Math.pow(Math.max(0, num(U, 0)) / 10, WHITECAP_EXP);
    return e > 4 ? 4 : e;
  };

  //How much of direction (dx, dz) from (x, z) is open sea, 0..1: the probes that land below sea
  //level. Unknown ground (NaN) counts only when the camera itself is over water (far past a-land's
  //world there are no heights at all; on land it is an unstreamed tile).
  WaterLayer.prototype._openness = function(x, z, dx, dz){
    var lvl = this.sea.level || 0, wet = 0;
    if(!this.heightAt) return this._camOverWater ? 1 : 0;
    for(var i = 0; i < SEA_PROBE_M.length; i++){
      var h = this.heightAt(x + dx * SEA_PROBE_M[i], z + dz * SEA_PROBE_M[i]);
      if(!(h === h)){ if(this._camOverWater) wet++; }
      else if(h < lvl - 0.2) wet++;
    }
    return wet / SEA_PROBE_M.length;
  };

  //How open the sea is around the ear right now, 0..1 (the ring's mean): the underwater bed reads it.
  WaterLayer.prototype.seaOpen = function(){
    if(!this._sea) return 0;
    var s = 0; for(var i = 0; i < this._sea.length; i++) s += this._sea[i].open;
    return s / this._sea.length;
  };

  WaterLayer.prototype._tickSea = function(dt){
    var R = WRm(), ad = this.adapter;
    //Only once a-water has said there IS a sea: with no ocean on the page there is nothing to hear.
    var on = this.seaBed && R && ad && this.sea.valid && ad.listenerPos;
    if(!on){ if(this._sea) this._dropSea(); return; }
    var lp = ad.listenerPos, i, v;
    if(!this._sea){
      this._sea = [];
      var recipe = R.recipeFor('sea');
      for(i = 0; i < SEA_VOICES; i++){
        var a = (i + 0.5) * 2 * Math.PI / SEA_VOICES;
        var desc = { kind: 'recipe', model: 'WaterRecipe', cls: 'sea', recipe: recipe, drivers: { gain: 0 } };
        var entry = { id: 'water:sea:' + i, kind: 'point', assetId: null, loop: true, volume: 1,
                      refDistance: SEA_RING_M, maxDistance: SEA_MAX_DIST_M,
                      position: { x: lp.x, y: this.sea.level || 0, z: lp.z }, textureDesc: desc };
        this._sea.push({ entry: entry, desc: desc, dx: Math.sin(a), dz: Math.cos(a), open: 0, target: 0 });
        ad.extraEmitters.push(entry);
      }
      this._seaProbeAt = -Infinity;
    }
    this._seaClock = (this._seaClock || 0) + dt;
    if(this._seaClock - this._seaProbeAt >= SEA_PROBE_S){
      this._seaProbeAt = this._seaClock;
      for(i = 0; i < this._sea.length; i++){ v = this._sea[i]; v.target = this._openness(lp.x, lp.z, v.dx, v.dz); }
    }
    var lvl = this.sea.level || 0, ky = lvl + 0.5;
    var h = lp.y - lvl, hg = WaterLayer.seaHeightGain(h);
    var near = smooth01(1 - (h - 0.3) / 2.5);
    var e = WaterLayer.whitecaps(this.sea.U), W = Math.max(0.02, this.sea.Hs) * SEA_W_OF_HS;
    var T = this.sea.Tp > 0.5 ? this.sea.Tp : CALM_TP_S;
    var ko = 1 - Math.exp(-dt / SEA_OPEN_TAU_S);
    var dy = lp.y - ky, dist = Math.sqrt(SEA_RING_M * SEA_RING_M + dy * dy);
    //The pipeline's inverse law gives ρ/dist for a voice dist away; the sea is a plane, not a
    //point, so undo that and apply the plane law instead. Air absorption and line of sight still
    //come from the real distance: higher is duller, and a cliff edge still shades the sea.
    var comp = hg * dist / SEA_RING_M;
    for(i = 0; i < this._sea.length; i++){
      v = this._sea[i];
      v.open += (v.target - v.open) * ko;
      var P = v.entry.position;
      P.x = lp.x + v.dx * SEA_RING_M; P.y = ky; P.z = lp.z + v.dz * SEA_RING_M;
      var d = v.desc.drivers;
      d.W = W; d.T = T; d.e = e; d.d = near; d.S = 1; d.A = 100;
      //Power, not amplitude, splits between the voices and scales with how open each one is.
      d.gain = this.gain * comp * Math.sqrt(v.open / SEA_VOICES);
    }
  };

  WaterLayer.prototype._dropSea = function(){
    if(!this._sea) return;
    for(var i = 0; i < this._sea.length; i++) this._drop(this._sea[i].entry);
    this._sea = null;
  };

  //--- the medium and the line -------------------------------------------------------------
  //
  //`state` is a-water's getCameraWaterState(): { valid, overDry, submersion, underwater,
  //flips, … }. `dt` real seconds. Returns the smoothed amount.
  WaterLayer.prototype.setCamera = function(state, dt){
    dt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    this._clock += dt;
    var target = 0;
    this._camOverWater = !!(state && state.valid && !state.overDry);
    if(state && state.valid && !state.overDry){
      //submersion is eye height above the surface: +BAND → 0, −BAND → 1.
      target = smooth01((BAND_M - num(state.submersion, 1e6)) / (2 * BAND_M));
    }
    var tau = target > this.submerged ? TAU_IN_S : TAU_OUT_S;
    this.submerged += (target - this.submerged) * (1 - Math.exp(-dt / tau));
    if(this.submerged < 1e-3 && target === 0) this.submerged = 0;
    if(this.adapter && this.adapter.setMedium){
      this.adapter.setMedium(this.submerged > 0 ? 'UNDERWATER' : null, this.submerged);
    }
    //The crossing. a-water's flip counter carries the visuals' hysteresis; the first reading
    //only primes it (arriving in the water at load is not a plunge).
    if(state && state.valid){
      var f = num(state.flips, 0);
      if(this._flips === null) this._flips = f;
      else if(f !== this._flips){
        this._flips = f;
        if(this.line && this._clock - this._lineAt > LINE_REFRACTORY_S){
          this._lineAt = this._clock;
          this._pending.push({ kind: state.underwater ? 'plunge' : 'surface', listener: true,
                               speed: 2, radius: 0.15 });
        }
      }
    }
    this._syncBed();
    return this.submerged;
  };

  //The head-locked bed of what is under the surface, alive only while submerged.
  WaterLayer.prototype._syncBed = function(){
    if(!this.adapter) return;
    var R = WRm();
    var amt = this.submerged;
    if(amt > 0.01 && R){
      if(!this._bed){
        var desc = { kind: 'recipe', model: 'WaterRecipe', cls: 'underwater',
                     recipe: R.recipeFor('underwater'), drivers: { gain: 0 } };
        var entry = { id: 'water:underwater', kind: 'listener', assetId: null, loop: true, volume: 1,
                      dry: true, inMedium: true, position: { x: 0, y: 0, z: 0 }, textureDesc: desc };
        this._bed = { entry: entry, desc: desc };
        this.adapter.extraEmitters.push(entry);
      }
      this._bed.desc.drivers.gain = amt * this.gain;
      this._bedKind(this._bed.desc.drivers);
    } else if(this._bed){
      this._drop(this._bed.entry);
      this._bed = null;
    }
  };

  //WHICH WATER the camera is under (2026-11-21, WaterSounds underwater clips): a lake, the sea or a
  //river sound different from inside. Read off the strongest water voice around (its gain over its
  //distance): K = 1 lake (lap), 2 sea (surf), 3 river (trickle … fall), and L = that water's own
  //level driver (W for lap and surf, v for moving water). The bed's clip variants are tagged the same
  //way (WS_CLIPS.underwater) and RecipeBank picks the nearest. Nothing around: a calm lake.
  var BED_KIND = { lap: 1, surf: 2, trickle: 3, creek: 3, river: 3, rapids: 3, fall: 3 };
  WaterLayer.prototype._bedKind = function(drv){
    var best = null, bs = 0;
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var e = this.entries[k], s = e.src, d = e.desc.drivers;
      if(!BED_KIND[s.cls]) continue;
      var sc = num(d.gain, 0) / Math.max(3, num(s.dist, 30));
      if(sc > bs){ bs = sc; best = e; }
    }
    //Out at sea the ring is the loudest water there is: if the sea around you is open and no shore
    //voice beats it, you are under the SEA (it used to fall to a calm lake, out in mid-ocean).
    var open = this.seaOpen ? this.seaOpen() : 0;
    if(open > 0.5 && this.sea.valid){
      var seaSc = this.gain * open / 3;
      if(!best || bs < seaSc){ drv.K = 2; drv.L = Math.max(0.03, this.sea.Hs * SEA_W_OF_HS); return drv; }
    }
    if(!best){ drv.K = 1; drv.L = 0.03; return drv; }
    var c = best.src.cls, bd = best.desc.drivers;
    drv.K = BED_KIND[c];
    drv.L = (c === 'lap' || c === 'surf') ? num(bd.W, 0.03) : num(bd.v, 0.5);
    return drv;
  };

  //--- splashes ----------------------------------------------------------------------------
  //
  //An a-water WaterInteraction impact: { kind, x, y, z, speed, radius, … }. Queued: the buffer
  //needs the AudioContext, which tickOneShots is handed.
  WaterLayer.prototype.impact = function(e){
    if(!e || !this.enabled || !this.splashes) return this;
    if(e.kind === 'wade' && !this.wade) return this;
    if(this._pending.length > 16) this._pending.shift();
    this._pending.push(e);
    return this;
  };

  //Size class → a few baked variants. Classes are coarse on purpose: a buffer per exact radius
  //and speed would allocate audio in the middle of a frame on every slap.
  WaterLayer.prototype._buffers = function(ctx, kind, radius, speed){
    var SP = SPm();
    if(!SP || !ctx) return null;
    var rc = Math.max(0, Math.min(5, Math.round(Math.log(Math.max(radius, 0.01) / 0.02) / Math.LN2)));
    var sc = Math.max(0, Math.min(4, Math.round(Math.log(Math.max(speed, 0.25) / 0.5) / Math.LN2)));
    var key = kind + ':' + rc + ':' + sc;
    var cache = this._cache || (this._cache = {});
    var set = cache[key];
    if(!set){
      set = cache[key] = [];
      var r = 0.02 * Math.pow(2, rc), v = 0.5 * Math.pow(2, sc);
      for(var i = 0; i < SPLASH_VARIANTS; i++) set.push(SP.splashBuffer(ctx, { kind: kind, radius: r, speed: v }));
    }
    return set;
  };

  //How loud a splash is. Kinetic energy of the water thrown ∝ size³·speed², amplitude ∝ its
  //square root — compressed hard, because a kid's hand and a boulder must both be audible
  //without one deafening and the other vanishing.
  WaterLayer.splashLevel = function(kind, radius, speed){
    var r = Math.max(0.01, num(radius, 0.08)), v = Math.max(0, num(speed, 1));
    var base = kind === 'wade' ? 0.35 : (kind === 'float' ? 0.6 : 0.8);
    var lv = base * Math.pow(r / 0.08, 0.5) * Math.pow(v / 2, 0.8);
    return lv > 1.5 ? 1.5 : lv;
  };

  WaterLayer.prototype.tickOneShots = function(ctx){
    if(!this.adapter || !ctx) return this;
    var now = ctx.currentTime, i;
    for(i = this._live.length - 1; i >= 0; i--){
      if(this._live[i].until > now) continue;
      this._drop(this._live[i].entry);
      this._live.splice(i, 1);
    }
    while(this._pending.length && this._live.length < SPLASH_MAX_LIVE){
      var e = this._pending.shift();
      var kind = e.kind || 'entry';
      var set = this._buffers(ctx, kind, num(e.radius, 0.08), num(e.speed, 1));
      if(!set || !set.length) continue;
      var buf = set[(Math.random() * set.length) | 0];
      var vol = e.listener ? 0.9 : WaterLayer.splashLevel(kind, e.radius, e.speed);
      var entry = {
        id: 'water:splash:' + (this._splashN = (this._splashN || 0) + 1),
        kind: e.listener ? 'listener' : 'point',
        assetId: null, loop: false,
        volume: vol * this.splashGain,
        refDistance: 2, maxDistance: 120,
        position: { x: num(e.x, 0), y: num(e.y, 0), z: num(e.z, 0) },
        buffer: buf
      };
      //The waterline is made at the head: dry, like the wind on your ears, and already the
      //sound of the medium it crosses into (the underwater percept must not muffle it again).
      if(e.listener){ entry.dry = true; entry.inMedium = true; }
      this.adapter.extraEmitters.push(entry);
      this._live.push({ entry: entry, until: now + buf.duration + 0.1 });
    }
    //Anything that could not get a slot this frame is stale by the next one.
    this._pending.length = 0;
    return this;
  };

  //Everything off and handed back.
  WaterLayer.prototype.clear = function(){
    if(!this.adapter) return this;
    for(var k in this.entries) if(this.entries.hasOwnProperty(k)) this._drop(this.entries[k].entry);
    for(var i = 0; i < this._live.length; i++) this._drop(this._live[i].entry);
    if(this._bed) this._drop(this._bed.entry);
    this._dropSea();
    this.entries = {}; this._live = []; this._bed = null; this._pending.length = 0;
    this.submerged = 0;
    if(this.adapter.setMedium) this.adapter.setMedium(null, 0);
    return this;
  };

  //For a read-out: is water silently off, or on and quiet?
  WaterLayer.prototype.describe = function(){
    var out = [], k;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var s = this.entries[k].src, dv = this.entries[k].desc;
      out.push({ key: k, cls: s.cls, recipe: dv.recipe && dv.recipe.id, tier: s.tier,
                 Q: +(+s.Q || 0).toFixed(2), v: +(+s.v || 0).toFixed(2), e: +(+s.e || 0).toFixed(2),
                 d: +(+s.d || 0).toFixed(2),
                 H: +(+s.H || 0).toFixed(1), A: Math.round(+s.A || 0),
                 W: (s.cls === 'surf' || s.cls === 'lap') ? +(+dv.drivers.W || 0).toFixed(3) : undefined,
                 S: (s.cls === 'surf' || s.cls === 'lap') ? +(+dv.drivers.S || 0).toFixed(2) + (this.entries[k].surge && this.entries[k].surge.real ? ' (a-water)' : ' (clock)') : undefined,
                 dist: s.dist != null ? Math.round(s.dist) : null });
    }
    out.sort(function(a, b){ return (a.dist || 0) - (b.dist || 0); });
    //STARVED: entries the adapter never gave a voice id (its budget ran out, and it skips the
    //rest without a word — that is how the falls went silent in round 3).
    var starved = [], live = this.adapter && this.adapter.live;
    if(live) for(k in this.entries) if(this.entries.hasOwnProperty(k) && !live[this.entries[k].entry.id]) starved.push(k);
    return { voices: out.length, submerged: +this.submerged.toFixed(3), bed: !!this._bed,
             sea: { from: this.sea.valid ? 'a-water' : 'calm default', Hs: +this.sea.Hs.toFixed(2), Tp: +this.sea.Tp.toFixed(1) },
             openSea: this._sea ? { open: this._sea.map(function(v){ return +v.open.toFixed(2); }),
                                    whitecaps: +WaterLayer.whitecaps(this.sea.U).toFixed(3),
                                    gain: +(this._sea[0].desc.drivers.gain || 0).toFixed(3) } : null,
             starved: starved,
             splashesLive: this._live.length, sources: out };
  };

  Echo.runtime.WaterLayer = WaterLayer;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.runtime.WaterLayer; }
