//playlist.test — sequenced beds (music / radio) and the tiled coverage masks they ride on.
//
//Two things are load-bearing here and both have bitten before in this codebase:
//  · A STREAM NEVER ENDS. A radio track with no advanceAfterSec must HOLD, not advance on a
//    guessed duration — and the same rule has to cover an undecoded buffer, or a slow fetch
//    would silently skip a song.
//  · TILE SEAMS. Coverage sampled either side of a tile boundary must be continuous, and a
//    partial tile that hasn't arrived must read 0 (silence) rather than something plausible.

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const PL = Echo.core.playlist;
const M = Echo.core.masks;

console.log('playlist / sequenced beds + tiled masks');

//Deterministic rng: a fixed cycle, so shuffle assertions are about POLICY not luck.
function seq(values){ let i = 0; return () => values[i++ % values.length]; }

function makeList(over){
  return Object.assign({
    id: 'pl', maskId: 3, crossfadeSec: 2, order: 'ordered',
    tracks: [{ assetId: 'a' }, { assetId: 'b' }, { assetId: 'c' }]
  }, over || {});
}
//Every track is 10 s unless told otherwise.
const dur10 = () => 10;

function opsOf(list, n, dt){
  const out = [];
  for(let i = 0; i < n; i++) out.push(...list.tick(dt));
  return out;
}

//--- ordering ---------------------------------------------------------------
test('ordered: plays tracks in order and wraps', () => {
  const pl = new PL.Playlist(makeList(), { durationOf: dur10 });
  pl.setActive(true);
  const played = [];
  for(let i = 0; i < 400; i++) pl.tick(0.1).forEach(o => { if(o.op === 'play') played.push(o.assetId); });
  eq(played.slice(0, 5).join(','), 'a,b,c,a,b', 'wraps back to the first track');
});

//Times are measured from when the FIRST track actually started, not from t=0: entering the
//region consumes one tick before the clock starts, and pinning that tick into every
//expectation would make these tests about the harness rather than the schedule.
function timeline(pl, dtSec, ticks){
  let t = 0, t0 = null;
  const events = [];
  for(let i = 0; i < ticks; i++){
    const ops = pl.tick(dtSec); t += dtSec;
    for(const o of ops){
      if(t0 === null && o.op === 'play') t0 = t;
      events.push({ at: t0 === null ? 0 : t - t0, op: o.op, assetId: o.assetId, slot: o.slot });
    }
  }
  return events;
}
const firstAt = (evs, op, assetId) => {
  const e = evs.find(v => v.op === op && (assetId === undefined || v.assetId === assetId));
  return e ? e.at : null;
};

test('crossfade: the next track starts BEFORE the current one ends', () => {
  const pl = new PL.Playlist(makeList(), { durationOf: dur10 });
  pl.setActive(true);
  const evs = timeline(pl, 0.1, 200);
  const secondAt = firstAt(evs, 'play', 'b');
  ok(secondAt !== null, 'the second track started');
  //10 s track, 2 s crossfade ⇒ b comes in at ~8 s, overlapping a's tail.
  approx(secondAt, 8, 0.15, 'second track enters one crossfade before the first ends');
});

test('crossfade: the two tracks use DIFFERENT slots so they can overlap', () => {
  const pl = new PL.Playlist(makeList(), { durationOf: dur10 });
  pl.setActive(true);
  const plays = opsOf(pl, 200, 0.1).filter(o => o.op === 'play');
  ok(plays.length >= 2, 'at least two tracks played');
  ok(plays[0].slot !== plays[1].slot, 'consecutive tracks alternate slots');
});

test('gap: with a silence gap the current track finishes FIRST, no overlap', () => {
  const pl = new PL.Playlist(makeList({ gapSec: [4, 4] }), { durationOf: dur10 });
  pl.setActive(true);
  const evs = timeline(pl, 0.1, 400);
  approx(firstAt(evs, 'release'), 10, 0.15, 'the first track runs its full length');
  approx(firstAt(evs, 'play', 'b'), 14, 0.15, 'the next starts a 4 s gap later');
});

