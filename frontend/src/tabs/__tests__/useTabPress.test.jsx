import React,{useState} from 'react';
import {act, cleanup, fireEvent, render} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {useTabPress} from '../useTabPress.js';

afterEach(cleanup);

function Navigation({activate,enabled=true}) {
  const [selected,setSelected]=useState('home');
  const {shown,button}=useTabPress(selected,enabled,id=>{
    activate(id);
    setSelected(id);
  });
  return <>
    <output data-selected={selected}>{shown}</output>
    {['home','library'].map(id=><button key={id} {...button(id)}>{id}</button>)}
  </>;
}

function setup() {
  const activate=vi.fn();
  const view=render(<Navigation activate={activate}/>);
  const output=view.container.querySelector('output');
  const button=view.getByRole('button',{name:'library'});
  const start={pointerId:7,pointerType:'touch',isPrimary:true,button:0,clientX:100,clientY:400};
  return {...view,activate,output,button,start};
}

it('shows the destination on primary touch, commits once on click and keeps native repeat activation',()=>{
  const {output,button,activate,start}=setup();
  fireEvent.pointerDown(button,start);
  expect(output.textContent).toBe('library');
  expect(output.dataset.selected).toBe('home');
  expect(activate).not.toHaveBeenCalled();
  fireEvent.pointerUp(button,start);
  fireEvent.click(button,{detail:1});
  expect(output.dataset.selected).toBe('library');
  expect(activate).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  expect(activate).toHaveBeenCalledTimes(2);
});

it.each(['pointerCancel','pointerMove','contextMenu','blur','lostPointerCapture','secondTouch'])(
  'rolls the preview back on %s, without swallowing keyboard activation',event=>{
    const {output,button,activate,start}=setup();
    fireEvent.pointerDown(button,start);
    if (event==='blur') fireEvent.blur(window);
    else if (event==='secondTouch') fireEvent.pointerDown(document.body,{...start,pointerId:8,isPrimary:false});
    else fireEvent[event](button,{...start,clientY:340});
    expect(output.textContent).toBe('home');
    fireEvent.click(button,{detail:1});
    expect(activate).not.toHaveBeenCalled();
    fireEvent.click(button,{detail:0});
    expect(activate).toHaveBeenCalledTimes(1);
  },
);

it('does not preview mouse clicks, disabled routes or releases without a click',()=>{
  const {output,button,activate,start,rerender}=setup();
  fireEvent.pointerDown(button,{...start,pointerType:'mouse'});
  expect(output.textContent).toBe('home');
  rerender(<Navigation activate={activate} enabled={false}/>);
  fireEvent.pointerDown(button,start);
  expect(output.textContent).toBe('home');
  rerender(<Navigation activate={activate}/>);
  vi.useFakeTimers();
  try {
    fireEvent.pointerDown(button,start);
    fireEvent.pointerUp(button,start);
    act(()=>vi.advanceTimersByTime(500));
    expect(output.textContent).toBe('home');
    expect(activate).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
