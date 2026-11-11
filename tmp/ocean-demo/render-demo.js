//render-demo.js — the open sea and the wake, rendered through the REAL adapter + engine (node-graph
//voices), frame by frame (OfflineAudioContext.suspend at 30 Hz so every driver moves in time), with
//a surf beach first as the level reference. One 16-bit WAV, section timestamps + levels on stdout.
//  node tmp/ocean-demo/render-demo.js out.wav
const fs = require('fs'), path = require('path');
const { OfflineAudioContext } = require('module').createRequire(path.join(__dirname, '..', '..', 'tests', 'test-echo-engine', 'package.json'))('node-web-audio-api');
const Echo = require(path.join(__dirname, '..', '..', 'tests', 'test-echo-engine', 'node', 'load-core'));
const SR = 44100, SEC = 7, FPS = 30;
const WaterLayer = Echo.runtime.WaterLayer;

function sea(U, Hs, Tp){ return { valid: true, Hs, Tp, dirX: 1, dirZ: 0, windX: U, windZ: 0, seaLevel: 0 }; }
const cam = (eyeY) => ({ valid: true, overDry: false, submersion: eyeY, underwater: false, flips: 0 });
//A swimmer's stroke cycle: four limbs, each announcing on a 0.15 s cooldown while it pulls.
function strokes(t, speed, radius, x, z, period){
  const out = [], ph = (t % period) / period;
  for(let l = 0; l < 4; l++){
    const p = (ph + l / 4) % 1;
    if(p < 0.45) out.push({ kind: p < 0.06 ? 'entry' : 'wade', x: x + (l % 2 ? 0.3 : -0.3), y: 0, z,
                            speed: speed * (0.6 + 0.8 * Math.sin(Math.PI * p / 0.45)), radius, submerged: 0.5, source: 'swimmer' });
  }
  return out;
}

const SECTIONS = [
  ['Reference: SURF, 100 m of beach 10 m away, Hs 0.8 m (the existing sound)', {
    y: 1.7, sea: sea(6, 0.8, 8), surf: true }],
  ['OPEN SEA, ear 2 m over the water, 4 m/s breeze, Hs 0.4 m: heave and wash, no whitecaps', {
    y: 2, sea: sea(4, 0.4, 5) }],
  ['OPEN SEA, 10 m/s wind, Hs 1.6 m: whitecaps arrive (Monahan U^3.41)', {
    y: 2, sea: sea(10, 1.6, 7) }],
  ['OPEN SEA, 16 m/s gale, Hs 4 m', {
    y: 2, sea: sea(16, 4, 10) }],
  ['OPEN SEA, 10 m/s, the camera 80 m up (plane law: ~-6 dB; in-world air absorption also dulls it)', {
    y: 80, sea: sea(10, 1.6, 7) }],
  ['SWIMMING: ear 0.3 m over the water (the near slap), 6 m/s, a swimmer 3 m off', {
    y: 0.3, sea: sea(6, 0.6, 6), swim: { speed: 1.4, radius: 0.09, x: 3, z: -1, period: 1.4 } }],
  ['WADING slowly, 4 m away (legs at 0.9 m/s), calm sea', {
    y: 1.7, sea: sea(3, 0.2, 4), swim: { speed: 0.9, radius: 0.07, x: 4, z: 0, period: 1.1 } }],
  ['RUNNING through the shallows, 4 m away (2.4 m/s)', {
    y: 1.7, sea: sea(3, 0.2, 4), swim: { speed: 2.4, radius: 0.07, x: 4, z: 0, period: 0.7 } }]
];

