//core/texture/Footstep — a footstep, synthesised from what the foot and the ground are made of.
//
//WHY SYNTHESIS. A footstep library is surfaces x gaits x footwear x body weights, and every one of them needs
//several takes or a walk turns into a drum machine. The world already knows what each surface IS (a-faraway-land's
//movement table: restitution, squish, sink depth, suction) and the walker knows its weight, its speed and whether
//it is wearing shoes. So, like WaterSplash and WindCreak, a step is synthesised once per kind into an AudioBuffer
//(a few variants each, seeded) and played as an ordinary one-shot. Recordings stay the better sound wherever
//someone has made one: callers use this where they have none.
//
//WHAT A STEP IS MADE OF: SHAPED NOISE, NOT TONES. The first version built hard floors from ringing modes and
//grains from tiny decaying sinusoids, and every one of them read as something else (Dante, 2026-11-03: "water
//dripping on hollow plastic", "a bamboo pipe", "an ice cube in a glass", "a candy wrapper", "chiptune sand",
//"boiling grease"). Ground does not ring: what a foot makes is AIR pushed out from under it, the GIVE of foot and
//ground spreading that out in time, and whatever the ground is made of moving (grit scraping, stones knocking,
//sand settling, leaves snapping, mud closing back). So every part below is filtered noise with an envelope;
//the only tones left are the ones that are really there: a wooden floor's flex, a creak, bubbles in mud and water.
//
//THE STEP. A foot does not land, it rolls: heel strike, roll, toe push-off, heelToToe apart (~110 ms walking,
//~45 ms running: forefoot first, push-off the stronger). Under it, the BODY: the walker's weight arriving through
//the leg as a low thud whose pitch falls and whose share grows with mass, and the AIR pushed out, more and lower
//for a bigger foot. The ATTACK is the give: a shoe on stone pushes the air out at once (under a millisecond), bare
//skin or a ground that yields spreads it over several (squish, moss, soft earth: slower still). A landing's impact
//speed sharpens the attack and adds energy; the walker's weight sets how much air moves.
//
//  hard      stone, rock, concrete, tile, ice: a deep, dry contact (no ring: a mountain does not resonate) and, in
//            shoes, the dust and grit of the sole scraping; barefoot, a low slap of escaping air and no high end.
//            Ice: as stone, smoother (no grit), with a faint liquid edge. Metal (a grate, a plate) does ring.
//  wood      a board FLEXES: a low, broad resonance under a softer contact, and now and then a creak, likelier the
//            heavier the walker.
//  granular  gravel: clean clicks of grit plus the lower knocks of bigger stones rolling. Sand: a hiss that keeps
//            re-settling after the foot has landed. Snow: a compression crunch, deeper and longer the further the
//            foot sinks. Leaves: crisp snaps of dry leaves breaking over a smooth paper-on-paper rustle.
//  soft      grass: the wisp of blades parting (smoother on bare skin); soil: a low, soft thud with a little
//            crumble; moss: almost nothing, it swallows the step; mud: the plunge, big low gloops of air escaping,
//            the mud closing back, and the suction as the foot lifts (stickier barefoot).
//  water     a puddle: a quick slap, discrete droplets, the water closing back. Little hiss.
//
//THE WORLD'S NUMBERS (spec.material, a-faraway-land's resolved movement struct, all optional) refine the class:
//restitution → how lively a hard floor's contact is, squish → how soft the attack, suction → mud's grip,
//sinkDepthM → how deep snow crunches. An unknown surface tag is classed from them.
//
//Pure: render() needs no Web Audio. footstepBuffer() wraps it in an AudioBuffer. LEVEL is the caller's: render()
//normalises to a 0.9 peak and level(spec) says how loud that step is next to others (surface, footwear, weight).

Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};

