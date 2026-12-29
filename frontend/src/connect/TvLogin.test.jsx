import React from 'react';
import {it,expect,vi,afterEach} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {api,setToken} from '../api.js';
import {AuthScreen} from '../screens/AuthScreen.jsx';
import {T} from '../__tests__/uiFixtures.js';
import {ApproveTv,clearPendingTv,pendingTv,rememberTv} from './TvLogin.jsx';

afterEach(()=>{
  cleanup();vi.restoreAllMocks();setToken(null);
  sessionStorage.clear();history.replaceState(null,'','/');
});

it('offers a TV code even without an external browser and cancels on Back',async()=>{
  vi.spyOn(api,'authConfig').mockResolvedValue({});
  vi.spyOn(api,'pingBackend').mockResolvedValue(true);
  const login=vi.spyOn(api,'tvLogin').mockResolvedValue({code:'ABCD2345',secret:'device-only'});
  render(<AuthScreen tv T={T} onAuthed={vi.fn()}/>);
  fireEvent.click(screen.getByRole('button',{name:/Continuar con Google/}));
  expect(await screen.findByText('ABCD 2345')).toBeTruthy();
  expect(document.body.innerHTML).not.toContain('device-only');
  expect(location.pathname).toBe('/');
  fireEvent.click(screen.getByLabelText('Cerrar'));
  expect(login).toHaveBeenCalledWith('cancel',{code:'ABCD2345',secret:'device-only'});
});

it('offers a car QR/code flow on /auto even without Google web redirect',async()=>{
  vi.spyOn(api,'authConfig').mockResolvedValue({});
  vi.spyOn(api,'pingBackend').mockResolvedValue(true);
  const login=vi.spyOn(api,'tvLogin').mockImplementation(async action=>{
    if(action==='start') return {code:'CAR23456',secret:'car-only'};
    if(action==='status') return {approved:true,hint:'a•••@example.invalid'};
    return {ok:true};
  });
  render(<AuthScreen car T={T} onAuthed={vi.fn()}/>);
  fireEvent.click(screen.getByRole('button',{name:/Continuar con Google/}));
  expect(await screen.findByText('VELOCITY MUSIC · AUTO')).toBeTruthy();
  expect(await screen.findByText('CAR2 3456')).toBeTruthy();
  expect(await screen.findByRole('button',{name:'Entrar en este auto'},{timeout:3500})).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Cerrar'));
  expect(login).toHaveBeenCalledWith('cancel',{code:'CAR23456',secret:'car-only'});
});

it('offers phone QR/code linking on unrecognized browsers without /auto',async()=>{
  vi.spyOn(api,'authConfig').mockResolvedValue({});
  vi.spyOn(api,'pingBackend').mockResolvedValue(true);
  vi.spyOn(api,'tvLogin').mockResolvedValue({code:'DEV23456',secret:'dev-only'});
  render(<AuthScreen T={T} onAuthed={vi.fn()}/>);
  fireEvent.click(screen.getByRole('button',{name:/Vincular con tu celular/}));
  expect(await screen.findByText('DEV2 3456')).toBeTruthy();
});

it('remembers the public code through the Google return, then requires explicit approval',async()=>{
  history.replaceState(null,'','/vincular#ABCD2345');
  rememberTv();
  history.replaceState(null,'','/');
  setToken('test-session');
  vi.spyOn(api,'me').mockResolvedValue({email:'test@example.invalid'});
  const login=vi.spyOn(api,'tvLogin').mockResolvedValue({ok:true});
  render(<ApproveTv initial={pendingTv()} close={clearPendingTv}/>);
  expect(screen.getByLabelText('Código de vinculación').value).toBe('ABCD2345');
  const button=screen.getByText('Autorizar pantalla');
  await waitFor(()=>expect(button.disabled).toBe(false));
  expect(login).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByText('Confirma en la otra pantalla');
  expect(login).toHaveBeenCalledExactlyOnceWith('approve',{code:'ABCD2345',confirm:true});
  fireEvent.click(screen.getByText('Listo'));
  expect(pendingTv()).toBeNull();
});