//The layer runs at 30 fps against a stand-in adapter (it only needs extraEmitters + listenerPos);
//every entry it creates gets a RecipeVoice → distance gain → panner, and each frame's drivers are
//laid down AHEAD on the audio clock with RecipeVoice.update(drv, when) — node-web-audio-api's
//suspend() panics, and this needs none. (No line of sight or air absorption: a listening demo.)
async function section(opts){
  const ctx = new OfflineAudioContext(2, SR * SEC, SR);
  const TX = Echo.core.texture, M = Echo.core.spatializer;
  const adapter = { extraEmitters: [], listenerPos: { x: 0, y: opts.y, z: 0 } };
  const water = new WaterLayer({ adapter, gain: 0.8 });
  water.heightAt = () => (opts.surf ? -3 : NaN);
  if(opts.surf){
    water.seaBed = false;     //the reference is the beach alone
    water.setSources([{ key: 's:1', cls: 'surf', x: 0, y: 0, z: -10, gain: 1, A: 100, nx: 0, nz: -1 }]);
  }
  const voices = new Map();
  for(let f = 0, t = 0; f < SEC * FPS; f++, t = f / FPS){
    water.setSeaState(opts.sea);
    water.setCamera(cam(opts.y), 1 / FPS);
    if(opts.swim) for(const e of strokes(t, opts.swim.speed, opts.swim.radius, opts.swim.x, opts.swim.z, opts.swim.period)) water.impact(e);
    water.tick(1 / FPS);
    for(const e of adapter.extraEmitters){
      if(!e.textureDesc) continue;
      let v = voices.get(e);
      if(!v){
        const pan = ctx.createPanner(); pan.panningModel = 'equalpower'; pan.distanceModel = 'linear';
        pan.refDistance = 1; pan.maxDistance = 1e6; pan.rolloffFactor = 0; pan.connect(ctx.destination);
        const g = ctx.createGain(); g.gain.value = 0; g.connect(pan);
        const model = TX[e.textureDesc.model];
        v = { g, pan, voice: new TX.RecipeVoice(ctx, e.textureDesc.recipe, { destination: g, model, startAt: t }) };
        voices.set(e, v);
      }
      const P = e.position, dx = P.x, dy = P.y - opts.y, dz = P.z, d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const dg = M.distanceGain(e.distanceModel || 'inverse', d, e.refDistance, e.maxDistance, 1, e.sourceLength, e.sourceRefLength);
      v.g.gain.setTargetAtTime(dg, t, 0.05);
      v.pan.positionX.setValueAtTime(dx, t); v.pan.positionY.setValueAtTime(dy, t); v.pan.positionZ.setValueAtTime(dz, t);
      v.voice.update(e.textureDesc.drivers, t);
    }
    for(const [e, v] of voices) if(!adapter.extraEmitters.includes(e) && !v.gone){ v.g.gain.setTargetAtTime(0, t, 0.05); v.gone = true; }
  }
  return ctx.startRendering();
}

(async () => {
  const out = process.argv[2] || 'ocean-demo.wav', chunks = [];
  let at = 0;
  for(const [name, opts] of SECTIONS){
    const buf = await section(opts);
    const L = Float32Array.from(buf.getChannelData(0)), R = Float32Array.from(buf.getChannelData(1));
    let p = 0; for(let i = SR; i < L.length; i++) p += L[i] * L[i] + R[i] * R[i];
    const db = 10 * Math.log10(p / (2 * (L.length - SR)) + 1e-20);
    console.log(at.toFixed(0).padStart(3) + ' s  ' + db.toFixed(1).padStart(6) + ' dBFS  ' + name);
    //0.4 s fades so sections do not click into each other.
    const fl = Math.floor(0.4 * SR);
    for(let i = 0; i < fl; i++){ const g = i / fl; L[i] *= g; R[i] *= g; L[L.length - 1 - i] *= g; R[R.length - 1 - i] *= g; }
    chunks.push([L, R]); at += SEC;
  }
  const n = chunks.reduce((a, c) => a + c[0].length, 0), data = Buffer.alloc(44 + n * 4);
  data.write('RIFF', 0); data.writeUInt32LE(36 + n * 4, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(SR, 24); data.writeUInt32LE(SR * 4, 28);
  data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(n * 4, 40);
  let o = 44;
  for(const [L, R] of chunks) for(let i = 0; i < L.length; i++){
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(L[i] * 32767))), o);
    data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(R[i] * 32767))), o + 2); o += 4;
  }
  fs.writeFileSync(out, data);
})();
