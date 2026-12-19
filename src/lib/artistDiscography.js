import { normalizeText } from './normalize.js';
import { normalizeDurationSeconds } from './durationSeconds.js';

const runsText = (value) => Array.isArray(value?.runs)
  ? value.runs.map((run) => run?.text || '').join('').trim()
  : '';

function albumCard(item, artistName) {
  const endpoint = item?.navigationEndpoint?.browseEndpoint
    || item?.title?.runs?.find((run) => run?.navigationEndpoint?.browseEndpoint)?.navigationEndpoint?.browseEndpoint;
  const albumId = endpoint?.browseId;
  const name = runsText(item?.title) || item?.title?.accessibilityData?.accessibilityData?.label || '';
  if (!/^MPREb_[\w-]+$/.test(albumId || '') || !name) return null;
  const subtitle = runsText(item?.subtitle);
  const yearMatch = subtitle.match(/\b(19|20)\d{2}\b/);
  const thumbnails = item?.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails;
  return {
    albumId,
    name,
    artist: { name: artistName },
    year: yearMatch ? Number(yearMatch[0]) : null,
    thumbnails: Array.isArray(thumbnails) ? thumbnails : [],
  };
}
/** Maps only album cards from an artist's actual Albums/Singles shelf response. */
export function mapArtistDiscographyItems(items, artistName) {
  const seen = new Set();
  return (Array.isArray(items) ? items : [])
    .map((item) => albumCard(item?.musicTwoRowItemRenderer || item, artistName))
    .filter((album) => {
      if (!album || seen.has(album.albumId)) return false;
      seen.add(album.albumId);
      return true;
    });
}

/** Pulls category shelves and their real browse endpoints from an artist page. */
export function artistDiscographyEndpoints(page) {
  const sections = page?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
    ?.content?.sectionListRenderer?.contents;
  if (!Array.isArray(sections)) return [];
  const wanted = new Set(['albums', 'singles & eps']);
  return sections.flatMap((section) => {
    const shelf = section?.musicCarouselShelfRenderer;
    if (!shelf) return [];
    const header = shelf.header?.musicCarouselShelfBasicHeaderRenderer;
    const label = normalizeText(runsText(header?.title));
    if (!wanted.has(label)) return [];
    const endpoint = header?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint
      || header?.title?.runs?.find((run) => run?.navigationEndpoint?.browseEndpoint)?.navigationEndpoint?.browseEndpoint;
    return endpoint?.browseId ? [{ label, endpoint }] : [];
  });
}

/** Extract two-row album cards from the artist-discography browse response. */
export function artistDiscographyCards(page) {
  const sections = page?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
    ?.content?.sectionListRenderer?.contents;
  if (!Array.isArray(sections)) return [];
  return sections.flatMap((section) => {
    const contents = section?.musicShelfRenderer?.contents
      || section?.musicCarouselShelfRenderer?.contents
      || section?.gridRenderer?.items;
    return Array.isArray(contents) ? contents.filter((item) => item?.musicTwoRowItemRenderer) : [];
  });
}

export function artistTopSongsEndpoint(page) {
  const sections = page?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
    ?.content?.sectionListRenderer?.contents;
  const shelf = Array.isArray(sections) ? sections.find((section) => {
    const title = runsText(section?.musicShelfRenderer?.title);
    return ['top songs', 'canciones populares', 'canciones principales', 'canciones mas escuchadas'].includes(normalizeText(title));
  })?.musicShelfRenderer : null;
  return shelf?.title?.runs?.find((run) => run?.navigationEndpoint?.browseEndpoint)
    ?.navigationEndpoint?.browseEndpoint || null;
}

export function artistTopSongsItems(page) {
  const sections = page?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
    ?.content?.sectionListRenderer?.contents;
  const shelf = Array.isArray(sections) ? sections.find((section) => section?.musicPlaylistShelfRenderer)?.musicPlaylistShelfRenderer : null;
  return Array.isArray(shelf?.contents)
    ? shelf.contents.filter((item) => item?.musicResponsiveListItemRenderer)
    : [];
}

// Only accept labelled play counts. A duration or an album year is not a play count.
export function catalogPlays(value) {
  const text = normalizeText(value);
  if (text.length > 64) return null;
  const parts = text.match(/^(\d[\d.,]*(?: [\d.,]+)*) ?(mil millones|mil|[kmb])? ?(?:plays?|reproducciones|escuchas)$/);
  if (!parts) return null;
  const unit = parts[2];
  const raw = parts[1].replace(/ /g, '');
  const number = Number(unit ? raw.replace(',', '.') : raw.replace(/[,.]/g, ''));
  if (!Number.isFinite(number)) return null;
  return Math.round(number * ({k:1e3,mil:1e3,m:1e6,b:1e9,'mil millones':1e9}[unit] || 1));
}

export function rankArtistSongs(songs) {
  // Missing counts keep their catalog positions. Equal counts keep their relative order.
  const counted = songs.filter(t => Number.isFinite(t.plays)).sort((a,b) =>
    Number(!!a.guestCredit) - Number(!!b.guestCredit) || b.plays - a.plays);
  let index = 0;
  const ids = new Set(), titles = new Set();
  return songs.map(t => Number.isFinite(t.plays) ? counted[index++] : t).filter(t => {
    const title = normalizeText(t.title).replace(/\s*[(\[][^)\]]*(?:remaster|live\b|en vivo|en directo|version|edit\b|mix\b|gira\b|feat\.|con )[^)\]]*[)\]]/g, '').trim();
    if (!t.id || ids.has(t.id) || (title && titles.has(title))) return false;
    ids.add(t.id);
    titles.add(title);
    return true;
  });
}

/** Maps the artist's catalog-owned Top songs shelf without parser side effects. */
export function mapArtistTopSongs(items, artistId, artistName) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).flatMap((entry) => {
    const item = entry?.musicResponsiveListItemRenderer || entry;
    const videoId = item?.overlay?.musicItemThumbnailOverlayRenderer?.content
      ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
    const columns = item?.flexColumns || [];
    const credits = columns[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
    const artists = credits.filter(run => run.navigationEndpoint?.browseEndpoint?.browseId?.startsWith('UC'));
    const position = artists.findIndex(run => run.navigationEndpoint.browseEndpoint.browseId === artistId);
    if (artists.length && position < 0) return [];
    const plays = columns.slice(1).map(c => catalogPlays(runsText(c?.musicResponsiveListItemFlexColumnRenderer?.text)))
      .find(value => value != null);
    const title = runsText(columns[0]?.musicResponsiveListItemFlexColumnRenderer?.text);
    if (!videoId || !title || seen.has(videoId)) return [];
    seen.add(videoId);
    const albumRun = columns.map((column) => column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [])
      .flat().find((run) => run?.navigationEndpoint?.browseEndpoint?.browseId?.startsWith('MPREb_'));
    const albumTitle = albumRun?.text || null;
    const duration = item?.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs?.[0]?.text || null;
    const thumbnails = item?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    const cover = thumbnails.at(-1)?.url || null;
    return [{
      id: videoId,
      ...(plays != null ? {plays} : {}),
      title,
      artist: artists.length ? artists.map(run => run.text).join(', ') : artistName,
      ...(position > 0 ? {guestCredit:true} : {}),
      artistId,
      album: albumTitle,
      albumId: albumRun?.navigationEndpoint?.browseEndpoint?.browseId || null,
      durationSeconds: normalizeDurationSeconds(duration) || null,
      cover,
      artworkUrl: cover,
      mainstream: true,
    }];
  });
}
