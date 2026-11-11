//medium/underwater — the "submerged" perceptual preset.
//
//Going underwater is the single most dramatic medium change, and it is almost entirely
//a PERCEPTUAL effect, not a physical sim: the brain's cues for direction (ITD/ILD via the
//air-filled ear canal) break down, highs vanish, and everything gains a slow wobble plus a
//bubble bed. We bottle that as a preset rather than modelling water acoustics literally.
//
//The preset is expressed two ways:
//   1. DESCRIPTOR — the parameter targets + LFO/EQ settings (what an A-Frame attribute or
//      the editor would expose), frozen so later phases can wire richer DSP to the names.
//   2. applySlot() — the cheap subset achievable through the v0.1 per-source schema today:
//      a steep LPF, a reverb-send bump (muffled tank), and SPATIAL COLLAPSE (shrink the
//      listener-local position toward the median plane so HRTF cues flatten). The mid-scoop
//      EQ, wobble LFO and bubble bed are named in the descriptor and land when the worklet
//      grows those stages.

Echo.core = Echo.core || {};
Echo.core.medium = Echo.core.medium || {};

(function(M){

  //Frozen descriptor — the full intended effect. v0.1 applies the subset marked //live.
  M.UNDERWATER = {
    lpfCutoff: 600,        //live — steep muffling
    hpfCutoff: 40,         //live — trim sub rumble
    reverbSend: 0.5,       //live — enclosed, muffled tank
    spatialCollapse: 0.7,  //live — 0 = full HRTF, 1 = fully mono/centred
    //live — AIR → WATER. Sound made in air barely crosses the surface (the impedance
    //mismatch reflects ~99.9 % of it); what an ear under the surface hears from a river on
    //the bank is a murmur, not the river. Without it the LPF alone let a river's low end
    //straight through, and it buried the underwater bed (Dante, 2026-10-05). −30 dB is
    //perceptual, not the ~−30…−60 of a physics table: you should still know the world is
    //up there. Sources flagged FLAG_IN_MEDIUM (the bed itself) are exempt.
    transmissionDb: -30,
    midScoopHz: 900,       //(future) parametric EQ dip centre
    midScoopGainDb: -6,    //(future)
    wobbleHz: 0.4,         //(future) slow detune LFO rate
    wobbleCents: 12,       //(future) detune depth
    bubbleBedAsset: 'amb_underwater_bubbles' //(future) ecotope ambient bed to spawn
  };

  M.AIR = { lpfCutoff: 22050, hpfCutoff: 20, reverbSend: 0, spatialCollapse: 0, transmissionDb: 0 };

  //Mutate one source's param slot in place toward the underwater target. `amount` in
  //[0,1] lets a caller crossfade (e.g. the listener's head crossing the surface).
  M.applySlot = function(floats, base, preset, amount){
    var T = Echo.core.thread, F = T.FIELD;
    preset = preset || M.UNDERWATER;
    amount = amount == null ? 1 : amount;
    //A source already in this medium sounds like it by construction: leave it as it is.
    if(floats[base + F.flags] & T.FLAG_IN_MEDIUM) return floats;
    var lerp = function(a, b){ return a + (b - a) * amount; };

    //Transmission loss across the surface, in dB so the crossfade is perceptually even.
    if(preset.transmissionDb) floats[base + F.gain] *= Math.pow(10, preset.transmissionDb * amount / 20);

    //Pull LPF down toward the muffled target (take the lower of the two so an already
    //occluded source doesn't get BRIGHTER underwater).
    //⚠ In LOG frequency: the waterline crossfade is this `amount`, and a linear-Hz lerp held
    //11 kHz half way under (22 kHz → 600 Hz), so the muffling all arrived in the last few cm.
    var curLpf = floats[base + F.lpfCutoff] || 22050;
    var tgtLpf = preset.lpfCutoff > 0 ? preset.lpfCutoff : curLpf;
    floats[base + F.lpfCutoff] = Math.min(curLpf, curLpf * Math.pow(tgtLpf / curLpf, amount));
    floats[base + F.hpfCutoff] = lerp(floats[base + F.hpfCutoff] || 20, preset.hpfCutoff);
    floats[base + F.reverbSend] = lerp(floats[base + F.reverbSend] || 0, preset.reverbSend);

    //Spatial collapse: scale the listener-local position toward the listener so the HRTF
    //panning flattens (direction becomes ambiguous underwater).
    var k = 1 - preset.spatialCollapse * amount;
    floats[base + F.posX] *= k;
    floats[base + F.posY] *= k;
    floats[base + F.posZ] *= k;
    return floats;
  };
})(Echo.core.medium);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.medium;
}
