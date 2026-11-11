//los.test — pairwise line-of-sight, the case the baked enclosure field structurally misses.
//
//The motivating bug, in one line: stand behind a hill from a source and the baked field
//reports NOTHING, because both of you are in open air and |occ(src) − occ(listener)| = 0.
//These tests pin the behaviour that fixes it, and pin the composition rule (max, per band)
//so a later change can't quietly let one signal overwrite the other.

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const LOS = Echo.core.los;
const T = Echo.core.thread;
const BK = Echo.core.bake;

console.log('los / pairwise line of sight');

//A world that is flat at y=0 except for a ridge running along x = 50 (±10 m), 30 m tall.
function ridgeHeightAt(x){
  return Math.abs(x - 50) < 10 ? 30 : 0;
}
const flat = () => 0;

//--- terrain ----------------------------------------------------------------
test('terrain: a ridge between two open-air points occludes', () => {
  const listener = { x: 0, y: 2, z: 0 };
  const source   = { x: 100, y: 2, z: 0 };
  const o = LOS.terrainOcclusion(listener, source, (x) => ridgeHeightAt(x));
  ok(o > 0.9, 'a 30 m ridge across the sightline reads as near-total occlusion');
});

test('terrain: flat ground between the same two points does NOT occlude', () => {
  const o = LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 }, flat);
  eq(o, 0, 'open ground is not a wall');
});

test('terrain: standing ON the ground does not self-occlude', () => {
  //Both endpoints sit exactly on a flat surface — the graze epsilon must absorb this, or
  //every emitter in the world would occlude itself against the dirt under its own feet.
  const o = LOS.terrainOcclusion({ x: 0, y: 0, z: 0 }, { x: 40, y: 0, z: 0 }, flat);
  eq(o, 0, 'ground level is not an obstruction');
});

test('terrain: occlusion is graded, not binary', () => {
  //A low mound partially clips the sightline; a tall one buries it. A binary test would
  //make walking over a rise snap the sound on and off.
  const low  = LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 },
    (x) => (Math.abs(x - 50) < 10 ? 4 : 0));
  const high = LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 },
    (x) => (Math.abs(x - 50) < 10 ? 30 : 0));
  ok(low > 0 && low < 1, 'a low mound partially occludes (got ' + low.toFixed(3) + ')');
  ok(high > low, 'a taller hill occludes more');
});

test('terrain: flying over the ridge restores line of sight', () => {
  const overIt = LOS.terrainOcclusion({ x: 0, y: 60, z: 0 }, { x: 100, y: 60, z: 0 },
    (x) => (Math.abs(x - 50) < 10 ? 30 : 0));
  eq(overIt, 0, 'above the ridge there is nothing in the way');
});

test('terrain: unloaded ground never invents an obstruction', () => {
  //A streaming world returns null for tiles that haven't landed. Treating that as solid
  //would make distant sources muffle themselves while the terrain loads in.
  const o = LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 }, () => null);
  eq(o, 0, 'unknown height is transparent, not opaque');
  const nan = LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 }, () => NaN);
  eq(nan, 0, 'NaN too');
});

test('terrain: no sampler, no terrain occlusion', () => {
  eq(LOS.terrainOcclusion({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 }, null), 0, 'degrades silently');
});

//--- objects ----------------------------------------------------------------
//A 4 m thick, 6 m tall wall centred at the origin, running along Z.
const wall = { x: 0, y: 0, z: 0, sx: 4, sy: 6, sz: 40, yaw: 0 };

test('objects: a wall between listener and source occludes', () => {
  const d = LOS.segmentBoxDepth({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 }, wall);
  approx(d, 4, 1e-6, 'crossing a 4 m wall measures 4 m of blocker');
  ok(LOS.objectOcclusion({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 }, [wall]) > 0,
     'and that reads as occlusion');
});

test('objects: walking around the wall clears it', () => {
  //Both points on the same side — the segment never enters the box.
  const d = LOS.segmentBoxDepth({ x: -20, y: 2, z: 0 }, { x: -5, y: 2, z: 0 }, wall);
  eq(d, 0, 'no crossing, no occlusion');
  //Past the end of the wall in Z.
  const round = LOS.segmentBoxDepth({ x: -20, y: 2, z: 100 }, { x: 20, y: 2, z: 100 }, wall);
  eq(round, 0, 'going around the end is clear');
});

