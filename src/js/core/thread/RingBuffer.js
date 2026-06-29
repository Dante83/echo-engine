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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.thread;
}
