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

// When an entirely remote queue runs out of playable audio, insert just one
// local track after the cursor. Replace that slot on each offline transition.
// An edit to the queue invalidates ownership of the slot, so user edits win.
export function planContinuation(ids, current, selected, {
  downloads, temporary, automatic = true, known = () => true,
} = {}) {
  const normal = { id: selected, queue: ids, temporary: false };
  if (!temporary && (selected || !downloads?.size || !automatic)) return normal;
  const index = ids.indexOf(current);
  if (index < 0) return normal;
  const borrowed = temporary?.queue === ids && temporary.id === current;
  if (selected && selected !== current) {
    if (!borrowed) return normal;
    return { ...normal, queue: ids.filter(id => id !== current) };
  }
  // Preserve intentional one-track queues, repeat and explicit navigation.
  if (!downloads?.size || (!borrowed && (selected || !automatic))) return normal;
  const saved = Array.from(downloads);
  const start = saved.indexOf(current);
  for (let i = 1; i <= saved.length; i++) {
    const id = saved[(start + i) % saved.length];
    if (!id || id === current || !known(id) || ids.includes(id)) continue;
    const queue = ids.slice();
    queue.splice(borrowed ? index : index + 1, borrowed ? 1 : 0, id);
    return { id, queue, temporary: true };
  }
  return normal;
}
