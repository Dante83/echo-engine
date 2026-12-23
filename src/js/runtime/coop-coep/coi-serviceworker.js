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
//do NOT need this file (see README.md, "Cross-origin isolation"). But many static hosts
//(GitHub Pages, S3, itch.io, a plain `python -m http.server`) can't set headers. This service
//worker injects them by intercepting responses — a well-known community technique (cf.
//gzuidhof/coi-serviceworker). Without isolation the engine still runs: it degrades to the
//non-SAB Worker (postMessage) or the no-thread main-thread path. This only unlocks the fastest
//tier.
//
//USAGE: load this file with a normal <script> tag, FIRST, on every page that should be
//isolated:
//   <script src="/coi-serviceworker.js"></script>
//On a page's first visit it registers the service worker, tells it to isolate this page's
//folder, and reloads ONCE; from then on `crossOriginIsolated === true` and SAB is available.
//
//ONLY THE PAGES THAT LOAD THIS FILE ARE ISOLATED. Each one tells the worker its folder
//(location.pathname up to the last '/'), and the worker remembers the list in Cache Storage.
//Every other page in its scope is passed through untouched. That matters because an isolated
//page blocks cross-origin files that don't opt in (CDN scripts, web fonts, embeds), so a
//blog or docs page beside the demos keeps working. Note the folder: every page in it is
//isolated, not just the one that loaded the file.
//
//WHERE TO PUT IT: at or above BOTH your pages AND every Worker script they start, usually the
//site root. An isolated page refuses a Worker whose script arrives without the COEP header,
//and a Worker's script is only seen by a service worker whose scope covers the WORKER's URL,
//not the page's. A copy beside the page in examples/x/ never sees a worker loaded from
//static/js/, so that worker silently fails to start (this is what kept A-Starry-Sky's sky
//worker and a-faraway-land's horizon worker from starting beside echo-engine).

