import {useEffect, useState} from 'react';
import {rememberSearchSeed, rememberedSearchSeed, forgetSearchSeed} from '../feed/seededMix.js';

function read(account) {
  if (!account) return [];
  try {
    const stored = localStorage.getItem('velocity.searches.' + account);
    const queries = JSON.parse(stored ?? localStorage.getItem('velocity.searches') ?? '[]');
    // Import legacy queries only if a selection identifies their owner.
    return queries.filter(q => typeof q === 'string' && q.trim() &&
      (stored !== null || rememberedSearchSeed(q, account))).slice(0, 8);
  } catch { return []; }
}

export function useSearchHistory(account) {
  const [history, setHistory] = useState(() => ({account, terms:read(account)}));
  if (history.account !== account) setHistory({account, terms:read(account)});
  useEffect(() => {
    if (history.account !== account || !account) return;
    try { localStorage.setItem('velocity.searches.' + account, JSON.stringify(history.terms)); } catch {}
  }, [account, history]);
  function addSearch(term, seed) {
    if (!account || !term?.trim()) return;
    term = term.trim();
    rememberSearchSeed(term, seed, account);
    setHistory(old => ({account, terms:[term, ...old.terms.filter(q => q.toLowerCase() !== term.toLowerCase())].slice(0, 8)}));
  }
  function removeSearch(term) {
    forgetSearchSeed(term, account);
    setHistory(old => ({account, terms:old.terms.filter(q => q !== term)}));
  }
  return {recentSearches:history.terms, addSearch, removeSearch};
}
