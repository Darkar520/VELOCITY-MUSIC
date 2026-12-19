// Integer seconds (>= 0) from a number, a numeric string or a catalog label
// such as "4:12" / "1:02:03". Anything else is unknown and becomes 0.
export function normalizeDurationSeconds(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  if (typeof value !== 'string') return 0;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text));
  if (!/^\d{1,3}(?::[0-5]?\d){1,2}$/.test(text)) return 0;
  return text.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
}
