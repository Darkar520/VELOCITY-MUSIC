import { ATV, credits, squareCover, officialSong, validArtist } from './officialMusic.js';

// WEB_REMIX sends localized labels. They are display text only. Keep the
// traversal inside the active tab and out of menus, badges and related links.
const text = node => (node?.runs?.map(run => run.text).join('') || node?.simpleText || '').trim();
const page = ep => ep?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '';
const thumb = node => (node?.musicThumbnailRenderer?.thumbnail || node?.croppedSquareThumbnailRenderer?.thumbnail || node)?.thumbnails?.at(-1)?.url || '';
const search = ep => ep?.searchEndpoint;
const duration = runs => {
  const time = runs.map(run => run.text).find(v => /^\d+:\d{2}(?::\d{2})?$/.test(v));
  return time ? time.split(':').reduce((n,x) => 60*n + Number(x), 0) : 0;
};

function category(browse) {
  const kind = page(browse);
  const id = browse?.browseId || '';
  if (kind.includes('USER_CHANNEL') || kind.includes('PROFILE')) return 'profile';
  if (kind.includes('PODCAST_SHOW') || id.startsWith('MPSP')) return 'podcast';
  if (kind.includes('ALBUM') || id.startsWith('MPRE')) return 'album';
  if (kind.includes('PLAYLIST') || id.startsWith('VL')) return 'playlist';
  if (kind.includes('ARTIST') || id.startsWith('UC')) return 'artist';
  return null;
}

export function parseEntity(item, parent = null) {
  const row = item?.musicResponsiveListItemRenderer || item?.musicTwoRowItemRenderer || item?.musicCardShelfRenderer;
  if (!row) return null;
  const columns = (row.flexColumns || []).map(col => col.musicResponsiveListItemFlexColumnRenderer?.text);
  const heading = row.title || columns[0];
  const title = text(heading);
  if (!title) return null;
  const endpoint = row.navigationEndpoint || row.onTap || heading?.runs?.[0]?.navigationEndpoint;
  const overlay = row.overlay || row.thumbnailOverlay;
  const play = overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
  const watch = endpoint?.watchEndpoint || play?.watchEndpoint || heading?.runs?.[0]?.navigationEndpoint?.watchEndpoint;
  const browse = endpoint?.browseEndpoint;
  const browseId = browse?.browseId;
  const videoType = watch?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType || '';
  const type = category(browse) || (watch?.videoId
    ? videoType === ATV ? 'song' : videoType.includes('PODCAST_EPISODE') ? 'episode' : 'video'
    : null);
  if (!type) return null;
  const lines = [row.subtitle, ...columns.slice(1), ...(row.fixedColumns || []).map(col => col.musicResponsiveListItemFixedColumnRenderer?.text)];
  const runs = lines.flatMap(line => line?.runs || []);
  const artists = runs.filter(r => ['artist','profile'].includes(category(r.navigationEndpoint?.browseEndpoint)));
  const album = runs.find(r => category(r.navigationEndpoint?.browseEndpoint) === 'album');
  const cover = thumb(row.thumbnail || row.thumbnailRenderer);
  const base = { type, title, cover, subtitle:lines.map(text).filter(Boolean).join(' • ') };
  const artist = artists.map(r => r.text).join(', ') || (parent?.type === 'artist' ? parent.title : '');
  if (type === 'album') return { ...base, albumId:browseId, artist };
  if (type === 'playlist' || type === 'podcast') return { ...base, playlistId:browseId.replace(/^VL/, ''), artist };
  if (type === 'profile' || type === 'artist') return { ...base, artistId:browseId };
  if (type === 'song') {
    const official = credits(runs);
    if (!official.artistId && parent?.type === 'artist' && validArtist(parent.artistId)) {
      official.artist = parent.title;
      official.artistId = parent.artistId;
      official.artists = [{name:parent.title,artistId:parent.artistId}];
    }
    const art = squareCover((row.thumbnail || row.thumbnailRenderer)?.musicThumbnailRenderer?.thumbnail?.thumbnails);
    return {...base, id:watch.videoId, ...official, musicVideoType:videoType, cover:art, artworkUrl:art,
      durationSeconds:duration(runs)};
  }
  return { ...base, id:watch.videoId, artist:artist || parent?.artist || base.subtitle || 'Artista desconocido',
    artistId:artists[0]?.navigationEndpoint.browseEndpoint.browseId || parent?.artistId || null,
    album:album?.text, albumId:album?.navigationEndpoint.browseEndpoint.browseId,
    durationSeconds:duration(runs), artworkUrl:cover };
}

