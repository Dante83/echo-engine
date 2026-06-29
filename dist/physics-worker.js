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
//   { cmd:'listener', position:[x,y,z] }            move the listener (for translation)
//   { cmd:'env', env:{…} }                          medium/material context
//   { cmd:'stop' }                                  stop ticking
// worker → main (NON-SAB mode only): { cmd:'frame', floats:Float32Array, num }  (transferred)
// In SAB mode the snapshot is written into shared memory; the consumer (worklet or main)
// reads it directly and no per-frame message is sent.

(function(){
  var transport = null, resolver = null, timer = null, mode = 'local';

  function tick(){
    if(!resolver || !transport) return;
    if(transport.ring) {
      resolver.drainEvents(transport.ring, {
        setListener: function(rec){ resolver.setListener([rec[1] / 1000, rec[2] / 1000, rec[3] / 1000]); }
      });
    }
    resolver.resolve(transport.snapshot);  //endWrite() flushes: SAB publishes, local sinks
  }

  self.onmessage = function(e){
    var msg = e.data || {};
    switch(msg.cmd){
      case 'init':
        importScripts(msg.bundleUrl);                  //brings in self.Echo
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
        break;

      case 'emitters': if(resolver) resolver.setEmitters(msg.emitters || []); break;
      case 'listener': if(resolver) resolver.setListener(msg.position); break;
      case 'env':      if(resolver) resolver.setEnv(msg.env); break;
      case 'medium':
        //Resolve the preset by name on the worker side (presets aren't structured-clone
        //friendly as live objects, and the bundle already holds them).
        if(resolver){
          var preset = msg.preset ? Echo.core.medium[msg.preset] : null;
          resolver.setMedium(preset, msg.amount);
        }
        break;
      case 'stop':     clearInterval(timer); timer = null; break;
    }
  };
})();
