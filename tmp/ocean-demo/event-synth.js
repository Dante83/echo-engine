//event-synth.js — water as EVENTS, not noise. A prototype for the open sea and the wake.
//
//WHY. Round 1 of the open sea / wake was filtered noise with slow swells, and by ear it was "variations
//on white noise". Measured, it was: band kurtosis 3.0–3.6 everywhere (Gaussian noise is 3), where the
//recordings breakwater measured sit at 10–50 (surf) and 12–60 (lapping). Water is IMPULSIVE: it is
//slaps, bubbles ringing as they form, and foam crackling as it drains, CLUSTERED in time by the waves.
//Noise with an envelope can never get there; this builds the sound out of the events themselves.
//
//PRIMITIVES (each portable to the recipe bank's event engine, which already has the resonator):
//  bubble   van den Doel 2005: a damped sine at Minnaert f0 = 3/r, d = 0.13 f0 + 0.0072 f0^1.5,
//           rising as it rises, f = f0 (1 + ξ d t). Peak ∝ r^ALPHA: ⚠ the bank gives every bubble
//           the SAME ENERGY, which makes the smallest (shortest, so peakiest) the loudest — sizzle.
//  crackle  foam: micro-bubbles (0.15–1 mm, 3–20 kHz) forming and bursting, sub-millisecond ticks at a
//           rate that follows the foam, not a hiss.
//  slap     water hitting water (or a hull, or your head): a few-ms attack of band-passed noise with a
//           tens-of-ms tail, a low cavity thump that falls in pitch, and a swarm of bubbles after.
//  wash     the one noise-like part — water running over water — but always under an event's
//           envelope, never constant.
//SCENES are clocks of those: breaking crests around the listener (open sea), wavelets on your head
//(swimming), strokes and steps (the wake).
//  node tmp/ocean-demo/event-synth.js out.wav
const fs = require('fs'), path = require('path');
const Echo = require(path.join(__dirname, '..', '..', 'tests', 'test-echo-engine', 'node', 'load-core'));
const MED = Echo.core.medium;
const SR = 44100, SEC = 10, TAU = 2 * Math.PI;
const ALPHA = 1.0;                        //bubble peak ∝ r^ALPHA (relative to 3 mm)

let seed = 12345;
function rnd(){ seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }
const range = (a, b) => a + (b - a) * rnd();
const logRange = (a, b) => a * Math.pow(b / a, rnd());
function gauss(){ return Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(TAU * rnd()); }
//Radius from p(r) ∝ r^-beta on [lo, hi].
function radius(lo, hi, beta){ const a = 1 - beta, l = Math.pow(lo, a), h = Math.pow(hi, a); return Math.pow(l + (h - l) * rnd(), 1 / a); }

//--- filters ------------------------------------------------------------------------------------
function biquad(x, type, fc, q){
  fc = Math.min(fc, SR * 0.45);
  const w = TAU * fc / SR, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q);
  let b0, b1, b2, a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
  if(type === 'lp'){ b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; }
  else if(type === 'hp'){ b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
  else { b0 = al; b1 = 0; b2 = -al; }
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for(let i = 0; i < x.length; i++){
    const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y;
  }
  return x;
}
function noise(n){ const x = new Float32Array(n); for(let i = 0; i < n; i++) x[i] = gauss(); return x; }

//--- the mix: every event lands at a direction and distance ---------------------------------------
//Equal-power pan + up to 0.65 ms of interaural delay, 1/d spreading from REF, and the engine's own
//ISO 9613-1 air-absorption cutoff for the distance (two one-pole passes), so far is duller.
function Mix(n){ this.L = new Float32Array(n); this.R = new Float32Array(n); }
Mix.prototype.add = function(sig, at, az, dist, ref){
  ref = ref || 1;
  const g = ref / Math.max(ref, dist), fc = MED.cutoffForDistance(dist);
  if(fc < 18000){ biquad(sig, 'lp', fc, 0.6); }
  const pan = Math.sin(az), th = (pan + 1) * Math.PI / 4, gl = Math.cos(th) * g, gr = Math.sin(th) * g;
  const itd = Math.round(Math.abs(pan) * 0.00065 * SR), dl = pan > 0 ? itd : 0, dr = pan < 0 ? itd : 0;
  const i0 = Math.round(at * SR), L = this.L, R = this.R;
  for(let i = 0; i < sig.length; i++){
    const a = i0 + i + dl, b = i0 + i + dr, v = sig[i];
    if(a >= 0 && a < L.length) L[a] += v * gl;
    if(b >= 0 && b < R.length) R[b] += v * gr;
  }
};