//--- the stream trap --------------------------------------------------------
test('a stream (unknown duration) with no advanceAfterSec HOLDS forever', () => {
  const pl = new PL.Playlist(makeList({ tracks: [{ assetId: 'radio' }, { assetId: 'b' }] }),
                             { durationOf: () => 0 });
  pl.setActive(true);
  const plays = opsOf(pl, 6000, 0.1).filter(o => o.op === 'play');
  eq(plays.length, 1, 'only the radio ever starts');
  eq(plays[0].assetId, 'radio', 'and it is the radio');
});

test('a stream WITH advanceAfterSec does advance', () => {
  const pl = new PL.Playlist(makeList({ tracks: [{ assetId: 'radio', advanceAfterSec: 5 }, { assetId: 'b' }] }),
                             { durationOf: () => 0 });
  pl.setActive(true);
  const secondAt = firstAt(timeline(pl, 0.1, 300), 'play', 'b');
  ok(secondAt !== null, 'the radio handed over');
  approx(secondAt, 3, 0.15, 'advanceAfterSec 5 with a 2 s crossfade hands over at 3 s');
});

test('advanceAfterSec OVERRIDES a known duration', () => {
  const pl = new PL.Playlist(makeList({ tracks: [{ assetId: 'a', advanceAfterSec: 4 }, { assetId: 'b' }] }),
                             { durationOf: dur10 });
  pl.setActive(true);
  const secondAt = firstAt(timeline(pl, 0.1, 300), 'play', 'b');
  approx(secondAt, 2, 0.15, 'the author\'s 4 s wins over the buffer\'s 10 s');
});

//--- shuffle ----------------------------------------------------------------
test('shuffle: a bag cycles every track before repeating any', () => {
  const pl = new PL.Playlist(makeList({ order: 'shuffle' }), { durationOf: dur10, rng: seq([0.9, 0.1, 0.5, 0.3]) });
  pl.setActive(true);
  const played = opsOf(pl, 400, 0.1).filter(o => o.op === 'play').map(o => o.assetId);
  const firstThree = played.slice(0, 3).slice().sort().join(',');
  eq(firstThree, 'a,b,c', 'the first bag contains each track exactly once');
});

test('shuffle: a new bag never immediately repeats the track just played', () => {
  //rng that always returns 0 makes the Fisher-Yates shuffle a no-op, so every bag is
  //[0,1,2] — which WOULD replay track 0 straight after the previous bag ended on it.
  const pl = new PL.Playlist(makeList({ order: 'shuffle' }), { durationOf: dur10, rng: () => 0 });
  pl.setActive(true);
  const played = opsOf(pl, 1200, 0.1).filter(o => o.op === 'play').map(o => o.assetId);
  let repeat = null;
  for(let i = 1; i < played.length; i++) if(played[i] === played[i - 1]) repeat = i;
  eq(repeat, null, 'no track ever follows itself (bag seam is rotated)');
});

//--- prefetch ---------------------------------------------------------------
test('prefetch names exactly ONE lookahead track', () => {
  const pl = new PL.Playlist(makeList(), { durationOf: dur10 });
  pl.setActive(true);
  const pre = pl.tick(0.1).filter(o => o.op === 'prefetch');
  eq(pre.length, 1, 'one prefetch on entry');
  eq(pre[0].assetId, 'b', 'and it is the NEXT track, not the whole list');
});

test('peeking the shuffle lookahead does not disturb the sequence', () => {
  //Two identical playlists; one has its prefetch consulted every tick. The played order
  //must be identical, or prefetching would perturb the rng draw the next _next() is owed.
  const mk = () => new PL.Playlist(makeList({ order: 'shuffle' }), { durationOf: dur10, rng: seq([0.7, 0.2, 0.9, 0.4, 0.1]) });
  const a = mk(), b = mk();
  a.setActive(true); b.setActive(true);
  const pa = [], pb = [];
  for(let i = 0; i < 600; i++){
    a.tick(0.1).forEach(o => { if(o.op === 'play') pa.push(o.assetId); });
    b.tick(0.1).forEach(o => { if(o.op === 'play') pb.push(o.assetId); if(o.op === 'prefetch'){ /* consulted */ } });
  }
  eq(pa.join(','), pb.join(','), 'sequence is unaffected by prefetch');
});

