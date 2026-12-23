import os, re, subprocess

#Concatenate echo-engine's core + runtime source into a single dist bundle
#consumable via <script src="dist/echo-engine.vX.Y.Z.js"></script>.
#Adapted from a-faraway-land/src/python/make-combined.py (itself from A-Starry-Sky),
#with the terser minify step from a-water. Writes, per build:
#  echo-engine.v<VERSION>.js / .min.js      — the page bundle, readable and minified
#  echo-engine.master.js / .master.min.js   — the same, under a stable name (overwritten)
#and removes any older echo-engine.v*.js / .v*.min.js. The version lives in version.txt
#beside this script (just "0.1.0"): to release, edit it and rerun.
#  echo-processor / physics-worker .js/.min.js — the standalone worklet and worker
#Minifying needs terser (`npm i -g terser`); without it the readable files still build.
#
#Load order matters:
#  Echo.js MUST be first — it defines the global `Echo` the rest attaches to.
#  core/* attach engine modules to Echo.core; runtime/* register A-Frame
#  components/adapters that may reference Echo.core symbols at construct time.
#
#Files that don't exist yet are skipped with a warning, so partial/in-progress
#builds still produce a runnable bundle during development.

HERE = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = '../../dist/'
LIB_NAME = 'echo-engine'

#Explicit, dependency-ordered file list (paths relative to ../js/).
JS_FILES = [
    'Echo.js',
    'core/version.js',

    #Phase 0 — thread spine: schema first (the frozen param-block contract), then
    #the SAB ring buffer, then the transport that wraps SAB-or-MessagePort, then env.
    'core/thread/schema.js',
    'core/thread/RingBuffer.js',
    'core/thread/ParamTransport.js',
    'core/thread/env.js',

    #Phase 1 — spatializer: math helpers → per-source chain → reverb bus → voice pool
    #→ the Engine facade that ties them together.
    'core/spatializer/audio-math.js',
    'core/spatializer/SourceVoice.js',
    'core/spatializer/ReverbBus.js',
    'core/spatializer/VoicePool.js',
    #The recipe bank: its worklet module is a FUNCTION in the page bundle, shipped to the
    #AudioWorklet as a Blob URL (no separate file to copy or path to resolve).
    'core/worklet/recipe-bank-module.js',
    'core/spatializer/RecipeBank.js',
    'core/spatializer/Engine.js',

    #Phase 2 — medium/material (core implemented, table-driven).
    'core/medium/air-absorption.js',
    'core/medium/material-absorption.js',
    'core/medium/underwater.js',

    #Shared "is this audible right now" rule — ecotope pools, placed emitters and music
    #playlists all delegate to it, so it must load before all three.
    'core/conditions/Conditions.js',

    #Painted soundscape masks — the read half of a-faraway-land's bed regions. Must load
    #before emitters/AreaEmitter's host binds a sampler onto it.
    'core/masks/CoverageMask.js',

    #Pairwise line-of-sight (terrain heightfield + object boxes) — the 'what is between us'
    #answer the baked ENCLOSURE field structurally cannot give. Needs no bake.
    'core/los/LineOfSight.js',

    #Phase 3 — emitter taxonomy (point deep; others stubbed behind frozen interfaces).
    'core/emitters/Emitter.js',
    'core/emitters/PointEmitter.js',
    'core/emitters/ConeEmitter.js',
    'core/emitters/AreaEmitter.js',
    'core/emitters/LineEmitter.js',
    'core/emitters/ListenerAttachedEmitter.js',

    #Phase 5 — procedural ecotope rules engine (early slice).
    'core/ecotope/EcotopeEngine.js',

    #Sequenced beds: music / radio over a painted region. Pure rules engine, same shape as
    #EcotopeEngine — it decides what plays next and on which crossfade slot, never touching
    #Web Audio. Its host is below, beside EcotopeHost.
    'core/playlist/Playlist.js',

    #Endless audio: a short recording made to run forever without repeating. Both are PURE —
    #the analysis that feeds them is an offline bake in a-faraway-land, and what ships is a
    #small descriptor. SourceVoice.playTexture is the consumer.
    'core/texture/GrainGraph.js',
    'core/texture/TextureStats.js',
    #Wind as statistics rather than as a recording: aeroacoustics -> a TextureStats
    #descriptor, retuned in place per block from a live wind field. AFTER TextureStats,
    #which owns COMPRESS, MOD_RATES and erbBands and which this reads rather than restates.
    'core/texture/WindRecipe.js',
    'core/texture/RecipeVoice.js',
    'core/texture/wind-recipes.js',
    'core/texture/WaterRecipe.js',
    'core/texture/water-recipes.js',
    'core/texture/WaterSplash.js',
    'core/texture/WaterContact.js',
    #Footsteps synthesised from the surface, the walker's weight and speed, and footwear (AFTER WaterSplash:
    #a puddle step is its wade).
    'core/texture/footstep-profiles.js',   #step profiles learned from recordings (BEFORE Footstep, which reads them)
    'core/texture/Footstep.js',
    'core/texture/WindCreak.js',

    #Phase 4 — baked acoustics: the frozen contract + the consumption half
    #(a-faraway-land's SoundProbeBake produces the fields this side drinks).
    'core/bake/probe-contract.js',
    'core/bake/probe-field.js',

    #Thread fast-path — the PURE halves (producer resolve + consumer read), bundled so
    #they run on the main thread (fallback) and are unit-testable. The standalone Worker /
    #Worklet ENTRIES that wrap them are in STANDALONE_FILES below (separate global scopes).
    'core/worker/PhysicsResolver.js',
    'core/worklet/SnapshotReader.js',

    #Runtime adapters — A-Frame `a-sound` component + streaming. Guarded for AFRAME.
    'runtime/adapters/three-adapter.js',
    'runtime/adapters/a-sound.js',
    'runtime/streaming/SoundscapeStreamer.js',
    #Host that orchestrates the Worker + Worklet + native Engine (browser-only glue).
    'runtime/ThreadedEngine.js',
    #Ecotope glue (spawn/age/free one-shots) — shared by the SceneAdapter and the editor's
    #ThreadedEngine audition, so authored scatter sounds the same in both.
    'runtime/EcotopeHost.js',
    #Playlist glue (start/crossfade/prefetch tracks) — bound by BOTH the SceneAdapter and
    #ThreadedEngine, for the same reason EcotopeHost is: the editor drives ThreadedEngine and
    #never touches the adapter, so anything wired only adapter-side is inaudible while
    #authoring and fine in the build. That split is expensive to debug; don't reintroduce it.
    'runtime/PlaylistHost.js',
    #Wind: a source list from a-faraway-land becomes a set of texture voices that are
    #RETUNED in place per block rather than re-spawned. After the adapters (it hangs off
    #SceneAdapter.extraEmitters) and after core/texture/WindVoice, which builds what it tunes.
    'runtime/WindLayer.js',
    'runtime/WaterLayer.js',
]