test('objects: over the top of a low wall is clear', () => {
  const over = LOS.segmentBoxDepth({ x: -20, y: 20, z: 0 }, { x: 20, y: 20, z: 0 }, wall);
  eq(over, 0, 'a 6 m wall does not block a sightline 20 m up');
});

test('objects: yaw is respected', () => {
  //Rotate the wall 90° so it now runs along X. A sightline along X is then LENGTHWISE
  //through it (deep), and one along Z crosses the thin dimension.
  const turned = { x: 0, y: 0, z: 0, sx: 4, sy: 6, sz: 40, yaw: Math.PI / 2 };
  const alongX = LOS.segmentBoxDepth({ x: -30, y: 2, z: 0 }, { x: 30, y: 2, z: 0 }, turned);
  const alongZ = LOS.segmentBoxDepth({ x: 0, y: 2, z: -30 }, { x: 0, y: 2, z: 30 }, turned);
  approx(alongX, 40, 1e-4, 'lengthwise through the turned wall');
  approx(alongZ, 4, 1e-4, 'across its thickness');
});

test('objects: yaw turns the SAME way as a-faraway-land\'s bake (non-90° yaw)', () => {
  //SoundProbeBake._fillObject's world→local map, verbatim: inside iff |rx| ≤ sx/2, |rz| ≤ sz/2.
  const box = { x: 0, y: 0, z: 0, sx: 2, sy: 6, sz: 30, yaw: Math.PI / 6 };
  const bakeInside = (x, z) => {
    const c = Math.cos(box.yaw), s = Math.sin(box.yaw);
    const rx = x * c - z * s, rz = x * s + z * c;
    return Math.abs(rx) <= box.sx / 2 && Math.abs(rz) <= box.sz / 2;
  };
  //A point 10 m along the wall's long axis as the bake sees it: local (0, 10) → world.
  const wx = 10 * Math.sin(box.yaw), wz = 10 * Math.cos(box.yaw);
  ok(bakeInside(wx, wz), 'the bake has the wall there');
  //A short vertical-ish segment through that point must be inside LOS's box too.
  const d = LOS.segmentBoxDepth({ x: wx, y: 0.5, z: wz }, { x: wx, y: 5, z: wz }, box);
  approx(d, 4.5, 1e-6, 'and so does line of sight');
  //And the mirrored spot (where the old −yaw rotation put the wall) is empty.
  const m = LOS.segmentBoxDepth({ x: -wx, y: 0.5, z: wz }, { x: -wx, y: 5, z: wz }, box);
  eq(m, 0, 'not its mirror image');
});

test('terrain: the crest is the edge with the greatest path difference, not the tallest', () => {
  //A 2 m bank 5 m from the ear and a 4 m ridge at mid-sightline over 400 m of flat ground.
  //δ ≈ ½h²(1/d1 + 1/d2): the bank bends 0.40 m, the ridge 0.08 m — the bank is the edge.
  const a = { x: 0, y: 0, z: 0 }, b = { x: 400, y: 0, z: 0 };
  const both = (x) => (Math.abs(x - 5) < 1 ? 2 : (Math.abs(x - 200) < 3 ? 4 : -5));
  const bankOnly = (x) => (Math.abs(x - 5) < 1 ? 2 : -5);
  const o = LOS.terrainBands(a, b, (x) => both(x), 400, {});
  const ob = LOS.terrainBands(a, b, (x) => bankOnly(x), 400, {});
  approx(o.high, ob.high, 1e-9, 'the ridge does not displace the bank as the diffracting edge');
});

test('objects: two thin walls are not one thick one', () => {
  //MAX not SUM — summing makes a dense prop field read as a bunker.
  const a = { x: -5, y: 0, z: 0, sx: 2, sy: 6, sz: 40, yaw: 0 };
  const b = { x: 5, y: 0, z: 0, sx: 2, sy: 6, sz: 40, yaw: 0 };
  const two = LOS.objectOcclusion({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 }, [a, b]);
  const one = LOS.objectOcclusion({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 }, [a]);
  eq(two, one, 'the deepest single blocker wins');
});

//--- terrain diffraction: the "it snaps off" defect --------------------------
//Reported symptom: crickets cut out the instant a hill came between, instead of losing their
//highs first. Cause: occlusion was scaled by metres-of-ground-above-the-sightline / 8, and a
//crest crosses that line almost instantly as you walk — so a 12 m hill sat pinned at fully
//occluded across its whole shadow. Replaced with Maekawa barrier diffraction (path-length
//difference vs wavelength), which ramps AND separates the bands from real physics.

