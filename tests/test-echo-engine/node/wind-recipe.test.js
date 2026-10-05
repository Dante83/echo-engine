//wind-recipe.test — the recipe laws, and what the graph actually renders from them.
//
//Two tiers in one file, on purpose:
//  · LAWS (pure WindRecipe): Strouhal pitch, onset, monotone level, the compression split, and
//    that nothing a slider or a JSON file can hand it turns into a NaN (a NaN reaching an
//    AudioParam throws inside the frame tick and silences the WHOLE soundscape — that has
//    happened once already).
//  · RENDERED (RecipeVoice through node-web-audio-api): sound comes out, the pitch really
//    rises, a "sharp" flutter really is more impulsive than a smooth one, and the modulators
//    can never fold the envelope through zero (the last model's "dripping" bug).
//
//⚠ What this cannot tell you is whether it sounds like WIND. That is the bench's job, and
//Dante's ears'. These tests only guarantee the knobs on the bench mean what they say.

const { OfflineAudioContext } = require('node-web-audio-api');
const Echo = require('./load-core');
const { test, ok, approx, eq, done } = require('./_runner');
const note = m => { if(process.env.WR_VERBOSE) console.log('      · ' + m); };

console.log('wind recipe / laws and rendered audio');

const T = Echo.core.texture;
const WR = T.WindRecipe;
const B = WR.bundle;
const SR = 44100;

// ── laws ────────────────────────────────────────────────────────────────────────────────

test('the shipped bundle is installed and every class resolves to a real recipe', () => {
  ok(B.recipes && Object.keys(B.recipes).length >= 10, 'bundle has its recipes');
  for(const cls of Object.keys(B.classes)){
    const r = WR.recipeFor(cls);
    ok(r && r.layers && r.layers.length, cls + ' resolves to a recipe with layers');
    ok(B.recipes[B.classes[cls]], cls + ' -> ' + B.classes[cls] + ' exists');
  }
  eq(WR.recipeFor('no-such-surface').id, 'default', 'an unknown class falls back to default');
});

test('Strouhal: a layer with a size doubles its pitch when the wind doubles', () => {
  const L = { dMm: 1.2 };
  const a = WR.fcOf(L, 5, B.refU), b = WR.fcOf(L, 10, B.refU);
  approx(a, 200 * 5 / 1.2, 1e-6, 'f = 200·U/dMm');
  approx(b / a, 2, 1e-9, 'linear in U');
  //and a fixed band with fcExp bends gently, not linearly
  const F = { fc: 300, fcExp: 0.3 };
  approx(WR.fcOf(F, B.refU, B.refU), 300, 1e-9, 'fixed fc sits at fc at refU');
  ok(WR.fcOf(F, 2 * B.refU, B.refU) < 450, 'fcExp 0.3 is gentler than Strouhal');
});

test('nothing a slider or a file can send produces a NaN', () => {
  const bad = [undefined, null, NaN, Infinity, -Infinity, 'x', -5, 0];
  const out = {};
  for(const r of Object.values(B.recipes)){
    for(const layer of r.layers){
      for(const U of bad.concat([1, 30])){
        for(const g of bad){
          WR.targets(layer, r, { U: U, Ufree: U, gain: g }, B, false, out);
          for(const k of ['amp', 'fc', 'q', 'rate', 'depth', 'cents', 'wobRate']){
            ok(Number.isFinite(out[k]), r.id + '/' + layer.id + ' ' + k + ' finite at U=' + U + ' gain=' + g);
          }
        }
      }
    }
  }
  //a hand-mangled layer, as the bench could produce mid-edit
  WR.targets({ dMm: 'abc', q: NaN, level: undefined, uExp: null, flutter: { depth: 2, rate: NaN } },
             {}, { U: 8 }, B, false, out);
  for(const k of Object.keys(out)) ok(Number.isFinite(out[k]), 'mangled layer ' + k + ' finite');
  approx(WR.ampOf({ level: 0 }, {}, { U: 0, gain: 1 }, B), 0, 0, 'no wind, no sound');
});

