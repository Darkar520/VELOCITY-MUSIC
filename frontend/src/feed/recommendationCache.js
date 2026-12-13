// A small per-consumer cache. Only complete results are reusable.
export function recommendationCache(limit=24, ttl=10*60*1000) {
  const entries = new Map();
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry || entry.until < Date.now()) { entries.delete(key); return null; }
      return entry.value;
    },
    put(key,value) {
      entries.delete(key);
      entries.set(key,{value,until:Date.now()+ttl});
      if (entries.size > limit) entries.delete(entries.keys().next().value);
    },
  };
}
