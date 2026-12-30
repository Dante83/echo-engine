//a-sound.test — the A-Frame components, on a stand-in for A-Frame: just enough scene to register,
//init, update, tick and remove them in A-Frame's own order (children before the scene's components).

const { OfflineAudioContext } = require('node-web-audio-api');
const comps = {}, listeners = {};
globalThis.AFRAME = { registerComponent: (n, d) => { comps[n] = d; } };
globalThis.window = globalThis;
function target(name){
  const L = listeners[name] = [];
  return { addEventListener: (ev, fn) => L.push([ev, fn]), removeEventListener: (ev, fn) => { const i = L.findIndex(x => x[0] === ev && x[1] === fn); if(i >= 0) L.splice(i, 1); } };
}
Object.assign(globalThis, target('window'));
let ctxs = [];
globalThis.AudioContext = function(){
  const c = new OfflineAudioContext(2, 44100, 44100), log = { state: 'suspended', resumed: 0 };
  Object.defineProperty(c, 'state', { get: () => log.state });
  c.resume = () => { log.resumed++; log.state = 'running'; return Promise.resolve(); };
  c.close = () => { log.state = 'closed'; return Promise.resolve(); };
  c.log = log; ctxs.push(c); return c;
};
const Echo = require('./load-core');
globalThis.document = Object.assign({ hidden: false }, target('document'));   //after load: core sniffs it
const { test, eq, ok, approx, done } = require('./_runner');
const A = Echo.runtime.adapters;

console.log('a-sound (A-Frame components)');

function mount(name, el, data){
  const def = comps[name], c = Object.create(def); c.el = el; c.data = {};
  for(const k in def.schema) c.data[k] = def.schema[k].default;
  Object.assign(c.data, data);
  c.init(); if(c.update) c.update({});
  c.set = d => { const old = Object.assign({}, c.data); Object.assign(c.data, d); c.update(old); };
  return c;
}
//An object3D whose matrixWorld is its parent's translation plus its own.
function obj(x, y, z, parent){
  const o = { position: { x, y, z }, matrixWorld: { elements: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] }, parent };
  o.updateWorldMatrix = up => {
    if(up && parent) parent.updateWorldMatrix(true);
    const e = o.matrixWorld.elements, p = parent ? parent.matrixWorld.elements : null;
    e[12] = o.position.x + (p ? p[12] : 0); e[13] = o.position.y + (p ? p[13] : 0); e[14] = o.position.z + (p ? p[14] : 0);
  };
  return o;
}
const scene = () => { const s = Object.assign({ querySelector: () => null, camera: null }, target('scene')); s.sceneEl = s; return s; };
const QUIET = { wind: false, water: false, waterContact: false };

test('echo-emitter: initialised before the soundscape, it joins once there is one, at its world position', () => {
  const s = scene(), parent = obj(10, 0, 0);
  const em = mount('echo-emitter', { id: 'x', sceneEl: s, object3D: obj(4, 1, 0, parent) }, { assetId: 'bird' });
  em.tick(0);
  const sc = mount('echo-soundscape', s, QUIET);
  em.tick(16);
  const entry = sc.adapter.extraEmitters[0];
  ok(entry, 'joined'); eq(entry.assetId, 'bird');
  eq(entry.position.join(), '14,1,0', 'parent at 10 + child at 4');
  em.tick(32); eq(sc.adapter.extraEmitters.length, 1, 'once');

  //update(): volume changes the running voice, another clip makes a new one
  entry.assetId = null; entry.buffer = sc.ctx.createBuffer(1, 44100, 44100);
  sc.tick(0, 16); ok(sc.adapter.live[entry.id], 'playing');
  em.set({ volume: 0.25 }); approx(sc.adapter.live[entry.id].emitter.volume, 0.25, 1e-9);
  em.set({ assetId: 'frog' });
  eq(sc.adapter.extraEmitters.length, 1); ok(sc.adapter.extraEmitters[0] !== entry && sc.adapter.extraEmitters[0].assetId === 'frog');

  //the soundscape goes and another comes
  sc.remove();
  const sc2 = mount('echo-soundscape', s, QUIET);
  em.tick(48); eq(sc2.adapter.extraEmitters.length, 1, 'follows to the new soundscape');
  em.remove(); eq(sc2.adapter.extraEmitters.length, 0); sc2.remove();
});

test('echo-emitter: says so once if there is never a soundscape', () => {
  const em = mount('echo-emitter', { id: 'x', sceneEl: scene(), object3D: obj(0, 0, 0) }, {});
  const warn = console.warn; let n = 0; console.warn = () => n++;
  try { for(let t = 0; t < 20000; t += 500) em.tick(t); } finally { console.warn = warn; }
  eq(n, 1);
});

test('echo-soundscape: resumes after every interruption, and remove() lets go of everything', () => {
  const s = scene(), before = listeners.window.length + listeners.document.length;
  const sc = mount('echo-soundscape', s, QUIET), log = sc.ctx.log;
  const click = () => listeners.window.filter(x => x[0] === 'click').forEach(x => x[1]());
  click(); eq(log.resumed, 1); click(); eq(log.resumed, 1, 'running: nothing to do');
  log.state = 'interrupted'; click(); eq(log.resumed, 2, 'iOS interruption');
  log.state = 'interrupted'; listeners.document.forEach(x => x[1]()); eq(log.resumed, 3, 'coming back to the page');
  sc.remove();
  eq(log.state, 'closed', 'context closed');
  eq(listeners.window.length + listeners.document.length, before, 'no listeners left');
  eq(listeners.scene.length, 0); eq(A._active, null); eq(globalThis.echo, undefined);
});

test('echo-soundscape: gains, radius and cache size follow the attribute', () => {
  const sc = mount('echo-soundscape', scene(), Object.assign({}, QUIET, { wind: true, maxAssets: 50 }));
  eq(sc.streamer.cache.maxEntries, 50);
  let g = null; sc.engine.setMasterGain = v => { g = v; };
  sc.set({ masterGain: 0.3, windGain: 0.1, streamRadius: 100, maxAssets: 80 });
  eq(g, 0.3); eq(sc.wind.gain, 0.1); eq(sc.streamer.streamRadius, 100); eq(sc.streamer.cache.maxEntries, 80);
  sc.remove();
});

done();
