//thread2.test — the thread FAST-PATH halves: the physics producer (PhysicsResolver) and
//the audio consumer (SnapshotReader), exercised over a real SharedArrayBuffer seqlock.
//Pure Atomics + math, no Web Audio — this is the cheapest CI tier and proves the Worker is
//a faithful optimisation: what the producer writes is exactly what a torn-read-safe
//consumer gets back, and a writer mid-write never corrupts the consumer's frame.

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const T = Echo.core.thread;
const EM = Echo.core.emitters;
const WK = Echo.core.worker;
const WL = Echo.core.worklet;

console.log('thread2 / physics resolver · snapshot reader (SAB seqlock)');

const fps = T.FIELDS_PER_SOURCE, F = T.FIELD;

function sabTransport(maxSources){
  ok(T.canUseSAB(), 'SAB available in node');
  return T.createTransport({ maxSources: maxSources, useSAB: true });
}

//--- producer: emitters → snapshot -----------------------------------------
test('resolve: writes active emitters into their id slots, zeroes the rest', () => {
  const tr = sabTransport(8);
  const r = new WK.PhysicsResolver({ maxSources: 8 });
  r.setListener({ x: 0, y: 0, z: 0 });
  r.setEmitters([
    new EM.PointEmitter({ id: 0, volume: 1, position: { x: 3, y: 0, z: -4 } }), //dist 5
    new EM.PointEmitter({ id: 3, volume: 0.5, position: { x: 0, y: 0, z: -2 } })
  ]);
  const n = r.resolve(tr.snapshot);
  eq(n, 8, 'scan count == maxSources');

  const out = new Float32Array(8 * fps);
  const got = tr.snapshot.read(out, 8);
  eq(got, 8, 'clean read');

  ok((out[0 * fps + F.flags] | 0) & T.FLAG_ACTIVE, 'slot 0 active');
  approx(out[0 * fps + F.posX], 3, 1e-5, 'slot 0 local x');
  approx(out[0 * fps + F.posZ], -4, 1e-5, 'slot 0 local z');
  ok((out[3 * fps + F.flags] | 0) & T.FLAG_ACTIVE, 'slot 3 active');
  eq(out[1 * fps + F.flags] | 0, 0, 'gap slot 1 inactive');
  eq(out[7 * fps + F.flags] | 0, 0, 'gap slot 7 inactive');
});

test('resolve: matches a direct emitter.toSlot (no divergence on the Worker path)', () => {
  const tr = sabTransport(4);
  const r = new WK.PhysicsResolver({ maxSources: 4 });
  const listener = { position: { x: 10, y: 0, z: 0 } };
  const env = { air: Echo.core.medium.DEFAULTS };
  r.setListener(listener.position); r.setEnv(env);
  const e = new EM.PointEmitter({ id: 2, volume: 0.8, position: { x: 13, y: 0, z: -4 } });
  r.setEmitters([e]);
  r.resolve(tr.snapshot);

  const out = new Float32Array(4 * fps);
  tr.snapshot.read(out, 8);
  const ref = new Float32Array(fps);
  e.toSlot(ref, 0, listener, env);            //independent computation
  for(let k = 0; k < fps; k++) approx(out[2 * fps + k], ref[k], 1e-5, 'field ' + T.FIELDS[k]);
});

test('resolve: listener translation moves the local position', () => {
  const tr = sabTransport(2);
  const r = new WK.PhysicsResolver({ maxSources: 2 });
  r.setEmitters([new EM.PointEmitter({ id: 0, volume: 1, position: { x: 5, y: 0, z: 0 } })]);
  r.setListener({ x: 0, y: 0, z: 0 }); r.resolve(tr.snapshot);
  const a = new Float32Array(2 * fps); tr.snapshot.read(a, 8);
  r.setListener({ x: 4, y: 0, z: 0 }); r.resolve(tr.snapshot);
  const b = new Float32Array(2 * fps); tr.snapshot.read(b, 8);
  approx(a[F.posX], 5, 1e-5, 'far when listener at origin');
  approx(b[F.posX], 1, 1e-5, 'closer after listener steps toward it');
});

