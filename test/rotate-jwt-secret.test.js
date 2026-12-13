import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

function sandbox(t, value) {
  const dir = mkdtempSync(join(tmpdir(), 'velocity rotate '));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, '.env');
  writeFileSync(file, value);
  return {
    dir,
    run(...args) {
      const result = spawnSync(process.execPath, ['scripts/rotate-jwt-secret.js', '--env-file', file, ...args], { encoding: 'utf8' });
      const output = result.stdout + result.stderr;
      assert.doesNotMatch(output, /prior-value|other-value|[a-f0-9]{128}/i);
      return { status: result.status, output };
    },
    read: (name = '.env') => readFileSync(join(dir, name), 'utf8'),
    files: () => readdirSync(dir),
  };
}
const original = '\uFEFF# canción\r\n JWT_SECRET = "prior-value"\r\nOTHER=other-value\r\n';
test('refuses non-files and leaves a competing rotation and original untouched', t => {
  const env = sandbox(t, original);
  assert.notEqual(env.run('--env-file', env.dir, '--apply', '--yes').status, 0);
  writeFileSync(join(env.dir, '.env.rotate.tmp'), 'occupied');
  assert.notEqual(env.run('--apply', '--yes').status, 0);
  assert.equal(env.read(), original);
  assert.equal(env.read('.env.rotate.tmp'), 'occupied');
  assert.deepEqual(env.files().sort(), ['.env', '.env.rotate.tmp']);
});

test('dry-run and missing confirmation leave every byte unchanged', t => {
  const env = sandbox(t, original);
  for (const args of [[], ['--yes'], ['--dry-run']]) {
    const { output, status } = env.run(...args);
    assert.equal(status, 0);
    assert.match(output, /longitud 11/);
    assert.match(output, /dry-run/);
  }
  for (const args of [['--apply'], ['--dry-run', '--apply', '--yes'], ['--apply', '--yes', '--bad']])
    assert.notEqual(env.run(...args).status, 0);
  assert.deepEqual(env.files(), ['.env']);
  assert.equal(env.read(), original);
});
test('apply preserves BOM, CRLF, other keys, and complete backup without leaking either value', t => {
  const env = sandbox(t, original);
  const { status, output } = env.run('--apply', '--yes');
  assert.equal(status, 0);
  assert.match(output, /guardian.*GET \/api\/status.*sesión/);
  const files = env.files();
  assert.equal(files.length, 2);
  const backup = files.find(name => /^\.env\.bak\.\d+$/.test(name));
  assert.ok(backup);
  assert.equal(env.read(backup), original);
  assert.equal(env.read().replace(/[a-f0-9]{128}/, '"prior-value"'), original);
});
test('absent key, repeated rotation, duplicate keys and invalid UTF-8', t => {
  const env = sandbox(t, 'A=ñ');
  assert.equal(env.run('--apply', '--yes').status, 0);
  const first = env.read();
  assert.match(first, /^A=ñ\nJWT_SECRET=[a-f0-9]{128}\n$/);
  assert.equal(env.run('--apply', '--yes').status, 0);
  assert.notEqual(first, env.read());
  const dup = sandbox(t, 'JWT_SECRET=\nJWT_SECRET=prior-value');
  assert.equal(dup.run('--apply', '--yes').status, 0);
  assert.match(dup.read(), /^JWT_SECRET=([a-f0-9]{128})\nJWT_SECRET=\1$/);
  const invalid = sandbox(t, Buffer.from([255]));
  assert.notEqual(invalid.run('--apply', '--yes').status, 0);
  assert.deepEqual(invalid.files(), ['.env']);
});
