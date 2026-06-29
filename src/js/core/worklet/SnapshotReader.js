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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.worklet;
}
