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
    'ef2a61ee00ddd2496ba9d137b15a4352e0d50fe06471b244bb324c917b395680');
});
