//render-steps.js — 8 steps of one spec to a 16-bit WAV, 0.6 s apart (for measure-steps.py):
//  node tmp/footstep-demo/render-steps.js out.wav '{"surface":"stone","sole":"soft"}'
const fs = require('fs');
const Echo = require(require('path').join(__dirname, '..', '..', 'tests', 'test-echo-engine', 'node', 'load-core'));
const FS = Echo.core.texture.Footstep, SR = 44100, spec = JSON.parse(process.argv[3]), N = 8, gap = Math.floor(SR * 0.6);
const out = new Float32Array(gap * N + SR);
for(let k = 0; k < N; k++){ const d = FS.render(SR, Object.assign({ seed: 3 + k * 17 }, spec)); for(let i = 0; i < d.length; i++){ out[gap * k + Math.floor(SR * 0.1) + i] += d[i] * 0.8; } }
const b = Buffer.alloc(44 + out.length * 2);
b.write('RIFF', 0); b.writeUInt32LE(36 + out.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(out.length * 2, 40);
for(let i = 0; i < out.length; i++){ b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, out[i])) * 32000), 44 + i * 2); }
fs.writeFileSync(process.argv[2], b);
