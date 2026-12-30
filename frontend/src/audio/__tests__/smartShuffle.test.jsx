import { describe, it, expect } from 'vitest';
import { buildSmartShuffleOrder, buildNextShuffleCycle, orderSmartShuffleTail } from '../smartShuffle.js';

const NOW = 1_700_000_000_000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function track(id, artist, genre, title, extra = {}) {
  return { id, artist, genre, title, durationSeconds: 180, album: 'Álbum', ...extra };
}

function lookupFrom(tracks) {
  const map = new Map(tracks.map(t => [t.id, t]));
  return (id) => map.get(id) || null;
}

describe('smartShuffle', () => {
  it('1: ciclo de 40 únicas, sin currentId, no muta y unplayed antes que played', () => {
    const tracks = [
      track('current', 'Current Artist', 'House', 'Current Song'),
      ...Array.from({ length: 40 }, (_, i) => track(`p${i}`, `Artist ${i}`, i % 2 ? 'House' : 'Electrónica', `Song ${i}`)),
    ];
    const poolIds = Array.from({ length: 40 }, (_, i) => `p${i}`);
    const snapshot = [...poolIds];
    const history = ['p0', 'p1', 'p2', 'p3', 'p4'];
    const out = buildSmartShuffleOrder(poolIds, 'current', {
      lookup: lookupFrom(tracks), shuffleHistory: history, now: NOW, rng: mulberry32(42),
    });
    expect(out).toHaveLength(40);
    expect(new Set(out).size).toBe(40);
    expect(out).not.toContain('current');
    expect(poolIds).toEqual(snapshot);
    expect(out.slice(0, 35)).not.toContain('p0');
    const firstPlayedPos = Math.min(...history.map(id => out.indexOf(id)));
    expect(firstPlayedPos).toBeGreaterThanOrEqual(35);
    expect(out.slice(35)).toEqual(expect.arrayContaining(history));
  });

  it('2: cohesión House/Electrónica sobre Metal/Baladas', () => {
    const tracks = [
      track('cur', 'House Artist', 'House', 'House Seed'),
      ...Array.from({ length: 5 }, (_, i) => track(`h${i}`, `House ${i}`, 'House', `House ${i}`)),
      ...Array.from({ length: 5 }, (_, i) => track(`m${i}`, `Metal ${i}`, 'Metal', `Metal ${i}`)),
      ...Array.from({ length: 5 }, (_, i) => track(`b${i}`, `Ballad ${i}`, 'Baladas', `Ballad ${i}`)),
    ];
    const pool = [...Array.from({ length: 5 }, (_, i) => `h${i}`), ...Array.from({ length: 5 }, (_, i) => `m${i}`), ...Array.from({ length: 5 }, (_, i) => `b${i}`)];
    const out = buildSmartShuffleOrder(pool, 'cur', { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(7) });
    const first5 = out.slice(0, 5);
    const houseCount = first5.filter(id => id.startsWith('h')).length;
    expect(houseCount).toBeGreaterThanOrEqual(4);
    expect(houseCount).toBeGreaterThan(first5.filter(id => id.startsWith('m') || id.startsWith('b')).length);
  });

  it('3: 0 artistas consecutivos repetidos', () => {
    const artists = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const tracks = [track('cur', 'Cur Artist', 'Pop', 'Cur Song')];
    const pool = [];
    artists.forEach((artist, a) => {
      for (let i = 0; i < 3; i++) {
        const id = `t${a}-${i}`;
        pool.push(id);
        tracks.push(track(id, artist, 'Pop', `${artist} ${i}`));
      }
    });
    const out = buildSmartShuffleOrder(pool, 'cur', { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(11) });
    expect(out).toHaveLength(18);
    const artistOf = (id) => tracks.find(t => t.id === id).artist;
    for (let i = 1; i < out.length; i++) expect(artistOf(out[i])).not.toBe(artistOf(out[i - 1]));
    expect(artistOf(out[0])).not.toBe('Cur Artist');
  });

  it('4: cooldown — recientes de 10 min relegadas tras frescas del mismo género', () => {
    const tracks = [
      track('cur', 'Cur Artist', 'House', 'Cur Song'),
      ...Array.from({ length: 3 }, (_, i) => track(`fresh${i}`, `Fresh ${i}`, 'House', `Fresh ${i}`)),
      ...Array.from({ length: 3 }, (_, i) => track(`stale${i}`, `Stale ${i}`, 'House', `Stale ${i}`)),
    ];
    const pool = ['fresh0', 'fresh1', 'fresh2', 'stale0', 'stale1', 'stale2'];
    const playStats = Object.fromEntries(['stale0', 'stale1', 'stale2'].map(id => [id, { last: NOW - 10 * 60_000, count: 5 }]));
    const out = buildSmartShuffleOrder(pool, 'cur', {
      lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(3),
      recentIds: ['stale0', 'stale1', 'stale2'], playStats,
    });
    expect(out.slice(0, 3).sort()).toEqual(['fresh0', 'fresh1', 'fresh2']);
    const maxFresh = Math.max(...['fresh0', 'fresh1', 'fresh2'].map(id => out.indexOf(id)));
    const minStale = Math.min(...['stale0', 'stale1', 'stale2'].map(id => out.indexOf(id)));
    expect(maxFresh).toBeLessThan(minStale);
  });

  it('5: versiones Song X / Live / Remix no quedan pegadas', () => {
    const tracks = [
      track('cur', 'Cur Artist', 'Pop', 'Intro Song'),
      track('x', 'X Artist', 'Pop', 'Song X'),
      track('x-live', 'X Artist', 'Pop', 'Song X (Live)'),
      track('x-remix', 'X Artist', 'Pop', 'Song X (Remix)'),
      track('o1', 'Other One', 'Pop', 'Other One'),
      track('o2', 'Other Two', 'Pop', 'Other Two'),
      track('o3', 'Other Three', 'Pop', 'Other Three'),
    ];
    const out = buildSmartShuffleOrder(['x', 'x-live', 'x-remix', 'o1', 'o2', 'o3'], 'cur', {
      lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(5),
    });
    expect(out).toHaveLength(6);
    for (let i = 1; i < out.length; i++) {
      const pair = new Set([out[i - 1], out[i]]);
      expect(pair.has('x') && (pair.has('x-live') || pair.has('x-remix'))).toBe(false);
    }
  });

  it('6: dos semillas distintas producen órdenes distintas', () => {
    const tracks = [track('cur', 'Cur Artist', 'Pop', 'Cur Song')];
    const pool = [];
    for (let i = 0; i < 20; i++) {
      const id = `v${i}`;
      pool.push(id);
      tracks.push(track(id, `Artist ${i}`, i % 3 === 0 ? 'House' : 'Pop', `Song ${i}`));
    }
    const a = buildSmartShuffleOrder(pool, 'cur', { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(1) });
    const b = buildSmartShuffleOrder(pool, 'cur', { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(2) });
    expect(a).not.toEqual(b);
    expect(new Set(a).size).toBe(20);
    expect(new Set(b).size).toBe(20);
  });

  it('7: buildNextShuffleCycle no abre con lastPlayed ni últimas 3 de history', () => {
    const tracks = Array.from({ length: 10 }, (_, i) => track(`id${i}`, `Artist ${i}`, 'House', `Song ${i}`));
    const allIds = Array.from({ length: 10 }, (_, i) => `id${i}`);
    const history = ['id0', 'id1', 'id2', 'id3', 'id7', 'id8', 'id9'];
    const out = buildNextShuffleCycle(allIds, 'id9', { lookup: lookupFrom(tracks), shuffleHistory: history, now: NOW, rng: mulberry32(9) });
    expect(new Set(out).size).toBe(10);
    expect(out[0]).not.toBe('id9');
    expect(out.slice(0, 3)).not.toContain('id7');
    expect(out.slice(0, 3)).not.toContain('id8');
    expect(out.slice(0, 3)).not.toContain('id9');
    expect(out[out.length - 1]).toBe('id9');
  });

  it('8: orderSmartShuffleTail excluye, deduplica y evita último artista', () => {
    const tracks = [
      track('e1', 'First', 'House', 'E1'),
      track('e2', 'Second', 'House', 'E2'),
      track('e3', 'LastArtist', 'House', 'E3'),
      track('n1', 'LastArtist', 'House', 'N1'),
      track('n2', 'Fresh A', 'House', 'N2'),
      track('n3', 'Fresh B', 'House', 'N3'),
    ];
    const out = orderSmartShuffleTail(['e1', 'e2', 'e3'], ['e1', 'n1', 'n2', 'n2', 'n3', 'e3'], {
      lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(4),
    });
    expect(out).toEqual(expect.arrayContaining(['n1', 'n2', 'n3']));
    expect(new Set(out).size).toBe(3);
    expect(out).not.toContain('e1');
    expect(out).not.toContain('e3');
    expect(out[0]).not.toBe('n1');
  });

  it('9: límites — vacío, 1, 2 y mono-artista sin bucle ni duplicados', () => {
    const tracks = [
      track('cur', 'Cur', 'Pop', 'Cur'),
      track('solo', 'Solo Artist', 'Pop', 'Solo'),
      track('m1', 'Mono', 'Pop', 'M1'),
      track('m2', 'Mono', 'Pop', 'M2'),
      track('m3', 'Mono', 'Pop', 'M3'),
      track('m4', 'Mono', 'Pop', 'M4'),
      track('m5', 'Mono', 'Pop', 'M5'),
    ];
    const ctx = { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(1) };
    expect(buildSmartShuffleOrder([], 'cur', ctx)).toEqual([]);
    expect(buildSmartShuffleOrder(['solo'], 'cur', ctx)).toEqual(['solo']);
    expect(buildSmartShuffleOrder(['cur'], 'cur', ctx)).toEqual([]);
    expect(buildSmartShuffleOrder(['solo', 'm1'], 'cur', ctx)).toHaveLength(2);
    const mono = buildSmartShuffleOrder(['m1', 'm2', 'm3', 'm4', 'm5'], 'cur', ctx);
    expect(mono).toHaveLength(5);
    expect(new Set(mono).size).toBe(5);
    expect(buildNextShuffleCycle(['only'], 'only', ctx)).toEqual([]);
    expect(buildNextShuffleCycle([], 'x', ctx)).toEqual([]);
  });

  it('10: rendimiento — 1000 pistas en < 50 ms, 999 únicas', () => {
    const houseArtists = ['Disclosure', 'Peggy Gou', 'FISHER', 'Chris Lake', 'John Summit', 'Fred again..', 'Dom Dolla', 'Duke Dumont', 'MK', 'Purple Disco Machine'];
    const tracks = Array.from({ length: 1000 }, (_, i) => track(`t${i}`, houseArtists[i % houseArtists.length], 'House', `Song ${i}`));
    const pool = Array.from({ length: 1000 }, (_, i) => `t${i}`);
    const start = performance.now();
    const out = buildSmartShuffleOrder(pool, 't0', { lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(123) });
    const elapsed = performance.now() - start;
    expect(out).toHaveLength(999);
    expect(new Set(out).size).toBe(999);
    expect(out).not.toContain('t0');
    expect(elapsed).toBeLessThan(50);
  });

  it('11: ft/feat y roster & sin género explícito — Daft Punk no se parte', () => {
    const tracks = [
      track('cur', 'Daft Punk', '', 'Current Song'),
      track('k', 'Kraftwerk', 'Electrónica', 'Kraftwerk Song'),
      track('ts', 'Taylor Swift', 'Pop', 'Taylor Song'),
      track('ft', 'Daft Punk ft. Pharrell Williams', '', 'Feat Song'),
    ];
    const out = buildSmartShuffleOrder(['ts', 'ft', 'k'], 'cur', {
      lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(42),
    });
    expect(out).toHaveLength(3);
    expect(out[0]).toBe('k');
    expect(out[0]).not.toBe('ts');
    expect(out[0]).not.toBe('ft');
  });

  it('12: pool grande > 150 ordenado por género — House no queda tras los primeros 150', () => {
    const tracks = [track('cur', 'Cur Artist', 'House', 'Cur Song')];
    const pool = [];
    for (let i = 0; i < 180; i++) {
      const id = `m${i}`;
      pool.push(id);
      tracks.push(track(id, `Metal ${i}`, 'Metal', `Metal ${i}`));
    }
    for (let i = 0; i < 40; i++) {
      const id = `h${i}`;
      pool.push(id);
      tracks.push(track(id, `House ${i}`, 'House', `House ${i}`));
    }
    const out = buildSmartShuffleOrder(pool, 'cur', {
      lookup: lookupFrom(tracks), now: NOW, rng: mulberry32(42),
    });
    expect(out).toHaveLength(220);
    expect(new Set(out).size).toBe(220);
    const houseInFirst5 = out.slice(0, 5).filter(id => id.startsWith('h')).length;
    expect(houseInFirst5).toBeGreaterThanOrEqual(3);
  });

  it('13: nuevo ciclo variado sin sesgo viejo y age < 0 sin penalización -3.0', () => {
    const tracks = Array.from({ length: 30 }, (_, i) => track(`id${i}`, `Artist ${i}`, 'House', `Song ${i}`));
    const allIds = Array.from({ length: 30 }, (_, i) => `id${i}`);
    const history = [...allIds];
    const a = buildNextShuffleCycle(allIds, 'id29', { lookup: lookupFrom(tracks), shuffleHistory: history, now: NOW, rng: mulberry32(1) });
    const b = buildNextShuffleCycle(allIds, 'id29', { lookup: lookupFrom(tracks), shuffleHistory: history, now: NOW, rng: mulberry32(2) });
    expect(new Set(a).size).toBe(30);
    expect(new Set(b).size).toBe(30);
    expect(a).not.toEqual(b);
    expect(a.slice(0, 3)).not.toContain('id29');
    expect(a.slice(0, 3)).not.toContain('id27');
    expect(a.slice(0, 3)).not.toContain('id28');
    expect(b.slice(0, 3)).not.toContain('id29');
    expect(b.slice(0, 3)).not.toContain('id27');
    expect(b.slice(0, 3)).not.toContain('id28');
    expect(a[a.length - 1]).toBe('id29');
    expect(b[b.length - 1]).toBe('id29');

    const pairTracks = [
      track('cur', 'Cur Artist', 'House', 'Cur Song'),
      track('future', 'Future Artist', 'House', 'Future Song'),
      track('fresh', 'Fresh Artist', 'House', 'Fresh Song'),
    ];
    const out = buildSmartShuffleOrder(['future', 'fresh'], 'cur', {
      lookup: lookupFrom(pairTracks), now: NOW, rng: mulberry32(2),
      playStats: { future: { last: NOW + 60_000, count: 0 } },
    });
    expect(out[0]).toBe('future');
  });
});