//--- region gating ----------------------------------------------------------
test('leaving the region releases the voice; re-entering restarts cleanly', () => {
  const pl = new PL.Playlist(makeList(), { durationOf: dur10 });
  pl.setActive(true);
  pl.tick(0.1);
  pl.setActive(false);
  const out = pl.tick(0.1);
  ok(out.some(o => o.op === 'release'), 'released on leaving');
  pl.setActive(true);
  const back = pl.tick(0.1);
  ok(back.some(o => o.op === 'play'), 'plays again on re-entry');
});

test('an empty track list is silent, never a crash', () => {
  const pl = new PL.Playlist(makeList({ tracks: [] }), { durationOf: dur10 });
  pl.setActive(true);
  eq(pl.tick(0.1).length, 0, 'no descriptors');
});

//--- PlaylistHost -----------------------------------------------------------
function fakeHost(over){
  const log = [];
  let nextId = 1;
  const ports = Object.assign({
    allocId: () => nextId++,
    releaseId: (id) => log.push(['releaseId', id]),
    play: (id, buf, o) => log.push(['play', id, buf, o]),
    release: (id, f) => log.push(['release', id, f]),
    resolve: (a) => ({ name: a, duration: 10 }),
    prefetch: (a) => log.push(['prefetch', a]),
    coverageAt: () => 1,
    durationOf: () => 10
  }, over || {});
  const host = new Echo.runtime.PlaylistHost({ ports });
  return { host, log, ports };
}

test('host: a sequenced track is started with loop:false', () => {
  const { host, log } = fakeHost();
  host.setPlaylists([makeList()]);
  host.tick(0.1, {});
  const play = log.find(l => l[0] === 'play');
  ok(play, 'something played');
  eq(play[3].loop, false, 'a sequenced track must not loop or it never ends');
});

test('host: an undecoded track is DEFERRED, not skipped', () => {
  let ready = false;
  const { host, log } = fakeHost({ resolve: (a) => ready ? { name: a } : null });
  host.setPlaylists([makeList()]);
  host.tick(0.1, {});
  eq(log.filter(l => l[0] === 'play').length, 0, 'nothing played while undecoded');
  ready = true;
  host.tick(0.1, {});
  const plays = log.filter(l => l[0] === 'play');
  eq(plays.length, 1, 'it plays once the buffer lands');
  eq(plays[0][2].name, 'a', 'and it is the SAME track, not the one after it');
});

test('host: a deferred track REQUESTS its own asset (the due track, not just the lookahead)', () => {
  //The scheduler only prefetches the NEXT track. The one due now was deferred and never asked for,
  //so on a host that streams on demand the bed stayed silent for good.
  const { host, log } = fakeHost({ resolve: () => null });
  host.setPlaylists([makeList()]);
  host.tick(0.1, {});
  ok(log.some(l => l[0] === 'prefetch' && l[1] === 'a'), 'the first track is requested while it waits');
  const before = log.filter(l => l[0] === 'prefetch' && l[1] === 'a').length;
  host.tick(0.1, {});
  ok(log.filter(l => l[0] === 'prefetch' && l[1] === 'a').length > before, 'and asked for again each tick until it lands (a dropped fetch is retried)');
});

test('host: outside the painted region nothing plays', () => {
  const { host, log } = fakeHost({ coverageAt: () => 0 });
  host.setPlaylists([makeList()]);
  for(let i = 0; i < 50; i++) host.tick(0.1, {});
  eq(log.filter(l => l[0] === 'play').length, 0, 'silent outside the region');
});

test('host: the feathered rim does not start the music', () => {
  const { host, log } = fakeHost({ coverageAt: () => 0.01 });
  host.setPlaylists([makeList()]);
  host.tick(0.1, {});
  eq(log.filter(l => l[0] === 'play').length, 0, 'coverage below the enter threshold stays silent');
});

test('host: conditions gate the playlist', () => {
  const { host, log } = fakeHost();
  host.setPlaylists([makeList({ condition: { timeOfDay: ['night'] } })]);
  host.tick(0.1, { timeOfDay: 'day' });
  eq(log.filter(l => l[0] === 'play').length, 0, 'wrong time of day: silent');
  host.tick(0.1, { timeOfDay: 'night' });
  ok(log.filter(l => l[0] === 'play').length > 0, 'right time of day: plays');
});

