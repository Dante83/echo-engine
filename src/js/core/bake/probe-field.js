//bake/probe-field — CONSUME a baked acoustic probe field (probe-contract's other half).
//
//probe-contract.js froze the artifact shape + the trilerp math; this module is the
//runtime consumption seam, now that a-faraway-land's SoundProbeBake actually produces
//fields (packed Float32: PROBE_FIELDS.length floats per probe, probe index x-fastest
//then y then z — see the bake's header). Three jobs, all pure (no Web Audio, no DOM),
//so both the main-thread SceneAdapter and the physics Worker use the SAME logic:
//
//  fromPacked(header, floats)  manifest `probeField` header + the .bin bytes → a field
//                              probe-contract.validate accepts (null if it doesn't).
//  sampleAt(field, p)          trilerp EVERY contract field at a world position — the
//                              acoustic fingerprint of standing at p (drives the reverb
//                              bus + ambience coloring at the listener).
//  occlusionDelta / applySlot  per-SOURCE occlusion, folded into one frozen param slot.
//
//OCCLUSION HEURISTIC (worth being honest about): the bake stores per-PROBE enclosure —
//"how sealed-in is this spot" — not pairwise listener↔source visibility. We approximate
//pairwise occlusion as |occ(source) − occ(listener)|: listener and source in the SAME
//cave → both ~1, delta ~0, unmuffled (correct — you're in the room with it); source in
//a cave while you stand outside (or vice versa) → delta ~1, muffled (correct); both in
//the open → 0 (correct). The one case it misses is two DIFFERENT enclosures with equal
//enclosure values — acceptable for v0.1, and strictly better than no occlusion at all.
//Head-locked ambience/UI has no meaningful world position, so it is EXEMPTED HERE rather
//than by every caller: applySlot leaves any slot carrying thread.FLAG_DRY untouched. The
//emitter owns that decision (ListenerAttachedEmitter/AreaEmitter set it by default), which
//is why there is no kind check in this file — a dry point source is equally valid.

Echo.core = Echo.core || {};
Echo.core.bake = Echo.core.bake || {};

