//Echo.js — the echo-engine global namespace bootstrap.
//
//MUST load first. Every other source file attaches to the `Echo` object this
//defines: core engine modules → `Echo.core.*`, framework adapters (A-Frame /
//Three.js) → `Echo.runtime.*`. Mirrors a-faraway-land's `ALand.js` convention so
//the whole webland suite shares one mental model.
//
//Dual-environment by design: the *core* must run headless (Node + an
//OfflineAudioContext shim, for CI tests) AND in the browser. So this file makes no
//assumption about `window` — it binds to `globalThis`. A-Frame/Three adapters are
//the ONLY parts allowed to touch `window`/`AFRAME`, and they guard for it.

(function(root){
  var Echo = root.Echo || {};
  root.Echo = Echo;

  //Sub-namespaces. `core` = framework-agnostic engine (no Three/A-Frame). `runtime`
  //= the adapters + components that bind core to A-Frame/Three at use-site.
  Echo.core = Echo.core || {};
  Echo.runtime = Echo.runtime || {};

  //Bake-offline philosophy, asserted in code as well as the README: echo-engine
  //drives parametric DSP at runtime from baked data — it does NOT simulate ray/wave
  //acoustics in the audio thread. Feature code can read this to stay honest.
  Echo.PHILOSOPHY = 'bake-offline-drive-parameters-at-runtime';

  Echo.VERSION = '0.2.0';
})(typeof globalThis !== 'undefined' ? globalThis : this);
