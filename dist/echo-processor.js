//worklet/echo-processor — the AudioWorkletProcessor that reads the param snapshot on the
//audio render clock.
//
//This file is STANDALONE — loaded with `audioWorklet.addModule(url)`, never bundled. The
//AudioWorklet global scope is sandboxed: no module system, no importScripts, no fetch. So
//this cannot pull in thread/schema.js or SnapshotReader.js; instead the host passes every
//schema offset it needs through `processorOptions`, and the seqlock read loop below is a
//faithful inline copy of core/worklet/SnapshotReader.js (the tested source of truth). Keep
//the two in sync.
//
//Its job in the v0.1 (native-node) engine: each 128-sample quantum, read the latest stable
//snapshot from the shared param buffer with graceful-underflow last-known reuse, and post
//the freshest frame to the main thread (throttled to ~display cadence) where the host
//applies it to the native PannerNode/Biquad/Gain graph via Engine.update(). Because it
//runs locked to the audio clock, it keeps params flowing even when the main thread's rAF
//is throttled (e.g. a backgrounded tab), and it accounts for underflows synced to audio.
//It is also the reserved home for future in-worklet DSP (custom mix bus, ambisonics).
//It emits silence itself — the audible signal flows through the native graph.

if(typeof registerProcessor === 'function' && typeof AudioWorkletProcessor !== 'undefined'){

  class EchoProcessor extends AudioWorkletProcessor {
    constructor(options){
      super();
      var o = (options && options.processorOptions) || {};
      this.ctrl = new Int32Array(o.sab, 0, o.ctrlInts);            //seqlock header
      this.floats = new Float32Array(o.sab, o.ctrlInts * 4, o.maxSources * o.fps);
      this.seqIdx = o.seqIdx;        //CTRL.SEQ
      this.numIdx = o.numIdx;        //CTRL.NUM_SOURCES
      this.retries = o.retries || 4;

      this._scratch = new Float32Array(o.maxSources * o.fps);
      this._frame = new Float32Array(o.maxSources * o.fps);        //last-known
      this._num = 0;
      this._underflows = 0;

      //Post roughly every `postEveryQuanta` render quanta (host computes from sampleRate
      //for ~60 Hz). The main thread applies these to the native node graph.
      this._postEvery = o.postEveryQuanta || 8;
      this._sincePost = 0;
    }

    //Mirror of SnapshotReader.read(): copy into scratch, promote to _frame only on a clean
    //(even, unchanged) seqlock read; otherwise keep last-known and count an underflow.
    _read(){
      var tries = this.retries;
      while(tries-- > 0){
        var s1 = Atomics.load(this.ctrl, this.seqIdx);
        if(s1 & 1) continue;                         //writer mid-write
        this._scratch.set(this.floats);
        var n = Atomics.load(this.ctrl, this.numIdx);
        var s2 = Atomics.load(this.ctrl, this.seqIdx);
        if(s1 === s2){ this._frame.set(this._scratch); this._num = n; return; }
      }
      this._underflows++;                            //torn: keep last-known _frame/_num
    }

    process(){
      this._read();
      if(++this._sincePost >= this._postEvery){
        this._sincePost = 0;
        //Transfer a copy so the main thread owns it; never share our working buffer.
        var copy = this._frame.slice(0);
        this.port.postMessage({ floats: copy, num: this._num, underflows: this._underflows }, [copy.buffer]);
      }
      return true; //keep the processor alive; output stays silent (native graph carries audio)
    }
  }

  registerProcessor('echo-processor', EchoProcessor);
}
