import { ATV, credits, musicType, officialSong, squareCover, artistEndpoint } from './officialMusic.js';
import { parseEntity } from './ytmSearchParser.js';

const text = node => (node?.runs?.map(r=>r.text).join('') || node?.simpleText || '').trim();
const label = s => s?.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim();
const modes = new Map([
  ['all','all'],['popular','popular'],['discover','discover'],['deep cuts','deep-cuts'],
  ['todo','all'],['todos','all'],['populares','popular'],['descubrir','discover'],['menos conocidas','deep-cuts'],
]);

function panelTrack(row) {
  const watch = row?.navigationEndpoint?.watchEndpoint;
  if (musicType(watch) !== ATV || (row.videoId && watch.videoId && row.videoId !== watch.videoId)) return null;
  const info = credits(row.longBylineText?.runs || []);
  const time = text(row.lengthText);
  const durationSeconds = /^\d+:\d\d(?::\d\d)?$/.test(time) ? time.split(':').reduce((n,d)=>60*n+Number(d),0) : 0;
  const cover = squareCover(row.thumbnail?.thumbnails);
  const song = {type:'song',musicVideoType:ATV,id:watch.videoId || row.videoId,title:text(row.title),
    ...info,cover,artworkUrl:cover,durationSeconds};
  return officialSong(song) ? song : null;
}

function panelItem(item) {
  const wrapper = item?.playlistPanelVideoWrapperRenderer;
  const pairs = wrapper?.counterpart || wrapper?.counterparts || [];
  const alternatives = Array.isArray(pairs) ? pairs : [pairs];
  const options = wrapper ? [wrapper.primaryRenderer,...alternatives.map(c=>c?.counterpartRenderer || c)] : [item];
  for (const option of options) {
    const track = panelTrack(option?.playlistPanelVideoRenderer);
    if (track) return track;
  }
  return null;
}

export function parseRadioNext(data) {
  const tabs = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs || [];
  const queue = tabs.map(t=>t.tabRenderer?.content?.musicQueueRenderer).find(Boolean);
  const panel = queue?.content?.playlistPanelRenderer || data?.continuationContents?.playlistPanelContinuation;
  const relatedId = tabs.map(t=>t.tabRenderer?.endpoint?.browseEndpoint?.browseId).find(id=>/^MPTRt_[\w-]+/.test(id));
  const chips = new Map();
  for (const item of queue?.subHeaderChipCloud?.chipCloudRenderer?.chips || []) {
    const chip = item.chipCloudChipRenderer;
    const mode = modes.get(label(chip?.uniqueId)) || modes.get(label(text(chip?.text)));
    const endpoint = chip?.navigationEndpoint?.queueUpdateCommand?.fetchContentsCommand?.watchEndpoint;
    if (mode && endpoint?.playlistId?.startsWith('RD') && endpoint.params) {
      chips.set(mode,{playlistId:endpoint.playlistId,params:endpoint.params});
    }
  }
  return {tracks:(panel?.contents || []).map(panelItem).filter(Boolean),relatedId,chips};
}

// Only the recording recommendations and artist shelves can extend the graph.
// Other performances, playlists and artist biography sections are not evidence.
export function parseRelated(data) {
  const tracks = [], artists = [];
  const sections = data?.contents?.sectionListRenderer?.contents || data?.sectionListRenderer?.contents || [];
  for (const section of sections) {
    const shelf = section.musicCarouselShelfRenderer;
    const heading = label(text(shelf?.header?.musicCarouselShelfBasicHeaderRenderer?.title));
    if (['you might also like','tambien te puede gustar','puede que tambien te guste','quizas tambien te guste','tambien te podria gustar'].includes(heading)) {
      tracks.push(...(shelf.contents || []).map(item=>parseEntity(item)).filter(officialSong));
    } else if (['similar artists','artistas similares','artistas relacionados'].includes(heading)) {
      for (const item of shelf.contents || []) {
        const row = item.musicTwoRowItemRenderer;
        const ep = row?.navigationEndpoint?.browseEndpoint;
        if (artistEndpoint(ep) && text(row.title)) artists.push({artistId:ep.browseId,name:text(row.title)});
      }
    }
  }
  return {tracks,artists};
}
