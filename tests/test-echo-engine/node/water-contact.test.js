//water-contact.test — a body in water, from recordings (core/texture/WaterContact), against the
//REAL contact-clips.json: every request a-loveable-avatar makes lands on a recording, the camera
//picks the stem, levels stay physical within a kind, a take never repeats back to back, and the
//library hands out buffers only when a variant is whole. Plus WaterRecipe.merge keeping the beds.

const fs = require('fs'), path = require('path');
const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');

console.log('water contact / recorded body-in-water');

const WC = Echo.core.texture.WaterContact;
const WT = Echo.core.texture.WaterRecipe;
const WATER = path.resolve(__dirname, '../../../assets/water');
const M = JSON.parse(fs.readFileSync(path.join(WATER, 'contact/contact-clips.json'), 'utf8'));

test('every set the avatar asks for resolves to a recording', () => {
  const reqs = [
    { set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45 },
    { set: 'stride', size: 'child', speedMS: 3, waterM: 0.05 },
    { set: 'swim', what: 'stroke', sizeK: 1.3, speedMS: 1.6 },
    { set: 'swim', what: 'under', sizeK: 0.7, speedMS: 0.6, camera: 'under' },
    { set: 'swim', what: 'surface', sizeK: 1 },
    { set: 'breath', style: 'freedive_release', sizeK: 1, camera: 'under' },
    { set: 'breath', style: 'scuba', sizeK: 0.75 },
    { set: 'entry', pose: 'dive' }, { set: 'entry', pose: 'flop' }, { set: 'entry', pose: 'walk_in' },
    { set: 'mud', foot: 'shoe', massKg: 90 }
  ];
  for(const r of reqs){
    const p = WC.select(M, r);
    ok(p && p.layers.length, JSON.stringify(r) + ' found nothing');
    for(const L of p.layers) ok(M.clips[L.name], L.name + ' is not in the manifest');
  }
});

test('nearest variant: size, speed and depth all count', () => {
  const v = M.sets.stride[WC.nearest(M, { set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45 })];
  eq(v.size, 'adult'); eq(v.section, 'knee'); eq(v.speed, 'walk');
  const c = M.sets.stride[WC.nearest(M, { set: 'stride', size: 'child', speedMS: 0.7, waterM: 0.7 })];
  eq(c.size, 'child'); eq(c.section, 'waist');
  const m = M.sets.mud[WC.nearest(M, { set: 'mud', foot: 'bare', massKg: 100 })];
  eq(m.foot, 'bare'); eq(m.massKg, 110);
});

test('an exact key with no recording is null, not a wrong sound', () => {
  eq(WC.select(M, { set: 'entry', pose: 'cannonball' }), null);
  eq(WC.select(M, { set: 'nope' }), null);
});

test('the camera picks the stem: above + pops, or under (inMedium)', () => {
  const a = WC.select(M, { set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45, camera: 'above' });
  eq(a.layers.map((l) => l.stem).join(','), 'above,pops');
  ok(a.layers.every((l) => !l.inMedium));
  const u = WC.select(M, { set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45, camera: 'under' });
  eq(u.layers.map((l) => l.stem).join(','), 'under');
  ok(u.layers[0].inMedium, 'an under stem is already the medium');
  //a kick under water, heard from above: nothing (there is no above stem)
  eq(WC.select(M, { set: 'swim', what: 'under', sizeK: 1, speedMS: 1, camera: 'above' }), null);
});

test('near: only close, under, and louder the closer', () => {
  const far = WC.select(M, { set: 'swim', what: 'stroke', sizeK: 1, speedMS: 1, camera: 'under', dist: 5 });
  ok(!far.layers.some((l) => l.stem === 'near'));
  const n1 = WC.select(M, { set: 'swim', what: 'stroke', sizeK: 1, speedMS: 1, camera: 'under', dist: 1.2 });
  const n0 = WC.select(M, { set: 'swim', what: 'stroke', sizeK: 1, speedMS: 1, camera: 'under', dist: 0.5 });
  const g = (p) => p.layers.find((l) => l.stem === 'near').gain;
  ok(g(n0) > g(n1), 'nearer is louder');
});

test('breath: the above stem waits for the bubbles to rise, at the surface', () => {
  const p = WC.select(M, { set: 'breath', style: 'freedive_release', sizeK: 1, camera: 'above', rand: () => 0 });
  eq(p.layers[0].stem, 'above'); eq(p.layers[0].at, 'surface');
  approx(p.layers[0].delay, p.variant.takeAboveDelayS[p.ti], 1e-9);
  ok(p.layers[0].delay > 5);
  const u = WC.select(M, { set: 'breath', style: 'freedive_release', sizeK: 1, camera: 'under' });
  eq(u.layers[0].delay, 0); eq(u.layers[0].at, 'body');
});

test('cc0 picks the all-CC0 above where there is one', () => {
  const p = WC.select(M, { set: 'entry', pose: 'flop', cc0: true, rand: () => 0 });
  ok(/_cc0$/.test(p.layers[0].name), p.layers[0].name);
  const q = WC.select(M, { set: 'entry', pose: 'flop', rand: () => 0 });
  ok(!/_cc0$/.test(q.layers[0].name));
});

