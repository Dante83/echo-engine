//render-recipes — render recipes to WAV files exactly as the bench's "Render WAV" does
//(OfflineAudioContext stepped with suspend at the 25 Hz control rate, a-land's real wind field
//in "gusty" mode), so they can be measured beside real recordings
//(a-faraway-land for_claub/wind-audit/python/analyse.py).
//
//  node node/render-recipes.js OUTDIR [seconds=60] [meanMs=8] [gust=0.25] [ids...]

const fs = require('fs');
const path = require('path');
const { OfflineAudioContext } = require('node-web-audio-api');
const Echo = require('./load-core');
global.ALand = {};
require(path.resolve(__dirname, '../../../../a-faraway-land/src/js/core/wind-field.js'));

const [outDir, secsA, meanA, gustA, ...ids] = process.argv.slice(2);
const secs = +secsA || 60, mean = +meanA || 8, gust = gustA == null ? 0.25 : +gustA;
const T = Echo.core.texture, B = T.WindRecipe.bundle, SR = 48000;
const field = ALand.core.WindField.create({ state: () => ({ speedMs: mean, dirDeg: 270, turbulenceIntensity: gust,
  gustFactor: 1 + 3 * gust, turbulenceScaleM: 60 }) });

function wav32(buf){
  const n = buf.length, d = buf.getChannelData(0), out = Buffer.alloc(44 + n * 4);
  out.write('RIFF', 0); out.writeUInt32LE(36 + n * 4, 4); out.write('WAVE', 8); out.write('fmt ', 12);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(3, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(SR, 24);
  out.writeUInt32LE(SR * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(32, 34); out.write('data', 36);
  out.writeUInt32LE(n * 4, 40);
  for(let i = 0; i < n; i++) out.writeFloatLE(d[i], 44 + i * 4);
  return out;
}

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  for(const id of (ids.length ? ids : Object.keys(B.recipes))){
    const ctx = new OfflineAudioContext(1, SR * secs, SR);
    const v = new T.RecipeVoice(ctx, B.recipes[id], { destination: ctx.destination });
    //The whole gust curve scheduled up front (node-web-audio-api panics on offline suspend()).
    for(let t = 0; t < secs; t += 0.04) v.update({ U: field.windAt(0, 0, t).speed, Ufree: mean, gain: 1 }, t);
    const buf = await ctx.startRendering();
    fs.writeFileSync(path.join(outDir, 'synth-' + id + '.wav'), wav32(buf));
    console.log('rendered', id);
  }
  process.exit(0);
})();