//--- primitives ---------------------------------------------------------------------------------
//One bubble (r in metres) into `buf` at sample `i0`, peak `amp`·(r/3mm)^ALPHA.
function bubble(buf, i0, r, amp, xi){
  const f0 = 3 / r; if(f0 > SR * 0.45) return;
  const d = 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5), A = amp * Math.pow(r / 0.003, ALPHA);
  const n = Math.min(buf.length - i0, Math.ceil(7 / d * SR));
  let ph = rnd() * 0.3;
  for(let i = 0; i < n; i++){
    const t = i / SR, f = f0 * (1 + (xi == null ? 0.1 : xi) * d * t);
    ph += TAU * f / SR;
    buf[i0 + i] += A * Math.exp(-d * t) * Math.sin(ph);
  }
}
//A cloud of bubbles over `sec` seconds: count, radius range, the rate following `shape(u)` (0..1 over
//the cloud's life; default a fast attack and decay — a cloud is entrained at once and rises out).
function cloud(sec, count, rlo, rhi, beta, amp, shape){
  const buf = new Float32Array(Math.ceil((sec + 0.15) * SR));
  for(let k = 0; k < count; k++){
    let u; do { u = rnd(); } while(shape && rnd() > shape(u));
    bubble(buf, Math.floor(u * sec * SR), radius(rlo, rhi, beta), amp * (0.4 + 0.6 * rnd()));
  }
  return buf;
}
//Foam crackle: micro-bubbles at a rate that follows env(t) (events/s at env = 1).
function crackle(sec, rate, env, amp){
  const buf = new Float32Array(Math.ceil((sec + 0.02) * SR));
  for(let t = 0; t < sec; ){
    const e = env(t / sec), r = rate * Math.max(e, 1e-3);
    t += -Math.log(1 - rnd()) / r;
    if(t >= sec || rnd() > e / Math.max(e, 1e-3)) continue;
    const rr = radius(0.00015, 0.001, 1.6);
    bubble(buf, Math.floor(t * SR), rr, amp * Math.pow(0.003 / rr, ALPHA) * Math.pow(rr / 0.003, 0.5) * (0.3 + rnd()), 0.05);
  }
  return buf;
}
//A slap: noise burst (attack ms, decay s) at fc, a falling cavity thump, and its bubbles.
function slap(o){
  const sec = (o.decay || 0.05) * 6 + 0.25, n = Math.ceil(sec * SR);
  const x = noise(n), att = (o.attack || 0.002) * SR, dec = (o.decay || 0.05) * SR;
  for(let i = 0; i < n; i++) x[i] *= (1 - Math.exp(-i / att)) * Math.exp(-i / dec);
  biquad(x, 'bp', o.fc || 900, o.q || 0.9);
  biquad(x, 'hp', 120, 0.7);
  for(let i = 0; i < n; i++) x[i] *= o.amp || 1;
  if(o.thump){
    const f0 = o.thumpHz || 110, td = o.thumpSec || 0.06; let ph = 0;
    for(let i = 0; i < Math.min(n, td * 6 * SR); i++){
      const t = i / SR; ph += TAU * f0 * (1 - 0.35 * Math.min(1, t / td)) / SR;
      x[i] += o.thump * (1 - Math.exp(-t / 0.003)) * Math.exp(-t / td) * Math.sin(ph);
    }
  }
  if(o.bubbles){
    const c = cloud(o.cloudSec || 0.2, o.bubbles, o.rlo || 0.0008, o.rhi || 0.005, 2.2, o.bubbleAmp || 0.3,
                    u => Math.exp(-3 * u));
    for(let i = 0; i < Math.min(n, c.length); i++) x[i] += c[i];
  }
  return x;
}
//Wash: noise under an envelope (rise, hold-decay), band-shaped.
function wash(sec, rise, tau, fc, q, amp){
  const n = Math.ceil(sec * SR), x = noise(n);
  biquad(x, 'bp', fc, q); biquad(x, 'lp', fc * 4, 0.7);
  for(let i = 0; i < n; i++){ const t = i / SR; x[i] *= amp * (1 - Math.exp(-t / rise)) * Math.exp(-Math.max(0, t - rise) / tau); }
  return x;
}
function sum(a, b, at){ const i0 = Math.round((at || 0) * SR), out = a.length >= i0 + b.length ? a : (() => { const o = new Float32Array(i0 + b.length); o.set(a); return o; })();
  for(let i = 0; i < b.length; i++) out[i0 + i] += b[i]; return out; }

