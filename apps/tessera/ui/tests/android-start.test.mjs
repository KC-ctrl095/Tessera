// The phone app's start and rest, where no unit test of Android's own reaches: read from its source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const main = (path) => readFileSync(new URL(`../../src-tauri/gen/android/app/src/main/${path}`, import.meta.url), 'utf8');
const activity = main('java/dev/tessera/app/MainActivity.kt');

test('Android tells the app about the network only while it is on the screen', () => {
  assert.equal(activity.match(/registerDefaultNetworkCallback/g).length, 1);
  assert.match(activity, /if \(listen\) registerDefaultNetworkCallback\(networkChanges\) else unregisterNetworkCallback\(networkChanges\)/);
  assert.match(activity, /override fun onStop\(\) \{\s+cost\.shown\(false\)/);
});

test('the check at the end of a visit is booked with Android when the app is left', () => {
  const kotlin = (name) => readFileSync(new URL(`../../src-tauri/plugins/background/android/src/main/java/dev/tessera/background/${name}.kt`, import.meta.url), 'utf8');
  const plugin = kotlin('BackgroundPlugin');
  const body = (name) => plugin.match(new RegExp(`fun ${name}\\([^]*?\\n  }\\n`))[0];
  // Frozen or taken away, the app's own clock never gets there.
  assert.match(plugin, /Booking\(\{ PullJob\.runIn\(activity, it - SystemClock\.elapsedRealtime\(\)\) }, \{ PullJob\.callOff\(activity\) }\)/);
  assert.match(body('budget'), /booking\.until\(end\)/);
  assert.match(body('onPause'), /budget\(\)/);
  assert.match(body('onResume'), /booking\.back\(\)/);
  const job = kotlin('PullJob');
  assert.match(job, /if \(delay > 0\) job\.setMinimumLatency\(delay\)/);
  // Without an end Android holds a resting app's job back for half an hour. The periodic one has its period.
  assert.equal(job.match(/JobInfo\.Builder\(/g).length, job.match(/\.setOverrideDeadline\(delay \+ BackgroundBudget\.WINDOW_MS\)|\.setPeriodic\(/g).length);
});

test('without the permission no check is made, and a new version puts the check back on the list', () => {
  const kotlin = (name) => readFileSync(new URL(`../../src-tauri/plugins/background/android/src/main/java/dev/tessera/background/${name}.kt`, import.meta.url), 'utf8');
  const job = kotlin('PullJob');
  // Before the first word to the server: what can't be shown would count as a check that failed.
  assert.match(job, /override fun onStartJob\([^]*?if \(BackgroundPlugin\.inFront \|\| !Notifications\.canPost\(this\)\) \{\s+retryTest\(this\)\s+return false[^]*?Native\.pull/);
  assert.match(job, /fun runIn\([^]*?if \(!allowed\(ctx\) \|\| !Notifications\.canPost\(ctx\)\) return\n/);
  // Android repeats what says so with pauses of up to five hours: both ends ask the one rule.
  assert.match(job, /jobFinished\(params, !success && again\(params\)\)/);
  assert.match(job, /override fun onStopJob\(params: JobParameters\): Boolean = again\(params\)/);
  assert.match(kotlin('AppUpdate'), /ACTION_MY_PACKAGE_REPLACED -> \{\s+AppUpdate\.done\(ctx\)\s+PullJob\.keepChecking\(ctx, true\)/);
});

test('the list of addresses inside the app is packed: 0.7 MB less to download', () => {
  const build = readFileSync(new URL('../../src-tauri/build.rs', import.meta.url), 'utf8');
  assert.match(build, /CARGO_CFG_TARGET_OS[^]*"android"[^]*cargo:rustc-link-arg-cdylib=-Wl,--pack-dyn-relocs=android"/);
});
