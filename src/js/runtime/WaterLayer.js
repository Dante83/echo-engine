//runtime/WaterLayer — moving water, splashes and the waterline, as living voices.
//
//WindLayer's sibling, and the same three-way split:
//  a-land decides WHAT water is where (its water solve, baked into water-env.bin, reduced to a
//     bounded list of voices by core/water-voices);
//  core/texture/WaterRecipe decides what a creek, a river, rapids or a fall SOUNDS like;
//  this file keeps a voice alive per source, moves it, and rewrites its drivers.
//
//And four things wind does not have:
//  SPLASHES   a-water's WaterInteraction announces every contact it decides is a splash (a
//             hand slap, a body going in, a float slapping a wave). Each becomes a one-shot
//             from core/texture/WaterSplash at the contact point, budgeted.
//             ⚠ NOT WADES, by default (round 3, Dante 2026-10-05): a wade is a limb moving
//             THROUGH the waterline, announced on every cooldown, and as a string of one-shots
//             it was a rat-tat-tat on the sea. Walking in water is FOOTSTEPS, and footsteps
//             belong to the avatar: a-land puts the water under each footfall on its contact
//             bus (`evt.water`), and the avatar's footstep set picks the sound. `wade: true`
//             brings the old behaviour back.
//  ⚠ ROUND 4: SPLASHES AND THE WATERLINE ARE OFF BY DEFAULT (`splashes`, `line`). The camera
//             crossing the surface and Liam swimming made "odd blurping noises" (Dante); they
//             come back on with the options once WaterSplash sounds like water.
//  THE SEA    surf voices from a-land's shore scan (cls 'surf': where the beaches are, how
//             long, which way they face) and a-water's sea state (setSeaState: how big the
//             waves are and how often they come). Combined here into each beach's breaker
//             height W, so a lee shore is quieter than the one the waves are running at, and
//             into the SURGE S: a-water's own breaker phase at that beach (getSurfAt), so the
//             crash lands when the drawn wave does.
//  LAKES      lap voices (a-land: where the banks are and each lake's fetch) × the wind:
//             fetch-limited chop, slapping on its own irregular clock.
//  HEIGHT     each voice is placed where it RADIATES, not on the water surface: echo's terrain
//             line of sight is measured to it, and a river's surface sits below its own bank —
//             at the surface, the bank alone half-occluded island-sholes' rivers (median 0.59)
//             from 8 m away. +1 m clears an open bank and still shades a gorge.
//  THE MEDIUM the camera's own water state (a-water's getCameraWaterState). Its submersion
//             drives echo's UNDERWATER percept through SceneAdapter.setMedium, and a head-
//             locked bed of what is under the surface.
//  THE LINE   crossing the surface is an EVENT, not a fade: a plunge going under, water
//             draining off coming up. Keyed on a-water's own flip counter, which has the
//             hysteresis the visuals use, so the sound cannot machine-gun on a wave at the lens.
//
//And two added 2026-11-11, for the two places that were silent:
//  THE OPEN SEA  out over the water with no beach in range there was NOTHING: every sea voice was
//             a surf voice, and surf voices only exist where a-land's shore scan finds a beach.
//             Now a ring of world-locked voices around the ear plays the open-sea recipe from
//             a-water's sea state (Hs, Tp, and whitecaps from its wind), each weighted by how
//             much of its direction is water, at a level that follows the PLANE-SOURCE law
//             for your height over the sea (see seaHeightGain). On unless `sea: false`.
//  THE WAKE   wading and swimming were silent because wades were off as one-shots. The same
//             announcements now feed a CONTINUOUS voice per body (see _wakeEvent): a leaky
//             average of how fast and how much of it is moving through the waterline. On
//             unless `wake: false`; it needs no splash one-shots.
//
//⚠ THE EAR IS THE CAMERA, not the character. echo-soundscape hands SceneAdapter the scene
//camera, and a-water's submersion probe measures the same camera, so "under" means the same
//thing to the eye and the ear. Hearing from Liam's head while the camera floats above him
//would feel wrong, because the camera is what the player is.

Echo.runtime = Echo.runtime || {};

