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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.texture;
}
