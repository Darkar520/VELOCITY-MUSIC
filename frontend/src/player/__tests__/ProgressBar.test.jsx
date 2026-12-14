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
    expect(container.querySelector('input').style.opacity).toBe(variant==='desktop'?'0':'1');
    fireEvent.change(container.querySelector('input'),{target:{value:'50'}});
    expect(seek).toHaveBeenCalledWith(50);
  }
});
