import React from 'react';
import { expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { DownloadAllButton } from '../components.jsx';
import { reportTransfer, forgetTransfer } from '../downloadProgress.js';

it('shows only the bytes in progress for this album and never counts a retry as saved', () => {
  const props = {ids:['a','b'], downloaded:new Set(), downloading:new Set(['a','b']), T:{accent:'#fff'}};
  const view = render(<DownloadAllButton {...props} />);
  try {
    act(() => {
      reportTransfer('a', 2000000);
      reportTransfer('b', 1500000);
      reportTransfer('other', 2500000);
    });
    expect(view.getByText('3,5 MB en curso')).toBeTruthy();
    expect(view.getByText('Descargando 0/2')).toBeTruthy();
    view.rerender(<DownloadAllButton {...props} downloaded={new Set(['a'])} />);
    expect(view.getByText('1,5 MB en curso')).toBeTruthy();
    act(() => reportTransfer('b', 0, 1));
    expect(view.getByText('Reintentando')).toBeTruthy();
    expect(view.getByText('Descargando 1/2')).toBeTruthy();
    view.rerender(<DownloadAllButton {...props} downloaded={new Set(['a','b'])} downloading={new Set()} />);
    expect(view.getByText('Descargado')).toBeTruthy();
    expect(view.queryByText('Reintentando')).toBeNull();
  } finally {
    view.unmount();
    ['a','b','other'].forEach(forgetTransfer);
  }
});

it('limits updates during a stream while reporting a retry immediately', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  const props = {ids:['c'], downloaded:new Set(), downloading:new Set(['c']), T:{accent:'#fff'}};
  const view = render(<DownloadAllButton {...props} />);
  try {
    act(() => reportTransfer('c', 2000));
    clock.mockReturnValue(500);
    act(() => reportTransfer('c', 3000));
    expect(view.getByText('2 kB en curso')).toBeTruthy();
    clock.mockReturnValue(600);
    act(() => reportTransfer('c', 4000));
    expect(view.getByText('4 kB en curso')).toBeTruthy();
    act(() => reportTransfer('c', 0, 1));
    expect(view.getByText('Reintentando')).toBeTruthy();
  } finally {
    clock.mockRestore();
    view.unmount();
    forgetTransfer('c');
  }
});
