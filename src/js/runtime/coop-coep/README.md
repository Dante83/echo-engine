# COOP/COEP — unlocking the SharedArrayBuffer fast path

The engine's fastest transport (the SAB seqlock shared between the physics **Worker** and
the audio **Worklet**) needs `SharedArrayBuffer`, which the browser only exposes in a
**cross-origin isolated** context. That requires two response headers on the top-level
document:

```
Cross-Origin-Opener-Policy:   same-origin
Cross-Origin-Embedder-Policy: require-corp
```

When present, `globalThis.crossOriginIsolated === true` and `Echo.core.thread.canUseSAB()`
returns true. When absent, **nothing breaks** — `ThreadedEngine` automatically degrades to
the non-SAB Worker (postMessage frames) or the no-thread main-thread path. This only gates
the top performance tier.

## Three ways to get there (in order of preference)

### 1. Set the headers at your server — *do this if you can*
The correct, robust fix. No client code, no extra reload, works for every resource — and
notably it's the only path that reliably loads **Workers** under isolation in Firefox (the
service-worker approach below can block them).

For local dev this repo ships a ready-made server that does exactly this:

```bash
python3 src/python/serve.py 8001        # cross-origin isolated; open /examples/ on it
```

Other examples:

- **Nginx**
  ```nginx
  add_header Cross-Origin-Opener-Policy   same-origin;
  add_header Cross-Origin-Embedder-Policy require-corp;
  ```
- **Vite dev server** (`vite.config.js`)
  ```js
  export default { server: { headers: {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp'
  } } };
  ```
- **Express**
  ```js
  app.use((_, res, next) => {
    res.set('Cross-Origin-Opener-Policy', 'same-origin');
    res.set('Cross-Origin-Embedder-Policy', 'require-corp');
    next();
  });
  ```

### 2. `coi-serviceworker.js` — for static hosts you *don't* control
GitHub Pages, S3, itch.io, `python -m http.server` — anywhere you can't set headers. Drop
the service worker in next to your page and load it first:

```html
<script src="coi-serviceworker.js"></script>   <!-- before everything else -->
<script src="dist/echo-engine.v0.1.0.js"></script>
```

It registers itself, reloads the page once, and thereafter rewrites responses to add the
COI headers (community technique, cf. `gzuidhof/coi-serviceworker`). Constraints:

- **HTTPS or `localhost` only** (service workers require a secure context).
- Serve the file at or above your page's path. A SW controls *clients* within its
  registration scope, but then intercepts **all** of that client's fetches regardless of
  path — so a SW registered for `/examples/` also isolates its `/dist/...` subresource loads.
- Costs one extra reload on first visit, and routes fetches through the SW.

### 3. Do nothing — accept the non-SAB path
Fully supported. `ThreadedEngine` still offloads physics to a Worker and posts frame copies
back via `postMessage` (one frame of extra latency), or resolves on the main thread if there
is no Worker. Feature-identical, just not the fastest.

## `require-corp` and cross-origin assets

Under `require-corp`, **cross-origin** subresources (e.g. audio pulled from a CDN) must send
their own `Cross-Origin-Resource-Policy` / CORS headers or they'll be blocked. The engine's
own files (bundle, worker, worklet) are same-origin and unaffected. If you stream assets
cross-origin, either serve them with `Cross-Origin-Resource-Policy: cross-origin`, or switch
both the document **and** this service worker to `Cross-Origin-Embedder-Policy: credentialless`
(looser: cross-origin requests are sent without credentials).

## Verifying

```js
console.log(Echo.core.thread.describe());
// { sharedArrayBuffer: true, atomics: true, crossOriginIsolated: true, transport: 'sab' }
```

`Echo.core.thread.verifySharing(testWorker)` runs a one-time round-trip proving a *posted*
SAB is genuinely shared (guards an old WebKit quirk where it wasn't). The demo's HUD shows
the active path via `ThreadedEngine.pathLabel()`.