//--- the events of a sea ------------------------------------------------------------------------
//A BREAKING CREST (a whitecap) of size s (0.3 small spill … 1.5 big comber): the crest tips and
//slaps, foam spreads and crackles as it drains, a cloud of entrained bubbles rises out, all over
//~1–3 s, under a wash.
function whitecap(s){
  const life = 0.8 + 1.6 * s;
  let x = slap({ fc: range(500, 1100), q: 0.7, attack: 0.008, decay: 0.08 + 0.08 * s, amp: 0.5 * s,
                 thump: 0.15 * s, thumpHz: range(70, 120), thumpSec: 0.09,
                 bubbles: Math.round(15 + 40 * s), rlo: 0.001, rhi: 0.008, bubbleAmp: 0.22, cloudSec: 0.4 });
  x = sum(x, wash(life, 0.12, 0.35 * life, range(600, 900), 0.6, 0.18 * s));
  x = sum(x, crackle(life, 2500 * s, u => Math.exp(-2.5 * u) * Math.min(1, u * 12), 0.16 * Math.sqrt(s)), 0.03);
  x = sum(x, cloud(life * 0.8, Math.round(30 * s), 0.0012, 0.006, 2.0, 0.12, u => Math.exp(-2 * u)), 0.1);
  return x;
}
//A WAVELET SLAPPING (a small wave against your head, a hull, another wave): the lapping recording.
function lapSlap(s){
  const x = slap({ fc: range(700, 1500), q: 1.0, attack: 0.002, decay: 0.02 + 0.03 * s, amp: 0.6 * s,
                thump: 0.06 * s, thumpHz: range(140, 260), thumpSec: 0.035,
                bubbles: Math.round(4 + 10 * s), rlo: 0.0007, rhi: 0.004, bubbleAmp: 0.25, cloudSec: 0.12 });
  return sum(x, crackle(0.25, 900 * s, u => Math.exp(-4 * u), 0.08 * s), 0.005);
}

//A slowly wandering wave-GROUP envelope (sets come and go), 0..1.
function groups(T){ const ph = rnd() * TAU, ph2 = rnd() * TAU; return t => 0.5 + 0.35 * Math.sin(TAU * t / (6 * T) + ph) + 0.15 * Math.sin(TAU * t / (2.3 * T) + ph2); }

//The open sea around a listener `h` m over the water, wind U, sea Hs/Tp.
function openSea(mix, U, Hs, Tp, h){
  const wc = 0.5 * Math.pow(U / 10, 3.41);                    //whitecap coverage, as WaterLayer.whitecaps
  const grp = groups(Tp);
  //Whitecaps within ~200 m: events/s ∝ coverage; size grows with the sea.
  const rate = 3.2 * Math.min(wc, 4);
  for(let t = 0; t < SEC; ){
    t += -Math.log(1 - rnd()) / Math.max(rate * (0.3 + grp(t)), 1e-3);
    if(t >= SEC || rate < 1e-3) break;
    const r = 12 + 190 * Math.pow(rnd(), 1.5), d = Math.sqrt(r * r + h * h), s = Math.min(1.5, (0.35 + 0.5 * rnd()) * Math.sqrt(Math.max(Hs, 0.2)));
    mix.add(whitecap(s), t, range(-Math.PI, Math.PI), d, 6);
  }
  //Wavelets slapping each other close by: the sound of choppy water when nothing is breaking.
  //Ear near the water hears many; high up, few.
  //⚠ Too few and it is a dripping tap (kurtosis ~100, the trickle recording's territory).
  const lapRate = (6 + 10 * Math.min(1, Hs)) * (h < 3 ? 1 : 3 / h);
  for(let t = 0; t < SEC; ){
    t += -Math.log(1 - rnd()) / (lapRate * (0.3 + grp(t)));
    if(t >= SEC) break;
    const r = 3 + 25 * rnd(), d = Math.sqrt(r * r + h * h);
    mix.add(lapSlap(range(0.3, 0.9)), t, range(-Math.PI, Math.PI), d, 2);
  }
  //The CHOP far off, fused: so many distant slaps they are a soft bed — under the events, never
  //instead of them. Breathes with the wave groups.
  {
    const n = SEC * SR, x = noise(n); biquad(x, 'bp', 900, 0.5); biquad(x, 'lp', 3500, 0.7);
    const lv = 0.012 * (0.5 + Math.min(1.5, Hs)) * (h < 3 ? 1 : Math.sqrt(3 / h));
    for(let i = 0; i < n; i++) x[i] *= lv * (0.35 + grp(i / SR));
    mix.add(x, 0, 0, 1, 1);
  }
  //The swell's low heave: the one fused part, quiet, breathing with the groups.
  const n = SEC * SR, x = noise(n); biquad(x, 'lp', 160, 0.7); biquad(x, 'lp', 160, 0.7);
  for(let i = 0; i < n; i++){ const t = i / SR; x[i] *= 0.02 * Math.sqrt(Hs) * (0.4 + Math.pow(Math.max(0, Math.sin(TAU * t / Tp)), 2) * grp(t)); }
  mix.add(x, 0, 0, Math.max(10, h), 10);
}

