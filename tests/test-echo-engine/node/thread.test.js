//thread.test — proves the Phase 0 thread spine: the SAB event ring (FIFO, no drops),
//the seqlock parameter snapshot (latest-consistent read, graceful underflow), and
//SAB↔non-SAB parity. Pure Atomics; runs under plain `node`.

const Echo = require('./load-core');
const { test, eq, ok, approx, done } = require('./_runner');
const T = Echo.core.thread;

console.log('thread spine');

//--- schema is a stable, additive contract ---
test('schema: field indices are contiguous + named', () => {
  eq(T.FIELDS_PER_SOURCE, T.FIELDS.length);
  eq(T.FIELD.gain, 1);
  eq(T.FIELD.posX, 5);
  ok(T.BYTES_PER_SOURCE === T.FIELDS_PER_SOURCE * 4);
});

//--- event ring: SPSC FIFO over SAB, ordering + fullness ---
test('ring (SAB): preserves order and reports full', () => {
  const cap = 4;
  const sab = new SharedArrayBuffer(T.ringBytes(cap));
  const ring = T.createRing({ sab, capacity: cap });
  eq(ring.push(T.OP.SPAWN_SOURCE, [10, 99, 1]), true);
  eq(ring.push(T.OP.TRIGGER_ONESHOT, [10, 7]), true);
  eq(ring.push(T.OP.FREE_SOURCE, [11]), true);
  eq(ring.push(T.OP.NOOP, [0]), true);
  eq(ring.push(T.OP.NOOP, [0]), false, 'ring should be full at capacity');

  const a = ring.shift(); eq(a[0], T.OP.SPAWN_SOURCE); eq(a[1], 10); eq(a[2], 99); eq(a[3], 1);
  const b = ring.shift(); eq(b[0], T.OP.TRIGGER_ONESHOT); eq(b[1], 10); eq(b[2], 7);
  ok(ring.push(T.OP.NOOP, [0]) === true, 'space frees after shift');
  const c = ring.shift(); eq(c[0], T.OP.FREE_SOURCE); eq(c[1], 11);
});

test('ring: wraps around capacity correctly', () => {
  const cap = 3;
  const ring = T.createRing({ sab: new SharedArrayBuffer(T.ringBytes(cap)), capacity: cap });
  for(let cycle = 0; cycle < 10; cycle++){
    ok(ring.push(T.OP.TRIGGER_ONESHOT, [cycle, cycle * 2]));
    const r = ring.shift();
    eq(r[1], cycle); eq(r[2], cycle * 2);
  }
  eq(ring.shift(), null, 'empty after balanced push/shift');
});

test('ring (non-SAB fallback): same API + ordering', () => {
  const ring = T.createRing({ capacity: 8 });
  ring.push(T.OP.SPAWN_SOURCE, [1, 2, 3]);
  ring.push(T.OP.FREE_SOURCE, [1]);
  const drained = [];
  ring.drain(r => drained.push(r[0]));
  eq(drained.length, 2);
  eq(drained[0], T.OP.SPAWN_SOURCE);
  eq(drained[1], T.OP.FREE_SOURCE);
});

//--- seqlock snapshot: latest consistent read ---
test('snapshot (SAB): round-trips fields and source count', () => {
  const tx = T.createTransport({ maxSources: 8, useSAB: true });
  const snap = tx.snapshot;
  snap.beginWrite();
  snap.setField(0, T.FIELD.gain, 0.5);
  snap.setField(0, T.FIELD.lpfCutoff, 4000);
  snap.setField(0, T.FIELD.posX, -2.5);
  snap.setField(1, T.FIELD.gain, 0.25);
  snap.endWrite(2);

  const out = new Float32Array(8 * T.FIELDS_PER_SOURCE);
  const n = snap.read(out);
  eq(n, 2, 'numSources');
  approx(out[0 * T.FIELDS_PER_SOURCE + T.FIELD.gain], 0.5, 1e-6);
  approx(out[0 * T.FIELDS_PER_SOURCE + T.FIELD.lpfCutoff], 4000, 1e-3);
  approx(out[0 * T.FIELDS_PER_SOURCE + T.FIELD.posX], -2.5, 1e-6);
  approx(out[1 * T.FIELDS_PER_SOURCE + T.FIELD.gain], 0.25, 1e-6);
});

test('snapshot (SAB): read during in-progress write fails cleanly (caller keeps last-known)', () => {
  const tx = T.createTransport({ maxSources: 4, useSAB: true });
  const snap = tx.snapshot;
  snap.beginWrite();                 //leave seq ODD (mid-write)
  snap.setField(0, T.FIELD.gain, 1);
  const out = new Float32Array(4 * T.FIELDS_PER_SOURCE);
  const n = snap.read(out, 3);       //bounded retries, all see odd seq
  eq(n, -1, 'in-progress write ⇒ -1 so audio reuses last-known');
  snap.endWrite(1);
  eq(snap.read(out), 1, 'clean read after endWrite');
});

test('snapshot (non-SAB): apply()/read() mirror the SAB API via copies', () => {
  let posted = null;
  const tx = T.createTransport({ maxSources: 4, useSAB: false, sink: (copy, num) => { posted = { copy, num }; } });
  const producer = tx.snapshot;
  producer.beginWrite();
  producer.setField(0, T.FIELD.gain, 0.8);
  producer.endWrite(1);
  ok(posted, 'endWrite flushed a copy to the sink');
  eq(posted.num, 1);

  //Simulate the consumer thread receiving the postMessage copy.
  const consumer = new T.LocalSnapshot(4);
  consumer.apply(posted.copy, posted.num);
  const out = new Float32Array(4 * T.FIELDS_PER_SOURCE);
  eq(consumer.read(out), 1);
  approx(out[T.FIELD.gain], 0.8, 1e-6);

  //The flushed copy must be independent of the producer buffer (no shared mutation).
  producer.setField(0, T.FIELD.gain, 0.0);
  approx(posted.copy[T.FIELD.gain], 0.8, 1e-6, 'copy is a snapshot, not a live view');
});

//--- capability detection ---
test('env: describe() reports a transport choice', () => {
  const d = T.env ? T.env.describe() : T.describe();
  ok(d.transport === 'sab' || d.transport === 'local');
  ok(typeof d.sharedArrayBuffer === 'boolean');
});

done();
