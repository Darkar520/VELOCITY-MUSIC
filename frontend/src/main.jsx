import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App, { AppErrorBoundary } from './App.jsx';

import { connectCatalog } from './catalog.js';
import { usePlayerStore } from './store/playerStore.js';
import { useLibraryStore } from './store/libraryStore.js';
import { restoreMirror } from './playerSnapshot.js';
import './registerWorker.js';

connectCatalog(() => {
  const { recent, favs, playlists, savedAlbums, savedPlaylists } = useLibraryStore.getState();
  const { downloaded, track, queue } = usePlayerStore.getState();
  return new Set([track?.id, ...recent, ...favs, ...downloaded, ...queue,
    ...[...playlists, ...savedAlbums, ...savedPlaylists].flatMap(list => list.trackIds || [])]);
}, () => useLibraryStore.getState().bumpCatVer());

// Never delay rendering indefinitely on an unavailable IndexedDB.
const mirror = restoreMirror();
Promise.race([mirror, new Promise(resolve => setTimeout(resolve, 400))]).then(() => {
ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>
);
});
