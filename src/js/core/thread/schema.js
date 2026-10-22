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
if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.thread;
}
