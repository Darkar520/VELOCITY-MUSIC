import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

test('GET /api/auth/config no consume la cuota de authLimiter ni bloquea /api/auth/login', async (t) => {
  const prevGoogle = process.env.GOOGLE_CLIENT_ID;
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
  t.after(() => {
    if (prevGoogle === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevGoogle;
  });

  const userRepo = {
    findByEmail: async () => null,
    findById: async () => null,
    create: async () => { throw new Error('unused'); },
  };
  const app = createApp({ userRepo, jwtSecret: 'test-secret-for-auth-config-rate-limit-123456' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // 45 consultas de /api/auth/config superan el tope de 40 de authLimiter;
  // ninguna debe devolver 429 ni agotar el bucket de login.
  for (let i = 0; i < 45; i++) {
    const res = await fetch(`${base}/api/auth/config`);
    assert.equal(res.status, 200, `config #${i + 1} devolvió ${res.status}`);
    const body = await res.json();
    assert.equal(body.googleClientId, 'test-google-client-id');
  }

  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example.invalid', password: 'wrong' }),
  });
  assert.notEqual(loginRes.status, 429, 'login no debe quedar bloqueado por lecturas de /api/auth/config');
  assert.equal(loginRes.status, 401);
});
