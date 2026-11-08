//render-demo.js — the footstep synth demo: every surface walked a few steps, plus weight and landing comparisons,
//into one 16-bit WAV, and the section timestamps on stdout.
//  node tmp/footstep-demo/render-demo.js out.wav [--matched]
const fs = require('fs');
const Echo = require(require('path').join(__dirname, '..', '..', 'tests', 'test-echo-engine', 'node', 'load-core'));
const FS = Echo.core.texture.Footstep, SR = 44100;
const sections = [
  ['Stone paving, shoes, walking', { surface: 'stone', shod: true, speed: 1.4 }],
  ['Stone paving, barefoot, walking', { surface: 'stone', shod: false, speed: 1.4 }],
  ['Rock, shoes, walking', { surface: 'rock', shod: true, speed: 1.4 }],
  ['Wooden boards, shoes, walking', { surface: 'wood', shod: true, speed: 1.4 }],
  ['Wooden boards, barefoot, walking', { surface: 'wood', shod: false, speed: 1.4 }],
  ['Ice, shoes, walking', { surface: 'ice', shod: true, speed: 1.4 }],
  ['Gravel, shoes, walking', { surface: 'gravel', shod: true, speed: 1.4 }],
  ['Gravel, shoes, RUNNING', { surface: 'gravel', shod: true, speed: 4.2 }],
  ['Sand, shoes, walking', { surface: 'sand', shod: true, speed: 1.4 }],
  ['Snow, boots, walking', { surface: 'snow', shod: true, speed: 1.4 }],
  ['Dry leaves, shoes, walking', { surface: 'foliage', shod: true, speed: 1.4 }],
  ['Grass, shoes, walking', { surface: 'grass', shod: true, speed: 1.4 }],
  ['Grass, barefoot, walking', { surface: 'grass', shod: false, speed: 1.4 }],
  ['Soil / ordinary ground, shoes, walking', { surface: 'soil', shod: true, speed: 1.4 }],
  ['Moss, walking', { surface: 'moss', shod: true, speed: 1.4 }],
  ['Mud, boots, walking (plays as dirt: the wet synth is opt-in)', { surface: 'mud', shod: true, speed: 1.4 }],
  ['Puddle, walking', { surface: 'water', shod: true, speed: 1.4 }],
  ['Wood: a 40 kg child walking', { surface: 'wood', shod: true, speed: 1.3, massKg: 40 }],
  ['Wood: a 120 kg adult walking', { surface: 'wood', shod: true, speed: 1.3, massKg: 120 }],
  ['Landing from a jump: stone, then gravel, then grass', null],
  ['NEW: Stone, SOFT shoes (trainers), walking', { surface: 'stone', shod: true, sole: 'soft', speed: 1.4 }],
  ['NEW: Rock, barefoot, a child running', { surface: 'rock', shod: false, speed: 3.5, massKg: 35 }]
];
const STEPS = 6, list = [];
//--matched: every section at the SAME loudness (ITU-R BS.1770 K-weighting: a 38 Hz high-pass and a +4 dB shelf over
//~1.7 kHz, power over the section's steps), so it can all be heard at one volume. Without it: the levels a world
//would play (FS.level), which span ~16 dB (moss to a 120 kg adult on wood): turned up for the quiet ones, the loud
//ones and the lows change (David, v14).
const MATCHED = process.argv.includes('--matched');
function biq(x, type, f, q, gainDb){
  const w = 2 * Math.PI * f / SR, c = Math.cos(w), sn = Math.sin(w), al = sn / (2 * q), A = Math.pow(10, (gainDb || 0) / 40);
  let b0, b1, b2, a0, a1, a2;
  if(type === 'hp'){ b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
  else { const r = 2 * Math.sqrt(A) * al; b0 = A * ((A + 1) + (A - 1) * c + r); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - r);
         a0 = (A + 1) - (A - 1) * c + r; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - r; }
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for(let i = 0; i < x.length; i++){ const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
function loudness(x){   //K-weighted power over the parts that sound (above -50 dB of the section's peak, 50 ms blocks)
  const k = biq(biq(x, 'hp', 38, 0.5), 'shelf', 1681, 0.71, 4), B = Math.floor(SR * 0.05), bl = [];
  for(let i = 0; i + B <= k.length; i += B){ let e = 0; for(let j = i; j < i + B; j++){ e += k[j] * k[j]; } bl.push(e / B); }
  const mx = Math.max(...bl), on = bl.filter((e) => e > mx * 1e-5);
  return on.reduce((a, b) => a + b, 0) / Math.max(1, on.length);
}
const sectionsOut = [];
//each step is laid down WHOLE and overlaps the next (v14 and before cut each at the next step's onset: a puddle's
//bubble trail was cut at -36 dB, a click when played loud)
const lay = (buf, at, d, g) => { for(let i = 0; i < d.length && at + i < buf.length; i++){ buf[at + i] += d[i] * g; } };
for(const [label, spec] of sections){
  let sec;
  if(!spec){
    sec = new Float32Array(Math.floor(SR * 3.0));
    ['stone', 'gravel', 'grass'].forEach((surface, j) => {
      const d = FS.render(SR, { surface, shod: true, kind: 'land', impactMS: 6, seed: 11 });
      lay(sec, Math.floor(SR * j), d, FS.level({ surface, kind: 'land' }) * 0.8);
    });
  } else {
    const interval = spec.speed > 2.6 ? 0.34 : 0.55;
    sec = new Float32Array(Math.floor(SR * (interval * STEPS + 0.8)));
    for(let k = 0; k < STEPS; k++){
      const d = FS.render(SR, Object.assign({ seed: 100 + k * 7 }, spec));
      lay(sec, Math.floor(SR * interval * k), d, FS.level(spec) * 0.8 * (0.9 + 0.1 * Math.sin(k * 2.1)));   //a little natural variation in level
    }
  }
  sectionsOut.push([label, sec]);
}
if(MATCHED){
  const target = Math.pow(10, -20 / 10);   //any target: the whole file is peak-normalised after
  for(const e of sectionsOut){ const g = Math.sqrt(target / loudness(e[1])); for(let i = 0; i < e[1].length; i++){ e[1][i] *= g; } }
}
const out = [];
let t = 0;
const push = (arr) => { for(const v of arr){ out.push(v); } t += arr.length / SR; };
push(new Float32Array(Math.floor(SR * 0.4)));
for(const [label, sec] of sectionsOut){
  list.push(Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0') + '  ' + label + (MATCHED ? '' : '  (' + (10 * Math.log10(loudness(sec))).toFixed(0) + ' LU)'));
  push(sec);
  push(new Float32Array(Math.floor(SR * 0.4)));
}
//16-bit mono WAV
const n = out.length, buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12); buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
let pk = 0; for(const v of out){ pk = Math.max(pk, Math.abs(v)); }
for(let i = 0; i < n; i++){ buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, out[i] / pk)) * 29200), 44 + i * 2); }   //peak at -1 dBFS
fs.writeFileSync(process.argv[2], buf);
console.log(list.join('\n'));
console.log('total ' + (n / SR).toFixed(1) + ' s, peak ' + pk.toFixed(2));
