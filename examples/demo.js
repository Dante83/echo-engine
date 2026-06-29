//examples/demo — a zero-asset standalone harness, now driven through the FULL threaded
//pipeline (ThreadedEngine → physics Worker → AudioWorklet → native graph), with automatic
//degradation when SharedArrayBuffer isn't available.
//
//It exercises the exact public contract the runtime/editor will use:
//  • ThreadedEngine.create() over a real AudioContext, then start() (boots Worker + Worklet),
//  • author emitters as plain DESCRIPTORS and push them with setEmitters() — the Worker
//    resolves them into the frozen param schema off the main thread,
//  • setListener() / setMedium() drive listener pose and the underwater percept,
//  • the ecotope rules engine spawns scattered one-shots.
//
//Synthesized buffers (no assets) prove the chain end to end. The HUD reports which transport
//path ThreadedEngine actually chose (SAB+worker+worklet / worker / main-thread) and a live
//frame counter, so you can SEE the pipeline ticking. Serve from the repo root and open
///examples/. coi-serviceworker.js (loaded by index.html) unlocks the SAB path on this static
//host; without it the engine degrades automatically.

(function(){
  var MED = Echo.core.medium, ECO = Echo.core.ecotope, T = Echo.core.thread,
      RT = Echo.runtime;

  var MAX_SOURCES = 24;
  var ctx, threaded, ecotope;
  var listener = { position: { x: 0, y: 0, z: 0 } };
  var beacon = { kind: 'point', id: 0, position: [8, 0, 0], volume: 1, refDistance: 1, loop: true };
  var beaconPos = { x: 8, y: 0, z: 0 };
  var oneShots = [], freeIds = [], spawnCount = 0;
  var underwater = false, ecotopeOn = false;
  var lastT = 0;

  var $ = function(id){ return document.getElementById(id); };

  //--- synthesized audio (no assets) -----------------------------------------
  function toneBuffer(freq, secs, decay){
    var n = Math.floor(ctx.sampleRate * secs), b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
    for(var i = 0; i < n; i++){
      var env = decay ? Math.exp(-decay * i / ctx.sampleRate) : 1;
      d[i] = Math.sin(2 * Math.PI * freq * i / ctx.sampleRate) * env * 0.8;
    }
    return b;
  }
  function chirpBuffer(){
    var secs = 0.18, n = Math.floor(ctx.sampleRate * secs), b = ctx.createBuffer(1, n, ctx.sampleRate), d = b.getChannelData(0);
    for(var i = 0; i < n; i++){
      var t = i / ctx.sampleRate, f = 1800 + 2600 * t, env = Math.exp(-22 * t);
      d[i] = Math.sin(2 * Math.PI * f * t) * env * 0.7;
    }
    return b;
  }

  //--- boot ------------------------------------------------------------------
  function start(){
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    var base = location.href;
    threaded = RT.ThreadedEngine.create(ctx, {
      maxSources: MAX_SOURCES,
      engine: { maxVoices: MAX_SOURCES, reverb: { rt60: 1.6, wet: 0.5 } },
      //Worker importScripts() needs an absolute URL; addModule()/new Worker() resolve
      //relative to the document, but absolute is safe everywhere.
      bundleUrl: new URL('../dist/echo-engine.v0.1.0.js', base).href,
      workerUrl: new URL('../dist/physics-worker.js', base).href,
      processorUrl: new URL('../dist/echo-processor.js', base).href
    });

    $('start').disabled = true;
    $('start').textContent = 'starting…';

    threaded.start().then(function(){
      threaded.setListener({ x: 0, y: 0, z: 0 }, { fx: 0, fy: 0, fz: -1, ux: 0, uy: 1, uz: 0 });

      //ids: 0 = beacon; 1..MAX-1 reusable for ecotope one-shots.
      for(var i = MAX_SOURCES - 1; i >= 1; i--) freeIds.push(i);

      //Start the beacon's native source; the Worker drives its params from the descriptor.
      threaded.spawn(0, toneBuffer(330, 2.0), { loop: true });

      ecotope = new ECO.EcotopeEngine({ maxConcurrent: 12 });
      ecotope.addPool({
        id: 'forest', biome: 'forest',
        entries: [
          { assetId: 0, weight: 3, volume: [0.4, 0.8], pitch: [0.9, 1.3] },
          { assetId: 0, weight: 1, volume: [0.3, 0.6], pitch: [0.6, 0.8] }
        ],
        spawn: { minInterval: 0.4, maxInterval: 1.4, probability: 0.9, scatter: [4, 14], elevation: [-10, 30] }
      });

      $('start').textContent = '▶ running (' + threaded.pathLabel() + ')';
      ['orbit', 'underwater', 'ecotope'].forEach(function(id){ $(id).disabled = false; });
      lastT = performance.now();
      requestAnimationFrame(frame);
    }).catch(function(err){
      console.error(err);
      $('start').textContent = 'failed: ' + err.message;
    });
  }

  //--- per-frame -------------------------------------------------------------
  function frame(now){
    var dt = Math.min(0.05, (now - lastT) / 1000); lastT = now;
    var tsec = now / 1000;

    //Beacon orbits the listener at radius 8 m. We push the updated descriptor set to the
    //Worker, which resolves every emitter against the listener each tick.
    beaconPos.x = beacon.position[0] = Math.cos(tsec * 0.6) * 8;
    beaconPos.z = beacon.position[2] = Math.sin(tsec * 0.6) * 8;

    //Ecotope: spawn + age one-shots (rules engine runs main-thread; audio is threaded).
    if(ecotopeOn){
      ecotope.setLiveCount(oneShots.length);
      var spawns = ecotope.tick(dt, { biome: 'forest', listener: listener });
      for(var s = 0; s < spawns.length; s++){
        var id = freeIds.pop(); if(id == null) break;
        var sp = spawns[s];
        threaded.spawn(id, chirpBuffer(), { playbackRate: sp.playbackRate });
        oneShots.push({
          desc: { kind: 'point', id: id, position: [sp.position.x, sp.position.y, sp.position.z],
                  volume: sp.volume, playbackRate: sp.playbackRate, refDistance: 1 },
          pos: sp.position, id: id, age: 0, ttl: 0.6
        });
        spawnCount++;
      }
    }
    //Age live one-shots; recycle expired ids (dropping a descriptor makes its slot go
    //inactive on the next snapshot, which frees the voice).
    var kept = [], descriptors = [beacon];
    for(var k = 0; k < oneShots.length; k++){
      var o = oneShots[k]; o.age += dt;
      if(o.age >= o.ttl){ threaded.free(o.id); freeIds.push(o.id); continue; }
      descriptors.push(o.desc);
      kept.push(o);
    }
    oneShots = kept;

    threaded.setEmitters(descriptors);
    updateHud();
    drawRadar();
    requestAnimationFrame(frame);
  }

  //--- HUD + radar -----------------------------------------------------------
  function updateHud(){
    var dx = beaconPos.x, dz = beaconPos.z, dist = Math.sqrt(dx * dx + dz * dz);
    var lpf = MED.cutoffForDistance(dist, MED.DEFAULTS);
    if(underwater) lpf = Math.min(lpf, MED.UNDERWATER.lpfCutoff);
    $('hud-transport').textContent = threaded.pathLabel();
    $('hud-voices').textContent = threaded.engine.activeVoices();
    $('hud-frames').textContent = threaded.frames;
    $('hud-dist').textContent = dist.toFixed(1) + ' m';
    $('hud-lpf').textContent = Math.round(lpf) + ' Hz';
    $('hud-medium').textContent = underwater ? 'underwater' : 'air';
    $('hud-spawns').textContent = spawnCount;
  }

  function drawRadar(){
    var c = $('radar'), g = c.getContext('2d'), W = c.width, H = c.height, cx = W / 2, cy = H / 2;
    var scale = (W / 2 - 20) / 16; //16 m radius view
    g.clearRect(0, 0, W, H);
    g.strokeStyle = '#16202b';
    for(var r = 4; r <= 16; r += 4){ g.beginPath(); g.arc(cx, cy, r * scale, 0, Math.PI * 2); g.stroke(); }
    g.fillStyle = '#49d0c5'; g.beginPath(); g.arc(cx, cy, 5, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#49d0c5'; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx, cy - 14); g.stroke();
    g.fillStyle = '#e0a458';
    for(var k = 0; k < oneShots.length; k++){
      var p = oneShots[k].pos;
      g.beginPath(); g.arc(cx + p.x * scale, cy + p.z * scale, 3, 0, Math.PI * 2); g.fill();
    }
    g.fillStyle = underwater ? '#4a8fd0' : '#cfe3f0';
    g.beginPath(); g.arc(cx + beaconPos.x * scale, cy + beaconPos.z * scale, 6, 0, Math.PI * 2); g.fill();
  }

  //--- wiring ----------------------------------------------------------------
  $('start').addEventListener('click', start);
  $('underwater').addEventListener('click', function(){
    underwater = !underwater; this.classList.toggle('on', underwater);
    threaded.setMedium(underwater ? 'UNDERWATER' : null, 1);
  });
  $('ecotope').addEventListener('click', function(){
    ecotopeOn = !ecotopeOn; this.classList.toggle('on', ecotopeOn);
  });

  //Show the statically-detected capability before start, so the page is informative even
  //before audio is unlocked.
  (function(){
    var d = T.describe();
    $('hud-transport').textContent = d.crossOriginIsolated
      ? 'SAB ready (isolated)'
      : 'non-SAB (not isolated)';
  })();
})();