test('every layer of every recipe gets louder as the wind rises', () => {
  for(const r of Object.values(B.recipes)){
    for(const layer of r.layers){
      let prev = -1;
      for(let U = 0.5; U <= 25; U += 0.5){
        const a = WR.ampOf(layer, r, { U: U, Ufree: U, gain: 1 }, B);
        ok(a >= prev - 1e-12, r.id + '/' + layer.id + ' quieter at ' + U + ' m/s than below it');
        prev = a;
      }
    }
  }
});

test('onset: sand barely lifts in a breeze and takes off past its threshold', () => {
  const r = B.recipes.sand, grains = r.layers.find(l => l.onset > 0);
  const at = U => WR.ampOf(grains, r, { U: U, Ufree: U, gain: 1 }, B);
  ok(at(3) === 0, 'no saltation at 3 m/s');
  //Assert the GATE, not a loudness ratio — the width is a tuning choice the bench owns.
  approx(WR.onset(grains.onset + grains.onsetWidth / 2 + 0.01, grains.onset, grains.onsetWidth), 1, 1e-9, 'fully on above the band');
  ok(at(5) < at(10) / 3, 'and still well below full inside the band');
});

test('compression: the weather is tamed, the local differences are not', () => {
  const layer = { level: 0, uExp: 3 }, r = {};
  const amp = (U, Uf) => WR.ampOf(layer, r, { U: U, Ufree: Uf, gain: 1 }, B);
  //a hollow at half the free-stream speed keeps the FULL physical exponent
  approx(amp(4, 8) / amp(8, 8), Math.pow(0.5, 3), 1e-9, 'local deficit at the full U^3');
  //doubling the WEATHER only raises it by p·compress
  approx(amp(16, 16) / amp(8, 8), Math.pow(2, 3 * B.compress), 1e-9, 'global at U^(p·compress)');
});

test('recipe.gust scales the local swing and leaves the weather alone', () => {
  const layer = { level: 0, uExp: 3 };
  const amp = (r, U, Uf) => WR.ampOf(layer, r, { U: U, Ufree: Uf, gain: 1 }, B);
  approx(amp({ gust: 0.5 }, 4, 8) / amp({ gust: 0.5 }, 8, 8), Math.pow(0.5, 1.5), 1e-9, 'half the gust exponent');
  approx(amp({ gust: 0.5 }, 16, 16) / amp({ gust: 0.5 }, 8, 8), Math.pow(2, 3 * B.compress), 1e-9, 'the weather term is untouched');
  approx(amp({}, 4, 8), amp({ gust: 1 }, 4, 8), 1e-12, 'default is 1');
});

test('shelter keeps full physics even when a recipe softens its gusts', () => {
  const layer = { level: 0, uExp: 3 }, r = { gust: 0.5 };
  const amp = d => WR.ampOf(layer, r, Object.assign({ gain: 1, Ufree: 8 }, d), B);
  approx(amp({ U: 4, Umean: 4 }) / amp({ U: 8, Umean: 8 }), Math.pow(0.5, 3), 1e-9, 'a hollow at half speed: the full U^3');
  approx(amp({ U: 4, Umean: 8 }) / amp({ U: 8, Umean: 8 }), Math.pow(0.5, 1.5), 1e-9, 'a lull to half speed: softened by gust');
});

test('a world\'s recipes merge OVER the defaults, by id', () => {
  const saved = JSON.stringify(WR.bundle);
  const palm = { id: 'palm', name: 'World palm', layers: [{ level: -3, uExp: 2 }] };
  WR.merge({ recipes: { palm: palm, bogus: { id: 'bogus' } }, classes: { gravel: 'sand' }, compress: 0.6 });
  ok(WR.recipeFor('palm') === palm, 'the world\'s palm wins');
  ok(WR.recipeFor('broadleaf').layers.length > 2, 'every recipe it did not name is still echo\'s');
  eq(WR.bundle.classes.gravel, 'sand', 'classes remap key by key');
  ok(WR.bundle.classes.grass === 'grass', 'and the rest stay');
  eq(WR.bundle.recipes.bogus, undefined, 'a recipe with no layers is refused');
  eq(WR.bundle.compress, 0.6, 'compress is taken');
  WR.install(JSON.parse(saved));
});

