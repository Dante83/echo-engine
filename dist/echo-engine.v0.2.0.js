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

  Echo.VERSION = '0.2.0';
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
  S.distanceGain = function(model, distance, ref, max, rolloff){
    ref = ref || 1; max = max || 10000; rolloff = (rolloff == null) ? 1 : rolloff;
    var d = S.clamp(distance, ref, max);
    switch(model){
      case 'linear':
        return 1 - rolloff * (d - ref) / (max - ref);
      case 'exponential':
        return Math.pow(d / ref, -rolloff);
      case 'inverse':
      default:
        return ref / (ref + rolloff * (d - ref));
    }
  };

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
    this.gain.connect(this.panner);
    this.panner.connect(buses.master);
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
    this._dry = false;                    //last seen FLAG_DRY — voice-stealing protects beds/music
  }

  //Start playback of `buffer`. Re-creates the one-shot BufferSource.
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
    this.active = true;
    this._spawnedAt = this.ctx.currentTime;
    this._confirmed = false;
    return this;
  };

  //Apply one source's parameter slot from a flat Float32Array (snapshot layout).
  SourceVoice.prototype.applySlot = function(floats, base){
    var f = fields(), t = this.ctx.currentTime, tau = this.smoothing;
    var g = floats[base + f.gain];
    this.gain.gain.setTargetAtTime(g, t, tau);
    this._lastGain = g;
    //Remembered for voice stealing: dry sources (beds, music) are the mix floor, so
    //"steal the quietest" must not pick them off — see VoicePool._steal.
    this._dry = !!((floats[base + f.flags] | 0) & Echo.core.thread.FLAG_DRY);
    //Unset (≤0) cutoffs fall to the NEUTRAL end of each filter: LPF fully open (hi),
    //HPF fully open (lo) — a zeroed hpfCutoff must never slam the highpass to 22 kHz.
    this.lpf.frequency.setTargetAtTime(clampHz(floats[base + f.lpfCutoff], 40, 22050, 22050), t, tau);
    this.hpf.frequency.setTargetAtTime(clampHz(floats[base + f.hpfCutoff], 10, 22050, 10), t, tau);
    this.send.gain.setTargetAtTime(floats[base + f.reverbSend], t, tau);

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
    //A stream has no BufferSource to stop — pause the element and let go of it, or the radio
    //keeps playing (and keeps downloading) after its voice was reclaimed.
    if(this.stream){
      try { this.stream.pause(); } catch(e){}
      try { if(this.stream._echoNode) this.stream._echoNode.disconnect(); } catch(e){}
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
    var t = this.ctx.currentTime, g = this.gain.gain;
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

    this.convolver = null;
    this.fallback = null;

    if(typeof ctx.createConvolver === 'function' && opts.parametric !== true){
      this.convolver = ctx.createConvolver();
      this.convolver.normalize = true;
      this.setImpulse(this.generateImpulse(
        { low: this.rt60Low, mid: this.rt60Mid, high: this.rt60High }, this.preDelay, this.echoDensity));
      this.input.connect(this.convolver);
      this.convolver.connect(this.wet);
    } else {
      this._buildParametricFallback();
    }
    this.wet.connect(this.output);
  }

  //Frozen contract: drop in any IR (e.g. a baked probe IR) at runtime.
  ReverbBus.prototype.setImpulse = function(buffer){
    if(this.convolver) this.convolver.buffer = buffer;
    return this;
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
      if(rel < 0.08 && dPre < 0.005 && dDen < 0.1) return this;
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
    for(var i = 0; i < this.capacity; i++){
      var v = new S.SourceVoice(ctx, buses, voiceOpts);
      v._allocStamp = -1;
      this.voices.push(v);
    }
  }

  //Bind a free/stolen voice to sourceId and return it. Returns null only if capacity 0.
  VoicePool.prototype.allocate = function(sourceId){
    if(this.byId[sourceId]) return this.byId[sourceId]; //already live → reuse

    //Two passes over the free voices: prefer one whose release fade has finished, so a
    //still-audible tail isn't cut short by being recycled. Only if every free voice is
    //mid-fade do we take one anyway (play() cancels its ramp — see SourceVoice.play).
    var free = null, fading = null, now = this.ctx.currentTime;
    for(var i = 0; i < this.voices.length; i++){
      var c = this.voices[i];
      if(c.active || c.sourceId !== -1) continue;
      if(c._releaseUntil <= now){ free = c; break; }
      if(!fading) fading = c;
    }
    var v = free || fading || this._steal();
    if(!v) return null;

    if(v.sourceId !== -1) delete this.byId[v.sourceId]; //unbind a stolen voice
    //Only fade what is actually sounding: a voice we stole mid-note earns the ramp, an
    //already-finished one just gets reset (and play() re-pins its gain either way).
    v.release(v.active ? this.releaseSec : 0);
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

  VoicePool.prototype.get = function(sourceId){ return this.byId[sourceId] || null; };

  //`fadeSec` overrides the pool's default release for this one voice. A music crossfade needs
  //seconds, not the 40 ms click-guard every other free wants, and without the override a
  //sequenced track would cut off instead of fading under the next one.
  VoicePool.prototype.free = function(sourceId, fadeSec){
    var v = this.byId[sourceId];
    if(!v) return;
    v.release(fadeSec != null ? fadeSec : this.releaseSec);
    v._allocStamp = -1;
    delete this.byId[sourceId];
  };

  VoicePool.prototype.activeCount = function(){
    var n = 0;
    for(var i = 0; i < this.voices.length; i++) if(this.voices[i].sourceId !== -1) n++;
    return n;
  };

  S.VoicePool = VoicePool;
})(Echo.core.spatializer);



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

  //Apply one frame of params. Each slot i in [0,numSources) is sourceId i (slot index
  //IS the id, per the schema contract). Slots flagged inactive are skipped; a live voice
  //whose slot went inactive is freed so its PannerNode is reclaimed.
  Engine.prototype.update = function(floats, numSources){
    var T = Echo.core.thread;
    var fps = T.FIELDS_PER_SOURCE, FLAG_ACTIVE = T.FLAG_ACTIVE, flagIdx = T.FIELD.flags;
    for(var i = 0; i < numSources; i++){
      var base = i * fps;
      var active = (floats[base + flagIdx] | 0) & FLAG_ACTIVE;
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

  Engine.prototype.free = function(sourceId, fadeSec){ this.pool.free(sourceId, fadeSec); return this; };
  Engine.prototype.freeAll = function(){
    for(var i = 0; i < this.pool.voices.length; i++){
      var v = this.pool.voices[i];
      if(v.sourceId !== -1) this.pool.free(v.sourceId);
    }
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
  var TABLE = {
    rock:    { low: 0.02, mid: 0.03, high: 0.04, scattering: 0.60, transmission: { low: 0.00, mid: 0.00, high: 0.00 } }, //rough outcrop: hard but diffusing
    stone:   { low: 0.02, mid: 0.03, high: 0.05, scattering: 0.15, transmission: { low: 0.00, mid: 0.00, high: 0.00 } }, //dressed/flat: the slapback surface
    sand:    { low: 0.15, mid: 0.40, high: 0.60, scattering: 0.35, transmission: { low: 0.00, mid: 0.00, high: 0.00 } },
    soil:    { low: 0.15, mid: 0.45, high: 0.65, scattering: 0.40, transmission: { low: 0.00, mid: 0.00, high: 0.00 } },
    grass:   { low: 0.20, mid: 0.55, high: 0.75, scattering: 0.08, transmission: { low: 0.00, mid: 0.00, high: 0.00 } }, //absorbs, does not diffuse — see note
    moss:    { low: 0.35, mid: 0.70, high: 0.90, scattering: 0.55, transmission: { low: 0.00, mid: 0.00, high: 0.00 } }, //soft, dark, dead
    snow:    { low: 0.45, mid: 0.75, high: 0.90, scattering: 0.45, transmission: { low: 0.05, mid: 0.02, high: 0.00 } },
    wood:    { low: 0.10, mid: 0.10, high: 0.12, scattering: 0.25, transmission: { low: 0.30, mid: 0.20, high: 0.10 } }, //the thin-wall bass leak
    foliage: { low: 0.10, mid: 0.40, high: 0.70, scattering: 0.80, transmission: { low: 0.85, mid: 0.60, high: 0.35 } }, //hedges barely block, bass least
    water:   { low: 0.01, mid: 0.02, high: 0.02, scattering: 0.10, transmission: { low: 0.02, mid: 0.01, high: 0.01 } }, //flat + huge impedance mismatch
    default: { low: 0.10, mid: 0.20, high: 0.30, scattering: 0.40, transmission: { low: 0.10, mid: 0.05, high: 0.02 } }
  };

  M.MATERIALS = TABLE;

  M.absorptionFor = function(material){
    return TABLE[material] || TABLE.default;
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
    TABLE[name] = {
      low: abs.low, mid: abs.mid, high: abs.high,
      scattering: coeffs.scattering != null ? coeffs.scattering : TABLE.default.scattering,
      transmission: coeffs.transmission || TABLE.default.transmission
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
    midScoopHz: 900,       //(future) parametric EQ dip centre
    midScoopGainDb: -6,    //(future)
    wobbleHz: 0.4,         //(future) slow detune LFO rate
    wobbleCents: 12,       //(future) detune depth
    bubbleBedAsset: 'amb_underwater_bubbles' //(future) ecotope ambient bed to spawn
  };

  M.AIR = { lpfCutoff: 22050, hpfCutoff: 20, reverbSend: 0, spatialCollapse: 0 };

  //Mutate one source's param slot in place toward the underwater target. `amount` in
  //[0,1] lets a caller crossfade (e.g. the listener's head crossing the surface).
  M.applySlot = function(floats, base, preset, amount){
    var F = Echo.core.thread.FIELD;
    preset = preset || M.UNDERWATER;
    amount = amount == null ? 1 : amount;
    var lerp = function(a, b){ return a + (b - a) * amount; };

    //Pull LPF down toward the muffled target (take the lower of the two so an already
    //occluded source doesn't get BRIGHTER underwater).
    var curLpf = floats[base + F.lpfCutoff] || 22050;
    floats[base + F.lpfCutoff] = Math.min(curLpf, lerp(curLpf, preset.lpfCutoff));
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

    //Find the CREST: the sample that rises furthest above the straight line. That single
    //point is the diffracting edge Maekawa's model is written for.
    var worst = 0, cx = 0, cy = 0, cz = 0;
    for(var i = 1; i < n; i++){
      var t = i / n;
      var px = a.x + dx * t, pz = a.z + dz * t;
      var h = heightAt(px, pz);
      if(h == null || h !== h) continue;          //unknown ground doesn't block
      var depth = h - (a.y + dy * t);
      if(depth > worst){ worst = depth; cx = px; cy = h; cz = pz; }
    }
    if(worst <= 0) return out;                    //clear line of sight

    //δ = (over the crest) − (straight through). Zero at the shadow boundary, growing as you
    //move deeper behind the hill — which is the gradual ramp the depth model never had.
    var d1 = Math.sqrt((cx - a.x) * (cx - a.x) + (cy - a.y) * (cy - a.y) + (cz - a.z) * (cz - a.z));
    var d2 = Math.sqrt((b.x - cx) * (b.x - cx) + (b.y - cy) * (b.y - cy) + (b.z - cz) * (b.z - cz));
    var direct = Math.sqrt(dx * dx + dy * dy + dz * dz);
    var delta = (d1 + d2) - direct;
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
  //box = { x, y, z, sx, sy, sz, yaw } with (x,y,z) the box's MINIMUM-Y centre (it rests on
  //the ground, matching _gatherAcousticBoxes).
  L.segmentBoxDepth = function(a, b, box){
    var cy = box.y + box.sy * 0.5;                //centre height (boxes rest on the surface)
    var c = Math.cos(-box.yaw || 0), s = Math.sin(-box.yaw || 0);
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

    this.distanceModel = opts.distanceModel || 'inverse';
    this.refDistance = opts.refDistance == null ? 1 : opts.refDistance;
    this.maxDistance = opts.maxDistance == null ? 10000 : opts.maxDistance;
    this.rolloff = opts.rolloff == null ? 1 : opts.rolloff;
    this.playbackRate = opts.playbackRate == null ? 1 : opts.playbackRate;
  }

  Emitter.prototype.flags = function(){
    var T = Echo.core.thread;
    var f = T.FLAG_ACTIVE;
    if(this.loop) f |= T.FLAG_LOOPING;
    if(this.muted) f |= T.FLAG_MUTED;
    if(this.dry) f |= T.FLAG_DRY;
    return f;
  };

  //Shared helper: write the omni/common fields for a source at listener-local `local`
  //(already translated) and `dist` metres away. Subclasses add cone/orientation on top.
  //env: { air, material } — optional medium hints (see medium/*).
  Emitter.prototype._writeCommon = function(out, base, local, dist, env){
    var T = Echo.core.thread, F = T.FIELD, S = Echo.core.spatializer, MED = Echo.core.medium;
    var distGain = S.distanceGain(this.distanceModel, dist, this.refDistance, this.maxDistance, this.rolloff);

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
      dry: entry.dry,
      refDistance: entry.refDistance, maxDistance: entry.maxDistance,
      rolloff: entry.rolloff, distanceModel: entry.distanceModel, playbackRate: entry.playbackRate,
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
    //Small offset from the head, listener-local (e.g. slightly in front). Default: dead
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
    var local = { x: this.offset.x, y: this.offset.y, z: this.offset.z };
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
    pool._cond = { biome: pool.biome, timeOfDay: pool.timeOfDay, weather: pool.weather };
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
    var cond = p._cond || { biome: p.biome, timeOfDay: p.timeOfDay, weather: p.weather };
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
    return {
      poolId: p.id,
      assetId: entry.assetId,
      volume: this._range(entry.volume, 1),
      playbackRate: this._range(entry.pitch, 1),
      position: pos
    };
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
    return (d > 0) ? d : null;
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
      this._playing = true;
      out.push(this._playDesc(nxt, this._slot, this.crossfadeSec));
      this._pushPrefetch(out);
      return out;
    }

    this._elapsed += dt;
    var len = this._trackLength(this._cursor);
    if(len == null) return out;              //unknown length ⇒ hold (see the stream trap)

    var gap = this._gap();
    //With no gap the next track starts crossfadeSec BEFORE this one ends, so the two overlap
    //and the transition is seamless. With a gap we let this track finish first — overlapping
    //into silence would just clip its tail.
    var trigger = (gap > 0) ? len : Math.max(0, len - this.crossfadeSec);
    if(this._elapsed < trigger) return out;

    out.push({ op: 'release', slot: this._slot, fadeSec: this.crossfadeSec });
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
    out.push(this._playDesc(n2, this._slot, this.crossfadeSec));
    this._pushPrefetch(out);
    return out;
  };

  Playlist.prototype._playDesc = function(i, slot, fadeInSec){
    var t = this.tracks[i] || {};
    var d = {
      op: 'play', slot: slot, assetId: t.assetId,
      fadeInSec: fadeInSec,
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
    if(oGain > 0) floats[base + F.gain] *= (1 - OCC_GAIN_CUT * oGain);
    if(oHigh > 0){
      var lpf = floats[base + F.lpfCutoff];
      if(lpf > OCC_LPF_FLOOR) floats[base + F.lpfCutoff] = lpf + (OCC_LPF_FLOOR - lpf) * oHigh;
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
//in world axes. So the resolver only needs the listener's POSITION — orientation is the
//main-thread AudioListener's job. That keeps the Worker free of any rotation math.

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
          LOS.applyBands(occ, LOS.bandsFor(lp, src,
            { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples },
            this._losScratch || (this._losScratch = {})));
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
    this.engine.setListener({ x: 0, y: 0, z: 0 },
      { fx: fwd.x, fy: fwd.y, fz: fwd.z, ux: up.x, uy: up.y, uz: up.z });
  };

  //--- spawn/free diff against the active set --------------------------------
  SceneAdapter.prototype.sync = function(activeEntries){
    var nowSet = Object.create(null), i;
    for(i = 0; i < activeEntries.length; i++){
      var entry = activeEntries[i], key = entry.id;
      nowSet[key] = true;
      if(this.live[key]) continue;             //already live
      var id = this.freeIds.pop();
      if(id == null) continue;                 //voice budget exhausted
      var em = this.buildEmitter(entry); em.id = id;
      var buf = entry.assetId != null && this.streamer ? this.streamer.cache.get(entry.assetId) : null;
      if(entry.assetId != null && !buf){ this.freeIds.push(id); continue; } //asset still loading
      if(buf) this.engine.spawn(id, buf, { loop: !!entry.loop, playbackRate: entry.playbackRate || 1 });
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
          //oneShots stays the adapter's own list (update() resolves each into a slot), so
          //the emitter objects are rebuilt here from the host's live records.
          publish:   function(liveList){
            var out = [];
            for(var i = 0; i < liveList.length; i++){
              var o = liveList[i];
              if(!o.emitter){
                o.emitter = new EM.PointEmitter({ id: o.id, position: o.position,
                  volume: o.volume, playbackRate: o.playbackRate, refDistance: 1 });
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
    var self = this, MK = Echo.core.masks;
    if(!this._playlistHost){
      var entries = this.streamer ? this.streamer.playlists() : [];
      if(!entries.length) return;
      this._playlistHost = new Echo.runtime.PlaylistHost({
        ports: {
          allocId:   function(){ var id = self.freeIds.pop(); return id == null ? null : id; },
          releaseId: function(id){ self.freeIds.push(id); },
          play:      function(id, buf, o){ self.engine.spawn(id, buf, { playbackRate: o.playbackRate, loop: false }); },
          release:   function(id, fade){ self.engine.free(id, fade); },
          resolve:   function(assetId){ return self.streamer ? self.streamer.cache.get(assetId) : null; },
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

  //--- the frame -------------------------------------------------------------
  SceneAdapter.prototype.update = function(dt, listenerObj, opts){
    opts = opts || {};
    if(listenerObj) this.setListenerFromObject(listenerObj);
    var env = this.envProvider ? this.envProvider(this.listenerPos) : { air: Echo.core.medium.DEFAULTS };

    //env doubles as the condition context: emitters whose authored condition doesn't match
    //the current time/weather/biome never enter the active set (and so fade out, not click).
    var active = this.streamer ? this.streamer.update(this.listenerPos, env) : [];
    if(opts.emitters) active = active.concat(opts.emitters);
    if(this.extraEmitters.length) active = active.concat(this.extraEmitters);
    this.sync(active);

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
    var num = 0, T = Echo.core.thread, fps = T.FIELDS_PER_SOURCE, listener = { position: this.listenerPos };
    for(var k in this.live){
      var L = this.live[k];
      //Refresh position from the (possibly moving) entry each frame — static manifest
      //emitters are unchanged; hand-placed/attached entries track their entity.
      if(L.entry && L.entry.position && L.emitter.position){
        L.emitter.position.x = L.entry.position[0];
        L.emitter.position.y = L.entry.position[1];
        L.emitter.position.z = L.entry.position[2];
      }
      L.emitter.toSlot(this.floats, L.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(L.id * fps, probe);
      if(L.id + 1 > num) num = L.id + 1;
    }
    //Ageing/freeing belongs to EcotopeHost (tickEcotope above already ran it this frame);
    //here we only resolve whatever is still live into its slot.
    for(var i = 0; i < this.oneShots.length; i++){
      var o = this.oneShots[i];
      if(!o.emitter) continue;
      o.emitter.toSlot(this.floats, o.id * fps, listener, env);
      if(probe || this._losActive()) this._applyProbe(o.id * fps, probe);
      if(o.id + 1 > num) num = o.id + 1;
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
    if(LOS && (this.heightAt || this.losBoxes)){
      LOS.applyBands(occ, LOS.bandsFor(this.listenerPos, s,
        { heightAt: this.heightAt, boxes: this.losBoxes, samples: this.losSamples },
        this._losScratch || (this._losScratch = {})));
    }
    PF.applySlot(this.floats, base, occ, probe);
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
//a-faraway-land coupling is DUCK-TYPED and null-safe (the engine works standalone): if a
//`[land-terrain]` sibling exposes getMaterialMaskAt (its Phase D hook — currently a stub
//returning null), we read the splat material at the listener to drive material absorption
//and derive the ecotope biome. Until that hook lands we fall back to a configured default
//biome, so this file is ready to wire in with zero changes on our side.
//
//Guarded by `if(AFRAME)`, so the file is inert (registers nothing) under Node/headless.

Echo.runtime = Echo.runtime || {};
Echo.runtime.adapters = Echo.runtime.adapters || {};

(function(){
  if(typeof AFRAME === 'undefined') return; //headless / non-A-Frame: no-op

  var S = Echo.core.spatializer, MED = Echo.core.medium, ECO = Echo.core.ecotope,
      RS = Echo.runtime.streaming, RA = Echo.runtime.adapters;

  AFRAME.registerComponent('echo-soundscape', {
    schema: {
      src: { type: 'string', default: '' },           //soundscape.json manifest URL
      streamRadius: { type: 'number', default: 64 },
      maxVoices: { type: 'number', default: 24 },
      ecotope: { type: 'boolean', default: true },
      defaultBiome: { type: 'string', default: '' },
      terrainSelector: { type: 'string', default: '[land-terrain]' },
      masterGain: { type: 'number', default: 1 }
    },

    init: function(){
      var self = this, sceneEl = this.el.sceneEl;
      this.ready = false;

      var Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.engine = S.Engine.create(this.ctx, { maxVoices: this.data.maxVoices, masterGain: this.data.masterGain });
      this.ecotope = this.data.ecotope ? new ECO.EcotopeEngine() : null;
      this.streamer = new RS.SoundscapeStreamer({ audioContext: this.ctx, streamRadius: this.data.streamRadius });
      this.adapter = new RA.SceneAdapter({
        engine: this.engine, streamer: this.streamer, ecotope: this.ecotope,
        maxSources: this.data.maxVoices, envProvider: this._envProvider.bind(this)
      });
      Echo.runtime.adapters._active = this; //let echo-emitter find us

      //AudioContext needs a user gesture; resume on first interaction (and on enter-vr).
      var resume = function(){ if(self.ctx.state === 'suspended') self.ctx.resume(); };
      ['click', 'touchstart', 'keydown'].forEach(function(ev){
        window.addEventListener(ev, resume, { once: true, passive: true });
      });
      sceneEl.addEventListener('enter-vr', resume);

      if(this.data.src){
        this.streamer.load(this.data.src).then(function(m){
          self._applyManifest(m);
          self.ready = true;
          console.info('[echo] soundscape ready: ' + m.assets.length + ' assets, ' + m.emitters.length + ' emitters');
        })['catch'](function(err){ console.error('[echo] soundscape load failed:', err); });
      } else {
        this.ready = true; //manifest-less: echo-emitter / ecotope only
      }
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
      this._biomeMap = m.biomeMap || RS.biomeFromMaterial && Echo.runtime.streaming.DEFAULT_BIOME_MAP;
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
          env.biome = RS.biomeFromMaterial(weights, this._biomeMap) || env.biome;
        }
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
      return this._api;
    },

    //Asset resolver for ecotope one-shots (cached buffer, kick a fetch if missing).
    _ecotopeAsset: function(assetId){
      var buf = this.streamer.cache.get(assetId);
      if(!buf) this.streamer.ensureAsset(assetId);
      return buf;
    },

    tick: function(time, dtMs){
      if(!this.ready) return;
      //Pass the THREE camera itself: its matrixWorld composes the entity AND camera
      //transforms, and the adapter's matrix pose reader handles the −Z-forward convention.
      //(The entity's object3D would also work, but misses any camera-local offset.)
      var cam = this.el.sceneEl.camera;
      this.adapter.update((dtMs || 16) / 1000, cam || null, { ecotopeAsset: this._ecotopeAsset.bind(this) });
    },

    remove: function(){
      if(this.engine) this.engine.freeAll();
      if(Echo.runtime.adapters._active === this) Echo.runtime.adapters._active = null;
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

    init: function(){
      this._scene = Echo.runtime.adapters._active || null;
      if(!this._scene){ console.warn('[echo] echo-emitter needs an echo-soundscape on the scene'); return; }
      this._entry = {
        id: 'emitter-' + this.el.id + '-' + Math.random().toString(36).slice(2),
        kind: this.data.kind, assetId: this.data.assetId || null,
        volume: this.data.volume, loop: this.data.loop,
        refDistance: this.data.refDistance, maxDistance: this.data.maxDistance,
        position: [0, 0, 0]
      };
      this._scene.adapter.extraEmitters.push(this._entry);
      //Ensure the asset is fetched so sync() can spawn it once decoded.
      if(this._entry.assetId != null && this._scene.streamer) this._scene.streamer.ensureAsset(this._entry.assetId);
    },

    tick: function(){
      if(!this._entry) return;
      var p = this.el.object3D.position; //(local; world-tracking refinement is a forward note)
      this._entry.position[0] = p.x; this._entry.position[1] = p.y; this._entry.position[2] = p.z;
    },

    remove: function(){
      if(!this._scene || !this._entry) return;
      var arr = this._scene.adapter.extraEmitters, i = arr.indexOf(this._entry);
      if(i >= 0) arr.splice(i, 1);
    }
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
  }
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
  AssetCache.prototype._evict = function(){
    if(this.map.size <= this.maxEntries) return;
    var oldestKey = null, oldest = Infinity;
    this.map.forEach(function(e, k){ if(e.lastUsed < oldest){ oldest = e.lastUsed; oldestKey = k; } });
    if(oldestKey != null) this.map['delete'](oldestKey);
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
  R.selectActive = function(emitters, listenerPos, radius, ctx){
    var r2 = radius * radius, out = [], C = Echo.core && Echo.core.conditions;
    for(var i = 0; i < emitters.length; i++){
      var e = emitters[i];
      if(ctx && e.condition && C && !C.matches(e.condition, ctx)) continue;
      if(!e.position){ out.push(e); continue; } //line/area: always candidate
      var dx = e.position[0] - listenerPos.x, dy = e.position[1] - listenerPos.y, dz = e.position[2] - listenerPos.z;
      if(dx * dx + dy * dy + dz * dz <= r2) out.push(e);
    }
    return out;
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
    this.failed = new Set();

    var self = this;
    this.fetcher = opts.fetcher || ((typeof fetch !== 'undefined') ? fetch.bind(globalThis) : null);
    this.decode = opts.decode || function(arrayBuffer){
      //Default: Web Audio decodeAudioData (promise form).
      return self.ctx.decodeAudioData(arrayBuffer);
    };
  }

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
    if(this._maskInFlight == null){ this._maskInFlight = 0; this._maskFailed = {}; }
    for(var maskId in set.index){
      if(!set.index.hasOwnProperty(maskId)) continue;
      var need = MK.tilesNeeded(set, maskId, listenerPos.x, listenerPos.z, this.maskRing || 1);
      for(var i = 0; i < need.length; i++){
        if(this._maskInFlight >= MASK_CONCURRENCY) return;
        var key = maskId + ':' + need[i];
        if(this._maskFailed[key]) continue;                  //negative cache: no re-hammering
        this._fetchMaskTile(set, maskId, need[i], key);
      }
    }
  };

  SoundscapeStreamer.prototype._fetchMaskTile = function(set, maskId, tileIdx, key){
    var MK = Echo.core.masks, self = this;
    var rel = MK.tileUrl(set, maskId, tileIdx);
    var url = /^https?:|^\//.test(rel) ? rel : this.baseUrl + rel;
    this._maskInFlight++;
    //`priority` is a hint modern browsers honour and older ones ignore — harmless either way.
    this.fetcher(url, { priority: 'low' })
      .then(function(r){ if(!r.ok) throw new Error('mask tile HTTP ' + r.status); return r.blob(); })
      .then(function(blob){ return MK.decodePNG(blob, set.n); })
      .then(function(px){
        self._maskInFlight--;
        if(!px){ self._maskFailed[key] = 1; return; }
        MK.putTile(set, maskId, tileIdx, px);
        //The threaded path holds its OWN copy of the set behind a postMessage, so a tile that
        //only lands here would leave the worker sampling an empty region forever. Hosts wire
        //this to ThreadedEngine.setMaskTile.
        if(self.onMaskTile) self.onMaskTile(+maskId, tileIdx, px);
      })['catch'](function(){ self._maskInFlight--; self._maskFailed[key] = 1; });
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
  //Returns Promise<AudioBuffer|null>. Negative-cached on failure (no re-hammering).
  SoundscapeStreamer.prototype.ensureAsset = function(assetId){
    var cached = this.cache.get(assetId);
    if(cached) return Promise.resolve(cached);
    if(this.failed.has(assetId)) return Promise.resolve(null);
    if(this.inFlight.has(assetId)) return Promise.resolve(null); //already loading this tick
    var url = this.assetUrl(assetId);
    if(!url || !this.fetcher) return Promise.resolve(null);
    var self = this;
    this.inFlight.add(assetId);
    return this.fetcher(url)
      .then(function(r){ if(!r.ok) throw new Error('asset HTTP ' + r.status); return r.arrayBuffer(); })
      .then(function(ab){ return self.decode(ab); })
      .then(function(buf){ self.cache.set(assetId, buf); self.inFlight['delete'](assetId); return buf; })
      ['catch'](function(){ self.failed.add(assetId); self.inFlight['delete'](assetId); return null; });
  };

  //Per-frame: compute the in-range emitter set and kick off any missing asset loads.
  //Returns the active emitter manifest entries (the adapter spawns/frees against this).
  //`ctx` (optional) is the world situation authored conditions are tested against — pass the
  //adapter's env straight through; it already carries biome and whatever the host set.
  SoundscapeStreamer.prototype.update = function(listenerPos, ctx){
    if(!this.manifest) return [];
    var active = R.selectActive(this.manifest.emitters, listenerPos, this.streamRadius, ctx);
    for(var i = 0; i < active.length; i++){
      if(active[i].assetId != null) this.ensureAsset(active[i].assetId);
    }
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
                 volume: o.volume, playbackRate: o.playbackRate, refDistance: 1, loop: false });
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
    if(!entries || !entries.length){ this._playlistHost = null; return this; }
    this._playlistHost = new Echo.runtime.PlaylistHost({ ports: ports || {} });
    this._playlistHost.setPlaylists(entries, rng);
    return this;
  };

  ThreadedEngine.prototype.tickPlaylists = function(dt, ctx){
    if(this._playlistHost) this._playlistHost.tick(dt, ctx);
    return this;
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
      if(P.spawn) P.spawn(id, buf, { playbackRate: sp.playbackRate, volume: sp.volume });
      this.live.push({
        id: id, assetId: sp.assetId, poolId: sp.poolId,
        age: 0, ttl: (buf && buf.duration) ? buf.duration + 0.05 : this.defaultTtl,
        position: sp.position, volume: sp.volume, playbackRate: sp.playbackRate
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
//  }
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
        voices: {}, pending: {}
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
    L.voices = {}; L.pending = {};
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
    return this;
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
      return;
    }

    if(op.op !== 'play') return;
    //A track whose buffer hasn't decoded yet is DEFERRED, not dropped. Dropping it would
    //skip a track silently and — worse — leave the playlist's cursor past it, so a slow
    //fetch would permanently remove a song from the rotation. Retried each tick until the
    //scheduler moves on of its own accord.
    var buf = p.resolve ? p.resolve(op.assetId) : null;
    if(!buf){ L.pending[op.slot] = op; return; }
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
    if(p.play) p.play(id, buf, {
      volume: op.volume, playbackRate: op.playbackRate, fadeInSec: op.fadeInSec,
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
      if(!buf) continue;
      delete L.pending[slot];
      this._start(L, op, buf);
    }
  };

  R.PlaylistHost = PlaylistHost;

})(Echo.runtime);