test('resolve: global medium preset (underwater) is applied per slot', () => {
  const tr = sabTransport(2);
  const r = new WK.PhysicsResolver({ maxSources: 2 });
  r.setEmitters([new EM.PointEmitter({ id: 0, volume: 1, position: { x: 10, y: 0, z: -10 } })]);

  r.resolve(tr.snapshot);
  const dry = new Float32Array(2 * fps); tr.snapshot.read(dry, 8);

  r.setMedium(Echo.core.medium.UNDERWATER, 1);
  r.resolve(tr.snapshot);
  const wet = new Float32Array(2 * fps); tr.snapshot.read(wet, 8);

  ok(wet[F.lpfCutoff] < dry[F.lpfCutoff], 'underwater pulls the LPF down');
  ok(Math.abs(wet[F.posX]) < Math.abs(dry[F.posX]), 'underwater collapses space');
  ok(wet[F.reverbSend] > dry[F.reverbSend], 'underwater is wetter');

  r.setMedium(null);                            //clear → back to air
  r.resolve(tr.snapshot);
  const air = new Float32Array(2 * fps); tr.snapshot.read(air, 8);
  approx(air[F.lpfCutoff], dry[F.lpfCutoff], 1e-3, 'clearing medium restores air');
});

//--- discrete events --------------------------------------------------------
test('drainEvents: dispatches ring opcodes to handlers', () => {
  const tr = sabTransport(4);
  const r = new WK.PhysicsResolver({ maxSources: 4 });
  tr.ring.push(T.OP.TRIGGER_ONESHOT, [2, 7]);
  tr.ring.push(T.OP.FREE_SOURCE, [1]);
  let triggered = -1, freed = -1;
  const n = r.drainEvents(tr.ring, {
    triggerOneshot: (id, asset) => { triggered = id; eq(asset, 7, 'asset arg'); },
    freeSource: (id) => { freed = id; }
  });
  eq(n, 2, 'two events drained');
  eq(triggered, 2, 'trigger id'); eq(freed, 1, 'free id');
});

//--- consumer: SnapshotReader ----------------------------------------------
test('SnapshotReader: clean read surfaces the latest frame', () => {
  const tr = sabTransport(4);
  const r = new WK.PhysicsResolver({ maxSources: 4 });
  r.setEmitters([new EM.PointEmitter({ id: 1, volume: 1, position: { x: 0, y: 0, z: -2 } })]);
  r.resolve(tr.snapshot);

  const reader = new WL.SnapshotReader(tr.snapshot, { maxSources: 4 });
  const n = reader.read();
  eq(n, 4, 'num surfaced');
  ok((reader.frame[1 * fps + F.flags] | 0) & T.FLAG_ACTIVE, 'frame carries the active slot');
  eq(reader.stats.underflows, 0, 'no underflow on a clean read');
});

test('SnapshotReader: torn read reuses last-known and counts an underflow', () => {
  const tr = sabTransport(4);
  const r = new WK.PhysicsResolver({ maxSources: 4 });
  r.setEmitters([new EM.PointEmitter({ id: 0, volume: 1, position: { x: 0, y: 0, z: -1 } })]);
  r.resolve(tr.snapshot);

  const reader = new WL.SnapshotReader(tr.snapshot, { maxSources: 4, retries: 4 });
  reader.read();                                   //prime last-known
  const keepX = reader.frame[F.posX];

  //Simulate a writer that began a write and never finished: SEQ becomes odd. Also scribble
  //into the shared floats to prove the torn copy never reaches reader.frame.
  Atomics.add(tr.snapshot.ctrl, T.CTRL.SEQ, 1);    //→ odd: write in progress
  tr.snapshot.floats[F.posX] = -999;
  const n = reader.read();

  eq(reader.stats.underflows, 1, 'one underflow recorded');
  approx(reader.frame[F.posX], keepX, 1e-9, 'kept last-known, ignored the torn write');
  ok(n >= 0, 'still returns a usable count');
});

test('non-SAB: LocalSnapshot sink ships a transferable frame copy', () => {
  let delivered = null, count = -1;
  const snap = new T.LocalSnapshot(4, (floats, num) => { delivered = floats; count = num; });
  const r = new WK.PhysicsResolver({ maxSources: 4 });
  r.setEmitters([new EM.PointEmitter({ id: 2, volume: 1, position: { x: 1, y: 0, z: 0 } })]);
  r.resolve(snap);
  ok(delivered instanceof Float32Array, 'sink received a Float32Array copy');
  eq(count, 4, 'count delivered');
  ok((delivered[2 * fps + F.flags] | 0) & T.FLAG_ACTIVE, 'copy carries the resolved slot');
  ok(delivered !== snap.floats, 'a COPY, not the shared producer buffer');
});

done();
