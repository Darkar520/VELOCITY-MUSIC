import React from 'react';
import {act, cleanup, fireEvent, render} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {usePlayerStore} from '../../store/playerStore.js';
import {T,resetStores} from '../../__tests__/uiFixtures.js';
import {ProgressBar} from '../ProgressBar.jsx';

beforeEach(resetStores);
afterEach(cleanup);

it.each(['mini','bar','desktop','mobile'])('isolates %s clock updates and preserves seek',variant=>{
  const seek=vi.fn(), paint=vi.fn();
  function Shell() {
    paint();
    return <ProgressBar T={T} variant={variant} seek={seek}/>;
  }
  usePlayerStore.setState({time:10,duration:100});
  const {container}=render(<Shell/>);
  const fill=container.querySelector('[data-progress-fill]');
  expect(fill.style.transform).toBe('scaleX(0.1)');
  act(()=>usePlayerStore.setState({time:80}));
  expect(fill.style.transform).toBe('scaleX(0.8)');
  expect(fill.style.width).toBe('100%');
  expect(paint).toHaveBeenCalledTimes(1);
  if(variant!=='mini'){
    expect(container.querySelector('input').style.opacity).toBe('1');
    fireEvent.change(container.querySelector('input'),{target:{value:'50'}});
    expect(seek).toHaveBeenCalledWith(50);
  }
});

it.each(['desktop','mobile'])('keeps the native white seek control visible and in sync on %s', variant=>{
  const seek=vi.fn();
  const {container, getByRole, rerender}=render(<ProgressBar T={T} variant={variant} seek={seek} dur={240} time={0}/>);
  const range=getByRole('slider',{name:'Progreso'});
  expect(range.classList.contains('player-seek')).toBe(true);
  expect(getComputedStyle(range).opacity).toBe('1');
  expect(range.value).toBe('0');
  range.focus();
  for(const seconds of [120,240,60]) {
    rerender(<ProgressBar T={T} variant={variant} seek={seek} dur={240} time={seconds}/>);
    expect(document.activeElement).toBe(range);
    expect(range.valueAsNumber).toBe(seconds);
    expect(container.querySelector('[data-progress-fill]').style.transform).toBe('scaleX('+seconds/240+')');
  }
  expect(range.getAttribute('aria-valuetext')).toBe('1:00 de 4:00');
  expect(seek).not.toHaveBeenCalled();
  fireEvent.change(range,{target:{value:'70.5'}});
  expect(seek).toHaveBeenCalledWith(70.5);
});