//Swimming, ear at the surface: wavelets break on your head (both sides, close), water runs past
//your ears, and the sea further off.
function earAtSurface(mix, U, Hs, Tp){
  openSea(mix, U, Hs, Tp, 1.5);
  const grp = groups(Tp);
  for(let t = 0; t < SEC; ){
    t += -Math.log(1 - rnd()) / (4 * (0.3 + grp(t)));
    if(t >= SEC) break;
    mix.add(lapSlap(range(0.3, 0.75)), t, range(-1.4, 1.4), range(0.4, 0.9), 1);
  }
}

//--- the wake -------------------------------------------------------------------------------------
//One CRAWL STROKE: the hand goes in (a small bright slap and its bubbles), pulls (a swoosh and a
//gurgle of the air it dragged under), and the arm recovers dripping.
function stroke(v){
  let x = slap({ fc: range(1000, 1800), q: 1, attack: 0.002, decay: 0.03, amp: 0.5 * v,
                 thump: 0.06 * v, thumpHz: range(180, 300), thumpSec: 0.03,
                 bubbles: Math.round(12 * v), rlo: 0.0008, rhi: 0.005, bubbleAmp: 0.3, cloudSec: 0.15 });
  x = sum(x, wash(0.6, 0.12, 0.15, range(450, 700), 0.7, 0.12 * Math.pow(v, 1.5)), 0.05);
  x = sum(x, cloud(0.4, Math.round(18 * v), 0.0015, 0.007, 1.8, 0.2, u => Math.sin(Math.PI * u)), 0.08);
  //Drips off the recovering arm: a few small plinks, each its own tiny slap.
  for(let k = 0; k < 3 + Math.round(4 * v); k++){
    const c = new Float32Array(Math.ceil(0.08 * SR)); bubble(c, 0, radius(0.001, 0.004, 1.5), 0.25);
    x = sum(x, c, 0.45 + 0.5 * rnd());
  }
  return x;
}
//One STEP through water: the shin pushes a bow wave (swoosh + gurgle), the foot plants (a dull slap).
function wadeStep(v){
  let x = wash(0.5 + 0.2 / v, 0.08 + 0.1 / v, 0.18, range(350, 600), 0.6, 0.12 * Math.pow(v, 1.5));
  x = sum(x, cloud(0.45, Math.round(10 * v * v), 0.002, 0.008, 1.8, 0.2, u => Math.sin(Math.PI * u)), 0.05);
  x = sum(x, slap({ fc: range(500, 900), q: 0.8, attack: 0.004, decay: 0.04, amp: 0.35 * v,
                    thump: 0.1 * v, thumpHz: range(90, 150), thumpSec: 0.05,
                    bubbles: Math.round(8 * v), rlo: 0.001, rhi: 0.006, bubbleAmp: 0.25 }), 0.25 + 0.1 * rnd());
  if(v > 1.6){   //running: spray coming down — a patter of small slaps
    for(let k = 0; k < Math.round(10 * (v - 1.4)); k++)
      x = sum(x, slap({ fc: range(2000, 4000), q: 1, attack: 0.001, decay: 0.008, amp: 0.15, bubbles: 1, rlo: 0.0006, rhi: 0.002, bubbleAmp: 0.2 }), 0.2 + 0.5 * rnd());
  }
  return x;
}
function swimmer(mix, x, z, period, v){
  const az = Math.atan2(x, -z), d = Math.sqrt(x * x + z * z);
  for(let t = rnd() * 0.3, arm = 0; t < SEC; t += period / 2 * range(0.9, 1.1), arm ^= 1)
    mix.add(stroke(v * range(0.8, 1.15)), t, az + (arm ? 0.08 : -0.08), d, 1);
}
function wader(mix, x, z, period, v){
  const az = Math.atan2(x, -z), d = Math.sqrt(x * x + z * z);
  for(let t = rnd() * 0.3; t < SEC; t += period / 2 * range(0.92, 1.08))
    mix.add(wadeStep(v * range(0.85, 1.15)), t, az, d, 1);
}