//A smooth cosine hill — sculpted terrain, not a cliff.
function smoothHill(x, peak, halfWidth){
  const d = Math.abs(x - 50);
  return d < halfWidth ? peak * 0.5 * (1 + Math.cos(Math.PI * d / halfWidth)) : 0;
}

test('terrain: highs are lost BEFORE lows — the muffle, not the switch', () => {
  const h = (x) => smoothHill(x, 5, 15);
  const o = LOS.terrainBands({ x: 42, y: 1.7 + h(42), z: 0 }, { x: 100, y: 0.3, z: 0 }, h, 32, {});
  ok(o.high > o.mid && o.mid > o.low, 'strictly ordered: hiss shadowed, rumble diffracts around');
  ok(o.low < 0.6, 'bass still clearly gets through');
  ok(o.high > 0.6, 'while the highs are largely gone');
});

test('terrain: occlusion RAMPS across the shadow edge instead of snapping', () => {
  //The regression guard. The old depth model produced 0.00 then 1.00 with nothing between.
  const h = (x) => smoothHill(x, 5, 15);
  const at = (cx) => LOS.terrainBands({ x: cx, y: 1.7 + h(cx), z: 0 },
                                      { x: 100, y: 0.3, z: 0 }, h, 32, {}).high;
  const samples = [50, 46, 42, 38, 34].map(at);
  ok(samples[0] < 0.05, 'on the crest: clear');
  ok(samples[samples.length - 1] > 0.9, 'well behind it: shadowed');
  //At least one intermediate value strictly between — i.e. it is not a step function.
  const mid = samples.filter(v => v > 0.05 && v < 0.95);
  ok(mid.length >= 1, 'there is a partially-occluded band in between (got ' +
     samples.map(v => v.toFixed(2)).join(', ') + ')');
  //Monotone: walking further into shadow never gets BRIGHTER.
  let mono = true;
  for(let i = 1; i < samples.length; i++) if(samples[i] < samples[i - 1] - 0.02) mono = false;
  ok(mono, 'and it never brightens as you go deeper in');
});

test('terrain: a taller hill shadows more than a low one', () => {
  const lowH  = (x) => smoothHill(x, 3, 15);
  const tallH = (x) => smoothHill(x, 20, 15);
  const a = { x: 30, y: 1.7, z: 0 }, b = { x: 100, y: 0.3, z: 0 };
  const lo = LOS.terrainBands(a, b, lowH, 32, {});
  const hi = LOS.terrainBands(a, b, tallH, 32, {});
  ok(hi.low > lo.low, 'a 20m hill blocks more bass than a 3m one');
});

//--- material matters: what a wall is made of decides what gets through ------
//These pin the correction to the first cut, which reused ONE saturation constant for two
//unrelated quantities — metres of ground above the sightline (8 m is sensible) and metres of
//material crossed (which made a 0.4 m stone wall 5% occluding: you'd have needed an
//eight-metre-thick wall to be muffled).
const STONE   = { transmission: { low: 0.00, mid: 0.00, high: 0.00 } };
const WOOD    = { transmission: { low: 0.30, mid: 0.20, high: 0.10 } };
const FOLIAGE = { transmission: { low: 0.85, mid: 0.60, high: 0.35 } };
const across = (ac, thick) => LOS.objectBands(
  { x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 },
  [{ x: 0, y: 0, z: 0, sx: thick == null ? 0.4 : thick, sy: 6, sz: 40, yaw: 0, acoustics: ac }], {});

test('objects: an ORDINARY stone wall fully occludes — not an 8m-thick one', () => {
  const o = across(STONE);
  ok(o.low > 0.99 && o.mid > 0.99 && o.high > 0.99,
     'a 0.4m masonry wall blocks every band (got ' + o.low.toFixed(2) + '/' +
     o.mid.toFixed(2) + '/' + o.high.toFixed(2) + ')');
});

test('objects: a wooden wall leaks bass — occLow < occHigh', () => {
  const o = across(WOOD);
  ok(o.low < o.mid && o.mid < o.high, 'lows get through a plank wall more than highs do');
  ok(o.high > 0.5, 'but the highs are properly stopped');
  ok(o.low > 0.2, 'and it is still clearly a wall');
});

