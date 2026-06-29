//runtime/coop-coep/coi-serviceworker — make a STATIC host cross-origin isolated so the
//engine's SharedArrayBuffer fast path becomes available, with no server configuration.
//
//SharedArrayBuffer (the SAB seqlock transport that lets the physics Worker and the audio
//Worklet share memory) is gated behind CROSS-ORIGIN ISOLATION, which the browser only
//grants when the top-level document carries two response headers:
//
//    Cross-Origin-Opener-Policy:   same-origin
//    Cross-Origin-Embedder-Policy: require-corp
//
//ON A HOST YOU CONTROL, SET THESE AT THE SERVER — that is the correct, robust fix and you
//do NOT need this file (see README.md). But many static hosts (GitHub Pages, S3, itch.io,
//a plain `python -m http.server`) can't set headers. This service worker injects them by
//intercepting responses — a well-known community technique (cf. gzuidhof/coi-serviceworker).
//Without isolation the engine still runs: it degrades to the non-SAB Worker (postMessage)
//or the no-thread main-thread path. This only unlocks the fastest tier.
//
//USAGE: load this file with a normal <script> tag BEFORE your app
//   <script src="coi-serviceworker.js"></script>
//It registers itself as a service worker and reloads the page ONCE so it controls this
//client; on the second load `crossOriginIsolated === true` and SAB is available. The file
//must be served at or above your page's path (a SW controls clients within its scope, but
//then intercepts ALL of that client's fetches regardless of path).

if(typeof window === 'undefined' && typeof self !== 'undefined' && 'ServiceWorkerGlobalScope' in self){
  //=== service-worker context ===============================================
  self.addEventListener('install', function(){ self.skipWaiting(); });
  self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });

  self.addEventListener('fetch', function(event){
    var req = event.request;
    //Chromium throws on only-if-cached for non-same-origin; let those pass untouched.
    if(req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;

    event.respondWith(
      fetch(req).then(function(res){
        //Opaque responses (no-cors cross-origin) have status 0 and immutable headers — we
        //can't isolate them. Same-origin + CORS responses we re-emit with the COI headers.
        if(res.status === 0) return res;
        var headers = new Headers(res.headers);
        headers.set('Cross-Origin-Opener-Policy', 'same-origin');
        headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
        headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: headers });
      }).catch(function(err){
        if(typeof console !== 'undefined') console.error('[coi] fetch failed:', err);
      })
    );
  });
} else if(typeof window !== 'undefined'){
  //=== page context: register, then reload ONCE so the SW controls this client ==========
  (function(){
    var me = document.currentScript && document.currentScript.src;
    var FLAG = 'echo-coi-attempt';                           //guards against reload loops

    if(window.crossOriginIsolated){                          //already isolated — done
      try { sessionStorage.removeItem(FLAG); } catch(e){}
      return;
    }
    if(!window.isSecureContext){
      console.warn('[coi] not a secure context (need https or localhost) — SharedArrayBuffer unavailable; engine will use the non-SAB path.');
      return;
    }
    if(!('serviceWorker' in navigator)){
      console.warn('[coi] no service worker support — SharedArrayBuffer unavailable; engine will use the non-SAB path.');
      return;
    }
    //If we already forced a reload and STILL aren't isolated, stop — never loop. The host
    //probably can't have its headers rewritten (or sends conflicting ones); degrade quietly.
    var tried = false; try { tried = !!sessionStorage.getItem(FLAG); } catch(e){}
    if(tried){
      console.warn('[coi] reloaded once but still not cross-origin isolated — staying on the non-SAB path.');
      return;
    }
    if(!me){ console.warn('[coi] could not resolve own script URL; skipping.'); return; }

    function reloadOnce(){
      try { sessionStorage.setItem(FLAG, '1'); } catch(e){}
      window.location.reload();
    }
    navigator.serviceWorker.register(me).then(function(reg){
      reg.addEventListener('updatefound', reloadOnce);
      //If a worker is active but isn't yet controlling this page, reload to hand over control.
      if(reg.active && !navigator.serviceWorker.controller) reloadOnce();
    }, function(err){
      console.error('[coi] service worker registration failed:', err);
    });
  })();
}