const SECTIONS = [
  ['OPEN SEA, 2 m over the water, 4 m/s breeze, Hs 0.4: chop slapping, nothing breaking', m => openSea(m, 4, 0.4, 5, 2)],
  ['OPEN SEA, 10 m/s, Hs 1.6: whitecaps breaking around you', m => openSea(m, 10, 1.6, 7, 2)],
  ['OPEN SEA, 16 m/s gale, Hs 4', m => openSea(m, 16, 4, 10, 2)],
  ['OPEN SEA, 10 m/s, 80 m up: fewer, further, duller', m => openSea(m, 10, 1.6, 7, 80)],
  ['SWIMMING, ear at the surface, 6 m/s, Hs 0.6', m => earAtSurface(m, 6, 0.6, 6)],
  ['A SWIMMER 3 m off (crawl, 1.4 s a stroke cycle), calm sea', m => { openSea(m, 3, 0.2, 4, 1.7); swimmer(m, 2.5, -1.5, 1.4, 1.0); }],
  ['WADING slowly, 4 m in front', m => { openSea(m, 3, 0.2, 4, 1.7); wader(m, 0.5, -4, 1.2, 0.9); }],
  ['RUNNING through the shallows, 4 m in front', m => { openSea(m, 3, 0.2, 4, 1.7); wader(m, 0.5, -4, 0.62, 2.4); }]
];

const out = process.argv[2] || 'event-synth.wav', parts = [];
for(const [name, fn] of SECTIONS){
  const m = new Mix(SEC * SR); fn(m);
  let p = 0; for(let i = 0; i < m.L.length; i++) p += m.L[i] * m.L[i] + m.R[i] * m.R[i];
  parts.push([name, m, 10 * Math.log10(p / (2 * m.L.length) + 1e-20)]);
}
//One gain for the whole file (levels BETWEEN sections are the model's), peak at −1 dBFS.
let peak = 0; for(const [, m] of parts) for(let i = 0; i < m.L.length; i++) peak = Math.max(peak, Math.abs(m.L[i]), Math.abs(m.R[i]));
const G = 0.89 / peak, n = parts.length * SEC * SR, data = Buffer.alloc(44 + n * 4);
data.write('RIFF', 0); data.writeUInt32LE(36 + n * 4, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
data.writeUInt16LE(1, 20); data.writeUInt16LE(2, 22); data.writeUInt32LE(SR, 24); data.writeUInt32LE(SR * 4, 28);
data.writeUInt16LE(4, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(n * 4, 40);
let o = 44, at = 0;
for(const [name, m, db] of parts){
  console.log(String(at).padStart(3) + ' s  ' + (db + 20 * Math.log10(G)).toFixed(1).padStart(6) + ' dBFS  ' + name);
  const fl = Math.floor(0.3 * SR);
  for(let i = 0; i < m.L.length; i++){
    const f = Math.min(1, i / fl, (m.L.length - 1 - i) / fl);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, m.L[i] * G * f)) * 32767), o);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, m.R[i] * G * f)) * 32767), o + 2); o += 4;
  }
  at += SEC;
}
fs.writeFileSync(out, data);