test('solo and mute are honoured', () => {
  const r = { layers: [{ level: 0, uExp: 1 }, { level: 0, uExp: 1, solo: true }, { level: 0, uExp: 1, mute: true }] };
  const out = {}, s = WR.soloing(r);
  ok(s, 'a soloed layer is noticed');
  WR.targets(r.layers[0], r, { U: 8 }, B, s, out); eq(out.amp, 0, 'un-soloed layer silent');
  WR.targets(r.layers[1], r, { U: 8 }, B, s, out); ok(out.amp > 0, 'soloed layer plays');
  WR.targets(r.layers[2], r, { U: 8 }, B, false, out); eq(out.amp, 0, 'muted layer silent');
});

// ── rendered ────────────────────────────────────────────────────────────────────────────

async function render(recipe, drv, seconds){
  const ctx = new OfflineAudioContext(1, Math.floor(SR * (seconds || 1)), SR);
  const v = new T.RecipeVoice(ctx, recipe, { destination: ctx.destination, tau: 0.005 });
  v.update(drv);
  const buf = await ctx.startRendering();
  return { d: buf.getChannelData(0), v };
}
function rms(d, from){ let s = 0, n = 0; for(let i = from || 0; i < d.length; i++){ s += d[i] * d[i]; n++; } return Math.sqrt(s / n); }
const SKIP = Math.floor(0.05 * SR);   //past the setTargetAtTime glide

test('the modulators can never fold the envelope through zero (m ≥ -1, mean 0)', () => {
  const ctx = new OfflineAudioContext(1, 128, SR);
  for(let q = 0; q <= 10; q++){
    const d = T.RecipeVoice.modulator(ctx, q / 10).getChannelData(0);
    let mn = Infinity, s = 0;
    for(let i = 0; i < d.length; i++){ if(d[i] < mn) mn = d[i]; s += d[i]; }
    ok(mn >= -1 - 1e-6, 'sharp ' + q / 10 + ' minimum ' + mn.toFixed(4) + ' would fold the envelope');
    approx(s / d.length, 0, q ? 0.02 : 0.05, 'sharp ' + q / 10 + ' modulator is centred');
  }
});

test('every shipped recipe renders finite, audible sound', async () => {
  for(const r of Object.values(B.recipes)){
    const { d } = await render(r, { U: 12, Ufree: 12, gain: 1 }, 0.4);
    let finite = true; for(let i = 0; i < d.length; i++) if(!Number.isFinite(d[i])){ finite = false; break; }
    ok(finite, r.id + ' renders finite samples');
    const v = rms(d, SKIP);
    note(r.id.padEnd(10) + ' rms ' + v.toExponential(2));
    ok(v > 1e-4, r.id + ' is audible at 12 m/s (rms ' + v.toExponential(2) + ')');
    ok(v < 1, r.id + ' does not clip at 12 m/s (rms ' + v.toFixed(3) + ')');
  }
});

test('a muted recipe renders silence (the negative control)', async () => {
  const r = JSON.parse(JSON.stringify(B.recipes.grass));
  r.layers.forEach(l => { l.mute = true; });
  const { d } = await render(r, { U: 12, gain: 1 }, 0.3);
  ok(rms(d, SKIP) < 1e-6, 'all layers muted → nothing');
});

