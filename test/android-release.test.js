import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { ANDROID_VERSION, ANDROID_APK } from '../shared/androidRelease.js';
import { history, nativeDigest, nativeOutputDirectory, notes } from '../android/release.mjs';
import { androidCode, releaseHistory } from '../shared/androidUpdates.js';

test('the installation offer links to the verified release APK, including its offline assets', () => {
  const apk = readFileSync(new URL('../frontend/public' + ANDROID_APK, import.meta.url));
  assert.ok(apk.includes(Buffer.from('APK Sig Block 42')));
  assert.ok(apk.includes(Buffer.from('assets/index.html')));
  assert.ok(apk.includes(Buffer.from('assets/assets/index-')));
  assert.equal(apk.includes(Buffer.from('assets/assets\\')), false);
  const latest = history[0];
  assert.equal(latest.version, ANDROID_VERSION);
  assert.equal(notes.version, ANDROID_VERSION);
  assert.deepEqual(latest.notes, notes.notes);
  assert.equal(latest.native, nativeDigest(), 'Android changes require npm run release:android');
  assert.equal(latest.size, apk.length);
  assert.equal(createHash('sha256').update(apk).digest('hex'), latest.sha256);
});

test('PlaybackService declares the Media3 session intent required by SessionToken', () => {
  const manifest = readFileSync(new URL('../android/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  const service = manifest.match(/<service[\s\S]*?PlaybackService[\s\S]*?<\/service>/)?.[0];
  assert.ok(service, 'PlaybackService must have an explicit service declaration');
  assert.match(service, /androidx\.media3\.session\.MediaSessionService/);
});

test('the signed app retains a phone launcher and advertises the TV launcher with artwork', () => {
  const manifest = readFileSync(new URL('../android/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  const activity = manifest.match(/<activity\b[^>]*MainActivity[^>]*>[\s\S]*?<\/activity>/)?.[0];
  const filters = activity.match(/<intent-filter>[\s\S]*?<\/intent-filter>/g);
  for(const category of ['LAUNCHER','LEANBACK_LAUNCHER']) {
    assert.ok(filters.some(f=>f.includes('android.intent.action.MAIN') && f.includes('android.intent.category.'+category+'"')));
  }
  for(const feature of ['android.hardware.touchscreen','android.software.leanback']) {
    assert.ok(manifest.includes('android:name="'+feature+'" android:required="false"'));
  }
  assert.match(manifest,/android:banner="@drawable\/tv_banner"/);
  const web = JSON.parse(readFileSync(new URL('../frontend/public/manifest.webmanifest',import.meta.url)));
  assert.equal(web.orientation,'any');
  assert.deepEqual(web.shortcuts.map(item=>item.url),['/auto','/tv']);
});

test('the native build output directory can live outside the repository', () => {
  const external = resolve('external-release');
  assert.equal(nativeOutputDirectory({ VELOCITY_ANDROID_OUTPUT: external }), external);
  assert.match(nativeOutputDirectory({}), /android[\\/]out$/);
});

test('Android release order is numeric and untrusted download paths or malformed data are rejected', () => {
  assert.ok(androidCode('3.10.0') > androidCode('3.9.999'));
  const latest = history[0];
  for (const version of ['../apk', '3.1000.0', '3.4.01', '3.4', '0.0.0']) assert.equal(androidCode(version), 0);
  for (const change of [{ size: 0 }, { size: 100000001 }, { sha256: 'x'.repeat(64) }, { notes: [] }, { version: '3.2.x' }]) {
    assert.throws(() => releaseHistory({ releases: [{ ...latest, ...change }] }));
  }
  assert.throws(() => releaseHistory({ releases: [latest, latest] }));
  assert.throws(() => releaseHistory({ releases: [...history].reverse() }));
  assert.throws(() => releaseHistory({ releases: [] }));
});