if(typeof window === 'undefined' && typeof self !== 'undefined' && 'ServiceWorkerGlobalScope' in self){
  //=== service-worker context ===============================================
  self.addEventListener('install', function(){ self.skipWaiting(); });
  self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });

  //The folders to isolate, as pathname prefixes, kept in Cache Storage so they outlive this
  //worker (the browser stops and restarts service workers whenever it likes).
  var STORE = 'echo-coi-config-v1';
  var KEY = new URL('__echo-coi-paths', self.registration.scope).href;
  var paths = null;                  //null until loaded
  var loading = null;
  function loadPaths(){
    if(!loading){
      loading = caches.open(STORE)
        .then(function(c){ return c.match(KEY); })
        .then(function(r){ return r ? r.json() : []; })
        .catch(function(){ return []; })
        .then(function(list){ paths = Array.isArray(list) ? list : []; return paths; });
    }
    return loading;
  }
  loadPaths();
  function isolated(url){
    var p = new URL(url).pathname;
    for(var i = 0; i < paths.length; i++) if(p.indexOf(paths[i]) === 0) return true;
    return false;
  }

  //A page that loaded this file asks for its folder to be isolated; reply once it is stored.
  self.addEventListener('message', function(event){
    var msg = event.data || {};
    if(msg.type !== 'echo-coi-isolate' || typeof msg.path !== 'string') return;
    var reply = function(){ if(event.ports && event.ports[0]) event.ports[0].postMessage({type: 'echo-coi-ack', path: msg.path}); };
    event.waitUntil(loadPaths().then(function(){
      if(paths.indexOf(msg.path) >= 0) return;
      paths = paths.concat([msg.path]);
      return caches.open(STORE).then(function(c){
        return c.put(KEY, new Response(JSON.stringify(paths), {headers: {'Content-Type': 'application/json'}}));
      });
    }).then(reply, reply));
  });

  function withHeaders(req){
    return fetch(req).then(function(res){
      //Opaque responses (no-cors cross-origin) have status 0 and immutable headers.
      if(res.status === 0) return res;
      var headers = new Headers(res.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
      return new Response(res.body, {status: res.status, statusText: res.statusText, headers: headers});
    }).catch(function(err){
      //A real network error, not undefined (which the browser rejects as "Failed to convert
      //value to 'Response'"). Requests cut off by a reload land here too.
      if(typeof console !== 'undefined') console.warn('[coi] fetch failed:', req.url, err);
      return Response.error();
    });
  }

  self.addEventListener('fetch', function(event){
    var req = event.request;
    //Chromium throws on only-if-cached for non-same-origin; let those pass untouched.
    if(req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;

    //Only documents and worker scripts need the headers: COOP/COEP isolate a page, and an
    //isolated page will only start a Worker whose script carries COEP too (harmless on a worker
    //started by a page that isn't isolated). Everything else goes straight to the network:
    //same-origin and CORS files are allowed under COEP anyway, and opaque cross-origin ones
    //can't be fixed here. Routing every texture and tile through this worker only cost time.
    var d = req.destination;
    var isPage = req.mode === 'navigate' || d === 'document' || d === 'iframe';
    var isWorker = d === 'worker' || d === 'sharedworker';
    if(isWorker){ event.respondWith(withHeaders(req)); return; }
    if(!isPage) return;

    if(paths){                                  //the usual case: decide now, untouched if not ours
      if(isolated(req.url)) event.respondWith(withHeaders(req));
      return;
    }
    //Just restarted and the list isn't read yet: wait for it.
    event.respondWith(loadPaths().then(function(){
      return isolated(req.url) ? withHeaders(req) : fetch(req);
    }));
  });
} else if(typeof window !== 'undefined'){
  //=== page context: register, ask for this folder, then reload ONCE ======================
  (function(){
    //Without its query: the worker's identity is its URL, so ?v=2 on one page and not another
    //would make two workers that keep replacing each other.
    var me = document.currentScript && document.currentScript.src.split(/[?#]/)[0];
    var dir = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1);
    var FLAG = 'echo-coi-attempt:' + dir;                    //guards against reload loops

    if(window.crossOriginIsolated){                          //already isolated — done
      try { sessionStorage.removeItem(FLAG); } catch(e){}
      return;
    }
    if(!window.isSecureContext){
      console.warn('[coi] not a secure context (need https or localhost) — SharedArrayBuffer unavailable; engine will use the non-SAB path.');
      return;
    }
    if(!('serviceWorker' in navigator)){
      console.warn('[coi] no service worker support (e.g. some private windows) — SharedArrayBuffer unavailable; engine will use the non-SAB path.');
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

    //Reload only when BOTH are true: the worker controls this page, and it has stored this
    //folder. Reloading earlier lands on a load that still isn't isolated, with the once-only
    //flag already spent (reloading on `updatefound`, mid-install, used to leave A-Starry-Sky
    //needing a manual refresh). The worker claims its pages on activate, which fires
    //`controllerchange`; on a later page the worker is already in control.
    var acked = false, controlled = !!navigator.serviceWorker.controller, reloading = false;
    function maybeReload(){
      if(reloading || !acked || !controlled) return;
      reloading = true;
      try { sessionStorage.setItem(FLAG, '1'); } catch(e){}
      window.location.reload();
    }
    navigator.serviceWorker.addEventListener('controllerchange', function(){ controlled = true; maybeReload(); });

    navigator.serviceWorker.register(me).then(function(){
      return navigator.serviceWorker.ready;
    }).then(function(reg){
      var ch = new MessageChannel();
      ch.port1.onmessage = function(e){
        if(e.data && e.data.type === 'echo-coi-ack'){ acked = true; maybeReload(); }
      };
      reg.active.postMessage({type: 'echo-coi-isolate', path: dir}, [ch.port2]);
    }).catch(function(err){
      console.error('[coi] service worker registration failed:', err);
    });
  })();
}