#NOTE: the AudioWorkletProcessor (core/worklet/echo-processor.js) and the physics
#Worker (core/worker/physics-worker.js) are NOT bundled here — they are loaded as
#separate files by addModule()/new Worker(). They ship to dist/ verbatim (see
#copy step below) because a worklet/worker cannot share the page's global scope.
STANDALONE_FILES = [
    'core/worklet/echo-processor.js',
    'core/worker/physics-worker.js',
]

#The COOP/COEP service worker is also standalone (loaded as a SW, never bundled), but it
#must be served at or above the consuming page's path to control it. Copy it both to dist/
#(for apps that serve dist/ at their root) and to examples/ (so the demo, served from the
#repo root at /examples/, can register it within its own scope). (src_rel, [dest_dirs]).
EXTRA_COPIES = [
    ('runtime/coop-coep/coi-serviceworker.js', ['../../dist', '../../examples']),
]


def minify(src_path, dst_path):
    #terser reads the readable file and writes the .min.js next to it. Returns False
    #(and leaves no half-written file) if terser is missing or fails.
    try:
        proc = subprocess.Popen(['terser', src_path, '--compress', '--mangle'],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = proc.communicate()
    except FileNotFoundError:
        print('terser not found; skipped ' + os.path.basename(dst_path) + ' (`npm i -g terser`)')
        return False
    if proc.returncode != 0 or not out:
        print('terser failed on ' + os.path.basename(src_path) + ': ' + err.decode()[:400])
        return False
    with open(dst_path, 'wb') as w:
        w.write(out)
    print('Minified: %s (%d -> %d bytes)' % (dst_path, os.path.getsize(src_path), len(out)))
    return True


def read_version():
    path = os.path.join(HERE, 'version.txt')
    try:
        with open(path, encoding='utf-8') as f:
            version = f.read().strip()
    except OSError:
        raise SystemExit('version.txt not found beside make-combined.py (' + path + ')')
    if version[:1] in ('v', 'V'):
        version = version[1:]
    if not re.match(r'^\d+\.\d+\.\d+$', version):
        raise SystemExit('version.txt must hold major.minor.patch, e.g. 1.3.0 (got %r)' % version)
    return version

def publish(out_dir, lib, version, readable, minified=None):
    #Writes lib.vX.js (+ .min.js when minified is given), overwrites lib.master.js (+ .min.js),
    #then deletes every OTHER version's lib.v*.js / .v*.min.js. Deletion runs only after the
    #writes succeed, so a failed build never leaves dist/ without a bundle.
    os.makedirs(out_dir, exist_ok=True)
    versioned = os.path.join(out_dir, '%s.v%s' % (lib, version))
    master = os.path.join(out_dir, lib + '.master')
    if isinstance(readable, str):
        readable = readable.encode('utf-8')
    outputs = [(versioned + '.js', readable), (master + '.js', readable)]
    if minified is not None:
        outputs += [(versioned + '.min.js', minified), (master + '.min.js', minified)]
    for path, data in outputs:
        with open(path, 'wb') as w:
            w.write(data)
        print('Wrote ' + path)
    current = {os.path.basename(versioned + '.js'), os.path.basename(versioned + '.min.js')}
    stale = re.compile(r'^%s\.v\d+\.\d+\.\d+(\.min)?\.js$' % re.escape(lib))
    for name in sorted(os.listdir(out_dir)):
        if stale.match(name) and name not in current:
            os.remove(os.path.join(out_dir, name))
            print('Removed old ' + name)


def terse(text):
    #The page bundle minified in memory, for publish(). None if terser is missing or fails.
    try:
        proc = subprocess.Popen(['terser', '--compress', '--mangle'], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        out, err = proc.communicate(text.encode('utf-8'))
    except FileNotFoundError:
        print('terser not found; skipped the .min.js bundle (`npm i -g terser`)')
        return None
    if proc.returncode != 0 or not out:
        print('terser failed on the bundle: ' + err.decode()[:400])
        return None
    return out


def main():
    #Anchor all paths to this script's location, not the caller's CWD, so the build
    #works from anywhere (repo root, src/python, an IDE run config, …).
    here = HERE
    version = read_version()
    js_dir = os.path.join(here, '../js') + '/'
    out_dir = os.path.abspath(os.path.join(here, OUTPUT_DIR))
    os.makedirs(out_dir, exist_ok=True)

    #Strip any Node-only `if(typeof exports ...)` export blocks (the dual-env shim
    #core files use for headless testing) so the browser bundle stays clean.
    export_block = re.compile(r"(if\s*\(\s*typeof\s+(module|exports)\b.*?\n\})", re.DOTALL)

    blocks, missing = [], []
    for rel in JS_FILES:
        path = os.path.join(js_dir, rel)
        if not os.path.exists(path):
            missing.append(rel)
            continue
        with open(path, 'r') as f:
            blocks.append(re.sub(export_block, '', f.read()))

    combined = '\n'.join(blocks)
    publish(out_dir, LIB_NAME, version, combined, terse(combined))
    if missing:
        print('  (skipped %d not-yet-created file(s): %s)' % (len(missing), ', '.join(missing)))

    #Copy standalone worklet/worker files verbatim to dist/ (no concat).
    for rel in STANDALONE_FILES:
        src = os.path.join(js_dir, rel)
        if not os.path.exists(src):
            continue
        dst = os.path.abspath(os.path.join(out_dir, os.path.basename(rel)))
        with open(src, 'r') as r, open(dst, 'w') as w:
            w.write(r.read())
        print('Copied standalone: ' + dst)
        minify(dst, dst[:-3] + '.min.js')

    #Copy any extra standalone files to one-or-more destinations (anchored to here).
    for rel, dests in EXTRA_COPIES:
        src = os.path.join(js_dir, rel)
        if not os.path.exists(src):
            continue
        with open(src, 'r') as r:
            data = r.read()
        for d in dests:
            dst = os.path.abspath(os.path.join(here, d, os.path.basename(rel)))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, 'w') as w:
                w.write(data)
            print('Copied extra: ' + dst)


if __name__ == '__main__':
    main()