test('objects: a hedge is not a wall', () => {
  const o = across(FOLIAGE);
  ok(o.low < 0.25, 'rumble passes through foliage almost untouched');
  ok(o.high > o.low * 2, 'while the hiss is noticeably filtered');
  const stone = across(STONE);
  ok(o.mid < stone.mid, 'and a hedge blocks far less than masonry');
});

test('objects: thickness still matters within a material', () => {
  const thin = across(WOOD, 0.2), thick = across(WOOD, 2.0);
  ok(thick.low > thin.low, 'a thicker wooden wall stops more bass');
  ok(thick.mid > thin.mid, '…and more mid');
});

test('objects: a tree crown is mostly air — `fill` scales the depth crossed', () => {
  //A tree's acoustic box is its whole crown. Counted as solid hedge, 20 m of it is 0.6^40 at
  //mid: a source IN the tree (bees, a bird) was fully occluded from everywhere.
  const crown = (fill) => LOS.objectBands({ x: -20, y: 2, z: 0 }, { x: 0, y: 2, z: 0 },
    [{ x: 0, y: 0, z: 0, sx: 20, sy: 20, sz: 20, yaw: 0, acoustics: FOLIAGE, fill }], {});
  const solid = crown(undefined), sparse = crown(0.04);
  ok(solid.mid > 0.99, 'without fill, 10 m inside a crown is a wall (the old behaviour, kept for boxes that ARE solid)');
  ok(sparse.mid < 0.5 && sparse.low < 0.2, 'with fill 0.04 it is a light veil (mid ' + sparse.mid.toFixed(2) + ')');
  ok(sparse.high > sparse.low, '…that still dulls the treble more than the bass');
  const wall = LOS.objectBands({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 },
    [{ x: 0, y: 0, z: 0, sx: 0.4, sy: 6, sz: 40, yaw: 0, acoustics: STONE, fill: 1 }], {});
  ok(wall.mid > 0.99, 'fill 1 (or absent) leaves a wall a wall');
});

test('objects: an untyped box is treated as SOLID, not transparent', () => {
  //For line of sight, "I don't know what this is" must block. (Assets explicitly marked
  //acoustically transparent never produce a box at all — they're skipped upstream.)
  const o = LOS.objectBands({ x: -20, y: 2, z: 0 }, { x: 20, y: 2, z: 0 },
    [{ x: 0, y: 0, z: 0, sx: 0.4, sy: 6, sz: 40, yaw: 0 }], {});
  ok(o.mid > 0.99, 'no acoustics ⇒ opaque');
});

test('a stone wall blocks MORE than a hill — you hear over an edge, not through masonry', () => {
  const wall = across(STONE);
  const hill = LOS.bandsFor({ x: 0, y: 2, z: 0 }, { x: 100, y: 2, z: 0 },
    { heightAt: (x) => ridgeHeightAt(x) }, {});
  ok(wall.low > hill.low, 'the hill lets bass diffract around it; the wall does not');
  ok(hill.high > 0.9, 'though both kill the highs');
});

//--- composition ------------------------------------------------------------
test('occlusion: terrain and objects combine by max, and saturate', () => {
  const l = { x: 0, y: 2, z: 0 }, s = { x: 100, y: 2, z: 0 };
  const both = LOS.occlusion(l, s, { heightAt: (x) => ridgeHeightAt(x), boxes: [wall] });
  ok(both > 0.9, 'a hill AND a wall is still at most fully occluded');
  ok(both <= 1, 'never exceeds 1');
  eq(LOS.occlusion(l, s, {}), 0, 'no inputs at all → no occlusion');
});

test('bands: line of sight is applied per band with a diffraction tilt', () => {
  //Long wavelengths bend around a hill; highs do not. That tilt is what makes a source
  //behind a ridge sound MUFFLED rather than just quieter.
  const occ = { low: 0, mid: 0, high: 0 };
  LOS.applyBands(occ, 1);
  ok(occ.low < occ.mid && occ.mid < occ.high, 'low < mid < high (bass diffracts around)');
  eq(occ.high, 1, 'highs take the full value');
});

test('bands: line of sight never LOWERS an existing enclosure answer', () => {
  //The two signals describe different geometry; the louder claim wins per band.
  const occ = { low: 0.9, mid: 0.9, high: 0.9 };
  LOS.applyBands(occ, 0.2);
  eq(occ.low, 0.9, 'weak sightline does not erase a strong enclosure (low)');
  eq(occ.mid, 0.9, '…(mid)');
  eq(occ.high, 0.9, '…(high)');
  const occ2 = { low: 0, mid: 0, high: 0 };
  LOS.applyBands(occ2, 0);
  eq(occ2.low + occ2.mid + occ2.high, 0, 'zero is a no-op');
});

