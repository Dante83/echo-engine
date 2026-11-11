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

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.los;
}
