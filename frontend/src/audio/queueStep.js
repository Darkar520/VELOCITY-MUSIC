// The queue may contain online-only tracks while the network disappears.
// Walk at most one lap and keep the original order for reconnection.
export function queueStep(ids, current, { downloads = null, direction = 1, shuffle = false, known = () => true } = {}) {
  const index = ids.indexOf(current);
  if (index < 0) return null;
  const choices = [];
  for (let n = 1; n < ids.length; n++) {
    const id = ids[(index + direction * n + ids.length) % ids.length];
    if (!id || id === current || (downloads && !downloads.has(id)) || !known(id)) continue;
    if (!shuffle) return id;
    choices.push(id);
  }
  if (choices.length) return choices[Math.floor(Math.random() * choices.length)];
  return !downloads || downloads.has(current) ? current : null;
}
