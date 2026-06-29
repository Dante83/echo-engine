//thread/env — runtime capability detection for the thread spine.
//
//The whole SAB fast-path hinges on cross-origin isolation (COOP/COEP). This is the
//single biggest deployment gotcha for a static, server-free suite, so the engine
//probes it explicitly and the host picks the transport accordingly — never assuming.
//
//There is also a documented WebKit history where a *posted* SharedArrayBuffer was
//not actually shared; so we treat `crossOriginIsolated` as necessary-but-not-
//sufficient and let the host run a one-time round-trip self-test (see verifySharing)
//before committing to the SAB path in production.

Echo.core = Echo.core || {};
Echo.core.thread = Echo.core.thread || {};

(function(T){
  //Sentinel a controlled worker writes back through a posted SAB to prove sharing.
  T.SAB_PROBE_SENTINEL = 0xECC0;

  //Best-effort static capability check. True ⇒ SAB + Atomics exist AND the context
  //is cross-origin isolated (so a posted SAB is shareable, per spec).
  T.canUseSAB = function(){
    try {
      if(typeof SharedArrayBuffer === 'undefined') return false;
      if(typeof Atomics === 'undefined') return false;
      //crossOriginIsolated is defined on Window and WorkerGlobalScope. In Node it's
      //absent, but SAB works there freely — treat "no flag but SAB present" as ok for
      //headless test environments.
      var g = (typeof globalThis !== 'undefined') ? globalThis : self;
      if(typeof g.crossOriginIsolated === 'boolean') return g.crossOriginIsolated;
      return true; //Node / non-browser: SAB usable
    } catch(e){ return false; }
  };

  //One-time runtime proof that a posted SAB is genuinely shared (guards the WebKit
  //quirk). Host calls this with a worker it controls; resolves true if a value the
  //worker wrote via Atomics is visible here.
  T.verifySharing = function(testWorker, timeoutMs){
    return new Promise(function(resolve){
      if(!T.canUseSAB()){ resolve(false); return; }
      var sab = new SharedArrayBuffer(4);
      var view = new Int32Array(sab);
      var done = false;
      var to = setTimeout(function(){ if(!done){ done = true; resolve(false); } }, timeoutMs || 1000);
      testWorker.onmessage = function(){
        if(done) return; done = true; clearTimeout(to);
        resolve(Atomics.load(view, 0) === T.SAB_PROBE_SENTINEL); //worker stamps this if truly shared
      };
      testWorker.postMessage({ cmd: 'echo-sab-probe', sab: sab });
    });
  };

  //Human-readable summary for diagnostics / the demo HUD.
  T.describe = function(){
    var sab = T.canUseSAB();
    var g = (typeof globalThis !== 'undefined') ? globalThis : self;
    return {
      sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
      atomics: typeof Atomics !== 'undefined',
      crossOriginIsolated: (typeof g.crossOriginIsolated === 'boolean') ? g.crossOriginIsolated : null,
      transport: sab ? 'sab' : 'local'
    };
  };
})(Echo.core.thread);

if(typeof module !== 'undefined' && module.exports){
  module.exports = Echo.core.thread;
}
