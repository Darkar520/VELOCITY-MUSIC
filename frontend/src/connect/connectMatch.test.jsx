import { describe, expect, it } from 'vitest';
import { CONNECT_TIMEOUTS, findRebindCandidate } from './connectMatch.js';

describe('connectMatch', () => {
  it('exports frozen aligned timeouts', () => {
    expect(Object.isFrozen(CONNECT_TIMEOUTS)).toBe(true);
    expect(CONNECT_TIMEOUTS).toEqual({
      command: 14000,
      poll: 20000,
      list: 7000,
      rejoinCooldown: 1500,
      supersededBackoff: 5000,
    });
  });

  it('prefers exact id match with rebound=false', () => {
    const selected = { id: 'tv-1', kind: 'tv', name: 'TV Android' };
    const other = { id: 'tv-2', kind: 'tv', name: 'TV Android' };
    expect(findRebindCandidate(selected, [other, selected])).toEqual({
      match: selected,
      rebound: false,
    });
  });

  it('rebinds to a unique device with matching kind and exact name', () => {
    const selected = { id: 'old', kind: 'tv', name: 'Samsung TV' };
    const rotated = { id: 'new', kind: 'tv', name: 'Samsung TV' };
    const phone = { id: 'p1', kind: 'mobile', name: 'Samsung TV' };
    expect(findRebindCandidate(selected, [phone, rotated])).toEqual({
      match: rotated,
      rebound: true,
    });
  });

  it('rebinds to a unique unnamed device of the same kind when selected has no name', () => {
    const selected = { id: 'old', kind: 'tv', name: '' };
    const rotated = { id: 'new', kind: 'tv', name: '' };
    const named = { id: 'named', kind: 'tv', name: 'LG TV' };
    expect(findRebindCandidate(selected, [named, rotated])).toEqual({
      match: rotated,
      rebound: true,
    });
  });

  it('rejects ambiguous duplicates, different names, unnamed mismatch, selfId and missing kind', () => {
    const selectedNamed = { id: 'old', kind: 'tv', name: 'Samsung TV' };
    const dup1 = { id: 'new1', kind: 'tv', name: 'Samsung TV' };
    const dup2 = { id: 'new2', kind: 'tv', name: 'Samsung TV' };
    expect(findRebindCandidate(selectedNamed, [dup1, dup2])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate(selectedNamed, [{ id: 'lg', kind: 'tv', name: 'LG TV' }])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate(selectedNamed, [{ id: 'u1', kind: 'tv', name: '' }])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate(selectedNamed, [dup1], 'new1')).toEqual({ match: null, rebound: false });

    const selectedUnnamed = { id: 'old', kind: 'tv', name: '' };
    expect(findRebindCandidate(selectedUnnamed, [
      { id: 'u1', kind: 'tv', name: '' },
      { id: 'u2', kind: 'tv', name: '' },
    ])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate({ id: 'old' }, [dup1])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate(null, [dup1])).toEqual({ match: null, rebound: false });
    expect(findRebindCandidate(selectedNamed, [])).toEqual({ match: null, rebound: false });
  });
});