export function continuation(shelf) {
  return shelf?.continuations?.[0]?.nextContinuationData?.continuation ||
    shelf?.contents?.at(-1)?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || null;
}

export function parseYtmSearch(data) {
  const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs;
  const tab = tabs?.find(t => t.tabRenderer?.selected) || tabs?.[0];
  const list = tab?.tabRenderer?.content?.sectionListRenderer || data?.contents?.sectionListRenderer || data?.sectionListRenderer;
  const continued = data?.continuationContents?.musicShelfContinuation || data?.continuationContents?.sectionListContinuation;
  const chips = (list?.header?.chipCloudRenderer?.chips || []).flatMap(({chipCloudChipRenderer:chip}) => {
    const label = text(chip?.text);
    const params = search(chip?.navigationEndpoint)?.params;
    return label && (params || chip.isSelected) ? [{label,params:params || '',selected:!!chip.isSelected}] : [];
  });
  const result = {chips, blocks:[], correction:null, continuation:continuation(continued || list)};
  function visit(item) {
    if (item.itemSectionRenderer) {
      item.itemSectionRenderer.contents?.forEach(visit);
      return;
    }
    const typo = item.showingResultsForRenderer || item.didYouMeanRenderer;
    if (typo) {
      result.correction = {
        automatic:!!item.showingResultsForRenderer,
        corrected:search(typo.correctedQueryEndpoint)?.query || text(typo.correctedQuery),
        original:text(typo.originalQuery),
        params:search(typo.originalQueryEndpoint)?.params || '',
      };
      return;
    }
    const shelf = item.musicShelfRenderer;
    if (shelf) {
      const bottom = shelf.bottomEndpoint || shelf.bottomButton?.buttonRenderer?.navigationEndpoint;
      const items = (shelf.contents || []).map(row => parseEntity(row)).filter(Boolean);
      const params = search(bottom)?.params;
      const browseId = bottom?.browseEndpoint?.browseId;
      if (params || browseId || text(shelf.bottomText)) {
        result.blocks.push({type:'shelf',title:text(shelf.title),items,params, browseId});
      } else result.blocks.push(...items);
      result.continuation ||= continuation(shelf);
      return;
    }
    const entity = parseEntity(item);
    if (!entity) return;
    if (item.musicCardShelfRenderer) {
      const items = (item.musicCardShelfRenderer.contents || []).map(row => parseEntity(row,entity)).filter(Boolean);
      result.blocks.push({type:'top',entity,items});
    } else result.blocks.push(entity);
  }
  const actions = data?.onResponseReceivedCommands?.[0]?.appendContinuationItemsAction;
  const contents = continued?.contents || list?.contents || actions?.continuationItems || [data];
  contents.filter(Boolean).forEach(visit);
  result.continuation ||= continuation({contents});
  return result;
}

export function parseSuggestions(data) {
  return (data?.contents || []).flatMap(section =>
    (section.searchSuggestionsSectionRenderer?.contents || []).flatMap(item => {
      const row = item.searchSuggestionRenderer;
      if (row) {
        const query = search(row.navigationEndpoint)?.query || text(row.suggestion);
        return query ? [{type:'query',title:query}] : [];
      }
      const entity = parseEntity(item);
      return entity ? [entity] : [];
    }));
}

export function parsePlaylistPage(data) {
  const layout = data?.contents?.twoColumnBrowseResultsRenderer || data?.contents?.singleColumnBrowseResultsRenderer;
  const main = layout?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer;
  const header = main?.contents?.[0]?.musicResponsiveHeaderRenderer || data?.header?.musicDetailHeaderRenderer;
  const list = layout?.secondaryContents?.sectionListRenderer || main;
  const shelf = data?.continuationContents?.musicPlaylistShelfContinuation ||
    (list?.contents || []).find(row => row.musicPlaylistShelfRenderer || row.musicShelfRenderer);
  const body = shelf?.musicPlaylistShelfRenderer || shelf?.musicShelfRenderer || shelf;
  const contents = body?.contents || data?.onResponseReceivedActions?.[0]?.appendContinuationItemsAction?.continuationItems || [];
  const tracks = contents.map(item => parseEntity(item)).filter(officialSong);
  return {name:text(header?.title), cover:thumb(header?.thumbnail), tracks, continuation:continuation(body || {contents})};
}
