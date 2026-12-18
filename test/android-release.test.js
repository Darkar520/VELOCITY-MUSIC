import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ANDROID_VERSION, ANDROID_APK } from '../shared/androidRelease.js';
import { history, nativeDigest, notes } from '../android/release.mjs';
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
