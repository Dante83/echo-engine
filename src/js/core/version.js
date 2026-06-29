//version — semver parse/compare helpers, used to detect soundscape.json/runtime
//version mismatches under the same additive-format policy a-faraway-land uses for
//map.json. Lifted intentionally from a-land's core/version.js so the suite stays
//consistent; attaches to Echo.core.

Echo.core = Echo.core || {};

Echo.core.parseVersion = function(versionString){
  var match = /^(\d+)\.(\d+)\.(\d+)$/.exec(versionString);
  if(!match){
    throw new Error('echo-engine: invalid version string "' + versionString + '" (expected major.minor.patch)');
  }
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10)
  };
};

//Returns -1, 0, or 1 (a < b, a === b, a > b).
Echo.core.compareVersions = function(a, b){
  var pa = typeof a === 'string' ? Echo.core.parseVersion(a) : a;
  var pb = typeof b === 'string' ? Echo.core.parseVersion(b) : b;
  if(pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if(pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if(pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
};
