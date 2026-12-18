import React from 'react';
import {renderHook, act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {api} from '../api.js';
import {rememberSearchSeed, rememberedSearchSeed} from '../feed/seededMix.js';
import {useSearchHistory} from '../hooks/useSearchHistory.js';
import {SearchRecommendations} from '../components/SearchRecommendations.jsx';
import {useConnectionStore} from '../store/connectionStore.js';

const seed = {id:'abcdefghijk', title:'Signos', artist:'Soda Stereo', type:'song'};
const first = {...seed,id:'12345678901',title:'El rito'};
const second = {...seed,id:'12345678902',title:'Signos'};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useConnectionStore.getState().setManualOffline(false, false);
  localStorage.clear();
});

describe('YouTube Music from real searches', () => {
  it('uses the selected recording and preserves Up Next order for both playback and opening the list', async () => {
    rememberSearchSeed('Soda',seed,'me');
    vi.spyOn(api,'searchYtm');
    const upNext = vi.spyOn(api,'upNext').mockResolvedValue([first,seed,null,first,second]);
    const play = vi.fn(), goMix = vi.fn();
    render(<SearchRecommendations account="me" searches={['Soda']} play={play} goMix={goMix}/>);
    fireEvent.click(await screen.findByLabelText('Reproducir El rito'));
    expect(screen.getByRole('heading',{name:'A continuación'})).toBeTruthy();
    expect(document.querySelector('.search-origin').textContent).toBe('Porque buscaste ‘Soda’');
    expect(document.querySelector('.search-recs').textContent).not.toMatch(/[«»]/);
    expect(api.searchYtm).not.toHaveBeenCalled();
    expect(upNext).toHaveBeenCalledWith(seed.id, expect.any(AbortSignal));
    expect(play).toHaveBeenCalledWith(expect.objectContaining({id:first.id}), [first.id,second.id]);
    fireEvent.click(screen.getByText('Ver todas (2)'));
    expect(goMix.mock.calls[0][0].label).toBe('Porque buscaste ‘Soda’');
    expect(goMix.mock.calls[0][0].tracks.map(t => t.id)).toEqual([first.id, second.id]);
  });

  it('looks up a submitted search, discards a late response and retries without synthetic songs', async () => {
    vi.spyOn(api,'searchYtm').mockResolvedValue({blocks:[{type:'top',entity:{type:'artist'},items:[seed]}]});
    let finish;
    const next = vi.spyOn(api,'upNext').mockReturnValueOnce(new Promise(resolve => {finish=resolve;}))
      .mockResolvedValueOnce([]).mockResolvedValueOnce([second]);
    render(<SearchRecommendations account="me" searches={['Soda','Signos']} />);
    await waitFor(() => expect(next).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button',{name:'Signos'}));
    await screen.findByText('Reintentar');
    expect(next.mock.calls[0][1].aborted).toBe(true);
    await act(async () => finish([first]));
    expect(screen.queryByLabelText('Reproducir El rito')).toBeNull();
    fireEvent.click(screen.getByText('Reintentar'));
    await screen.findByLabelText('Reproducir Signos');
    expect(api.searchYtm).toHaveBeenLastCalledWith('Signos','',expect.any(AbortSignal));
  });

  it('does not send searches when offline', () => {
    useConnectionStore.getState().setManualOffline(true, false);
    vi.spyOn(api,'searchYtm');
    vi.spyOn(api,'upNext');
    render(<SearchRecommendations account="me" searches={['Soda']} />);
    expect(api.searchYtm).not.toHaveBeenCalled();
    expect(api.upNext).not.toHaveBeenCalled();
  });

  it('scopes terms and choices to each account, including migration and removal', () => {
    localStorage.setItem('velocity.searches', JSON.stringify(['Someone else','Soda']));
    rememberSearchSeed('Soda',seed,'me');
    const {result,rerender} = renderHook(account => useSearchHistory(account), {initialProps:'me'});
    expect(result.current.recentSearches).toEqual(['Soda']);
    act(() => result.current.addSearch('Otro',first));
    rerender('guest');
    expect(result.current.recentSearches).toEqual([]);
    rerender('me');
    expect(result.current.recentSearches).toEqual(['Otro','Soda']);
    act(() => result.current.removeSearch('Otro'));
    expect(rememberedSearchSeed('Otro','me')).toBeNull();
    expect(result.current.recentSearches).toEqual(['Soda']);
  });
});
