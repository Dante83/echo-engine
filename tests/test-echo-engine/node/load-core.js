//load-core — bootstrap the framework-agnostic core into a Node global, in the same
//order make-combined.py concatenates it for the browser. Core files attach to a
//global `Echo` (Echo.js binds to globalThis), so we just require them in order.
//
//This is the headless entry point the test pyramid builds on: the thread-spine tests
//need no Web Audio at all (pure Atomics), while the DSP tests layer an
//OfflineAudioContext (node-web-audio-api) on top of the same loaded core.

const path = require('path');
const JS = path.resolve(__dirname, '../../../src/js');

const ORDER = [
  'Echo.js',
  'core/version.js',
  'core/thread/schema.js',
  'core/thread/RingBuffer.js',
  'core/thread/ParamTransport.js',
  'core/thread/env.js',
  'core/spatializer/audio-math.js',
  'core/spatializer/SourceVoice.js',
  'core/spatializer/ReverbBus.js',
  'core/spatializer/VoicePool.js',
  'core/worklet/recipe-bank-module.js',
  'core/spatializer/RecipeBank.js',
  'core/spatializer/Engine.js',
  'core/medium/air-absorption.js',
  'core/medium/material-absorption.js',
  'core/medium/underwater.js',
  'core/conditions/Conditions.js',
  'core/los/LineOfSight.js',
  'core/masks/CoverageMask.js',
  'core/emitters/Emitter.js',
  'core/emitters/PointEmitter.js',
  'core/emitters/ConeEmitter.js',
  'core/emitters/AreaEmitter.js',
  'core/emitters/LineEmitter.js',
  'core/emitters/ListenerAttachedEmitter.js',
  'core/ecotope/EcotopeEngine.js',
  'runtime/EcotopeHost.js',
  'core/playlist/Playlist.js',
  'runtime/PlaylistHost.js',
  'core/texture/GrainGraph.js',
  'core/texture/TextureStats.js',
  'core/texture/WindRecipe.js',
  'core/texture/RecipeVoice.js',
  'core/texture/wind-recipes.js',
  'core/texture/WaterRecipe.js',
  'core/texture/water-recipes.js',
  'core/texture/WaterSplash.js',
  'core/texture/WaterContact.js',
  'core/texture/footstep-profiles.js',
  'core/texture/Footstep.js',
  'core/texture/WindCreak.js',
  'core/bake/probe-contract.js',
  'core/bake/probe-field.js',
  'core/worker/PhysicsResolver.js',
  'core/worklet/SnapshotReader.js',
  'runtime/streaming/SoundscapeStreamer.js',
  'runtime/adapters/three-adapter.js',
  'runtime/adapters/a-sound.js',
  'runtime/ThreadedEngine.js',
  'runtime/WindLayer.js',
  'runtime/WaterLayer.js'
];

for(const rel of ORDER){
  require(path.join(JS, rel));
}

module.exports = globalThis.Echo;
