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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.thread;
}
