import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createAndroidLogin, verifiedGoogleNonce } from '../src/services/androidLogin.js';

test('browser login grant requires the original Android verifier and is consumed once', () => {
  let now = 0;
  const login = createAndroidLogin(() => now);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const code = login.issue('a@example.test',challenge);
  assert.match(code, /^[\w-]{43}$/);
  assert.equal(login.consume({code, verifier:challenge}),null);
  assert.equal(login.consume({code, verifier}),'a@example.test');
  assert.equal(login.consume({code, verifier}),null);
  const expired = login.issue('a@example.test',challenge);
  now = 120000;
  assert.equal(login.consume({code:expired,verifier}),null);
  assert.equal(login.issue('a@example.test',''),null);
  assert.equal(login.consume({}),null);
});

test('nonce extraction requires matching verified email, client and structure', () => {
  const claims = {aud:'web',nonce:'proof',email:'abc@example.test'};
  const credential = 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig';
  assert.equal(verifiedGoogleNonce(credential,claims.email,'web'),'proof');
  assert.equal(verifiedGoogleNonce(credential,claims.email,'unknown'),null);
  assert.equal(verifiedGoogleNonce(credential,'other@example.test','web'),null);
  assert.equal(verifiedGoogleNonce('invalid',claims.email,'web'),null);
});
