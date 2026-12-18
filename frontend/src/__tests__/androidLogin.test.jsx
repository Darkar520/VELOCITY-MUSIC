import {afterEach, describe, expect, it, vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {androidChallenge, acceptAndroidLogin, clearAndroidLogin} from '../androidLogin.js';
import {api, getToken, setToken} from '../api.js';

afterEach(() => {
  setToken(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe('Android sign-in', () => {
  it('recovers only the matching Google return, with a one-time verifier', async () => {
    vi.stubGlobal('crypto',webcrypto);
    const {state,nonce} = await androidChallenge();
    const code = 'C'.repeat(43);
    const message = 'velocity-login:' + state.slice(11) + ':' + code;
    expect(acceptAndroidLogin('velocity-login:' + code + ':' + code)).toBeNull();
    const grant = acceptAndroidLogin(message);
    expect(grant.code).toBe(code);
    const hash = await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(grant.verifier));
    expect(Buffer.from(hash).toString('base64url')).toBe(nonce);
    expect(acceptAndroidLogin(message)).toBeNull();
    const request = vi.fn(async () => Response.json({token:'saved-session'}));
    vi.stubGlobal('fetch',request);
    await api.androidLogin(grant);
    expect(request.mock.calls[0][0]).toBe('/api/auth/android/exchange');
    expect(localStorage.getItem('velocity.token')).toBe('saved-session');
    api.logout();
    expect(localStorage.getItem('velocity.token')).toBeNull();
  });
  it('rejects expired and cancelled attempts', async () => {
    vi.stubGlobal('crypto',webcrypto);
    vi.useFakeTimers();
    for (const cancel of [() => vi.advanceTimersByTime(601000), clearAndroidLogin]) {
      const {state} = await androidChallenge();
      cancel();
      expect(acceptAndroidLogin('velocity-login:' + state.slice(11) + ':' + 'A'.repeat(43))).toBeNull();
    }
  });
  it('does not sign out a new account on a delayed old 401',async () => {
    let resolve;
    vi.stubGlobal('fetch',vi.fn(()=>new Promise(r=>{resolve=r;})));
    setToken('old');
    const request = api.me();
    setToken('new');
    resolve(Response.json({code:'SESSION_INVALID'},{status:401}));
    await expect(request).rejects.toMatchObject({status:401});
    expect(getToken()).toBe('new');
  });
  it.each(['guestLogin','login','androidLogin'])('bounds %s when even the body stalls',async method => {
    vi.useFakeTimers();
    let resolve;
    vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,text:()=>new Promise(r=>{resolve=r;})})));
    const result = expect(api[method]()).rejects.toThrow(/demasiado/);
    await vi.advanceTimersByTimeAsync(20001);
    await result;
    resolve(JSON.stringify({token:'late'}));
    await vi.advanceTimersByTimeAsync(10);
    expect(getToken()).toBeNull();
  });
});
