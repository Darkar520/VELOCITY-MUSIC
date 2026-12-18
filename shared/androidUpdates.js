export function androidCode(name) {
  if (typeof name !== 'string' || !/^[1-9]\d{0,2}(\.(0|[1-9]\d{0,2})){2}$/.test(name)) return 0;
  const [major, minor, patch] = name.split('.').map(Number);
  return major * 1000000 + minor * 1000 + patch;
}

export function releaseHistory(data) {
  const items = data?.releases;
  if (!Array.isArray(items) || !items.length || items.length > 30) throw Error('Invalid Android history');
  let previous = Infinity;
  for (const release of items) {
    const { version, size, sha256, notes } = release;
    const code = androidCode(version);
    if (!code || code >= previous || !Number.isSafeInteger(size) || size < 1 || size > 100000000 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Array.isArray(notes) || !notes.length || notes.length > 10 ||
        !notes.every(note => typeof note === 'string' && note.trim() && note.length <= 240)) {
      throw Error('Invalid Android release');
    }
    previous = code;
  }
  return items;
}