(function(){

  //Distance model. Moving water is big and diffuse like wind's clusters, so a generous
  //reference distance; falls carry further (they are the loudest thing in most valleys).
  //⚠ 10 m (round 2) held a creek at full level out to 10 m: beside a stream every near bin
  //played at its loudest at once. 4 m is the width of the water you are next to.
  var REF_DIST_M = 4;
  var FALL_REF_DIST_M = 12;
  //Surf: the breakers are a few tens of metres out from the waterline the voice sits on.
  var SURF_REF_DIST_M = 8;
  var LAP_REF_DIST_M = 3;
  var MAX_DIST_M = 600;
  //Emission height above the surface a source list gives (see HEIGHT in the header). A fall
  //radiates from its whole sheet and spray cloud, not the plunge pool's surface.
  var LIFT_M = { surf: 1, lap: 0.3 };
  //CONTINUITY. a-land's source lists are bins around the LISTENER, so they turn over as you
  //move: on island-sholes, running at 5 m/s from the hills to the sea, a surf voice was freed
  //and another spawned about once a second (a hit crossing a ring edge re-keys its bin; the
  //4-voice budget re-ranks), each a 40 ms cut against a 20 ms start, and every 3 m re-scan
  //moved a bin's centroid by up to 10 dB worth of distance in one frame. That is "sometimes you
  //hear it and sometimes you don't". So a voice FADES in and out (equal power, so a re-keyed
  //bin crossfades with its successor at constant level), one that comes back while fading
  //keeps its voice, and position and beach length GLIDE rather than snap.
  var PRESENCE_IN_S = 1.0;
  var PRESENCE_OUT_S = 1.0;
  var GLIDE_S = 0.5;
  //Surf and lap voices each stand for a stretch of shore (driver A, metres): a line source.
  var LINE_CLS = { surf: 1, lap: 1 };
  var LIFT_MOVING_M = 1;
  var FALL_LIFT_OF_DROP = 0.6;
  //Where the surge is read: seaward of the waterline a surf voice sits on (the inner surf zone,
  //where a-water's bores break and run up) × ALONG the beach either side of it. The voice stands
  //for tens of metres of shore whose waves do not break in step, so the surge is their MEAN:
  //⚠ round 4 took the single strongest probe, and every voice crashed hard on each arrival.
  var SURGE_SEAWARD_M = [6, 14];
  var SURGE_ALONG_M = [-15, 0, 15];
  //Sea state before a-water says anything (or with no a-water on the page): a small calm sea,
  //so a world with an ocean is never silent at its edge.
  var CALM_HS_M = 0.3;
  var CALM_TP_S = 5;
  //A lee beach still gets waves (refraction, diffraction, the swell that is not the wind sea).
  //0.3 → a lee beach sits ~5 dB under the windward one, not silent.
  var LEE_EXPOSURE = 0.3;

  //The waterline. a-water fades its visuals over a 1 m band; an EAR is smaller than an eye's
  //view of the world, and a 1 m audio fade sounds like slowly sinking into mud. ±BAND_M around
  //the drawn surface, then smoothed: fast going under (a wave over the lens is a short muffled
  //glug), slower coming up (the water drains off your ears).
  var BAND_M = 0.12;
  var TAU_IN_S = 0.06;
  var TAU_OUT_S = 0.25;
  //A crossing within this long of the last one plays nothing: bobbing at the surface is one
  //event, not a stutter.
  var LINE_REFRACTORY_S = 0.4;

  //Splash budget. A swimming child is four limbs and a chest, each on its own cooldown; this
  //keeps the sum from becoming a wall of noise.
  var SPLASH_MAX_LIVE = 6;
  var SPLASH_VARIANTS = 4;

  //THE OPEN SEA. Six voices on a ring (decorrelated noise all round you is what makes a field
  //diffuse instead of a speaker), world-locked so turning your head turns the sea, not the
  //sea with you. Each direction is probed for water at a few ranges, every SEA_PROBE_S.
  var SEA_VOICES = 6;
  var SEA_RING_M = 25;
  var SEA_PROBE_M = [20, 60, 150];
  var SEA_PROBE_S = 0.5;
  var SEA_OPEN_TAU_S = 1.5;
  //The plane-source law: a sea of uncorrelated sources per m² heard from height h gives
  //I ∝ ∫ r dr / (h² + r²) = ½·ln(1 + R²/h²) out to radius R. R is how far the sea effectively
  //sounds from (spreading plus air absorption); H0 the nearest an ear sits to it.
  var SEA_PLANE_R_M = 400;
  var SEA_H0_M = 1.5;
  var SEA_MAX_DIST_M = 2000;
  //Whitecaps (Monahan & O'Muircheartaigh 1980): coverage ∝ U^3.41; normalised to 0.5 at 10 m/s.
  var WHITECAP_EXP = 3.41;

  //THE WAKE. A body's announcements, averaged with a short memory: one stroke is a swell of
  //sound τ long, a steady wade is a steady swish, and stopping drains it.
  var WAKE_TAU_S = 0.3;
  //a-water's interactors announce at most once per splashCooldown (0.15 s), so one limb moving
  //steadily holds WAKE_TAU_S / 0.15 = 2 events in the average: divide by that to count limbs.
  var WAKE_EVENTS_PER_LIMB = 2;
  //The recipe's A and d are quoted at the bundle's reference (A 100, d 0.3); a wetted waterline
  //of 0.25 m² (a swimmer's) and half-submerged map onto them.
  var WAKE_A_REF_M2 = 0.25;
  var WAKE_MAX = 4;
  var WAKE_REF_DIST_M = 2;
  var WAKE_JOIN_M = 3;              //anonymous announcements this close are the same body

  function WRm(){ return Echo.core.texture && Echo.core.texture.WaterRecipe; }
  function SPm(){ return Echo.core.texture && Echo.core.texture.WaterSplash; }
  function num(v, d){ v = +v; return (v === v && v !== Infinity && v !== -Infinity) ? v : d; }
  function smooth01(x){ x = x < 0 ? 0 : (x > 1 ? 1 : x); return x * x * (3 - 2 * x); }

  function WaterLayer(opts){
    opts = opts || {};
    this.adapter = opts.adapter || null;
    //ONE master gain for "how loud is water in this world".
    this.gain = opts.gain == null ? 0.8 : opts.gain;
    //One for splashes, separately: they are near and transient and sit on top of the beds.
    this.splashGain = opts.splashGain == null ? 0.9 : opts.splashGain;
    this.enabled = true;
    //Wades as one-shots: off (see the header). Footsteps in water are the avatar's.
    this.wade = opts.wade === true;
    //Splash one-shots and the waterline's plunge/surface: off for now (see the header).
    this.splashes = opts.splashes === true;
    this.line = opts.line === true;
    //The open sea and the wake: on (see the header).
    this.seaBed = opts.sea !== false;
    this.wake = opts.wake !== false;
    this.wakeGain = opts.wakeGain == null ? 1 : opts.wakeGain;
    this._sea = null;           //[{ entry, desc, dx, dz, open, target }] once the sea is heard
    this._seaProbeAt = -Infinity;
    this._wakes = [];           //[{ src, entry, desc, n, sv, sr2, sf, sx, sy, sz }]
    this._camOverWater = false; //a-water: the camera is over water, not dry ground
    //Host samplers, all optional: terrain height (NaN unknown), and a-water's breaker at a
    //beach point (ARestlessOcean.getSurfAt's signature).
    this.heightAt = opts.heightAt || null;
    this.surfAt = opts.surfAt || null;
    //The wind over lakes: { speedMs, dirDeg (meteorological, FROM) } — a-land's getWind().
    this.windMs = 3; this.windToX = 0; this.windToZ = -1;
    this.sea = { valid: false, Hs: CALM_HS_M, Tp: CALM_TP_S, dirX: 1, dirZ: 0 };
    this.entries = {};          //key -> { entry, desc, src }
    this.submerged = 0;         //the smoothed medium amount, 0 air … 1 under
    this._flips = null;
    this._lineAt = -Infinity;
    this._clock = 0;
    this._pending = [];         //impacts waiting for tickOneShots (they need the AudioContext)
    this._live = [];            //one-shots in the air: { entry, until }
    this._bed = null;           //the underwater bed voice
    this._n = 0;
  }

  WaterLayer.prototype._drive = function(drv, s){
    drv.Q = Math.max(0, num(s.Q, 0));
    drv.v = Math.max(0, num(s.v, 0));
    drv.e = Math.max(0, num(s.e, 0));
    drv.H = Math.max(0, num(s.H, 0));
    drv.A = Math.max(0, num(s.A, 0));
    drv.d = Math.max(0, num(s.d, 0.3));
    if(s.cls === 'lap'){
      //Fetch-limited chop (JONSWAP): Hs = 1.6e-3·U·√(F/g), Tp = 0.286·(U/g)·(gF/U²)^⅓, on the
      //lake's size as its fetch, scaled like surf by how squarely the bank faces the wind.
      var U = Math.max(0.5, this.windMs), Fm = Math.max(5, num(s.fetch, 30));
      var hs = 1.6e-3 * U * Math.sqrt(Fm / 9.81), tp = 0.286 * U / 9.81 * Math.pow(9.81 * Fm / (U * U), 1 / 3);
      var lx = num(s.nx, 0), lz = num(s.nz, 0), le = 0.6;
      if(lx || lz){ le = -(lx * this.windToX + lz * this.windToZ); le = le > LEE_EXPOSURE ? le : LEE_EXPOSURE; }
      drv.W = Math.max(0.004, hs * Math.sqrt(le));
      drv.T = Math.max(0.25, tp);
    } else if(s.cls === 'surf'){
      //Breaker height at THIS beach: the deep-water Hs, scaled the way a-water scales its own
      //shore breakers (H ∝ √fDir) by how squarely the beach faces the waves. (nx, nz) is the
      //beach's seaward normal; waves arrive when they travel AGAINST it.
      var sea = this.sea, nx = num(s.nx, 0), nz = num(s.nz, 0), ex = 0.6;
      if(nx || nz){ ex = -(nx * sea.dirX + nz * sea.dirZ); ex = ex > LEE_EXPOSURE ? ex : LEE_EXPOSURE; }
      drv.W = Math.max(0, sea.Hs) * Math.sqrt(ex);
      drv.T = sea.Tp > 0.5 ? sea.Tp : CALM_TP_S;
    } else { drv.W = 1; drv.T = 8; }
    if(drv.S === undefined) drv.S = 1;
    drv.gain = Math.max(0, num(s.gain, 1)) * this.gain;
    return drv;
  };

  //a-land's getWind(): { speedMs, dirDeg } (null = unknown: keep the last).
  WaterLayer.prototype.setWind = function(w){
    if(!w || !(w.speedMs >= 0)) return this;
    this.windMs = w.speedMs;
    var r = num(w.dirDeg, 270) * Math.PI / 180;
    this.windToX = -Math.sin(r); this.windToZ = -Math.cos(r);
    return this;
  };

  //Where a voice radiates from (see HEIGHT in the header).
  function emitY(s){
    var y = num(s.y, 0);
    if(s.cls === 'fall') return y + FALL_LIFT_OF_DROP * Math.max(0, num(s.Hmax, num(s.H, 0)));
    return y + (LIFT_M[s.cls] !== undefined ? LIFT_M[s.cls] : LIFT_MOVING_M);
  }

  //THE SURGE of a surf or lap voice, 0..1, for this frame. Surf asks a-water for its own
  //breaker at a few points seaward of the waterline (needs both host samplers) and takes the
  //strongest foam: the crash is the bore's foam spiking as the front passes. Anything without
  //that — a lake, a page with breakers off, the open coast before tiles stream — runs a
  //synthetic clock: a wave every ~T (jittered), each with its own height, a fast rise and a
  //drain over a fifth of the period.
  WaterLayer.prototype._surge = function(rec, dt){
    var s = rec.src, d = rec.desc.drivers, st = rec.surge || (rec.surge = { t: Math.random() * 4, period: 0, peak: 0 });
    if(s.cls === 'surf' && this.surfAt && this.heightAt){
      var nx = num(s.nx, 0), nz = num(s.nz, 0), sy = num(s.y, 0), sum = 0, cnt = 0, off = false;
      var o = this._surfOut || (this._surfOut = {});
      if(nx || nz) for(var a = 0; a < SURGE_ALONG_M.length && !off; a++){
        var ta = SURGE_ALONG_M[a], bx = s.x - nz * ta, bz = s.z + nx * ta;
        for(var i = 0; i < SURGE_SEAWARD_M.length; i++){
          var r = SURGE_SEAWARD_M[i], px = bx + nx * r, pz = bz + nz * r;
          var g = this.heightAt(px, pz);
          if(!(g === g) || !(sy - g > 0.05)) continue;
          this.surfAt(px, pz, sy - g, r, nx, nz, o);
          if(!o.valid){ off = true; break; }
          sum += o.foam; cnt++;
        }
      }
      if(cnt > 0){ st.real = true; return Math.min(1, sum / cnt); }
      st.real = false;
    }
    var T = d.T > 0 ? d.T : 8;
    st.t += dt;
    if(st.t >= st.period){
      st.t = 0;
      st.waveN = (st.waveN || 0) + 1;
      //Lake chop is a fraction of a second, but what you hear is the groups that reach the bank:
      //a soft plop every second or few, not every wavelet (round 4's 0.3–0.8 s was a patter).
      st.period = s.cls === 'lap' ? Math.max(1.2, 3 * T) * (0.6 + 1.2 * Math.random()) : T * (0.75 + 0.5 * Math.random());
      st.peak = 0.55 + 0.45 * Math.random();
    }
    var rise = s.cls === 'lap' ? 0.15 : Math.min(0.12, 0.1 * st.period);
    return st.peak * (st.t < rise ? st.t / rise : Math.exp(-(st.t - rise) / (0.22 * st.period)));
  };

  //CRESTS, counted: the trigger a plunge event layer fires on (WaterRecipe `events.trigger: 'Sn'`)
  //— one crash per breaking wave, one slap per lap. The synthetic clock knows exactly when a wave
  //starts; a-water's foam is a ragged envelope, so it is read with HYSTERESIS against a slowly
  //decaying running peak: armed below 25 % of it, fires above 55 %.
  WaterLayer.prototype._crests = function(rec, S, dt){
    var st = rec.surge, c = rec.crest || (rec.crest = { n: 0, peak: 0, armed: true, lastWave: -1 });
    if(st && !st.real){
      if(st.waveN !== c.lastWave){ c.lastWave = st.waveN; c.n++; }
      return c.n;
    }
    c.peak = Math.max(S, c.peak * Math.exp(-dt / 10));
    if(c.peak < 0.02) return c.n;
    if(S < 0.25 * c.peak) c.armed = true;
    else if(c.armed && S > 0.55 * c.peak){ c.armed = false; c.n++; }
    return c.n;
  };

  //a-water's getSeaState(): { valid, Hs, Tp, dirX, dirZ }. Invalid or absent keeps the calm
  //default. Cheap: the drivers pick it up on the next tick.
  WaterLayer.prototype.setSeaState = function(st){
    var sea = this.sea;
    if(!st || !st.valid){ sea.valid = false; sea.Hs = CALM_HS_M; sea.Tp = CALM_TP_S; return this; }
    sea.valid = true;
    sea.Hs = Math.max(0, num(st.Hs, CALM_HS_M));
    sea.Tp = num(st.Tp, CALM_TP_S);
    var dx = num(st.dirX, 1), dz = num(st.dirZ, 0), l = Math.sqrt(dx * dx + dz * dz);
    sea.dirX = l > 1e-6 ? dx / l : 1; sea.dirZ = l > 1e-6 ? dz / l : 0;
    var wx = num(st.windX, 0), wz = num(st.windZ, 0);
    sea.U = Math.sqrt(wx * wx + wz * wz);
    sea.level = num(st.seaLevel, 0);
    return this;
  };

  //Replace the source set, diffed by KEY exactly as WindLayer does (a re-keyed voice restarts,
  //and a restart is a click). Source shape (a-land's getWaterSourcesAt):
  //  { key, cls: 'trickle'|'creek'|'river'|'rapids'|'fall', x, y, z, gain, Q, v, e, d, H, A, tier }
  //  { key, cls: 'surf', x, y, z, gain, A (metres of beach), nx, nz (seaward), tier }
  WaterLayer.prototype.setSources = function(sources){
    if(!this.adapter) return this;
    var R = WRm();
    if(!R) return this;
    sources = sources || [];
    var seen = Object.create(null), i, s, k, rec;
    for(i = 0; i < sources.length; i++){
      s = sources[i];
      k = s.key;
      seen[k] = true;
      rec = this.entries[k];
      var recipe = R.recipeFor(s.cls);
      if(rec){
        //Moved by tick(), which glides it there (see CONTINUITY).
        rec.src = s;
        rec.desc.recipe = recipe;
        rec.leaving = false;            //back before it faded out: the same voice, no restart
        continue;
      }
      var desc = { kind: 'recipe', model: 'WaterRecipe', cls: s.cls, recipe: recipe,
                   drivers: this._drive({}, s) };
      desc.drivers.gain = 0;            //presence 0: tick() fades it in
      var entry = {
        id: 'water:' + k,
        kind: 'point',
        assetId: null,
        loop: true,
        volume: 1,
        refDistance: s.cls === 'fall' ? FALL_REF_DIST_M : (s.cls === 'surf' ? SURF_REF_DIST_M : (s.cls === 'lap' ? LAP_REF_DIST_M : REF_DIST_M)),
        maxDistance: MAX_DIST_M,
        position: { x: s.x, y: emitY(s), z: s.z },
        textureDesc: desc
      };
      //Power-normalised line law at the bundle's reference length: the recipe's √A already
      //carries how much beach there is (see audio-math distanceGain).
      if(LINE_CLS[s.cls]){ entry.distanceModel = 'line'; entry.sourceLength = Math.max(0, num(s.A, 0));
                           entry.sourceRefLength = (R.bundle && R.bundle.ref && R.bundle.ref.A) || 100; }
      this.entries[k] = { entry: entry, desc: desc, src: s, presence: 0, leaving: false,
                          A: Math.max(0, num(s.A, 0)) };
      this.adapter.extraEmitters.push(entry);
    }
    //Gone from the list: fade out (tick drops it at silence) rather than cut.
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k) || seen[k]) continue;
      this.entries[k].leaving = true;
    }
    this._n = sources.length;
    return this;
  };

  WaterLayer.prototype._drop = function(entry){
    var arr = this.adapter.extraEmitters, at = arr.indexOf(entry);
    if(at >= 0) arr.splice(at, 1);
  };

  //Per frame: fade, glide and re-drive every live voice from its source (allocation-free).
  WaterLayer.prototype.tick = function(dt){
    if(!this.enabled) return this;
    var fdt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    var kg = 1 - Math.exp(-fdt / GLIDE_S);
    for(var k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var rec = this.entries[k], s = rec.src, drv = rec.desc.drivers;
      if(rec.leaving){
        rec.presence -= fdt / PRESENCE_OUT_S;
        if(rec.presence <= 0){ this._drop(rec.entry); delete this.entries[k]; continue; }
      } else {
        if(rec.presence < 1) rec.presence = Math.min(1, rec.presence + fdt / PRESENCE_IN_S);
        //A leaving voice holds where it was; a live one glides to where its source now is.
        var P = rec.entry.position;
        P.x += (s.x - P.x) * kg; P.y += (emitY(s) - P.y) * kg; P.z += (s.z - P.z) * kg;
        rec.A += (Math.max(0, num(s.A, rec.A)) - rec.A) * kg;
        if(LINE_CLS[s.cls]) rec.entry.sourceLength = rec.A;
      }
      this._drive(drv, s);
      drv.A = rec.A;
      drv.gain *= Math.sin(rec.presence * Math.PI / 2);
      if(s.cls === 'surf' || s.cls === 'lap'){
        drv.S = this._surge(rec, fdt);
        drv.Sn = this._crests(rec, drv.S, fdt);
      }
    }
    this._tickSea(fdt);
    this._tickWakes(fdt);
    return this;
  };

  //--- the open sea --------------------------------------------------------------------------

  //Level of a sea of uncorrelated sources heard from `h` metres above it, relative to an ear at
  //SEA_H0_M: √(ln(1 + R²/h²) / ln(1 + R²/H0²)). Gentle — the sea loses ~6 dB from 2 m to 100 m
  //up, where a point source would lose 34 — because climbing trades loudness for MORE sea.
  WaterLayer.seaHeightGain = function(h){
    var H = h > SEA_H0_M ? h : SEA_H0_M, R2 = SEA_PLANE_R_M * SEA_PLANE_R_M;
    return Math.sqrt(Math.log(1 + R2 / (H * H)) / Math.log(1 + R2 / (SEA_H0_M * SEA_H0_M)));
  };

  //Whitecap coverage as the recipe's `e`: ½·(U/10)^3.41, capped (a gale is not 40× louder).
  WaterLayer.whitecaps = function(U){
    var e = 0.5 * Math.pow(Math.max(0, num(U, 0)) / 10, WHITECAP_EXP);
    return e > 4 ? 4 : e;
  };

  //How much of direction (dx, dz) from (x, z) is sea, 0..1: the probes that land on water.
  //Unknown ground (NaN) counts as sea only when the camera itself is over water — far out past
  //a-land's world there are no heights at all, but on land it is an unstreamed tile.
  WaterLayer.prototype._openness = function(x, z, dx, dz){
    var lvl = this.sea.level || 0, wet = 0;
    if(!this.heightAt) return this._camOverWater ? 1 : 0;
    for(var i = 0; i < SEA_PROBE_M.length; i++){
      var h = this.heightAt(x + dx * SEA_PROBE_M[i], z + dz * SEA_PROBE_M[i]);
      if(!(h === h)){ if(this._camOverWater) wet++; }
      else if(h < lvl - 0.2) wet++;
    }
    return wet / SEA_PROBE_M.length;
  };

  WaterLayer.prototype._tickSea = function(dt){
    var R = WRm(), ad = this.adapter;
    //Only once a-water has said there IS a sea: with no ocean on the page there is nothing to hear.
    var on = this.seaBed && R && ad && this.sea.valid && ad.listenerPos;
    if(!on){ if(this._sea) this._dropSea(); return; }
    var lp = ad.listenerPos, i, v;
    if(!this._sea){
      this._sea = [];
      var recipe = R.recipeFor('sea');
      for(i = 0; i < SEA_VOICES; i++){
        var a = i * 2 * Math.PI / SEA_VOICES;
        var desc = { kind: 'recipe', model: 'WaterRecipe', cls: 'sea', recipe: recipe, drivers: { gain: 0 } };
        var entry = { id: 'water:sea:' + i, kind: 'point', assetId: null, loop: true, volume: 1,
                      refDistance: SEA_RING_M, maxDistance: SEA_MAX_DIST_M,
                      position: { x: lp.x, y: this.sea.level || 0, z: lp.z }, textureDesc: desc };
        this._sea.push({ entry: entry, desc: desc, dx: Math.sin(a), dz: Math.cos(a), open: 0, target: 0 });
        ad.extraEmitters.push(entry);
      }
      this._seaProbeAt = -Infinity;
    }
    this._seaClock = (this._seaClock || 0) + dt;
    if(this._seaClock - this._seaProbeAt >= SEA_PROBE_S){
      this._seaProbeAt = this._seaClock;
      for(i = 0; i < this._sea.length; i++){ v = this._sea[i]; v.target = this._openness(lp.x, lp.z, v.dx, v.dz); }
    }
    var lvl = this.sea.level || 0, ky = lvl + 0.5;
    var h = lp.y - lvl, hg = WaterLayer.seaHeightGain(h);
    var near = smooth01(1 - (h - 0.3) / 2.5);
    var e = WaterLayer.whitecaps(this.sea.U), W = Math.max(0.02, this.sea.Hs);
    var T = this.sea.Tp > 0.5 ? this.sea.Tp : CALM_TP_S;
    var ko = 1 - Math.exp(-dt / SEA_OPEN_TAU_S);
    var dy = lp.y - ky, dist = Math.sqrt(SEA_RING_M * SEA_RING_M + dy * dy);
    //The pipeline's inverse law gives ρ/dist for a voice dist away; the sea is a plane, not a
    //point, so undo that and apply the plane law instead. Air absorption and line of sight still
    //come from the real distance: higher is duller, and a cliff edge still shades the sea.
    var comp = hg * dist / SEA_RING_M;
    for(i = 0; i < this._sea.length; i++){
      v = this._sea[i];
      v.open += (v.target - v.open) * ko;
      var P = v.entry.position;
      P.x = lp.x + v.dx * SEA_RING_M; P.y = ky; P.z = lp.z + v.dz * SEA_RING_M;
      var d = v.desc.drivers;
      d.W = W; d.T = T; d.e = e; d.d = near; d.S = 1;
      //Power, not amplitude, splits between the voices and scales with how open each one is.
      d.gain = this.gain * comp * Math.sqrt(v.open / SEA_VOICES);
    }
  };

  WaterLayer.prototype._dropSea = function(){
    if(!this._sea) return;
    for(var i = 0; i < this._sea.length; i++) this._drop(this._sea[i].entry);
    this._sea = null;
  };

  //--- the wake ------------------------------------------------------------------------------

  //One a-water announcement into its body's running average. Bodies are told apart by the
  //event's `source` (the A-Frame entity that owns the interactor), or by distance when anonymous.
  WaterLayer.prototype._wakeEvent = function(e){
    var sp = num(e.speed, 0);
    if(!(sp > 0)) return;
    var x = num(e.x, 0), y = num(e.y, 0), z = num(e.z, 0), c = null, i;
    for(i = 0; i < this._wakes.length; i++){
      var w = this._wakes[i];
      if(e.source ? w.src === e.source
                  : (!w.src && (w.sx / w.n - x) * (w.sx / w.n - x) + (w.sz / w.n - z) * (w.sz / w.n - z) < WAKE_JOIN_M * WAKE_JOIN_M)){ c = w; break; }
    }
    if(!c){
      if(this._wakes.length >= WAKE_MAX) return;
      c = { src: e.source || null, entry: null, desc: null, n: 0, sv: 0, sr2: 0, sf: 0, sx: 0, sy: 0, sz: 0 };
      this._wakes.push(c);
    }
    //An entry (a foot going in, a hand slapping down) counts a little more than one wade tick:
    //it is the start of the stroke, the loudest part.
    var wgt = e.kind === 'entry' ? 1.5 : 1, r = Math.max(0.02, num(e.radius, 0.08));
    var f = e.submerged == null ? 0.5 : Math.max(0, Math.min(1, num(e.submerged, 0.5)));
    c.n += wgt; c.sv += wgt * sp; c.sr2 += wgt * r * r; c.sf += wgt * f;
    c.sx += wgt * x; c.sy += wgt * y; c.sz += wgt * z;
  };

  WaterLayer.prototype._tickWakes = function(dt){
    var R = WRm(), ad = this.adapter, k = Math.exp(-dt / WAKE_TAU_S);
    for(var i = this._wakes.length - 1; i >= 0; i--){
      var c = this._wakes[i];
      c.n *= k; c.sv *= k; c.sr2 *= k; c.sf *= k; c.sx *= k; c.sy *= k; c.sz *= k;
      if(c.n < 0.02 || !this.wake){
        if(c.entry) this._drop(c.entry);
        this._wakes.splice(i, 1);
        continue;
      }
      if(!R || !ad) continue;
      if(!c.entry){
        c.desc = { kind: 'recipe', model: 'WaterRecipe', cls: 'wake', recipe: R.recipeFor('wake'), drivers: { gain: 0 } };
        c.entry = { id: 'water:wake:' + (this._wakeN = (this._wakeN || 0) + 1), kind: 'point', assetId: null,
                    loop: true, volume: 1, refDistance: WAKE_REF_DIST_M, maxDistance: 120,
                    position: { x: c.sx / c.n, y: c.sy / c.n + 0.2, z: c.sz / c.n }, textureDesc: c.desc };
        ad.extraEmitters.push(c.entry);
      }
      var P = c.entry.position, ref = (R.bundle && R.bundle.ref) || { A: 100, d: 0.3 };
      P.x = c.sx / c.n; P.y = c.sy / c.n + 0.2; P.z = c.sz / c.n;
      var d = c.desc.drivers;
      d.v = c.sv / c.n;
      //Wetted waterline: π r² per limb, limbs counted from how many announcements are live.
      d.A = Math.PI * c.sr2 / WAKE_EVENTS_PER_LIMB / WAKE_A_REF_M2 * ref.A;
      d.d = (c.sf / c.n) / 0.5 * ref.d;
      //Presence: one announcement is a short swell (1 − e^−n), a sustained stroke full level.
      d.gain = this.wakeGain * this.gain * (1 - Math.exp(-c.n));
    }
  };

  //--- the medium and the line -------------------------------------------------------------
  //
  //`state` is a-water's getCameraWaterState(): { valid, overDry, submersion, underwater,
  //flips, … }. `dt` real seconds. Returns the smoothed amount.
  WaterLayer.prototype.setCamera = function(state, dt){
    dt = dt > 0 ? (dt > 0.25 ? 0.25 : dt) : 0.016;
    this._clock += dt;
    var target = 0;
    this._camOverWater = !!(state && state.valid && !state.overDry);
    if(state && state.valid && !state.overDry){
      //submersion is eye height above the surface: +BAND → 0, −BAND → 1.
      target = smooth01((BAND_M - num(state.submersion, 1e6)) / (2 * BAND_M));
    }
    var tau = target > this.submerged ? TAU_IN_S : TAU_OUT_S;
    this.submerged += (target - this.submerged) * (1 - Math.exp(-dt / tau));
    if(this.submerged < 1e-3 && target === 0) this.submerged = 0;
    if(this.adapter && this.adapter.setMedium){
      this.adapter.setMedium(this.submerged > 0 ? 'UNDERWATER' : null, this.submerged);
    }
    //The crossing. a-water's flip counter carries the visuals' hysteresis; the first reading
    //only primes it (arriving in the water at load is not a plunge).
    if(state && state.valid){
      var f = num(state.flips, 0);
      if(this._flips === null) this._flips = f;
      else if(f !== this._flips){
        this._flips = f;
        if(this.line && this._clock - this._lineAt > LINE_REFRACTORY_S){
          this._lineAt = this._clock;
          this._pending.push({ kind: state.underwater ? 'plunge' : 'surface', listener: true,
                               speed: 2, radius: 0.15 });
        }
      }
    }
    this._syncBed();
    return this.submerged;
  };

  //The head-locked bed of what is under the surface, alive only while submerged.
  WaterLayer.prototype._syncBed = function(){
    if(!this.adapter) return;
    var R = WRm();
    var amt = this.submerged;
    if(amt > 0.01 && R){
      if(!this._bed){
        var desc = { kind: 'recipe', model: 'WaterRecipe', cls: 'underwater',
                     recipe: R.recipeFor('underwater'), drivers: { gain: 0 } };
        var entry = { id: 'water:underwater', kind: 'listener', assetId: null, loop: true, volume: 1,
                      dry: true, inMedium: true, position: { x: 0, y: 0, z: 0 }, textureDesc: desc };
        this._bed = { entry: entry, desc: desc };
        this.adapter.extraEmitters.push(entry);
      }
      this._bed.desc.drivers.gain = amt * this.gain;
    } else if(this._bed){
      this._drop(this._bed.entry);
      this._bed = null;
    }
  };

  //--- splashes ----------------------------------------------------------------------------
  //
  //An a-water WaterInteraction impact: { kind, x, y, z, speed, radius, … }. Queued: the buffer
  //needs the AudioContext, which tickOneShots is handed.
  WaterLayer.prototype.impact = function(e){
    if(!e || !this.enabled) return this;
    //The wake hears wades and entries whether or not splash one-shots are on.
    if(this.wake && (e.kind === 'wade' || e.kind === 'entry')) this._wakeEvent(e);
    if(!this.splashes) return this;
    if(e.kind === 'wade' && !this.wade) return this;
    if(this._pending.length > 16) this._pending.shift();
    this._pending.push(e);
    return this;
  };

  //Size class → a few baked variants. Classes are coarse on purpose: a buffer per exact radius
  //and speed would allocate audio in the middle of a frame on every slap.
  WaterLayer.prototype._buffers = function(ctx, kind, radius, speed){
    var SP = SPm();
    if(!SP || !ctx) return null;
    var rc = Math.max(0, Math.min(5, Math.round(Math.log(Math.max(radius, 0.01) / 0.02) / Math.LN2)));
    var sc = Math.max(0, Math.min(4, Math.round(Math.log(Math.max(speed, 0.25) / 0.5) / Math.LN2)));
    var key = kind + ':' + rc + ':' + sc;
    var cache = this._cache || (this._cache = {});
    var set = cache[key];
    if(!set){
      set = cache[key] = [];
      var r = 0.02 * Math.pow(2, rc), v = 0.5 * Math.pow(2, sc);
      for(var i = 0; i < SPLASH_VARIANTS; i++) set.push(SP.splashBuffer(ctx, { kind: kind, radius: r, speed: v }));
    }
    return set;
  };

  //How loud a splash is. Kinetic energy of the water thrown ∝ size³·speed², amplitude ∝ its
  //square root — compressed hard, because a kid's hand and a boulder must both be audible
  //without one deafening and the other vanishing.
  WaterLayer.splashLevel = function(kind, radius, speed){
    var r = Math.max(0.01, num(radius, 0.08)), v = Math.max(0, num(speed, 1));
    var base = kind === 'wade' ? 0.35 : (kind === 'float' ? 0.6 : 0.8);
    var lv = base * Math.pow(r / 0.08, 0.5) * Math.pow(v / 2, 0.8);
    return lv > 1.5 ? 1.5 : lv;
  };

  WaterLayer.prototype.tickOneShots = function(ctx){
    if(!this.adapter || !ctx) return this;
    var now = ctx.currentTime, i;
    for(i = this._live.length - 1; i >= 0; i--){
      if(this._live[i].until > now) continue;
      this._drop(this._live[i].entry);
      this._live.splice(i, 1);
    }
    while(this._pending.length && this._live.length < SPLASH_MAX_LIVE){
      var e = this._pending.shift();
      var kind = e.kind || 'entry';
      var set = this._buffers(ctx, kind, num(e.radius, 0.08), num(e.speed, 1));
      if(!set || !set.length) continue;
      var buf = set[(Math.random() * set.length) | 0];
      var vol = e.listener ? 0.9 : WaterLayer.splashLevel(kind, e.radius, e.speed);
      var entry = {
        id: 'water:splash:' + (this._splashN = (this._splashN || 0) + 1),
        kind: e.listener ? 'listener' : 'point',
        assetId: null, loop: false,
        volume: vol * this.splashGain,
        refDistance: 2, maxDistance: 120,
        position: { x: num(e.x, 0), y: num(e.y, 0), z: num(e.z, 0) },
        buffer: buf
      };
      //The waterline is made at the head: dry, like the wind on your ears, and already the
      //sound of the medium it crosses into (the underwater percept must not muffle it again).
      if(e.listener){ entry.dry = true; entry.inMedium = true; }
      this.adapter.extraEmitters.push(entry);
      this._live.push({ entry: entry, until: now + buf.duration + 0.1 });
    }
    //Anything that could not get a slot this frame is stale by the next one.
    this._pending.length = 0;
    return this;
  };

  //Everything off and handed back.
  WaterLayer.prototype.clear = function(){
    if(!this.adapter) return this;
    for(var k in this.entries) if(this.entries.hasOwnProperty(k)) this._drop(this.entries[k].entry);
    for(var i = 0; i < this._live.length; i++) this._drop(this._live[i].entry);
    if(this._bed) this._drop(this._bed.entry);
    this._dropSea();
    for(var w = 0; w < this._wakes.length; w++) if(this._wakes[w].entry) this._drop(this._wakes[w].entry);
    this.entries = {}; this._live = []; this._bed = null; this._pending.length = 0; this._wakes = [];
    this.submerged = 0;
    if(this.adapter.setMedium) this.adapter.setMedium(null, 0);
    return this;
  };

  //For a read-out: is water silently off, or on and quiet?
  WaterLayer.prototype.describe = function(){
    var out = [], k;
    for(k in this.entries){
      if(!this.entries.hasOwnProperty(k)) continue;
      var s = this.entries[k].src, dv = this.entries[k].desc;
      out.push({ key: k, cls: s.cls, recipe: dv.recipe && dv.recipe.id, tier: s.tier,
                 Q: +(+s.Q || 0).toFixed(2), v: +(+s.v || 0).toFixed(2), e: +(+s.e || 0).toFixed(2),
                 d: +(+s.d || 0).toFixed(2),
                 H: +(+s.H || 0).toFixed(1), A: Math.round(+s.A || 0),
                 W: (s.cls === 'surf' || s.cls === 'lap') ? +(+dv.drivers.W || 0).toFixed(3) : undefined,
                 S: (s.cls === 'surf' || s.cls === 'lap') ? +(+dv.drivers.S || 0).toFixed(2) + (this.entries[k].surge && this.entries[k].surge.real ? ' (a-water)' : ' (clock)') : undefined,
                 dist: s.dist != null ? Math.round(s.dist) : null });
    }
    out.sort(function(a, b){ return (a.dist || 0) - (b.dist || 0); });
    //STARVED: entries the adapter never gave a voice id (its budget ran out, and it skips the
    //rest without a word — that is how the falls went silent in round 3).
    var starved = [], live = this.adapter && this.adapter.live;
    if(live) for(k in this.entries) if(this.entries.hasOwnProperty(k) && !live[this.entries[k].entry.id]) starved.push(k);
    return { voices: out.length, submerged: +this.submerged.toFixed(3), bed: !!this._bed,
             sea: { from: this.sea.valid ? 'a-water' : 'calm default', Hs: +this.sea.Hs.toFixed(2), Tp: +this.sea.Tp.toFixed(1) },
             starved: starved,
             openSea: this._sea ? { open: this._sea.map(function(v){ return +v.open.toFixed(2); }),
                                    whitecaps: +WaterLayer.whitecaps(this.sea.U).toFixed(3),
                                    gain: +(this._sea[0].desc.drivers.gain || 0).toFixed(3) } : null,
             wakes: this._wakes.map(function(c){ var d = c.desc ? c.desc.drivers : {};
               return { v: +(+d.v || 0).toFixed(2), A: +(+d.A || 0).toFixed(1), gain: +(+d.gain || 0).toFixed(3) }; }),
             splashesLive: this._live.length, sources: out };
  };

  Echo.runtime.WaterLayer = WaterLayer;

})();

if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.runtime.WaterLayer; }
