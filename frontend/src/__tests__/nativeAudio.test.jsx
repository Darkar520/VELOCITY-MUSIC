import React from 'react';
import { Blob as AudioBlob } from 'node:buffer';
import { afterEach, it, expect, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { AudioEndpoint } from '../audio/AudioEndpoint.jsx';
import { AndroidAudio } from '../audio/AndroidAudio.js';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function streaming() {
  vi.useFakeTimers();
  const send = vi.fn(() => true);
  const audio = new AndroidAudio(send);
  const ended = vi.fn();
  audio.addEventListener('ended', ended);
  audio.src = '/api/stream-proxy?exp=1&sig=test';
  const serial = audio.serial;
  const emit = (event, ms) => audio.receive({serial, event, ms, duration:200000});
  audio.play();
  emit('prepared', 0);
  audio.currentTime = 0;
  emit('playing', 0);
  return {audio, send, emit, ended};
}

it('does not wait for a redundant initial seek and completes a stalled final range exactly once', () => {
  const {audio, send, emit, ended} = streaming();
  expect(audio.seeking).toBe(false);
  expect(send.mock.calls.map(c => c[0].op)).toEqual(['open']);
  emit('timeupdate', 199123);
  emit('waiting', 199925);
  for (let i=0;i<6;i++) { vi.advanceTimersByTime(500); emit('timeupdate',199925); }
  expect(ended).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(ended).toHaveBeenCalledOnce();
  expect(audio.ended && audio.paused).toBe(true);
  emit('ended', 200000);
  expect(ended).toHaveBeenCalledOnce();
});

it('covers the last native half-second sample but extends the grace period on forward progress', () => {
  const {emit, ended} = streaming();
  emit('timeupdate', 199490);
  vi.advanceTimersByTime(3000);
  emit('timeupdate', 199950);
  vi.advanceTimersByTime(3000);
  expect(ended).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(ended).toHaveBeenCalledOnce();
});

it.each(['pause','skip','seek','error','midway','offline','natural'])('honors %s while checking the final range', kind => {
  const {audio, emit, ended} = streaming();
  if (kind === 'offline') audio.source = 'blob:' + location.origin + '/offline';
  emit('timeupdate', kind === 'midway' ? 130000 : 199895);
  if (kind === 'pause') audio.pause();
  if (kind === 'skip') audio.src = '/api/stream-proxy?exp=1&sig=second';
  if (kind === 'seek') { audio.currentTime = 199.97; emit('seeked',199970); emit('timeupdate',199970); }
  if (kind === 'error') emit('error',199895);
  if (kind === 'natural') emit('ended',200000);
  expect(ended).toHaveBeenCalledTimes(kind === 'natural' ? 1 : 0);
  vi.advanceTimersByTime(5000);
  expect(ended).toHaveBeenCalledTimes(kind === 'natural' ? 1 : 0);
});
it('selects Android playback exclusively for the native release with the new transport', () => {
  const ref = React.createRef();
  const agent = vi.spyOn(navigator,'userAgent','get');
  agent.mockReturnValue('Android VelocityAndroid/3.45.1');
  const view = render(<AudioEndpoint audioRef={ref} />);
  expect(ref.current).toBeInstanceOf(AndroidAudio);
  expect(document.querySelector('audio')).toBeNull();
  for (const ua of ['Android Brave','Android VelocityAndroid/3.45.0']) {
    agent.mockReturnValue(ua);
    view.rerender(<AudioEndpoint audioRef={ref}/>);
    expect(ref.current).toBeInstanceOf(HTMLAudioElement);
  }
});
it('uses the native clock and rejects stale transport callbacks after a skip', async () => {
  const send = vi.fn(()=>true);
  const a = new AndroidAudio(send);
  const ended = vi.fn();
  a.addEventListener('ended',ended);
  a.src = '/api/stream-proxy?exp=1&sig=test';
  const serial = a.serial;
  const first = a.play();
  expect(send.mock.calls[0][0].op).toBe('open');
  a.receive({serial,event:'prepared',duration:31000,ms:0});
  a.receive({serial,event:'playing',ms:15});
  await first;
  expect(a.duration).toBe(31);
  a.currentTime = 15;
  a.receive({serial,event:'timeupdate',ms:90});
  expect(a.currentTime).toBe(15);
  a.receive({serial,event:'seeked',ms:15012});
  expect(a.currentTime).toBe(15.012);
  a.pause();
  expect(a.paused).toBe(true);
  a.src = '/api/stream-proxy?exp=2&sig=second';
  a.receive({serial,event:'ended',ms:31000});
  expect(ended).not.toHaveBeenCalled();
  expect(a.currentTime).toBe(0);
  expect(send.mock.calls.map(c=>c[0].op)).toEqual(['open','seek','pause','release']);
});
it('transfers only offline bytes in bounded chunks and cancels on a source change',async () => {
  const buffered = new AudioBlob([new Uint8Array(110000)]);
  vi.stubGlobal('fetch',vi.fn(async()=>({blob:async()=>buffered})));
  const send = vi.fn(()=>true);
  const a = new AndroidAudio(send);
  a.src = 'blob:' + location.origin + '/offline';
  const promise = a.play();
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[0][0].url).toBe('offline');
  const first = send.mock.calls[1][0];
  expect(first.last).toBe(false);
  expect(atob(first.data).length).toBe(96*1024);
  a.removeAttribute('src');
  await promise;
  a.receive({event:'chunk',serial:first.serial});
  expect(send).toHaveBeenCalledTimes(3);
});