test('levels: one gain per kind, so a recording keeps its loudness against its kin', () => {
  const cal = WC.calibrate(M);
  const shallow = WC.select(M, { set: 'stride', size: 'child', section: 'ankle', speedMS: 0.7, waterM: 0.08, rand: () => 0 }, null, cal);
  const deep = WC.select(M, { set: 'stride', size: 'large', speedMS: 1.3, waterM: 1.3, rand: () => 0 }, null, cal);
  eq(shallow.layers[0].gain, deep.layers[0].gain, 'the same kind, the same gain');
  const rs = M.clips[shallow.layers[0].name].rmsDb, rd = M.clips[deep.layers[0].name].rmsDb;
  ok(rd > rs, 'and the deep stride really is the louder recording');
  //pops rides above's gain; under has its own
  eq(shallow.layers[1].gain, shallow.layers[0].gain);
  ok(cal.stride.under > 0 && cal.stride.under !== cal.stride.above);
});

test('a take never repeats back to back', () => {
  const st = { last: {} };
  let prev = -1;
  for(let i = 0; i < 40; i++){
    const p = WC.select(M, { set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45 }, st);
    ok(p.ti !== prev, 'take ' + p.ti + ' twice'); prev = p.ti;
  }
});

test('Library: null until the variant is whole, then buffers; eviction keeps under budget', async () => {
  const fetched = [];
  const fakeFetch = (u) => {
    fetched.push(u);
    if(/contact-clips\.json$/.test(u)) return Promise.resolve({ ok: true, json: () => Promise.resolve(JSON.parse(JSON.stringify(M))) });
    return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  };
  const ctx = { currentTime: 0, decodeAudioData: (b, res) => { const buf = { length: 48000, duration: 1 }; res(buf); return Promise.resolve(buf); } };
  const lib = new WC.Library(ctx, { base: '/w/', fetch: fakeFetch, cameraUnder: () => false });
  const req = { set: 'swim', what: 'stroke', sizeK: 1, speedMS: 1 };
  eq(lib.request(req), null, 'no manifest yet');
  await lib.load();
  eq(lib.request(req), null, 'variant loading');
  await new Promise((r) => setTimeout(r, 10));
  const hit = lib.request(req);
  ok(hit && hit.layers.every((l) => l.buffer), 'whole now');
  ok(fetched.some((u) => u === '/w/contact/contact-clips.json'));
  ok(fetched.some((u) => /^\/w\/contact\/wc_swimstroke_adult_swim_/.test(u)), 'clip urls are relative to the water base');
  const saved = WC.MAX_SAMPLES; WC.MAX_SAMPLES = 48000 * 5;
  lib.prefetch({ set: 'stride', sizeK: 1, speedMS: 1.3, waterM: 0.45 });
  await new Promise((r) => setTimeout(r, 10));
  ok(lib.samples <= WC.MAX_SAMPLES, 'evicted to budget: ' + lib.samples);
  WC.MAX_SAMPLES = saved;
});

test('Player: delayed layers join echo later and every layer leaves when done', () => {
  const lib = { _now: () => t, request: () => ({ layers: [
    { stem: 'under', buffer: { duration: 1 }, gain: 1, delay: 0, inMedium: true, at: 'body' },
    { stem: 'above', buffer: { duration: 1 }, gain: 1, delay: 2, inMedium: false, at: 'surface' }] }) };
  let t = 0;
  const adapter = { extraEmitters: [] };
  const P = new WC.Player(adapter, lib);
  P.play({ set: 'breath' }, { x: 0, y: -2, z: 0 }, { x: 0, y: 0, z: 0 });
  P.tick(); eq(adapter.extraEmitters.length, 1);
  ok(adapter.extraEmitters[0].inMedium);
  t = 2.05; P.tick(); eq(adapter.extraEmitters.length, 1, 'under done, above started');
  eq(adapter.extraEmitters[0].position.y, 0, 'at the surface');
  t = 3.2; P.tick(); eq(adapter.extraEmitters.length, 0);
});

test('WaterRecipe.merge keeps the recorded beds under a world\'s own synthetic recipe', () => {
  const before = WT.bundle.recipes.creek;
  ok(before.layers.some((l) => l.clips), 'the default creek leads with a bed');
  WT.merge({ recipes: { creek: { id: 'creek', gain: -3, layers: [{ id: 'mine', noise: 'pink', filter: 'bandpass', fc: 900, level: -20 }] } } });
  const after = WT.bundle.recipes.creek;
  eq(after.gain, -3, 'the world\'s own settings stand');
  ok(after.layers[0].clips, 'the bed is kept');
  ok(after.layers[1].fallbackOnly && after.layers[1].id === 'mine', 'its synthesis is the fallback');
  WT.merge({ recipes: { creek: { id: 'creek', beds: false, layers: [{ id: 'only', noise: 'pink' }] } } });
  eq(WT.bundle.recipes.creek.layers.length, 1, 'beds: false opts out');
  WT.bundle.recipes.creek = before;
});

done();