(function(B){

  var PF = B.probeField = {};

  //Occlusion strength → how hard a fully-occluded source is muffled/quieted. Tuned, not
  //physical: −85% gain and an LPF slide toward 1.2 kHz reads as "behind a wall" without
  //losing the source entirely.
  var OCC_GAIN_CUT = 0.85;
  var OCC_LPF_FLOOR = 1200;   //Hz
  var OCC_WET_CUT = 0.7;      //occluded sources also reach the room's reverb less

  //Build a runtime field from the manifest's probeField header + the fetched Float32
  //payload. Returns null (never throws) when the pieces don't add up — a missing/corrupt
  //bin must degrade to "no baked acoustics", not break the soundscape.
  PF.fromPacked = function(header, floats){
    if(!header || !floats) return null;
    var stride = header.stride || B.PROBE_FIELDS.length;
    var field = {
      version: header.version,
      bounds: header.bounds,
      dims: header.dims,
      probes: floats,
      stride: stride,
      fields: header.fields || B.PROBE_FIELDS.slice()
    };
    var v = B.validate(field);
    if(!v.ok) return null;
    var n = field.dims.nx * field.dims.ny * field.dims.nz;
    if(floats.length < n * stride) return null;   //validate() only checks ≥ n
    //Precompute field name → packed offset once (sampleAt runs per frame).
    field._offset = {};
    for(var i = 0; i < field.fields.length; i++) field._offset[field.fields[i]] = i;
    return field;
  };

  //Trilerp ONE named field at world position p (probe-contract's own trilerp).
  PF.valueAt = function(field, p, name){
    var f = field._offset ? field._offset[name] : B.PROBE_FIELDS.indexOf(name);
    if(f == null || f < 0) return 0;
    var probes = field.probes, stride = field.stride, nx = field.dims.nx, ny = field.dims.ny;
    return B.trilerp(field, p, function(ix, iy, iz){
      return probes[(ix + nx * (iy + ny * iz)) * stride + f];
    });
  };

  //The full acoustic fingerprint at p (v2 fields). `out` is reused when given (per-frame,
  //no GC).
  PF.sampleAt = function(field, p, out){
    out = out || {};
    out.rt60Low     = PF.valueAt(field, p, 'rt60Low');
    out.rt60Mid     = PF.valueAt(field, p, 'rt60Mid');
    out.rt60High    = PF.valueAt(field, p, 'rt60High');
    out.preDelay    = PF.valueAt(field, p, 'preDelay');
    out.reverbGain  = PF.valueAt(field, p, 'reverbGain');
    out.echoDensity = PF.valueAt(field, p, 'echoDensity');
    out.occLow      = PF.valueAt(field, p, 'occLow');
    out.occMid      = PF.valueAt(field, p, 'occMid');
    out.occHigh     = PF.valueAt(field, p, 'occHigh');
    out.arrivalX    = PF.valueAt(field, p, 'arrivalX');
    out.arrivalY    = PF.valueAt(field, p, 'arrivalY');
    out.arrivalZ    = PF.valueAt(field, p, 'arrivalZ');
    return out;
  };

  //Pairwise-ish occlusion between the listener (pre-sampled) and a source position —
  //the |Δ enclosure| heuristic documented in the header, now PER BAND (the bake's
  //occlusion is transmission-aware, so a thin wooden wall gives dLow < dHigh: bass
  //passes, hiss doesn't). `out` is reused when given (per-source per-frame, no GC).
  PF.occlusionDelta = function(field, listenerSample, sourcePos, out){
    out = out || {};
    if(!field || !listenerSample || !sourcePos){ out.low = out.mid = out.high = 0; return out; }
    var l = PF.valueAt(field, sourcePos, 'occLow')  - listenerSample.occLow;
    var m = PF.valueAt(field, sourcePos, 'occMid')  - listenerSample.occMid;
    var h = PF.valueAt(field, sourcePos, 'occHigh') - listenerSample.occHigh;
    if(l < 0) l = -l; if(m < 0) m = -m; if(h < 0) h = -h;
    out.low = l > 1 ? 1 : l; out.mid = m > 1 ? 1 : m; out.high = h > 1 ? 1 : h;
    return out;
  };

  //Fold baked acoustics into ONE resolved param slot (after Emitter.toSlot, before/with
  //the medium percept — same idiom as medium.applySlot). occ = {low,mid,high} deltas:
  //  · gain duck from the mean of the LOW+MID deltas — a bass-transparent wall ducks
  //    less overall (the leaking lows carry the level)…
  //  · …while the LPF slides toward 1.2 kHz by the HIGH delta — highs die first, so the
  //    same wall reads as a muffled bassy thump, not just "quieter".
  //  · room wetness: the listener's baked reverbGain raises the source's reverbSend
  //    (occluded sources reach the room's reverb less — they're not in the room).
  //The slot schema is untouched (still gain + one LPF per source) — the bands collapse
  //here, so the thread contract doesn't change.
  PF.applySlot = function(floats, base, occ, listenerSample){
    var T = Echo.core.thread, F = T.FIELD;
    //Dry sources sit outside the room entirely — no duck, no LPF slide, no wetness raise.
    if(floats[base + F.flags] & T.FLAG_DRY) return floats;
    var oGain = occ ? (occ.low + occ.mid) * 0.5 : 0;
    var oHigh = occ ? occ.high : 0;
    //IN DECIBELS, not amplitude. Occlusion is a dB-like quantity (terrain LOS writes Maekawa's
    //dB / MAX_ATT_DB into it), so the duck is (1 − OCC_GAIN_CUT)^o: the same −16.5 dB when fully
    //occluded as before, but HALF the dB at half occlusion. The linear 1 − 0.85·o gave only
    //−1.6 dB at Maekawa's 5 dB shadow edge and −3.8 dB for a 10 dB hill: diffraction squashed.
    if(oGain > 0) floats[base + F.gain] *= Math.pow(1 - OCC_GAIN_CUT, oGain);
    //And the LPF slides in LOG frequency (geometric lerp). A linear Hz slide from 20 kHz to
    //1.2 kHz sat at 10.6 kHz at half occlusion — inaudibly dull — and did all its muffling in
    //the last tenth; per octave it is 4.9 kHz, the middle of the ramp the ear hears.
    if(oHigh > 0){
      var lpf = floats[base + F.lpfCutoff];
      if(lpf > OCC_LPF_FLOOR) floats[base + F.lpfCutoff] = lpf * Math.pow(OCC_LPF_FLOOR / lpf, oHigh);
    }
    if(listenerSample){
      var oMid = occ ? occ.mid : 0;
      var send = floats[base + F.reverbSend], room = listenerSample.reverbGain * (1 - OCC_WET_CUT * oMid);
      if(room > send) floats[base + F.reverbSend] = room > 1 ? 1 : room;
    }
    return floats;
  };

})(Echo.core.bake);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.bake;
}
