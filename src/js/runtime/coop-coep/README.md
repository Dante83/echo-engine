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
The correct, robust fix. No client code, no extra reload, works for every resource.

Send them on the **Worker scripts too**, not just the page: an isolated page refuses to start a
Worker whose script arrives without `Cross-Origin-Embedder-Policy: require-corp`, with no error
beyond a failed `onerror`. Setting them for the whole site (as in the examples below) covers this.
On Cloudflare Pages or Netlify, a `_headers` file at the site root does it:

```
/demos/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp

/js/*
  Cross-Origin-Embedder-Policy: require-corp
```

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
GitHub Pages, S3, itch.io, `python -m http.server` — anywhere you can't set headers. Serve the
service worker from your **site root** and load it first on each page that should be isolated:

```html
<script src="/coi-serviceworker.js"></script>   <!-- before everything else -->
<script src="dist/echo-engine.v0.1.0.js"></script>
```

On a page's first visit it registers itself, tells the worker to isolate that page's folder,
and reloads once; from then on the worker adds the COI headers to that folder's pages and to
every Worker script (community technique, cf. `gzuidhof/coi-serviceworker`). Constraints:

- **HTTPS or `localhost` only** (service workers require a secure context).
- **Serve it at or above both your pages and every Worker script they start** — normally the
  site root. A service worker intercepts a page's ordinary fetches wherever they point, but a
  Worker's own script is only seen by a service worker whose scope covers the *worker's* URL.
  With the file beside the page in `/demos/`, a worker loaded from `/js/` gets no COEP header
  and the isolated page refuses to start it, silently.
- **Only the folders of pages that load it are isolated.** The worker keeps that list in Cache
  Storage and passes every other page through untouched, so pages with CDN scripts, fonts or
  embeds elsewhere on the site keep working. Everything in an isolated folder is isolated.
- Only pages and Worker scripts go through the worker; other files go straight to the network.
- Costs one reload on the first visit to each isolated folder. Where service workers are
  unavailable (some private windows), the page simply stays on the non-SAB path.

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
