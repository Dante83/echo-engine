//_runner — a dependency-free test micro-runner. Keeps the thread-spine tier
//runnable with plain `node` (no npm install), which is the cheapest CI tier. The
//heavier OfflineAudioContext tiers can adopt a real framework later; this stays lean.

let passed = 0, failed = 0;
const fails = [];

function test(name, fn){
  try { fn(); passed++; process.stdout.write('  ✓ ' + name + '\n'); }
  catch(e){ failed++; fails.push([name, e]); process.stdout.write('  ✗ ' + name + '\n    ' + e.message + '\n'); }
}

function eq(a, b, msg){
  if(a !== b) throw new Error((msg || 'eq') + ': expected ' + b + ', got ' + a);
}
function approx(a, b, tol, msg){
  if(Math.abs(a - b) > (tol == null ? 1e-6 : tol)) throw new Error((msg || 'approx') + ': ' + a + ' !~ ' + b);
}
function ok(cond, msg){ if(!cond) throw new Error(msg || 'expected truthy'); }

function done(){
  process.stdout.write('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

module.exports = { test, eq, approx, ok, done };
