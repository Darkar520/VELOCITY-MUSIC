import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InstallOffer, InstallOptions } from '../InstallOffer.jsx';
import { installPlatform } from '../../installPlatform.js';
import { dispatchMediaCommand, playbackSnapshot } from '../../androidPlayback.js';
import { ANDROID_APK } from '../../../../shared/androidRelease.js';

const ua = value => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(value);
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

describe('optional installation', () => {
  it('offers Android even in a web app, remembers the choice and keeps Profile available', () => {
    ua('Android Brave');
    const offer = account => <InstallOffer account={account} standalone />;
    const view = render(offer(''));
    expect(screen.queryByText('Seguir en la web')).toBeNull();
    view.rerender(offer('a'));
    fireEvent.click(screen.getByText('Seguir en la web'));
    view.unmount();
    const next = render(offer('a'));
    expect(screen.queryByText('Seguir en la web')).toBeNull();
    next.rerender(<InstallOptions standalone />);
    expect(screen.getByText(/Descargar APK/).getAttribute('href')).toBe(ANDROID_APK);
    next.rerender(offer('b'));
    expect(screen.getByText('Seguir en la web')).toBeTruthy();
  });
  it('offers Safari steps to mobile Apple browsers, including iPad desktop mode', () => {
    ua('iPhone CriOS');
    expect(installPlatform({userAgent:'Macintosh',maxTouchPoints:5})).toBe('ios');
    const view = render(<InstallOffer account="a" />);
    expect(screen.getByText('Añadir a pantalla de inicio')).toBeTruthy();
    expect(screen.queryByText(/Descargar APK/)).toBeNull();
    view.rerender(<InstallOffer account="a" standalone />);
    expect(screen.queryByText(/Compartir/)).toBeNull();
  });
  it.each([['Android VelocityAndroid/3.45.0',false],['Windows',false],['Android',true]])('skips automatic prompts in %s offline=%s', (agent, offline) => {
    ua(agent);
    render(<InstallOffer account="a" offline={offline} />);
    expect(screen.queryByText('Seguir en la web')).toBeNull();
  });
});

describe('native media session', () => {
  it('allows only transport commands and converts milliseconds to seconds', () => {
    const actions = {seekto:vi.fn(),pause:vi.fn(),play:vi.fn()};
    for (const command of ['seek:4567','seek:-1','seek:NaN','constructor','pause','play()']) dispatchMediaCommand(actions,command);
    expect(actions.seekto).toHaveBeenCalledExactlyOnceWith({seekTime:4.567});
    expect(actions.pause).toHaveBeenCalledOnce();
    expect(actions.play).not.toHaveBeenCalled();
  });
  it('honors focus, pause, buffering and teardown while sharing only public metadata', () => {
    const machine = {intent:'play',focus:'own'};
    const player = {track:{id:'1',title:'Uno',artist:'Dos',url:'private'},playing:true,getMachineState:()=>machine};
    const el = {paused:false,currentTime:1.5,duration:25,readyState:4};
    expect(playbackSnapshot(player,el)).toEqual({state:'playing',title:'Uno',artist:'Dos',position:1500,duration:25000});
    expect(playbackSnapshot(player,{...el,paused:true}).state).toBe('buffering');
    for (const change of [{focus:'yielded'},{pendingGestureResume:true},{intent:'pause'}]) {
      expect(playbackSnapshot({...player,getMachineState:()=>({...machine,...change})},el).state).toBe('paused');
    }
    expect(playbackSnapshot({...player,track:null},el)).toEqual({state:'stop'});
  });
});