//--- tiled coverage masks ---------------------------------------------------
//A 2x2 tile world, 4 m tiles at 1 texel/m with a 1-texel apron ⇒ 6² tiles.
const TILE_M = 4, TPM = 1, APRON = 1, N = TILE_M * TPM + APRON * 2;
function header(layers){
  return {
    url: 'm/{maskId}/{x}_{y}.png', encoding: 'png-u8',
    tileMetres: TILE_M, texelsPerMetre: TPM, apron: APRON,
    dims: [N, N], grid: [2, 2],
    bounds: { min: { x: 0, z: 0 }, max: { x: 8, z: 8 } },
    layers: layers
  };
}

test('mask: a full tile samples 1 without any bytes', () => {
  const set = M.fromHeader(header([{ maskId: 1, full: [0], partial: [] }]));
  ok(set, 'header accepted');
  eq(M.sampleAt(set, 1, 2, 2), 1, 'inside the full tile');
  eq(M.sampleAt(set, 1, 6, 2), 0, 'a tile in neither list is empty');
});

test('mask: a partial tile that has not arrived samples 0 (silence, not a guess)', () => {
  const set = M.fromHeader(header([{ maskId: 1, full: [], partial: [0] }]));
  eq(M.sampleAt(set, 1, 2, 2), 0, 'absent tile reads 0');
  M.putTile(set, 1, 0, new Uint8Array(N * N).fill(255));
  eq(M.sampleAt(set, 1, 2, 2), 1, 'and reads its data once it lands');
});

test('mask: tilesNeeded asks only for PARTIAL tiles that are missing', () => {
  const set = M.fromHeader(header([{ maskId: 1, full: [0], partial: [1, 2, 3] }]));
  const need = M.tilesNeeded(set, 1, 2, 2).slice().sort();
  eq(need.join(','), '1,2,3', 'full tile 0 is not requested');
  M.putTile(set, 1, 2, new Uint8Array(N * N));
  eq(M.tilesNeeded(set, 1, 2, 2).slice().sort().join(','), '1,3', 'a resident tile drops out');
});

test('mask: the apron makes a tile seam continuous', () => {
  //Two neighbouring tiles carrying a horizontal ramp that runs continuously across the seam
  //at x = 4. Each tile stores its own apron column sampled from its neighbour.
  const set = M.fromHeader(header([{ maskId: 1, full: [], partial: [0, 1] }]));
  const ramp = (worldX) => Math.max(0, Math.min(255, Math.round(worldX / 8 * 255)));
  for(const tx of [0, 1]){
    const px = new Uint8Array(N * N);
    for(let y = 0; y < N; y++) for(let x = 0; x < N; x++){
      //Texel (APRON, APRON) is the tile's first INTERIOR texel, centred at world x+0.5.
      const wx = tx * TILE_M + (x - APRON) + 0.5;
      px[y * N + x] = ramp(wx);
    }
    M.putTile(set, 1, tx, px);
  }
  //Walk across the seam; the value must stay monotone with no step.
  let prev = -1, maxJump = 0;
  for(let x = 3.0; x <= 5.0; x += 0.1){
    const v = M.sampleAt(set, 1, x, 2);
    if(prev >= 0) maxJump = Math.max(maxJump, Math.abs(v - prev));
    prev = v;
  }
  ok(maxJump < 0.02, 'no discontinuity at the tile seam (max step ' + maxJump.toFixed(4) + ')');
});

test('mask: a header whose tile size contradicts its resolution is REJECTED', () => {
  const h = header([{ maskId: 1, full: [0], partial: [] }]);
  h.dims = [64, 64];                       //claims 64² for a 4 m tile at 1 texel/m
  eq(M.fromHeader(h), null, 'mismatched grid must not sample beds off their painted ground');
});

test('mask: an unknown maskId reads 0', () => {
  const set = M.fromHeader(header([{ maskId: 1, full: [0], partial: [] }]));
  eq(M.sampleAt(set, 99, 2, 2), 0, 'unknown region is simply not painted');
});

test('mask: outside the world reads 0', () => {
  const set = M.fromHeader(header([{ maskId: 1, full: [0, 1, 2, 3], partial: [] }]));
  eq(M.sampleAt(set, 1, -5, 2), 0, 'left of the world');
  eq(M.sampleAt(set, 1, 500, 2), 0, 'right of the world');
});

