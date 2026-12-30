//worker/physics-worker — the "second worker": a dedicated thread that resolves the
//emitter set into the param snapshot every tick, off the main thread.
//
//This file is STANDALONE — it is loaded with `new Worker(url)`, NOT concatenated into the
//page bundle (a Worker has its own global scope). It pulls in the full engine via
//importScripts(bundleUrl) so it can reuse the exact same Emitter/medium/PhysicsResolver
//code the main thread uses — there is no second, divergent implementation of the physics.
//
//Protocol (main → worker):
//   { cmd:'init', mode, sab?, ringSab?, maxSources, ringCapacity?, bundleUrl, intervalMs? }
//   { cmd:'emitters', emitters:[descriptor…] }     replace the live emitter set
//   { cmd:'listener', position:[x,y,z], orient? }   move the listener; orient {fx..uz} turns
//                                                   head-locked offsets
//   { cmd:'env', env:{…} }                          medium/material context
//   { cmd:'stop' }                                  stop ticking
// worker → main (NON-SAB mode only): { cmd:'frame', floats:Float32Array, num }  (transferred)
// In SAB mode the snapshot is written into shared memory; the consumer (worklet or main)
// reads it directly and no per-frame message is sent.

(function(){
  var transport = null, resolver = null, timer = null, mode = 'local';

  //Report the REAL reason for any uncaught worker error back to the host. The host's
  //Worker.onerror sees only an opaque "error" event (Firefox blanks the message for
  //security), so without this a failure here is undiagnosable.
  self.onerror = function(message, source, lineno, colno, error){
    try { self.postMessage({ cmd: 'worker-error', message: (error && error.message) || String(message), source: source, lineno: lineno }); } catch(e){}
  };

  function tick(){
    if(!resolver || !transport) return;
    if(transport.ring) {
      resolver.drainEvents(transport.ring, {
        setListener: function(rec){
          var o = { fx: rec[4] / 1000, fy: rec[5] / 1000, fz: rec[6] / 1000, ux: rec[7] / 1000, uy: rec[8] / 1000, uz: rec[9] / 1000 };
          resolver.setListener({ position: [rec[1] / 1000, rec[2] / 1000, rec[3] / 1000],
                                 orient: (o.fx || o.fy || o.fz) ? o : null });
        }
      });
    }
    resolver.resolve(transport.snapshot);  //endWrite() flushes: SAB publishes, local sinks
  }

  self.onmessage = function(e){
    var msg = e.data || {};
    switch(msg.cmd){
      case 'init':
        try {
          importScripts(msg.bundleUrl);                //brings in self.Echo
        } catch(err){
          //Most likely cause under cross-origin isolation: the bundle fetch was blocked by
          //COEP (no CORP header) when importScripts bypassed the page's service worker.
          self.postMessage({ cmd: 'worker-error', message: 'importScripts(' + msg.bundleUrl + ') failed: ' + (err && err.message || err), stack: err && err.stack });
          return;
        }
        var T = Echo.core.thread;
        mode = msg.mode || 'local';
        if(mode === 'sab'){
          transport = T.attachTransport(msg);          //rebuild SAB views from posted buffers
        } else {
          //Non-SAB: endWrite ships a transferable copy back to main via postMessage.
          transport = {
            mode: 'local',
            snapshot: new T.LocalSnapshot(msg.maxSources, function(floats, num){
              self.postMessage({ cmd: 'frame', floats: floats, num: num }, [floats.buffer]);
            }),
            ring: T.createRing({ capacity: msg.ringCapacity || 256 })
          };
        }
        resolver = new Echo.core.worker.PhysicsResolver({ maxSources: msg.maxSources });
        clearInterval(timer);
        timer = setInterval(tick, msg.intervalMs || 16); //~60 Hz physics; audio reads faster
        self.postMessage({ cmd: 'worker-ready', mode: mode });
        break;

      case 'emitters': if(resolver) resolver.setEmitters(msg.emitters || []); break;
      case 'listener': if(resolver) resolver.setListener({ position: msg.position, orient: msg.orient }); break;
      case 'env':      if(resolver) resolver.setEnv(msg.env); break;
      case 'medium':
        //Resolve the preset by name on the worker side (presets aren't structured-clone
        //friendly as live objects, and the bundle already holds them).
        if(resolver){
          var preset = msg.preset ? Echo.core.medium[msg.preset] : null;
          resolver.setMedium(preset, msg.amount);
        }
        break;
      //Baked acoustics. ThreadedEngine has always POSTED this and the worker never listened,
      //so the whole worker path silently ran without baked reverb/occlusion while the
      //main-thread fallback had it. The packed field is plain data (Float32Array + POJOs), so
      //it structured-clones intact and needs no rebuild.
      case 'probeField': if(resolver) resolver.setProbeField(msg.field || null); break;
      //Pairwise line-of-sight. Only the BOXES cross the boundary — `heightAt` is a function,
      //so terrain LoS stays a main-thread concern (see PhysicsResolver.setLineOfSight).
      case 'masks':      if(resolver) resolver.setMasks(msg.masks || null); break;
      //Tiles stream in over time; without this the worker's set stays a bare header.
      case 'maskTile':   if(resolver) resolver.putMaskTile(msg.maskId, msg.tileIdx, msg.pixels); break;
      case 'lineOfSight':
        if(resolver) resolver.setLineOfSight({ boxes: msg.boxes || null, samples: msg.samples });
        break;
      case 'stop':     clearInterval(timer); timer = null; break;
    }
  };
})();
