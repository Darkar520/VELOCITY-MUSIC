// Integer seconds in [0, INT4_MAX] from a number, a numeric string or a
// catalog label such as "4:12" / "1:02:03". Anything else becomes 0 so
// PostgreSQL INTEGER columns never see Infinity or out-of-range values.
const INT4_MAX = 2_147_483_647;

function validSeconds(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const rounded = Math.round(value);
  return rounded > 0 && rounded <= INT4_MAX ? rounded : 0;
}

export function normalizeDurationSeconds(value) {
  if (typeof value === 'number') return validSeconds(value);
  if (typeof value !== 'string') return 0;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return validSeconds(Number(text));
  if (!/^\d{1,3}(?::[0-5]?\d){1,2}$/.test(text)) return 0;
  return validSeconds(text.split(':').map(Number).reduce((total, part) => total * 60 + part, 0));
}
