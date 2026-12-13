import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink, link } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

// Validate and read the same open file, including on Windows where
// O_NOFOLLOW is unavailable. Reject links and changes of identity.
async function readTarget(path) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat({ bigint: true });
    const entry = await lstat(path, { bigint: true });
    if (!info.isFile() || !entry.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) throw Error();
    return { info, data: await file.readFile() };
  } finally {
    await file.close();
  }
}

async function rotate(args) {
  let file = '.env';
  const flags = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--env-file' && args[i + 1] && !args[i + 1].startsWith('--')) file = args[++i];
    else if (['--apply', '--dry-run', '--yes'].includes(arg)) flags.add(arg);
    else throw Error();
  }
  if (flags.has('--apply') && flags.has('--dry-run')) throw Error();
  const target = resolve(file);
  const apply = flags.has('--apply');
  console.log(apply ? 'Aplicar' : 'Simulación (--dry-run)', target);
  const { info, data: original } = await readTarget(target);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original);
  const key = /^([ \t\uFEFF]*JWT_SECRET[ \t]*=[ \t]*)([^\r\n]*)/gm;
  const matches = [...text.matchAll(key)];
  const current = (matches[0]?.[2] || '').trim().replace(/^(["'])(.*)\1$/, '$2');
  console.log('JWT_SECRET', matches.length ? 'presente' : 'ausente', '· longitud', current.length);
  console.log('Crear respaldo .bak.<timestamp>, generar 64 bytes aleatorios y sustituir el archivo atómicamente.');
  if (!apply) return;
  if (!flags.has('--yes')) {
    if (!process.stdin.isTTY) throw Error();
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if ((await input.question('¿Rotar JWT_SECRET? [sí/no] ')).trim().toLowerCase() !== 'sí') return;
    } finally { input.close(); }
  }

  const lock = target + '.rotate.tmp';
  const handle = await open(lock, 'wx', 0o600);
  const backup = target + '.bak.' + Date.now();
  const temp = backup + '.tmp';
  let staged = false;
  let published = false;
  try {
    const next = randomBytes(64).toString('hex');
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    const updated = matches.length
      ? text.replace(key, (_, prefix) => prefix + next)
      : text + (text && !text.endsWith('\n') ? newline : '') + 'JWT_SECRET=' + next + newline;
    await handle.writeFile(updated, 'utf8');
    await handle.sync();
    await handle.close();
    const copy = await open(temp, 'wx', 0o600);
    staged = true;
    try { await copy.writeFile(original); await copy.sync(); }
    finally { await copy.close(); }
    // Publish only a complete backup, never replace an existing one.
    try {
      await link(temp, backup);
    } catch (error) {
      // Windows reports EISDIR for hard links on exFAT. The exclusive
      // rotation lock serializes writers. Publish the synced sibling by
      // rename only if the destination is absent, never on EEXIST.
      if (!['ENOTSUP','EOPNOTSUPP','ENOSYS','EISDIR'].includes(error.code)) throw error;
      try {
        await lstat(backup);
        throw new Error('Backup already exists');
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      await rename(temp, backup);
      staged = false;
    }
    const checked = await readTarget(target);
    if (checked.info.dev !== info.dev || checked.info.ino !== info.ino || !checked.data.equals(original)) throw Error();
    await rename(lock, target);
    published = true;
    console.log('Respaldo', backup);
    console.log('Reinicia Node mediante el guardian, verifica GET /api/status y vuelve a iniciar sesión en los clientes anteriores.');
  } finally {
    await handle.close();
    if (!published) await unlink(lock);
    if (staged) await unlink(temp);
  }
}

rotate(process.argv.slice(2)).catch(() => {
  console.error('Rotación cancelada. Revisa la ruta, permisos, UTF-8 y opciones [--env-file ruta] [--dry-run | --apply --yes].');
  process.exitCode = 1;
});