(function(W){

  var F = {};

  //surface tag → class (a-faraway-land's surfaceType set; 'default' is ordinary ground)
  F.CLASS = {
    rock: 'hard', stone: 'hard', ice: 'hard', metal: 'hard', tile: 'hard', concrete: 'hard',
    wood: 'wood',
    gravel: 'granular', sand: 'granular', snow: 'granular', foliage: 'granular', leaves: 'granular',
    grass: 'soft', soil: 'soft', moss: 'soft', mud: 'soft', default: 'soft', dirt: 'soft',
    water: 'water'
  };
  //How loud each kind of step is next to the others (a PEAK gain: every render is peak-normalised), for a 70 kg walker
  //in hard-soled shoes. Wood, gravel, snow, mud and water are what LISTENERS chose while walking: Turchet, Moffat,
  //Tajadura-Jimenez, Reiss & Stockman, "What do your footsteps sound like? An investigation on interactive footstep
  //sounds adjustment", Applied Acoustics 111 (2016) 77-85, Table 3: the mean peak level each was set to, re dress shoes
  //on concrete (= hard, 1.0): wood +0.9 dB, gravel +3.85, snow -4.2, mud -5.6, water -7.1. (Their spread between
  //listeners is wide, SD ~7-12 dB: these are means.) The rest were not in the study and keep their earlier values.
  //IN A WORLD (David, 2026-11-09: "the gravel and rocky bits often times are a bit loud in comparison and
  //distracting"): the study's listeners tuned steps while attending to nothing else; walking through a world they sit
  //under it. Gravel back to its level before the study (0.85, was the study's +3.85 dB), rock a touch under paving.
  //Then, in a desert world, gravel was still "way too loud compared to the others. It needs to be much softer": a dense
  //crunch carries far more energy than one thud at the same peak (measured, K-weighted, as a world plays it: gravel -20
  //LU, rock -23, sand -26, soil -29). 0.38 (-7 dB, ~-27 LU) was a touch far ("might be a little bit louder?"): 0.5,
  //~-25 LU, between rock and sand.
  var LEVEL = { hard: 1.0, rock: 0.8, wood: 1.11, metal: 1.0, gravel: 0.5, snow: 0.62, foliage: 0.75, leaves: 0.75, sand: 0.4,
                grass: 0.45, soil: 0.45, dirt: 0.45, default: 0.45, moss: 0.3, mud: 0.52, water: 0.44 };
  //A SOFT sole (trainers) next to a hard one on the same ground, from the same Table 3: much quieter on hard floors
  //(concrete -13.9 dB, wood -7.6), a little on aggregates (gravel -3.2, snow -1.4), no difference in mud or water.
  //how far under the mud the puddle's water sits (dB re the puddle's own profile)
  var MUD_WATER_DB = -15;
  //the ramped low-pass on that water: open at the impact, closing to (Hz)
  var MUD_SPLASH_OPEN = 7000, MUD_SPLASH_CLOSED = 1600;
  var SOFT_SOLE = { hard: 0.2, wood: 0.42, gravel: 0.69, snow: 0.85 };

  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function clamp(v, a, b){ return v < a ? a : (v > b ? b : v); }

  //A seeded generator, so a variant is the same sound every time it is rendered (mulberry32).
  F.rng = function(seed){
    var s = (seed >>> 0) || 1;
    return function(){
      s = (s + 0x6D2B79F5) >>> 0;
      var t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  //RBJ biquad, in place (the same filter WaterSplash uses).
  function biquad(d, sr, type, fc, q){
    var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), sw = Math.sin(w);
    var al = sw / (2 * q), b0, b1, b2, a0, a1, a2;
    if(type === 'lowpass'){ b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
    else if(type === 'highpass'){ b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
    else { b0 = al; b1 = 0; b2 = -al; }
    a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for(var i = 0; i < d.length; i++){
      var x = d[i], y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y; d[i] = y;
    }
  }

  //Shaped noise added into d at i0: len s, attack att s (the GIVE: how spread out the push is), then an
  //exponential decay. type/fc/q filter it; fc2 (optional) glides a band-pass's centre to fc2 (a squelch).
  //am (0..1) adds a granular flutter to the envelope (sand, a crunch), at amRate bumps per second.
  function noise(d, sr, i0, o, rnd){
    if(i0 >= d.length || i0 < 0) return;
    var n = Math.min(d.length - i0, Math.max(8, Math.floor(sr * o.len)));
    var b = new Float32Array(n), na = Math.max(1, Math.floor(sr * (o.att || 0.001)));
    for(var i = 0; i < n; i++) b[i] = rnd() * 2 - 1;
    if(o.fc2){
      //a sweep, its filter state KEPT (v7 restarted the filter every ~10 ms: each restart clicked, and soil's sweep
      //came out as gravel, David: "closer to gravel now?")
      glideBP(b, sr, o.fc, o.fc2, o.q || 0.7);
    } else {
      biquad(b, sr, o.type || 'lowpass', o.fc, o.q || 0.7);
      if(o.steep) biquad(b, sr, o.type || 'lowpass', o.fc, o.q || 0.7);   //twice: 24 dB/octave skirts, a grain stays in its band
      if(o.hp) biquad(b, sr, 'highpass', o.hp, 0.7);
    }
    var am = o.am || 0, rate = o.amRate || 120, flutter = 1, target = 1, prevT = 1, step = Math.max(1, Math.floor(sr / rate));
    var decay = o.decay || 5;
    for(i = 0; i < n; i++){
      if(am && i % step === 0){ prevT = target; target = 1 - am + am * 2 * rnd(); }
      if(o.smooth && am){ flutter = prevT + (target - prevT) * ((i % step) / step); }
      else{ flutter += (target - flutter) * 0.02; }
      var env = i < na ? i / na : Math.exp(-decay * (i - na) / Math.max(1, n - na));
      d[i0 + i] += o.amp * b[i] * env * flutter;
    }
  }

  //A damped sinusoid (a board's flex, a body thump, a bubble) added into d at i0. rise: relative glide per second.
  function ring(d, sr, i0, f, decay, amp, rise, ph0){
    if(i0 >= d.length || i0 < 0 || f >= sr * 0.45) return;
    var n = Math.min(d.length - i0, Math.ceil(sr * 6.9 / Math.max(decay, 1)));
    var ph = ph0 || 0;
    for(var i = 0; i < n; i++){
      var t = i / sr;
      ph += 2 * Math.PI * f * (1 + (rise || 0) * t) / sr;
      d[i0 + i] += amp * Math.sin(ph) * Math.exp(-decay * t) * Math.min(1, i / (sr * 0.0015));
    }
  }
  //A bubble (mud's gloop, a droplet): Minnaert pitch for radius r (m), van den Doel's damping, rising as it rises.
  function bubble(d, sr, i0, r, amp, rnd, rise){
    var f0 = 3 / r, damp = 0.13 * f0 + 0.0072 * Math.pow(f0, 1.5);
    ring(d, sr, i0, f0, damp, amp, rise != null ? rise : 0.1 + 0.1 * rnd(), rnd() * 6.283);
  }
  //A creak: stick-slip, a train of tiny jerks at a slowly wandering rate, through the board's band.
  function creak(d, sr, i0, len, rate, fc, amp, rnd){
    var n = Math.min(d.length - i0, Math.floor(sr * len));
    if(n < 32) return;
    var c = new Float32Array(n), t = 0, r = rate;
    while(t < n){
      c[t] += (0.6 + 0.4 * rnd()) * (rnd() < 0.5 ? 1 : -1);
      r *= 1 + (rnd() - 0.5) * 0.08;
      t += Math.max(1, Math.floor(sr / r));
    }
    biquad(c, sr, 'bandpass', fc, 4);
    for(var i = 0; i < n; i++){ d[i0 + i] += amp * c[i] * Math.sin(Math.PI * i / n); }
  }
  //Clean grit: `count` short noise clicks spread by the foot's pressure (heel crowd, toe crowd).
  function clicks(d, sr, i0, iT, count, o, rnd){
    for(var j = 0; j < count; j++){
      var atToe = rnd() < o.toeShare;
      var t = (-Math.log(1 - rnd() * 0.97)) * o.spread;
      var at = (atToe ? iT : i0) + Math.floor(sr * t);
      var fc = o.f0 + (o.f1 - o.f0) * rnd();
      noise(d, sr, at, { len: o.ms0 / 1000 + (o.ms1 - o.ms0) / 1000 * rnd(), att: 0.0002, amp: o.amp * (0.3 + 0.7 * rnd()) * (atToe ? o.toeA : 1),
        type: 'bandpass', fc: fc, q: o.q, decay: 4, steep: o.steep }, rnd);
    }
  }

  //A band-pass whose centre glides from f0 to f1 over the buffer, its state kept (no restarts: restarting a filter
  //every block clicks, and a train of clicks is fizz). In place.
  function glideBP(x, sr, f0, f1, q){
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0, b2, a1, a2, n = x.length;
    for(var i = 0; i < n; i++){
      if(i % 32 === 0){
        var w = 2 * Math.PI * clamp(f0 * Math.pow(f1 / f0, i / n), 20, sr * 0.45) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al;
        b0 = al / a0; b2 = -al / a0; a1 = -2 * Math.cos(w) / a0; a2 = (1 - al) / a0;
      }
      var xi = x[i], y = b0 * xi + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y; x[i] = y;
    }
  }

  //A low-pass that RAMPS: open at fOpen from sample i0, closing toward fClosed with time constant tau (s), its state
  //kept (in place, 12 dB/oct). The splash's bright impact stays; what follows it gets duller and duller.
  function rampLP(x, sr, i0, fOpen, fClosed, tau){
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0, b0 = 0, b1 = 0, a1 = 0, a2 = 0, n = x.length, s0 = Math.max(0, i0 - 64);
    for(var i = s0; i < n; i++){
      if((i - s0) % 32 === 0){
        var t = Math.max(0, i - i0) / sr, fc = fClosed + (fOpen - fClosed) * Math.exp(-t / tau);
        var w = 2 * Math.PI * clamp(fc, 20, sr * 0.45) / sr, cw = Math.cos(w), al = Math.sin(w) / (2 * 0.707), a0 = 1 + al;
        b0 = (1 - cw) / 2 / a0; b1 = (1 - cw) / a0; a1 = -2 * cw / a0; a2 = (1 - al) / a0;
      }
      var xi = x[i], y = b0 * xi + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y; x[i] = y;
    }
  }

  //A CRACK in ice (any brittle sheet): a SNAP. Brittle fracture is broadband and over in a few ms, a dry "tk" like a
  //twig, with the sheet knocking dully under it. Not a tone and not a glide: v6's falling sines were "a space phaser
  //from the 70s", v7's falling narrow band "grinding gears on a music box". size 0..1: bigger, duller, more knock.
  function crack(d, sr, i0, size, amp, rnd){
    if(i0 >= d.length || i0 < 0) return;
    noise(d, sr, i0, { len: 0.002 + 0.004 * size, att: 0.0001, amp: amp, type: 'bandpass', fc: (2600 + 1400 * rnd()) * (1 - 0.35 * size), q: 0.45, decay: 6 }, rnd);
    noise(d, sr, i0, { len: 0.0012, att: 0.0001, amp: 0.4 * amp, type: 'highpass', fc: 3000, decay: 6 }, rnd);
    noise(d, sr, i0, { len: 0.02 + 0.03 * size, att: 0.001, amp: (0.3 + 0.5 * size) * amp, type: 'lowpass', fc: 380 - 120 * size, decay: 6 }, rnd);
  }

  //--- STEP PROFILES: surfaces learned from recordings (core/texture/footstep-profiles, baked by
  //for_claub/footstep-demo/bake-profiles.py (local, not in git)). v4 fitted each surface to one number, its A-weighted centroid, and lost the
  //rest (David: stone "wet meat", bare feet "palm fronds", mud "a skin drum"). A profile is the recording's whole
  //shape: 27 third-octave bands x 2.5 ms frames, median over many steps. It is rendered by shaping FRESH noise, band
  //by band, to follow it, so every step is new and none is the recording.
  function decodeB64(str){
    if(typeof atob === 'function'){
      var bin = atob(str), a = new Int8Array(bin.length);
      for(var i = 0; i < bin.length; i++){ a[i] = (bin.charCodeAt(i) << 24) >> 24; }
      return a;
    }
    return new Int8Array(Buffer.from(str, 'base64'));
  }
  function profileOf(id){
    var P = W.FOOTSTEP_PROFILES, p = P && P[id];
    if(!p) return null;
    if(!p._db){ p._db = decodeB64(p.db); }
    return p;
  }
  //Render profiles (summed in power: [[profile, gain dB], ...]) into d from sample `at` (the impact; the profile's
  //10 ms lead-in comes before it). o: { stretch (time), tilt(fHz) -> dB, jitter (0..1 of the step-to-step spread,
  //capped 4 dB), amp }.
  function profileStep(d, sr, at, list, o, rnd){
    var B = W.FOOTSTEP_PROFILE_BANDS, hopS = W.FOOTSTEP_PROFILE_HOP || 0.0025, nb = B.length;
    var stretch = o.stretch || 1, hop = sr * hopS * stretch, frames = 0;
    list.forEach(function(e){ frames = Math.max(frames, e[0].frames); });
    var start = Math.round(at - 0.01 * sr * stretch), len = Math.min(d.length - Math.max(start, 0), Math.ceil(frames * hop));
    if(len <= 32) return;
    //per-band variation this step: random, smoothed across neighbouring bands, scaled to how much that band varied
    var jit = [], raw = [];
    for(var b = 0; b < nb; b++){ raw.push((rnd() * 2 - 1) * 1.7); }
    for(b = 0; b < nb; b++){
      var sm = (raw[Math.max(0, b - 1)] + 2 * raw[b] + raw[Math.min(nb - 1, b + 1)]) / 4;
      var sp = 0; list.forEach(function(e){ sp = Math.max(sp, e[0].spread[b] || 0); });
      jit.push(sm * Math.min(4, sp * 0.25) * (o.jitter == null ? 1 : o.jitter));
    }
    var x = new Float32Array(len), env = new Float32Array(frames + 2);
    for(b = 0; b < nb; b++){
      var fc = B[b];
      if(fc > sr * 0.42) continue;
      var g = jit[b] + (o.tilt ? o.tilt(fc) : 0), any = false;
      for(var f = 0; f < frames; f++){
        var pw = 0;
        for(var q = 0; q < list.length; q++){
          var pr = list[q][0];
          if(f < pr.frames){ pw += Math.pow(10, (pr._db[f * nb + b] + list[q][1] + g) / 10); }
        }
        env[f] = Math.sqrt(pw);
        if(env[f] > 1e-4) any = true;
      }
      if(!any) continue;
      //o.lowSharpen (dB per ms, at 150 Hz, none from 600 Hz): the bake measured each band through a third-octave filter,
      //and a band that narrow at 200 Hz (~46 Hz) responds over ~20-40 ms: it SMEARED the low bands' decays. The stone
      //profile's 200-250 Hz fall 20 dB in 33-35 ms where every real step does it in 17-22 ms (tmp ring.py), and a low-mid
      //that hangs on is "hollow, like wood" (David, v18). After each low band's peak, give the speed back.
      if(o.lowSharpen && fc < 600){
        var cS = o.lowSharpen * Math.min(1, (600 - fc) / 450), fpk = 0, e0 = 0, e1 = 0;
        for(f = 0; f < frames; f++){ e0 += env[f] * env[f]; if(env[f] > env[fpk]) fpk = f; }
        for(f = fpk + 1; f < frames; f++){ env[f] *= Math.pow(10, -cS * (f - fpk) * hopS * 1000 * stretch / 20); }
        //the smear spread the band's energy out, it did not add any: keep it, gathered into the impact
        for(f = 0; f < frames; f++){ e1 += env[f] * env[f]; }
        var kS = e1 > 0 ? Math.sqrt(e0 / e1) : 1;
        for(f = 0; f < frames; f++){ env[f] *= kS; }
      }
      //a band of fresh noise at unit RMS. Above ~800 Hz a third-octave, filtered twice (24 dB/oct skirts: a grain stays
      //in its band). BELOW it, wide and gentle (Q 1.4, once): noise squeezed into a narrow LOW band is no longer noise
      //but a wobbling near-tone (~30 Hz wide at 200 Hz: it holds for ~30 ms), and a few of those at once are a hollow
      //box. Measured against the stone recording (David, v18: rock "sounds almost like wood ... a hollow echo", in shoes,
      //barefoot and ice): 150-700 Hz was 8 dB peakier than the real step (15.2 vs 7.2 dB) and 200-500 Hz rang ~2x as long.
      for(var i = 0; i < len; i++){ x[i] = rnd() * 2 - 1; }
      //(a wide band's skirts are shallow: the strong bass bands leaked up into 1-4 kHz, ~30 % brighter; a low-pass an
      //octave up keeps each one wide but closes its top)
      if(o.lowSharpen && fc < 400){ biquad(x, sr, 'bandpass', fc, 1.4); biquad(x, sr, 'lowpass', fc * 2, 0.7); }   //(hard-ground profiles only: gravel and puddles were approved as they are)
      else if(o.lowSharpen && fc < 800){ biquad(x, sr, 'bandpass', fc, 2.6); biquad(x, sr, 'lowpass', fc * 2, 0.7); }
      else { biquad(x, sr, 'bandpass', fc, 4.3); biquad(x, sr, 'bandpass', fc, 4.3); }
      var ss = 0; for(i = 0; i < len; i++){ ss += x[i] * x[i]; }
      var norm = ss > 0 ? 1 / Math.sqrt(ss / len) : 0;
      for(i = 0; i < len; i++){
        var ff = i / hop, f0 = Math.floor(ff), t = ff - f0;
        var a = env[f0] + (env[Math.min(f0 + 1, frames - 1)] - env[f0]) * t;
        if(o.fadeAt && i > o.fadeAt){ a *= Math.exp(-(i - o.fadeAt) / (sr * 0.02)); }   //the room's tail: echo adds the world's own
        var j = start + i;
        if(j >= 0 && j < d.length){ d[j] += (o.amp || 1) * a * x[i] * norm; }
      }
    }
  }

  //The class of a surface: its tag, else what its movement numbers say it is.
  F.classify = function(surface, m){
    if(F.CLASS[surface]) return F.CLASS[surface];
    m = m || {};
    if(num(m.suction, 0) > 0.3 || num(m.squish, 0) > 0.5) return 'soft';
    if(num(m.restitution, 0) > 0.25 && num(m.squish, 0) < 0.1) return 'hard';
    if(num(m.sinkDepthM, 0) > 0.01) return 'granular';
    return 'soft';
  };

  //How loud this step is next to others: the surface, bare skin on a hard floor (quiet), the walker's weight
  //(more mass, more air moved), a landing (by its impact speed).
  F.level = function(spec){
    spec = spec || {};
    var s = spec.surface, c = F.classify(s, spec.material);
    var l = LEVEL[s] != null ? LEVEL[s] : (LEVEL[c] != null ? LEVEL[c] : 0.45);
    if(spec.shod !== false && spec.sole === 'soft'){ var ss = SOFT_SOLE[s] != null ? SOFT_SOLE[s] : SOFT_SOLE[c]; if(ss != null){ l *= ss; } }
    if((c === 'hard' || c === 'wood') && spec.shod === false) l *= (c === 'hard' ? 0.24 : 0.6);   //(0.3 in v18-v19; v19: "a little softer")   //(on hard ground -10.5 dB: between hard soles and trainers (-13.9, Turchet et al. 2016), David v17: "barefoot should be softer"; it carries a slap trainers don't. 0.45 + no slap was "super quiet", v8)
    if(s === 'grass' && spec.shod === false) l *= 1.1;
    //(David, in a world: "our footsteps sound loud without shoes"): until now a bare foot was quieter only on hard
    //ground and wood; on loose and soft ground too it has no edge to strike with
    if(spec.shod === false && c !== 'hard' && c !== 'wood' && c !== 'water' && s !== 'mud') l *= 0.75;   //(barefoot grass is sand's old fuzz now: sand's level, 0.5)
    l *= Math.pow(clamp(num(spec.massKg, 70), 10, 400) / 70, 0.4);
    if(spec.kind === 'land') l *= 0.9 + 0.12 * clamp(num(spec.impactMS, 4), 0, 12);
    return l;
  };

  //spec: { surface: animTag, material: movement struct?, massKg = 70, speed (m/s) = 1.4, shod = true,
  //        kind: 'step' | 'land', impactMS (land), seed }. Returns a Float32Array normalised to a 0.9 peak.
  F.render = function(sr, spec, rng){
    spec = spec || {};
    var rnd = rng || (spec.seed != null ? F.rng(spec.seed) : Math.random);
    var surface = spec.surface || 'default', m = spec.material || {};
    //MUD PLAYS AS DIRT (2026-11-09). Twenty-odd tries at a mud synth (noise profiles, a voice-like squelch, bubble
    //gurgles, Turchet's wet grains, layered and ramped splashes) never quite became mud to David's ear, and nothing
    //published does better (Turchet's own mud scored ~2/10 as mud). So by default a step in mud is a step on soil
    //(David: soil "Good"), at mud's level; a recording of mud in the Sounds tab overrides it as always. The mud synth
    //stays for the next attempt: spec.mudStyle = 'wet' (v23, see for_claub/footstep-demo/NOTES.md (local, not in git)).
    if(surface === 'mud' && spec.mudStyle !== 'wet'){ surface = 'soil'; m = {}; }
    var cls = F.classify(surface, m);
    var mass = clamp(num(spec.massKg, 70), 10, 400), k = mass / 70, speed = clamp(num(spec.speed, 1.4), 0, 12);
    var shod = spec.shod !== false, land = spec.kind === 'land', impact = clamp(num(spec.impactMS, 4), 0, 15);
    //what the shoe's sole is: 'hard' (leather, heels, boots: a crisp click on stone) or 'soft' (trainers, rubber:
    //a dull tock). Two of Dante's stone recordings are one each (2026-11-03): a hard sole indoors, A-weighted
    //centroid ~5.9 kHz, 2-8 kHz carrying ~72 %; a soft one ~950 Hz, 250 Hz-2 kHz.
    var hardSole = shod && spec.sole !== 'soft';
    var running = speed > 2.6;
    var squish = clamp(num(m.squish, cls === 'soft' ? 0.3 : 0), 0, 1);
    var rest = clamp(num(m.restitution, 0.35), 0, 1);
    var suction = clamp(num(m.suction, surface === 'mud' ? 0.8 : 0), 0, 1) * (shod ? 1 : 1.3);
    var sink = clamp(num(m.sinkDepthM, surface === 'snow' ? 0.3 : 0), 0, 0.6);

    //the roll: heel, then toe
    var h2t = land ? 0.02 : clamp(0.13 - 0.03 * speed, 0.04, 0.12);
    var heelA = running ? 0.7 : 1, toeA = land ? 0.7 : (running ? 1 : 0.45);
    //THE GIVE: how spread out the push of air is. A shoe on stone: instant. Skin, a yielding ground, a heavier
    //(softer-landing, larger) foot: spread. A hard landing sharpens it again.
    var give = (shod ? 0.0007 : 0.006) + 0.012 * squish + 0.0015 * (k - 1);
    if(land) give /= 1 + 0.15 * impact;
    give = clamp(give, 0.0004, 0.03);
    var punch = (land ? 0.7 + 0.1 * impact : 0.8 + 0.12 * speed);
    var tail = { hard: 0.12, wood: 0.3, granular: 0.3, soft: 0.22, water: 0.4 }[cls];
    if(surface === 'mud') tail = 0.6;
    if(surface === 'sand') tail = 0.4;
    if(surface === 'ice') tail = 0.5;
    if(surface === 'snow') tail += 0.4 * sink;
    if(surface === 'metal') tail = 0.5;
    //SURFACES WITH A RECORDING: the profile is the step (see profileStep). Footwear picks which recording; the rest
    //(weight, pace, a landing) bends it: time stretch, a low tilt.
    var plist = null, pid = function(id, g){ var pr = profileOf(id); return pr ? [pr, g || 0] : null; };
    if(surface === 'stone' || surface === 'rock' || surface === 'concrete'){
      //Shoes on stone: David's first stone recording (a shoe on rock, the low dull tock); a hard sole adds a little of
      //the indoor recording's click. Barefoot: a child running barefoot on stone (a low thud with a slap in it).
      plist = shod ? (hardSole ? [pid('stone_soft'), pid('stone_hard', -22)] : [pid('stone_soft')]) : [pid('stone_soft')];
      //barefoot: the SAME recording as shoes, softened (David, v7: shoes on stone "could work as barefoot ... the two
      //shouldn't be this much apart"). The barefoot recordings were "bigfoot" (v5), "a bag of ice" (v6); a synthesised
      //pat was "chopping wood" (v7).
    } else if(surface === 'tile' && hardSole){ plist = [pid('stone_hard')]; }
    else if(surface === 'gravel'){ plist = [pid('gravel')]; }
    //(mud is NOT a profile any more: shaped noise made it fizz, v5. It is synthesised below.)
    else if(surface === 'ice'){ plist = [pid('stone_soft'), pid('stone_hard', -5)]; }   //ice: hard ground first (stone in shoes, "great"), harder and slicker so crisper; then its own sounds, below
    else if(surface === 'water'){ plist = [pid('water')]; }
    if(plist && plist.some(function(e){ return !e; })){ plist = null; }   //no profiles loaded: the synthesis below
    var stretch = 1;
    if(plist){
      var pg = plist[0][0].gait;
      stretch = (running && pg === 'walk' ? 0.8 : (!running && pg === 'run' ? 1.15 : 1)) * Math.pow(k, 0.1) * (land ? 0.9 : 1) * (0.95 + 0.1 * rnd());
      var pf = 0; plist.forEach(function(e){ pf = Math.max(pf, e[0].frames); });
      tail = pf * (W.FOOTSTEP_PROFILE_HOP || 0.0025) * stretch;
      if(/^(stone|rock|concrete|tile|gravel)$/.test(surface) || (!shod && (surface === 'wood' || surface === 'grass'))){ tail = Math.min(tail, 0.3 * stretch); }
      if(surface === 'grass') tail += 0.15;
      if(surface === 'water') tail = Math.max(tail, 0.55);
      if(surface === 'ice') tail = Math.max(tail, 0.45);   //room for the crackle's chain
    }
    var dur = h2t + tail + 0.04, n = Math.floor(sr * dur), d = new Float32Array(n);
    var i0 = Math.floor(sr * 0.004), iT = i0 + Math.floor(sr * h2t);

    //THE BODY: weight arriving through the leg (lower and fuller the heavier) and the air pushed out (more, lower).
    var fTh = clamp(105 * Math.pow(1 / k, 0.5), 45, 220);
    //NOT a ringing tone: a sine thump here was most of the energy (63-87 % in 63-125 Hz, ~40 ms) and read as
    //"meat dropped on a surface" and "hollow" soil. Measured on a real step on stone (Dante's CC0 recording) the
    //low end is a short push of noise: ~30 % below 250 Hz, gone within ~10 ms. A LANDING carries the body's real
    //weight, so it gets a fuller, longer low push (by impact speed).
    var bodyA = Math.pow(k, 0.8) * (cls === 'hard' ? 0.8 : (cls === 'granular' ? 0.15 : 0.6)) * punch;
    var earthy = surface === 'soil' || surface === 'default' || surface === 'dirt';
    if(!plist && cls !== 'wood'){   //(a profile carries its own body; wood has v2's, below)
      noise(d, sr, i0, { len: 0.024 + 0.006 * k, att: give * 1.5, amp: bodyA * heelA * (cls === 'hard' ? (shod ? 0.8 : 0.3) : (earthy ? 0.5 : (surface === 'mud' ? 0.3 : 1))), type: 'lowpass', fc: fTh * 2.4, decay: 6, steep: true }, rnd);
      if(toeA > 0.5) noise(d, sr, iT, { len: 0.015, att: give * 1.5, amp: bodyA * (shod || cls !== 'hard' ? 0.6 : 0.25) * toeA, type: 'lowpass', fc: fTh * 2.4, decay: 6 }, rnd);
    }
    if(land) noise(d, sr, i0, { len: 0.06 + 0.012 * impact, att: give * 2, amp: Math.pow(k, 1.0) * (1.1 + 0.25 * impact), type: 'lowpass', fc: fTh * 1.8, decay: 5, steep: true }, rnd);
    var fAir = clamp(480 * Math.pow(1 / k, 0.3), 200, 900) * (shod ? 1 : 0.7);
    var airA = Math.pow(k, 0.6) * punch;
    //BARE SKIN, measured (a child running barefoot on stone, walking barefoot on wood: CC0, Dante): not dull at all.
    //A bright SLAP of skin meeting the surface, 2-8 kHz carrying ~55-70 % of what is heard (A-weighted centroid
    //~2.7-3.6 kHz), its attack spread by the skin's give, over a small low push.
    //v6 (David): the barefoot PROFILES were "bigfoot" with their lows and "a bag of ice" without them: their texture
    //does not survive being remade as noise. So skin is synthesised again, as a PAT: flesh, not grit. A soft low push
    //(not a thump), the fleshy mid where most of it is, and a SHORT, quiet slap on top (v4's long bright slap was
    //"palm fronds"). Smooth: no flutter, nothing granular.
    var skin = function(at, a, bright, body){
      var att = clamp(give * 1.2, 0.003, 0.012), b = body == null ? 1 : Math.min(body, 1.3);
      noise(d, sr, at, { len: 0.045, att: att, amp: 0.55 * b * a * airA, type: 'lowpass', fc: 300 * Math.pow(1 / k, 0.2), decay: 6 }, rnd);
      noise(d, sr, at, { len: 0.035, att: att, amp: 0.6 * a * punch, type: 'bandpass', fc: 850 * Math.pow(1 / k, 0.1), q: 0.8, decay: 6 }, rnd);
      noise(d, sr, at, { len: 0.012, att: Math.min(att, 0.004), amp: 0.25 * a * punch, type: 'bandpass', fc: (bright || 2400) * 0.85 * Math.pow(1 / k, 0.15), q: 0.9, decay: 6 }, rnd);
    };

    if(plist){
      //weight: a heavier walker fuller and lower (+6 dB per doubling at the bottom, nothing above ~500 Hz); a landing
      //lower still; bare feet or soft soles on gravel a little duller
      var dull = surface === 'gravel' && (!shod || !hardSole) ? (shod ? -3 : -6) : 0;
      //A recording carries the ROOM it was made in, and echo-engine adds the world's own: the dry surfaces fade out
      //after the step itself (when that is, from the profile: ~-20 dB plus a margin). Mud and puddles keep their tails:
      //there the tail IS the pull-back and the splash.
      var DRY = { stone_soft: 0.07, stone_hard: 0.05, bare_stone: 0.12, bare_wood: 0.2, gravel: 0.14 };
      var dryS = null; plist.forEach(function(e){ for(var key in DRY){ if(profileOf(key) === e[0]){ dryS = Math.max(dryS || 0, DRY[key]); } } });
      var lively = (rest - 0.35) * 16;   //restitution: a lively floor brighter, a dead one duller (dB above 1 kHz)
      //BARE FEET: the barefoot recordings are dominated by lows (a child on stone 42 % in 80-125 Hz, on wood 88 % below
      //63 Hz) that read as the mic being bumped or the floor right at it, not as what is heard a few metres off (David,
      //v5: "bigfoot", "smacking the head of a microphone"): cut them below ~150 Hz (-15 dB, easing out by 300 Hz),
      //and add no weight lows on top.
      var bare = !shod;
      var hardP = plist.some(function(e){ return e[0] === profileOf('stone_soft') || e[0] === profileOf('stone_hard'); });
      //(barefoot on hard ground: NOT the shoe's recording, see the slap below)
      if(!(bare && cls === 'hard')) profileStep(d, sr, i0, plist, { stretch: stretch, jitter: 1, amp: punch, lowSharpen: hardP ? 1.0 : 0, fadeAt: dryS ? Math.round((dryS + 0.01) * sr * stretch) : 0,
         tilt: function(f){
        var low = f <= 120 ? 1 : (f >= 500 ? 0 : 1 - Math.log(f / 120) / Math.log(500 / 120));
        var hi = cls === 'hard' && f > 1000 ? lively * Math.min(1, Math.log2(f / 1000) / 2) : 0;
        if(bare){
          //skin is softer than a sole: the top eased off a little (from ~1 kHz, -4 dB by ~4 kHz; -9 by 2.8 kHz in v10 was
          //duller than skin), a lighter low end; and a softer ATTACK, below (v10: "sandal on stone? a bit softer, brighter")
          var soft = -1 * clamp(Math.log2(f / 1000) / 2, 0, 1);   //(v19: "a bit brighter": -1 dB, was -4)
          return 3 * Math.log2(k) * low - 2 * low + (land ? (2 + 0.5 * impact) * low : 0) + soft;
        }
        //a puddle's recording is mostly hiss up top (David, v5: "bright and noisy"): take ~16 dB off above 6 kHz (22 in v9: "a little more in the brighter tones", v9), easing in from 3.5 kHz
        var spray = surface === 'water' ? -16 * clamp(Math.log2(f / 3500) / Math.log2(6000 / 3500), 0, 1) : 0;
        return 6 * Math.log2(k) * low + (land ? (3 + 0.6 * impact) * low : 0) + (f > 2000 ? dull : 0) + hi + spray;
      } }, rnd);
      var P = 15;   //a layer added over a profile needs ~10-20x a plain noise() layer's amp to be heard next to it
      if(bare && cls === 'hard'){
        //v21: NO SHOE UNDER IT. Since v14 a bare foot was the shoe-on-stone recording eased in and softened, and from v18
        //the slap rode on top of it: "the slap sounds right for barefoot on rock, but the echo secondary sounds like a
        //shoe. So it's like foot-shoe, foot-shoe" (David, v20). Now: the slap, and under it only the weight and the air
        //pushed out from under the foot, soft and short (a low push, no tock, nothing after).
        noise(d, sr, i0, { len: 0.04 + 0.01 * k, att: 0.004, amp: 1.6 * P * Math.pow(k, 0.6) * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.3), decay: 6 }, rnd);
        noise(d, sr, i0, { len: 0.03, att: 0.003, amp: 0.3 * P * punch, type: 'bandpass', fc: 800, q: 0.8, decay: 6 }, rnd);   //the flesh between
        //THE SLAP (David, v17: "the skin itself makes that 'slap slap slap' against something like stone you won't get
        //with a shoe"). The weight lands soft (above, eased in), but the skin meets the stone all at once: a short, bright
        //smack (~2.4 kHz, a few ms, a sharp front), and the thin film of air between sole and stone squeezed out under it
        //(~1.2 kHz, a little longer). The child running barefoot on stone (CC0) carried ~55-70 % of what is heard in 2-8 kHz:
        //that is this slap. Lighter feet slap brighter.
        var fSl = 2900 * Math.pow(1 / k, 0.1) * (0.9 + 0.2 * rnd());   //(2.4 kHz in v18-v19; v19: "a bit brighter"; lighter feet less bright since v21: a child's "pip pip pip" mids were "a bit high")
        noise(d, sr, i0, { len: 0.006, att: 0.0003, amp: 0.9 * P * punch, type: 'bandpass', fc: fSl, q: 0.8, decay: 6 }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.0008), { len: 0.012, att: 0.001, amp: 0.6 * P * punch, type: 'bandpass', fc: fSl * 0.5, q: 1, decay: 6 }, rnd);
        //ONE impact, nothing after (David, v15: "I'm not sure we hear two distinct slaps on rock. It's just the impact of
        //the foot against it ... the rock itself [doesn't] resonate or grind. It's solid rock so the impact just gets
        //absorbed. It's just the air escaping"). v9-v13's hissing toe peel was the "dry", too-loud tail; v14's second
        //toe contact was a slap too many.
      }
      if(surface === 'ice'){
        //Ice has been a crunch (v5, "slush"), sine chirps (v6, "a 70s space phaser"), a gliding band (v7, "music box
        //gears"), snaps (v8, "kids' feet on rocks"), a hollow sheet (v9, "wood with bare feet overlaid"), and plain crisp
        //stone (v10, "just stone?"). v11: crisp stone plus what only ice has on top: a FROSTED skin of tiny crystals
        //crushing under the sole (a brief, very fine, very high crackle: shorter and far finer than snow's crunch, which
        //read as slush), the sole SKIDDING on the slick, and now and then a quiet snap. A recording would settle it.
        clicks(d, sr, i0, iT, 10 + Math.round(8 * rnd()),
          { toeShare: 0.35, toeA: toeA, spread: 0.012, f0: 4500, f1: 9500, ms0: 0.3, ms1: 0.8, q: 1.4, amp: 0.4 * P * punch, steep: true }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.008), { len: 0.05 + 0.02 * rnd(), att: 0.012, amp: 0.3 * P * punch, type: 'bandpass', fc: 3200 + 800 * rnd(), q: 0.9, decay: 4 }, rnd);   //the skid
        if(rnd() < 0.25){ crack(d, sr, i0 + Math.floor(sr * (0.02 + 0.08 * rnd())), 0.3 + 0.3 * rnd(), 0.5 * P * punch, rnd); }
        //(David, v11: "starting to sound like ice! Some of those cracks might want to CHAIN with a pause, like lightning
        //does"): on most steps the crackle runs on in bursts, each a small cluster of the same frost clicks, with pauses
        //between (30-110 ms, irregular), fading, sometimes led by a tiny snap: the fracture finding its way out
        if(rnd() < 0.7){
          var tCh = 0.03 + 0.04 * rnd(), aCh = 0.75;
          for(var ch = 0, nCh = 1 + Math.round(2.4 * rnd() * Math.min(1.3, k)); ch < nCh; ch++){
            tCh += 0.03 + 0.08 * rnd();
            var iCh = i0 + Math.floor(sr * tCh);
            if(rnd() < 0.4){ crack(d, sr, iCh, 0.15 + 0.2 * rnd(), 0.35 * aCh * P * punch, rnd); }
            clicks(d, sr, iCh, iCh, 4 + Math.round(6 * rnd()),
              { toeShare: 0, toeA: 1, spread: 0.006 + 0.006 * rnd(), f0: 4000, f1: 9000, ms0: 0.3, ms1: 0.8, q: 1.4, amp: 0.4 * aCh * P * punch, steep: true }, rnd);
            aCh *= 0.6 + 0.25 * rnd();
          }
        }
      }
      if(surface === 'water'){
        //what the hiss was standing in for: the SLAP of the sole on the surface, the water SLOSHING back round the foot,
        //and real DROPS coming down, each a small bubble whose pitch rises as it closes (r ~0.8-2.5 mm: ~1.2-3.7 kHz)
        noise(d, sr, i0, { len: 0.025, att: 0.001, amp: 0.35 * punch, type: 'bandpass', fc: 1100, q: 0.8, decay: 5 }, rnd);
        //(David, v7: "missing some of the lower and mid tones"): the foot PLUNGING in, water pushed aside (a low, soft
        //bloomp that grows with the walker), and the body of the splash in the mids
        noise(d, sr, i0, { len: 0.1 + 0.02 * k, att: 0.008, amp: 4 * Math.pow(k, 0.7) * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.2), decay: 5 }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.01), { len: 0.12, att: 0.015, amp: 4 * punch, type: 'bandpass', fc: 800, q: 0.6, decay: 4, am: 0.4, amRate: 50, smooth: true }, rnd);
        noise(d, sr, i0 + Math.floor(sr * 0.03), { len: 0.18, att: 0.04, amp: 0.3 * punch, type: 'bandpass', fc: 650, fc2: 420, q: 1.2, decay: 3 }, rnd);
        bubble(d, sr, i0 + Math.floor(sr * (0.03 + 0.03 * rnd())), (0.01 + 0.006 * rnd()) * Math.pow(k, 0.3), 0.12 * punch, rnd, 0.5);
        for(var dr = 0; dr < 4 + Math.round(4 * rnd()); dr++){
          var tDr = i0 + Math.floor(sr * (0.07 + 0.22 * rnd() * rnd()));
          bubble(d, sr, tDr, 0.0008 + 0.0017 * rnd(), (0.05 + 0.08 * rnd()) * punch, rnd, 4 + 6 * rnd());
          noise(d, sr, tDr, { len: 0.003, att: 0.0003, amp: 0.05 * punch, type: 'bandpass', fc: 2500, q: 0.8, decay: 5 }, rnd);   //its tick on the surface
        }
        //(David, v8: "they end too fast ... no trail of bubbles to the end ... a boulder ... splattered on rock"): the
        //water does not stop when the foot does. It sloshes back, slower and quieter, and the air churned into it comes
        //up as a trail of bubbles (r ~1.5-5 mm: ~0.6-2 kHz, each rising as it frees itself), thinning out to the end.
        noise(d, sr, i0 + Math.floor(sr * 0.08), { len: 0.4, att: 0.08, amp: 1.6 * punch, type: 'bandpass', fc: 520, fc2: 380, q: 1, decay: 3, am: 0.5, amRate: 9, smooth: true }, rnd);
        var nB = 10 + Math.round(8 * rnd());
        for(var bb = 0; bb < nB; bb++){
          var tB = 0.06 + 0.44 * Math.pow(rnd(), 1.4);
          bubble(d, sr, i0 + Math.floor(sr * tB), 0.0015 + 0.0035 * rnd(), P * (0.03 + 0.05 * rnd()) * punch * (1 - tB / 0.6), rnd, 1 + 3 * rnd());
        }
      }
      //bare feet on grass: the skin under a quiet wisp of blades parting
      if(surface === 'grass'){ noise(d, sr, i0, { len: 0.15, att: 0.045, amp: 0.12 * punch, type: 'bandpass', fc: 2100, q: 0.6, decay: 3.5 }, rnd); }
    } else if(cls === 'hard'){
      var ice = surface === 'ice', gritty = surface === 'stone' || surface === 'rock' || surface === 'concrete';
      //restitution: a lively floor (bare stone) gives a crisp, brighter contact; a dead one (a mat) mostly thuds
      var lively = 0.5 + 1.0 * rest;
      var contact = function(at, a){
        //Fitted to a real step on stone: ~41 % of it in 250-500 Hz, centroid ~430-590 Hz, a ~2 ms attack, down
        //20 dB within ~3-13 ms. A brief TOCK of pushed air, not a long thud.
        if(hardSole){
          //the click of a hard sole (the indoor recording: ~3 ms attack, ~8 ms decay, 2-8 kHz)
          //restitution: a lively floor lets the click's top through, a dead one (a mat) damps it
          noise(d, sr, at, { len: 0.014, att: 0.0006, amp: 1.0 * a * punch, type: 'bandpass', fc: 3800 * (0.75 + 0.5 * rest), q: 0.8, decay: 5, steep: true }, rnd);
          noise(d, sr, at, { len: 0.01, att: 0.0004, amp: 0.55 * a * punch * (0.3 + 1.6 * rest), type: 'highpass', fc: 7000, decay: 5 }, rnd);
          noise(d, sr, at, { len: 0.012, att: 0.001, amp: 0.3 * a * punch, type: 'bandpass', fc: 1500, q: 0.9, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.015, att: give, amp: 0.25 * a * airA, type: 'bandpass', fc: 380 * Math.pow(1 / k, 0.15), q: 1.0, decay: 6 }, rnd);
        } else if(shod){
          //a soft sole: the dull tock (the first recording)
          noise(d, sr, at, { len: 0.02 + 0.006 * rest, att: give, amp: 1.0 * a * punch, type: 'bandpass', fc: 390 * Math.pow(1 / k, 0.15), q: 1.0, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.009, att: give, amp: (0.22 + 0.25 * rest) * a * punch * lively, type: 'bandpass', fc: 750 + 600 * rest, q: 0.9, decay: 6, steep: true }, rnd);
          noise(d, sr, at, { len: 0.012, att: give, amp: 0.3 * a * airA, type: 'bandpass', fc: fAir * 0.6, q: 0.8, decay: 6 }, rnd);
        } else {
          skin(at, a, 2700, 2.6);
        }
      };
      //ice gives way where stone does not (Dante): a weaker impact under a louder crinkle
      var hit = ice ? 0.8 : 1;
      contact(i0, heelA * hit);
      contact(iT, toeA * hit);
      if(shod && gritty){
        //dust and grit between sole and stone: fine, clean, short
        clicks(d, sr, i0, iT, Math.round((surface === 'rock' ? 14 : 8) * (0.8 + 0.4 * rnd())),
          { toeShare: 0.45, toeA: toeA, spread: 0.008, f0: 1500, f1: 4500, ms0: 0.6, ms1: 1.6, q: 1.2, amp: 0.025 * punch, steep: true }, rnd);
        noise(d, sr, iT, { len: running ? 0.03 : 0.02, att: 0.002, amp: (running ? 0.06 : 0.03) * punch, type: 'bandpass', fc: 2200, q: 0.8, decay: 4 }, rnd);   //the scuff
      }
      if(surface === 'tile') noise(d, sr, i0, { len: 0.025, att: 0.0005, amp: 0.25 * punch * (shod ? 1 : 0.3), type: 'bandpass', fc: 1900, q: 5 }, rnd);
      if(surface === 'metal'){
        //a grate or plate really does ring
        var mf = [330, 760, 1640, 2900], md = [6, 9, 12, 16];
        for(var q2 = 0; q2 < 4; q2++){ ring(d, sr, i0, mf[q2] * (0.97 + 0.06 * rnd()), md[q2] * (shod ? 1 : 2), (shod ? 0.35 : 0.08) * punch * Math.pow(0.7, q2), 0, rnd() * 6.283); }
      }
    } else if(cls === 'wood'){
      //a board flexes: a low, broad resonance under a contact softer than stone's
      //the board answers the WEIGHT on it (a child barely flexes it, an adult makes it boom, a little lower as it
      //bends further); a small foot's contact is quicker and brighter
      //weight as v2 had it (David: v2's child / adult were better; 70 kg is the same either way)
      var fB = 150 + 30 * rnd();
      var boardA = (shod ? 0.8 : 0.55) * Math.pow(k, 0.7) * punch;   //a bare foot sets a board booming a little less
      var tap = 1;
      //a wooden floor carries the walker's weight as a tone (v2 had it everywhere, and on stone it was "meat"; on a
      //floor it is what told a child from an adult, Dante: v2's child / adult were better): lower and fuller the heavier
      //v2's body, exactly (David preferred v2's child and adult on v3, v4 and v5)
      var bodyW = Math.pow(k, 0.8) * 0.8 * punch * (shod ? 1 : 0.7);
      {   //(David, v7: bare wood without it, a synthesised pat, was "chopping wood": barefoot is the shoe's step, softened)
        ring(d, sr, i0, fTh * (0.95 + 0.1 * rnd()), 26 + 4 * speed, bodyW * heelA, -0.3);
        if(toeA > 0.5) ring(d, sr, iT, fTh * 1.1, 32, bodyW * 0.5 * toeA, -0.3);
      }
      noise(d, sr, i0, { len: 0.05 + 0.02 * k, att: give * 1.5, amp: bodyW * 0.7 * heelA, type: 'lowpass', fc: fTh * 2.5 }, rnd);
      [[i0, heelA], [iT, toeA]].forEach(function(e){
        if(shod){ noise(d, sr, e[0], { len: 0.03, att: give * 1.8, amp: 0.8 * e[1] * punch, type: 'lowpass', fc: 1200 * tap, decay: 6 }, rnd); }
        else{ noise(d, sr, e[0], { len: 0.04, att: Math.max(give * 1.5, 0.006), amp: 0.75 * e[1] * punch, type: 'lowpass', fc: 650, decay: 6 }, rnd); }   //skin: the shoe's contact, slower and duller
        noise(d, sr, e[0], { len: 0.16, att: give * 2, amp: boardA * e[1], type: 'bandpass', fc: fB, q: 2.5, decay: 4 }, rnd);
        noise(d, sr, e[0], { len: 0.09, att: give * 2, amp: 0.35 * boardA * e[1], type: 'bandpass', fc: fB * 2.3, q: 3, decay: 5 }, rnd);
      });
      //now and then a creak, likelier and lower the heavier the walker
      if(rnd() < clamp(0.12 + 0.3 * (k - 0.6), 0.05, 0.8)){
        creak(d, sr, iT + Math.floor(sr * 0.01), 0.08 + 0.06 * rnd(), 260 + 160 * rnd() - 40 * (k - 1), 600 + 300 * rnd(), 0.2 * Math.pow(k, 0.5), rnd);
      }
    } else if(cls === 'granular'){
      var tread = Math.pow(k, 0.5) * (land ? 1.5 : 1) * (shod ? 1 : 0.8);
      if(surface === 'gravel'){
        //Fitted to a real gravel walk: ~65 % of the energy in 1-4 kHz (centroid ~1.7 kHz), ~11 % in 500 Hz-1 kHz,
        //and real air all the way up (-40 dB only at ~15-17 kHz: a band stopping at 4-5 kHz read as "a sharp cutoff,
        //as if we hit the mic's upper range"). Bigger stones knocking: sparse, mid.
        clicks(d, sr, i0, iT, Math.round(9 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.035, f0: 450, f1: 1100, ms0: 3, ms1: 8, q: 1.2, amp: 0.7 * punch, steep: true }, rnd);
        //the grit: the body of it
        clicks(d, sr, i0, iT, Math.round(22 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.03, f0: 850, f1: 1800, ms0: 1.8, ms1: 4.5, q: 1.1, amp: 0.8 * punch, steep: true }, rnd);
        //and its air: the finest grains, high and quiet, so the top is not cut off
        clicks(d, sr, i0, iT, Math.round(20 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.03, f0: 4500, f1: 11000, ms0: 0.6, ms1: 1.5, q: 1.2, amp: 0.025 * punch }, rnd);
        noise(d, sr, i0, { len: 0.07, att: give * 3, amp: 0.2 * punch, type: 'lowpass', fc: 380, decay: 4, steep: true, am: 0.5, amRate: 60 }, rnd);   //stones shifting under the heel
      } else if(surface === 'sand'){
        //SAND = v12's barefoot grass (David, v12: it "sounds like better sand than our sand ... swap this sound and sand").
        //Sand gives under the foot like soft earth (the slow low push), with a muted pat and a faint, low, slow hush of
        //grains shifting round it. (The hissing sands before it: "a broom" v5, "tall grass" v6-v7, "towards gravel" v8;
        //v9-v12's fuzz was "good", and moves to barefoot grass.)
        noise(d, sr, i0, { len: 0.14, att: Math.max(give * 3, 0.03), amp: 0.55 * Math.pow(k, 0.8) * tread * punch, type: 'lowpass', fc: 320 * Math.pow(1 / k, 0.3), decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.1, att: 0.025, amp: 0.2 * tread * punch, type: 'bandpass', fc: 750, q: 0.7, decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.2, att: 0.07, amp: 0.14 * tread * punch, type: 'bandpass', fc: 1400, q: 0.5, decay: 3, hp: 450 }, rnd);
        noise(d, sr, iT, { len: 0.12, att: 0.05, amp: 0.07 * tread * punch * toeA, type: 'bandpass', fc: 1500, q: 0.5, decay: 3 }, rnd);
      } else if(surface === 'snow'){
        //compression crunch: deeper and longer the further the foot sinks
        var deep = clamp(sink / 0.3, 0.2, 2);
        noise(d, sr, i0, { len: 0.1 + 0.25 * deep, att: 0.01 + 0.02 * deep, amp: 0.8 * tread * punch, type: 'bandpass', fc: 900 - 250 * Math.min(1, deep), q: 0.9,
          am: 0.75, amRate: 140, decay: 3, smooth: true }, rnd);
        clicks(d, sr, i0, iT, Math.round(40 * tread * deep),
          { toeShare: 0.35, toeA: toeA, spread: 0.04 * deep, f0: 800, f1: 2400, ms0: 2, ms1: 5, q: 1.4, amp: 0.25 * punch, steep: true }, rnd);
        noise(d, sr, i0, { len: 0.08, att: 0.015, amp: 0.45 * deep * punch, type: 'lowpass', fc: 260 }, rnd);
      } else {
        //leaves: dry ones snap crisply as they break, the whole layer rustles paper on paper
        clicks(d, sr, i0, iT, Math.round(28 * tread * (0.8 + 0.4 * rnd())),
          { toeShare: 0.4, toeA: toeA, spread: 0.06, f0: 1500, f1: 6000, ms0: 2, ms1: 12, q: 0.8, amp: 0.55 * punch }, rnd);
        noise(d, sr, i0, { len: 0.24, att: 0.03, amp: 0.35 * tread, type: 'bandpass', fc: 2400, q: 0.5, am: 0.35, amRate: 40, decay: 3 }, rnd);
      }
    } else if(cls === 'soft'){
      if(surface === 'grass'){
        //blades parting: a wisp, smoother on bare skin
        if(shod){
          var wisp = { len: 0.15, att: 0.02, amp: 0.45 * punch, type: 'bandpass', fc: 3200, q: 0.6, decay: 3.5 };
          noise(d, sr, i0, wisp, rnd);
          noise(d, sr, iT, { len: 0.12, att: wisp.att, amp: wisp.amp * 0.7 * toeA, type: 'bandpass', fc: wisp.fc * 1.1, q: 0.6, decay: 3.5 }, rnd);
          noise(d, sr, i0, { len: 0.05, att: give * 2, amp: 0.35 * airA, type: 'lowpass', fc: 350 }, rnd);
        } else {
          //BAREFOOT GRASS = the sand fuzz of v9-v12, swapped in (David, v12: barefoot grass "sounds like better sand
          //than our sand ... swap"). Blades crushed under skin: a dense, rough, soft hush (the envelope roughened ~900x a
          //second: texture, not a swish), a trace of crunch, the low push. (Before: a lower copy of the shoe's swish,
          //"the above at a lower frequency" v8; the press alone "gravelier dirt" v9; the shoe's blades "the same" v10.)
          //(v18: "more gravelly": the roughening was grain. Gentler now, and slower in: a soft press, not a crunch)
          noise(d, sr, i0, { len: 0.17, att: 0.02, amp: 0.75 * punch, type: 'bandpass', fc: 1400, q: 0.5, hp: 300, am: 0.22, amRate: 900, decay: 4 }, rnd);
          noise(d, sr, i0, { len: 0.15, att: 0.025, amp: 0.25 * punch, type: 'bandpass', fc: 1000, q: 0.8, am: 0.25, amRate: 260, decay: 3.5, smooth: true }, rnd);
          noise(d, sr, i0, { len: 0.09 + 0.02 * k, att: 0.012, amp: 0.6 * Math.pow(k, 0.8) * punch, type: 'lowpass', fc: 280 * Math.pow(1 / k, 0.2), decay: 4, steep: true }, rnd);
        }
      } else if(surface === 'mud' || suction > 0.35){
        //MUD, v19 = v11 ("This has the water and the mud now, but the mud is short and doesn't have the deep squelches")
        //plus only what it lacked: LENGTH (the gurble thins out over ~0.4 s, the lift later, with more blops) and a DEEP
        //SQUELCH (below). Everything after v11 lost it: v12 noise ("white noise"), v13-v16 pure low gurgling ("a tube"),
        //v18 Turchet's wet grains ("static on squish, we lost the mud entirely"; his own scored ~2/10 as mud).
        var blop = function(at, r, amp){
          //a bubble in mud: Minnaert pitch, damped ~3x water's, barely rising, and SWELLING in (~5 ms), not struck: v10's
          //blops started in 1.5 ms with a burst of noise on each, and a crowd of those was "gravel with a gurgle"
          //THICK (David, v19: "more of that rumbly tummy sound than mud ... the gurgles, just not thick or viscous enough"):
          //a gurgle whose pitch SLIDES and rings is a tummy (gas moving through a soft tube); in a viscous mud a bubble can
          //barely oscillate, so it is damped almost at once and does not glide: a blop, one at a time. Damping 5x water's
          //(was 3x), no glide (was a rise of 0.5-1.5 per second), a slower swell in (8 ms)
          var f0 = 3 / r, dec = 5 * (0.13 * f0 + 0.0072 * Math.pow(f0, 1.5)), nb = Math.min(d.length - at, Math.ceil(sr * 6.9 / dec)), ph = rnd() * 6.283, rise = 0.08 * rnd();
          for(var q = 0; q < nb; q++){
            var t = q / sr; ph += 2 * Math.PI * f0 * (1 + rise * t) / sr;
            d[at + q] += amp * Math.sqrt(5 / 3) * Math.sin(ph) * Math.exp(-dec * t) * Math.min(1, t / 0.008);   //(x sqrt(5/3): the same energy as before, in less time)
          }
        };
        var deepM = clamp(Math.pow(k, 0.5) * (land ? 1.4 : 1), 0.6, 1.8);
        //THE WATER UNDER IT (David, v20: "we also have the ... splash for the mud, but not the water under it - I almost
        //wonder if we should layer the two on top of each other?"): the puddle (David: "Perfect!"), its own recording's
        //profile with its hiss cut the same way, quieter, under the mud's squish and blops
        var wpM = profileOf('water');
        if(wpM){
          //THE SPLASH, RAMPED. v22 cut the splash's top everywhere and stopped it at ~90 ms: "that just sounds like only the
          //white noise of impact ... there is a bit more bubbles than that" (David). v21 had the whole puddle under the
          //mud, too bright. Death Stranding's approach, as David describes it: a ramp that cuts some of the higher
          //frequencies of the water splash. So: the puddle's whole sound, bubbles and all, through a low-pass that RAMPS:
          //open (~7 kHz) at the impact, closing to ~1.6 kHz with a ~80 ms time constant. The bright slap of water stays;
          //what falls back and bubbles up after it sounds as if through the mud.
          var wTmp = new Float32Array(d.length);
          profileStep(wTmp, sr, i0, [[wpM, MUD_WATER_DB]], { stretch: 1, jitter: 1, amp: punch, tilt: function(f){
            return -16 * clamp(Math.log2(f / 3500) / Math.log2(6000 / 3500), 0, 1);
          } }, rnd);
          rampLP(wTmp, sr, i0, MUD_SPLASH_OPEN, MUD_SPLASH_CLOSED, 0.08);
          for(var wi = 0; wi < d.length; wi++){ d[wi] += wTmp[wi]; }
        }
        noise(d, sr, i0, { len: 0.08 + 0.02 * deepM, att: Math.max(give * 2, 0.008), amp: 0.35 * Math.pow(k, 0.7) * punch, type: 'lowpass', fc: 230 * Math.pow(1 / k, 0.2), decay: 5 }, rnd);   //the plunge
        noise(d, sr, i0 + Math.floor(sr * 0.005), { len: 0.2, att: 0.02, amp: 0.35 * punch * deepM, type: 'bandpass', fc: 650, q: 0.8, decay: 4 }, rnd);   //the squish
        var nG = Math.round((3 + 3 * rnd()) * deepM);   //fewer, slower: thick (v19: 5-9)
        for(var g = 0; g < nG; g++){   //the gurble: a cluster under the foot, thinning out
          var tg = 0.01 + 0.4 * Math.pow(rnd(), 1.5);
          blop(i0 + Math.floor(sr * tg), 0.0045 + 0.007 * rnd(), 0.18 * punch * (0.5 + 0.5 * rnd()) * (1 - 0.8 * tg));
        }
        //THE DEEP SQUELCH (v11's only lack: "short and doesn't have the deep squelches"): as the foot sinks, a run of LOW
        //blops (r 12-20 mm: ~150-250 Hz) damped twice as hard as the gurble's, so each is a thud with a pitch, not a ring
        //(ringing low blops were "gurgling through a tube", v15), and NO noise (v12's noise squelch was "white noise ...
        //blocking out the mud")
        for(var dq = 0, tD = 0.02 + 0.02 * rnd(), nD = 3 + Math.round(2 * rnd() * deepM); dq < nD; dq++){
          var rD = 0.012 + 0.008 * rnd(), fD = 3 / rD, dD = 6 * (0.13 * fD + 0.0072 * Math.pow(fD, 1.5));
          ring(d, sr, i0 + Math.floor(sr * tD), fD, dD, 0.5 * punch * deepM * (1 - 0.15 * dq), 0.05 * rnd(), rnd() * 6.283);   //(no glide)
          tD += 0.03 + 0.04 * rnd();
        }
        var iLift = iT + Math.floor(sr * (0.1 + 0.04 * rnd()));
        noise(d, sr, iLift, { len: 0.12 + 0.06 * suction, att: 0.04, amp: 1.2 * suction * punch, type: 'bandpass', fc: 300, fc2: 650, q: 1.5, decay: 4 }, rnd);   //the suck (louder than v11's: "the enter, but not the exit", v13)
        for(var g2 = 0; g2 < 2 + Math.round(2 * suction * rnd()); g2++){
          blop(iLift + Math.floor(sr * (0.04 + 0.18 * rnd())), 0.005 + 0.007 * rnd(), 0.8 * suction * punch * (0.6 + 0.4 * rnd()));
        }
        blop(iLift + Math.floor(sr * (0.16 + 0.04 * rnd())), 0.01 + 0.003 * rnd(), 0.9 * suction * punch);   //the last, thick one as it lets go
      } else if(surface === 'moss'){
        //it swallows the step: a muffled push, shod or not
        noise(d, sr, i0, { len: 0.1, att: Math.max(give * 1.5, 0.018), amp: 0.5 * airA, type: 'bandpass', fc: 380, q: 0.6, decay: 4 }, rnd);
        noise(d, sr, i0, { len: 0.06, att: 0.015, amp: 0.15 * punch, type: 'bandpass', fc: 1400, q: 0.6, decay: 4, steep: true }, rnd);   //a hint of its fronds (David: fewer highs)
      } else {
        //soil and ordinary ground: a low, soft thud with a little crumble, no hiss
        //(Dante: "conforming to the feet as if we're pushing into it ... like grass but without the grass")
        //(David, v4: "not quite that soft earth feel, more like a bunch of rocky ground"): no band of crunch, only a soft
        //low push the ground takes up, and a little give on the roll
        //v5 was "hollow, like wood": a steep (boomy) low filter. Soft earth: a gentle low push, the give of the ground in
        //the mids, a breath of grit-free scuff
        //v6 was "dry and chalky ... not enough give": the 700 Hz and 2.2 kHz layers were the chalk. Earth that gives:
        //a slower push, its band SINKING as the soil compresses under the heel, and the roll pressing it again
        var giveS = Math.max(give * 3, 0.025);
        noise(d, sr, i0, { len: 0.14, att: giveS, amp: 0.6 * Math.pow(k, 0.8) * punch, type: 'lowpass', fc: 300 * Math.pow(1 / k, 0.3), decay: 5 }, rnd);
        noise(d, sr, i0, { len: 0.12, att: giveS, amp: 0.35 * punch, type: 'bandpass', fc: 520, fc2: 300, q: 0.9, decay: 4 }, rnd);
        noise(d, sr, iT, { len: 0.1, att: 0.02, amp: 0.22 * punch * toeA, type: 'bandpass', fc: 450, fc2: 300, q: 0.9, decay: 4 }, rnd);
        if(!shod){ skin(i0, 0.25 * heelA, 2200); }   //skin on earth: a muted pat
      }
    } else {
      //Measured (walking through puddles, CC0, Dante): what is heard is SPRAY, ~50 % above 8 kHz, the rest spread
      //down to ~500 Hz (A-weighted centroid ~6.7 kHz), a ~34 ms attack, ~25 ms decays: water thrown up and coming
      //back down in drops. Under it, smaller than before: the foot's air pocket closing (one low plop).
      noise(d, sr, i0, { len: 0.08, att: 0.03, amp: 0.8 * punch, type: 'highpass', fc: 7000, decay: 4, am: 0.7, amRate: 90 }, rnd);   //spray
      noise(d, sr, i0, { len: 0.08, att: 0.02, amp: 0.9 * punch, type: 'bandpass', fc: 1400, q: 0.5, decay: 4, am: 0.6, amRate: 60 }, rnd);
      noise(d, sr, i0, { len: 0.03, att: 0.002, amp: 0.4 * punch, type: 'bandpass', fc: 900, q: 0.7, decay: 5 }, rnd);   //the slap
      bubble(d, sr, i0 + Math.floor(sr * (0.04 + 0.03 * rnd())), (0.014 + 0.008 * rnd()) * Math.pow(k, 0.3), 0.25 * punch, rnd, 0.6);   //the plop
      for(var b2 = 0; b2 < 5 + Math.round(4 * rnd()); b2++){
        var td = i0 + Math.floor(sr * (0.06 + 0.2 * rnd()));
        noise(d, sr, td, { len: 0.006 + 0.008 * rnd(), att: 0.0008, amp: 0.3 * punch, type: 'highpass', fc: 3500 + 3000 * rnd(), decay: 4 }, rnd);  //drops coming down
      }
    }

    //below hearing, out: a gentle cut under ~35 Hz (12 dB/octave) takes away the DC the layers leave (up to ~4e-3) and
    //the sub-rumble no one hears at low volume, but loud speakers do (David, v14: "perfect at low volume, but if I turn
    //up the volume it suddenly changes")
    biquad(d, sr, 'highpass', 35, 0.6);
    //fades at both ends so nothing clicks, then normalise
    var fi = Math.floor(sr * 0.001), fo = Math.floor(sr * 0.04), pk = 0, z;
    for(z = 0; z < n; z++){
      if(z < fi) d[z] *= z / fi;
      if(z > n - fo) d[z] *= (n - z) / fo;
      var a = Math.abs(d[z]); if(a > pk) pk = a;
    }
    if(pk > 0 && pk === pk) for(z = 0; z < n; z++) d[z] = d[z] / pk * 0.9;
    return d;
  };

  //`ctx` is any AudioContext (or OfflineAudioContext), used only to allocate the buffer.
  F.footstepBuffer = function(ctx, spec){
    var d = F.render(ctx.sampleRate, spec, spec && spec.rng);
    var buf = ctx.createBuffer(1, d.length, ctx.sampleRate);
    buf.getChannelData(0).set(d);
    return buf;
  };

  W.Footstep = F;

})(Echo.core.texture);

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.Footstep; }
