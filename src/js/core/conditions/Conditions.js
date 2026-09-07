//core/conditions — "is this sound allowed to be audible right now?", in one place.
//
//Three unrelated things need the same answer: ecotope pools (does this bird pool belong to
//the current biome/time/weather), placed emitters (a-faraway-land authors a condition block
//per emitter), and music playlists. They were going to grow three subtly-different copies of
//the same AND/OR rules, so the rule lives here and everyone delegates.
//
//SEMANTICS (the whole contract):
//  · A category is a list of allowed values (timeOfDay:['dawn','dusk']). Within a category
//    the values OR — the condition matches if the current situation is ANY of them.
//  · An absent or empty category is UNCONSTRAINED — it always matches. This is what makes
//    "no condition authored" mean "always audible" without a special case.
//  · Range gates (wind) carry their own min/max and only apply when enabled.
//  · Every constrained category and enabled range ANDs together for the final answer.
//
//THE NULL-CONTEXT FORK (`requireContext`), which is a real behavioural choice, not a detail:
//  When the condition constrains a category but the HOST never supplies that value, we can
//  either let it pass (permissive) or fail it (strict). Permissive is the historical
//  EcotopeEngine behaviour and is preserved as the default so existing worlds don't change —
//  but it means a pool tagged timeOfDay:['night'] sings at noon in any host that doesn't
//  call setContext, which reads as a bug the first time an author hits it. Strict callers
//  pass requireContext:true and get silence-until-told instead.
//
//⚠ `ctx.wind` IS METRES PER SECOND, and so are a condition's windMin/windMax.
//
//Written down because for a while it was written nowhere, in either repo. The producer is
//a-faraway-land's core/wind-field.js, which speaks m/s throughout — a host feeds this
//`WindField.state(t).speedMs` at the listener. Get it wrong in either direction and every
//wind-gated sound fires in the wrong conditions with NOTHING ANYWHERE ERRORING, because a
//range that never matches is indistinguishable from a world where those sounds are just rare.
//For scale: 5 m/s is a fresh breeze, 20 m/s is a gale, 33 m/s is a hurricane.
//
//Pure — no Web Audio, no DOM — so the Worker, the main thread and the Node tests share it.

Echo.core = Echo.core || {};
Echo.core.conditions = Echo.core.conditions || {};

(function(C){

  //Categories that are "list of allowed values" shaped. Adding one here is the only edit
  //needed to make it enforced everywhere conditions are consulted.
  var LIST_KEYS = ['timeOfDay', 'weather', 'waterZone', 'biome'];
  C.LIST_KEYS = LIST_KEYS;

  //A condition with nothing constrained at all — the serialized form of "always".
  C.isEmpty = function(cond){
    if(!cond) return true;
    for(var i = 0; i < LIST_KEYS.length; i++){
      var v = cond[LIST_KEYS[i]];
      if(v != null && !Array.isArray(v)) return false;      //scalar shorthand counts
      if(Array.isArray(v) && v.length) return false;
    }
    return !cond.windEnabled;
  };

  //One list category. `allowed` may be an array, a bare string (shorthand), or absent.
  function listMatches(allowed, value, requireContext){
    if(allowed == null) return true;                        //unconstrained
    var list = Array.isArray(allowed) ? allowed : [allowed];
    if(!list.length) return true;                           //empty list == unconstrained
    if(value == null) return !requireContext;               //see the null-context fork above
    return list.indexOf(value) >= 0;
  }
  C.listMatches = listMatches;

  //The answer. `cond` is the authored block (or null), `ctx` is what the host knows right
  //now: { timeOfDay, weather, waterZone, biome, wind }.
  C.matches = function(cond, ctx, opts){
    if(!cond) return true;
    ctx = ctx || {};
    var strict = !!(opts && opts.requireContext);
    for(var i = 0; i < LIST_KEYS.length; i++){
      var k = LIST_KEYS[i];
      if(!listMatches(cond[k], ctx[k], strict)) return false;
    }
    if(cond.windEnabled){
      if(ctx.wind == null){ if(strict) return false; }
      else {
        var lo = cond.windMin == null ? -Infinity : cond.windMin;
        var hi = cond.windMax == null ? Infinity : cond.windMax;
        if(ctx.wind < lo || ctx.wind > hi) return false;
      }
    }
    return true;
  };

})(Echo.core.conditions);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.conditions;
}
