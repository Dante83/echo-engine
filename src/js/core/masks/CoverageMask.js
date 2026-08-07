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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.masks;
}