test('the pine really sings higher in a gale (rendered, not computed)', async () => {
  const r = JSON.parse(JSON.stringify(B.recipes.conifer));
  const tone = r.layers.find(l => l.filter === 'bandpass' && l.dMm > 0);
  r.layers.forEach(l => { l.solo = l === tone; if(l.wobble) l.wobble.cents = 0; });
  //Welch-averaged power at log-spaced frequencies, 3-bin smoothed; the PEAK is the tone.
  //(Zero crossings undercount it: a Q 1.6 band's upper skirt pulls them all toward the top.)
  const peak = d => {
    const N = 2048, F = [];
    for(let k = 0; k < 64; k++) F.push(150 * Math.pow(2, k / 8));
    const P = new Float64Array(F.length);
    for(let s0 = SKIP; s0 + N <= d.length; s0 += N){
      for(let k = 0; k < F.length; k++){
        const w = 2 * Math.PI * F[k] / SR; let re = 0, im = 0;
        for(let i = 0; i < N; i++){ const h = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N), x = d[s0 + i] * h; re += x * Math.cos(w * i); im -= x * Math.sin(w * i); }
        P[k] += re * re + im * im;
      }
    }
    let best = 1;
    for(let k = 1; k < F.length - 1; k++) if(P[k - 1] + P[k] + P[k + 1] > P[best - 1] + P[best] + P[best + 1]) best = k;
    return F[best];
  };
  const a = peak((await render(r, { U: 5, gain: 1 }, 0.8)).d);
  const b = peak((await render(r, { U: 15, gain: 1 }, 0.8)).d);
  note('spectral peak 5 m/s ' + a.toFixed(0) + ' Hz → 15 m/s ' + b.toFixed(0) + ' Hz (Strouhal: ' +
       (200 * 5 / tone.dMm).toFixed(0) + ' → ' + (200 * 15 / tone.dMm).toFixed(0) + ')');
  ok(b / a > 2.2 && b / a < 4, 'tripling the wind triples the pitch, near enough (' + (b / a).toFixed(2) + '×)');
  ok(Math.abs(Math.log2(a / (200 * 5 / tone.dMm))) < 0.5, 'and the peak sits where Strouhal puts it');
});

test('a sharp flutter is more impulsive than a smooth one (envelope kurtosis)', async () => {
  const mk = sharp => ({ layers: [{ noise: 'pink', filter: 'bandpass', fc: 2000, q: 0.7, level: -6, uExp: 1,
                                    flutter: { rate: 10, rateExp: 0, depth: 0.95, sharp: sharp } }] });
  //200 Hz envelope follower — a 30 Hz one eats a 10–25 Hz flutter lobe (the last model's trap)
  const kurt = d => {
    const a = Math.exp(-2 * Math.PI * 200 / SR); let e = 0; const env = [];
    for(let i = 0; i < d.length; i++){ e = a * e + (1 - a) * Math.abs(d[i]); if(i > SKIP && i % 16 === 0) env.push(e); }
    const m = env.reduce((s, x) => s + x, 0) / env.length;
    let m2 = 0, m4 = 0; for(const x of env){ const z = x - m; m2 += z * z; m4 += z * z * z * z; }
    m2 /= env.length; m4 /= env.length;
    return m4 / (m2 * m2);
  };
  const smooth = kurt((await render(mk(0), { U: 8, gain: 1 }, 3)).d);
  const sharp  = kurt((await render(mk(1), { U: 8, gain: 1 }, 3)).d);
  note('envelope kurtosis smooth ' + smooth.toFixed(2) + '  sharp ' + sharp.toFixed(2));
  ok(sharp > smooth * 1.5, 'sharp ' + sharp.toFixed(2) + ' vs smooth ' + smooth.toFixed(2));
});

test('a live edit that changes a layer\'s shape rebuilds only that layer', async () => {
  const ctx = new OfflineAudioContext(1, 4410, SR);
  const r = JSON.parse(JSON.stringify(B.recipes.grass));
  const v = new T.RecipeVoice(ctx, r, { destination: ctx.destination });
  const before = v.layers.slice();
  r.layers[1].noise = 'pink';            //a colour change needs a new carrier source
  r.layers[0].fc = 400;                  //a frequency change is only a glide
  v.update({ U: 8, gain: 1 });
  ok(v.layers[0] === before[0], 'the edited-in-place layer kept its nodes');
  ok(v.layers[1] !== before[1], 'the recoloured layer was rebuilt');
  ok(v.layers[2] === before[2], 'the untouched layer kept its nodes');
  r.layers.pop(); v.update({ U: 8, gain: 1 });
  eq(v.layers.length, 2, 'a removed layer is dropped');
  v.stop();
});

done();
