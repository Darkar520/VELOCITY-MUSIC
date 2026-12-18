import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { ANDROID_APK } from '../shared/androidRelease.js';

test('the installation offer links to the verified release APK, including its offline assets', () => {
  const apk = readFileSync(new URL('../frontend/public' + ANDROID_APK, import.meta.url));
  assert.ok(apk.includes(Buffer.from('APK Sig Block 42')));
  assert.ok(apk.includes(Buffer.from('assets/index.html')));
  assert.ok(apk.includes(Buffer.from('assets/assets/index-')));
  assert.equal(apk.includes(Buffer.from('assets/assets\\')), false);
  assert.equal(createHash('sha256').update(apk).digest('hex'),
    '8bde1951ac694e120184fb198b2a7bc18d343e33ad6e18cd3a8e7f9671e1632a');
});
