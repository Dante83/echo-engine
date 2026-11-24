//breakwater/clips/make-clips.js — the RECORDED WATER BEDS: cut, encode and grain-analyse each recording.
//
//   node make-clips.js [sources.json …]   (needs ffmpeg on PATH; several files merge into one manifest)
//
//LOOP CLIPS (`loop: true`, WaterSounds/export_echo.py → watersounds.json): already seamless loops whose
//structure is the sound, played straight through by the bank (not a grain walk). No fades, no grain map.
//
//For every clip in sources.json: cut `start`…`start+seconds` from the source, mono, 48 kHz, gently faded
//at both ends, encoded to AAC (.m4a — decodeAudioData reads it in every browser) at 96 kb/s into
//echo-engine/assets/water/<name>.m4a. Then the ENCODED file is decoded back and run through a-land's
//TextureAnalysis.analyseGrain (the same analysis the editor runs for wind beds), so the grain map matches
//the audio that ships: <name>.grain.json. Last, assets/water/water-clips.json, the manifest echo reads.
//
//The bank plays a clip as a GRAIN WALK (echo's GrainGraph): ~120 ms grains, half-overlapped, each next
//grain drawn from those that sound like what follows the current one. All of it real recording, never
//an audible loop.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '../../..'), OUT = path.join(ROOT, 'assets/water');
const LAND = path.resolve(ROOT, '../a-faraway-land/src/js/runtime/objects/TextureAnalysis.js');
const ALand = { runtime: {} };
new Function('ALand', 'window', fs.readFileSync(LAND, 'utf8'))(ALand, {});
const TA = ALand.runtime.TextureAnalysis;
if(!TA || !TA.analyseGrain) throw new Error('TextureAnalysis did not load from ' + LAND);
const SR = 48000;
const files = process.argv.length > 2 ? process.argv.slice(2) : [path.join(__dirname, 'sources.json')];
const src = { clips: {} }, srcDir = {};
for(const f of files){
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  for(const [k, v] of Object.entries(j.clips)){ src.clips[k] = v; srcDir[k] = path.dirname(path.resolve(f)); }
}
const manifest = { version: 1, sampleRate: SR, clips: {} };
fs.mkdirSync(OUT, { recursive: true });
for(const [name, c] of Object.entries(src.clips)){
  const m4a = path.join(OUT, name + '.m4a');
  const fade = Math.min(0.5, c.seconds / 10);
  const af = c.loop ? [] : ['-af', `afade=t=in:d=${fade},afade=t=out:st=${c.seconds - fade}:d=${fade}`];
  cp.execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(c.start), '-t', String(c.seconds), '-i', path.resolve(srcDir[name], c.source),
    '-ac', '1', '-ar', String(SR), ...af, '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', m4a]);
  const raw = cp.execFileSync('ffmpeg', ['-v', 'error', '-i', m4a, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  if(c.loop){
    let s = 0; for(let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
    manifest.clips[name] = { url: name + '.m4a', loop: true, seconds: +(pcm.length / SR).toFixed(2),
      rmsDb: +(10 * Math.log10(s / pcm.length)).toFixed(1), source: c.credit, license: c.license, ship: c.license === 'CC0' };
    console.log(name.padEnd(18), (fs.statSync(m4a).size / 1024).toFixed(0).padStart(5) + ' kB', '  loop', manifest.clips[name].rmsDb + ' dBFS', c.license);
    continue;
  }
  const g = TA.analyseGrain(pcm, SR, {});
  if(!g) throw new Error(name + ': too short for a grain graph');
  fs.writeFileSync(path.join(OUT, name + '.grain.json'), JSON.stringify(TA.serialize(g)));
  let s = 0; for(let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
  manifest.clips[name] = { url: name + '.m4a', grain: name + '.grain.json', seconds: +(pcm.length / SR).toFixed(2),
    rmsDb: +(10 * Math.log10(s / pcm.length)).toFixed(1), grains: g.count,
    source: c.credit, license: c.license, ship: c.license === 'CC0' };
  console.log(name.padEnd(14), (fs.statSync(m4a).size / 1024).toFixed(0).padStart(5) + ' kB', String(g.count).padStart(5) + ' grains', manifest.clips[name].rmsDb + ' dBFS', c.license);
}
fs.writeFileSync(path.join(OUT, 'water-clips.json'), JSON.stringify(manifest, null, 1));
console.log('wrote ' + path.relative(process.cwd(), path.join(OUT, 'water-clips.json')));
