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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.playlist;
}
