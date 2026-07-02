//_runner — a dependency-free test micro-runner. Keeps the thread-spine tier
//runnable with plain `node` (no npm install), which is the cheapest CI tier. The
//heavier OfflineAudioContext tiers can adopt a real framework later; this stays lean.
//
//Tests are QUEUED and executed sequentially by done(), awaiting each one — an async
//test's assertions therefore actually run (and fail the process) before the summary.
//The earlier fire-and-forget version printed ✓ the moment an async fn returned its
//pending promise, then process.exit()ed past the un-awaited assertions.

let passed = 0, failed = 0;
const queue = [];

function test(name, fn){ queue.push([name, fn]); }

function eq(a, b, msg){
  if(a !== b) throw new Error((msg || 'eq') + ': expected ' + b + ', got ' + a);
}
function approx(a, b, tol, msg){
  if(Math.abs(a - b) > (tol == null ? 1e-6 : tol)) throw new Error((msg || 'approx') + ': ' + a + ' !~ ' + b);
}
function ok(cond, msg){ if(!cond) throw new Error(msg || 'expected truthy'); }

async function done(){
  for(const [name, fn] of queue){
    try { await fn(); passed++; process.stdout.write('  ✓ ' + name + '\n'); }
    catch(e){ failed++; process.stdout.write('  ✗ ' + name + '\n    ' + e.message + '\n'); }
  }
  process.stdout.write('\n' + passed + ' passed, ' + failed + ' failed\n');
  process.exit(failed ? 1 : 0);
}

module.exports = { test, eq, approx, ok, done };