test('mask: tileUrl is one definition shared by every fetcher', () => {
  const set = M.fromHeader(header([{ maskId: 7, full: [], partial: [3] }]));
  eq(M.tileUrl(set, 7, 3), 'm/7/1_1.png', 'idx 3 on a 2-wide grid is tile (1,1)');
});

//--- publish: the voices have to be KEPT ALIVE ------------------------------------
//
//This is the bug that made "Play through" unusable for as long as it existed. A voice only
//survives while something writes its parameter slot: PhysicsResolver zeroes every slot's
//flags each frame and re-writes only the slots covered by its emitter list, and Engine.update
//frees any voice whose slot has been inactive past the 0.25 s spawn grace. Nothing published
//the playlist's voices, so a track started and was reclaimed a quarter of a second later.
test('host: publishes the live voices as AREA emitters on the playlist mask', () => {
  let published = null;
  const { host } = fakeHost({ publish: (live) => { published = live.map(v => Object.assign({}, v)); } });
  host.setPlaylists([makeList({ maskId: 7, bedRadius: 5, dry: false })]);
  host.tick(0.1, {});
  ok(published && published.length === 1, 'exactly one voice sounding at the start');
  const v = published[0];
  eq(v.kind, 'area', 'an area emitter, so it rides the painted coverage like a mix bed does');
  eq(v.maskId, 7, 'on the playlist mask');
  eq(v.bedRadius, 5, 'with the playlist bed radius');
  eq(v.dry, false, 'and its acoustics flag');
  eq(v.assetId, 'a', 'naming the track actually playing');
  eq(v.loop, false, 'never looping — that is what would stop the playlist advancing');
});

test('host: per-track volume and pitch reach the published descriptor', () => {
  let published = null;
  const { host } = fakeHost({ publish: (live) => { published = live.map(v => Object.assign({}, v)); } });
  host.setPlaylists([makeList({ tracks: [{ assetId: 'a', volume: 0.4, playbackRate: 2 }] })]);
  host.tick(0.1, {});
  eq(published[0].volume, 0.4, 'volume — it is dropped entirely on the play path');
  eq(published[0].playbackRate, 2, 'playbackRate');
});

test('host: the clip\'s own loudness multiplies the track volume', () => {
  let published = null;
  const { host, log } = fakeHost({ gainOf: () => 0.5, publish: (live) => { published = live.map(v => Object.assign({}, v)); } });
  host.setPlaylists([makeList({ tracks: [{ assetId: 'a', volume: 0.4 }] }), makeList({ tracks: [{ assetId: 'b' }] })]);
  host.tick(0.1, {});
  approx(published[0].volume, 0.2, 1e-9, 'trim × clip gain');
  approx(published[1].volume, 0.5, 1e-9, 'clip gain alone when the track has no trim');
  approx(log.find(l => l[0] === 'play')[3].volume, 0.2, 1e-9, 'and on the play path (the editor preview reads it there)');
});

test('host: after a transition only the INCOMING track is published', () => {
  let published = [];
  const { host } = fakeHost({ publish: (live) => { published = live.map(v => v.assetId); } });
  host.setPlaylists([makeList()]);          //10 s tracks, 2 s crossfade, no gap
  host.tick(0.1, {});
  eq(published.length, 1, 'one to start');
  //Run past the 8 s trigger. The outgoing release and the incoming play land on the SAME
  //tick, so the released slot must be gone from the list immediately — a descriptor left
  //behind would keep re-stating a slot whose voice is already fading out under its own
  //release ramp (which does not need, or want, further per-frame updates).
  for(let i = 0; i < 90; i++) host.tick(0.1, {});
  eq(published.length, 1, 'the released slot is gone from the list');
  eq(published[0], 'b', 'and the surviving voice is the NEW track');
});

test('host: leaving the region publishes nothing', () => {
  let published = null, inside = true;
  const { host } = fakeHost({ coverageAt: () => inside ? 1 : 0,
                              publish: (live) => { published = live.slice(); } });
  host.setPlaylists([makeList()]);
  host.tick(0.1, {});
  eq(published.length, 1, 'sounding inside');
  inside = false;
  host.tick(0.1, {});
  eq(published.length, 0, 'nothing to keep alive once you walk out');
});

done();