//--- the end-to-end claim ---------------------------------------------------
test('END TO END: the hill that used to do nothing now ducks and darkens the source', () => {
  //Reproduces the reported case exactly: NO probe field at all (nobody pressed Bake), a
  //listener and a source both standing in open air with a ridge between them.
  const F = T.FIELD, slot = new Float32Array(T.FIELDS_PER_SOURCE);
  slot[F.flags] = T.FLAG_ACTIVE;
  slot[F.gain] = 1;
  slot[F.lpfCutoff] = 20000;
  slot[F.reverbSend] = 0;

  const listener = { x: 0, y: 2, z: 0 }, source = { x: 100, y: 2, z: 0 };
  //What the baked field alone says (no field ⇒ all zeros — the bug).
  const occ = BK.probeField.occlusionDelta(null, null, source, {});
  eq(occ.low + occ.mid + occ.high, 0, 'baked enclosure alone: the hill is invisible');

  //Now fold line of sight in and apply.
  LOS.applyBands(occ, LOS.occlusion(listener, source, { heightAt: (x) => ridgeHeightAt(x) }));
  BK.probeField.applySlot(slot, 0, occ, null);

  ok(slot[F.gain] < 0.7, 'source behind the hill is quieter (got ' + slot[F.gain].toFixed(3) + ')');
  ok(slot[F.lpfCutoff] < 4000, 'and darker — muffled, not merely quiet');
});

test('END TO END: a dry source is exempt from line of sight too', () => {
  const F = T.FIELD, slot = new Float32Array(T.FIELDS_PER_SOURCE);
  slot[F.flags] = T.FLAG_ACTIVE | T.FLAG_DRY;
  slot[F.gain] = 1; slot[F.lpfCutoff] = 20000;
  const occ = { low: 1, mid: 1, high: 1 };
  BK.probeField.applySlot(slot, 0, occ, null);
  eq(slot[F.gain], 1, 'head-locked ambience is not occluded by scenery');
});

//2026-10-17: asked every frame, a dune crest the sparse march caught on one frame and missed on
//the next stepped the surf by up to 8 dB. track() caches at ~10 Hz and eases between answers.
test('track: a step in the line-of-sight answer is eased, not jumped to', () => {
  let wall = 0;                                            //a ridge that appears all at once
  const heightAt = (x, z) => (wall && x > 40 && x < 47) ? 30 : 0;
  const cache = {}, a = { x: 0, y: 1.7, z: 0 }, b = { x: 100, y: 1, z: 0 }, o = { heightAt, samples: 24 };
  let t = 0, st = LOS.track(cache, 3, a, b, o, t, 1 / 60);
  eq(st.mid, 0, 'clear to begin with');
  wall = 1;
  const seen = [];
  for(let f = 0; f < 90; f++){ t += 1 / 60; seen.push(LOS.track(cache, 3, a, b, o, t, 1 / 60).mid); }
  const target = LOS.bandsFor(a, b, o, {}).mid;
  ok(target > 0.5, 'the ridge really occludes (' + target.toFixed(2) + ')');
  let maxStep = 0; for(let i = 1; i < seen.length; i++) maxStep = Math.max(maxStep, seen[i] - seen[i - 1]);
  ok(maxStep < 0.1, 'no frame jumps more than a tenth of it (' + maxStep.toFixed(3) + ')');
  approx(seen[seen.length - 1], target, 0.05, 'and it gets there in a second and a half');
  LOS.forget(cache, 3);
  eq(LOS.track(cache, 3, a, b, o, t, 1 / 60).mid, target, 'a forgotten slot starts at its own answer');
});

test('terrainBands: the march is metre-spaced, so a narrow ridge on a long sightline is found', () => {
  const heightAt = (x, z) => (x > 211 && x < 214) ? 12 : 0;    //3 m wide, between 24-sample points
  const o = LOS.terrainBands({ x: 0, y: 1.7, z: 0 }, { x: 400, y: 1, z: 0 }, heightAt, 24, {});
  ok(o.mid > 0.5, 'found (mid ' + o.mid.toFixed(2) + ')');
});

done();
