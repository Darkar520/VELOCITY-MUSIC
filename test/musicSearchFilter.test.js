import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseYtmSearch, parseSuggestions } from '../src/lib/ytmSearchParser.js';
import {
  classifyChipParams,
  classifyMusicChip,
  classifyRawChip,
  normalizeMusicChips,
  filterMusicSearchResult,
  filterMusicSuggestions,
  EXCLUDED_ENTITY_TYPES,
  MUSIC_ENTITY_TYPES,
} from '../shared/musicSearchFilter.js';

for (const hl of ['es', 'en']) {
  const fixture = JSON.parse(readFileSync(new URL(`./fixtures/ytm/${hl}.json`, import.meta.url)));

  test(`${hl} filters out video, episode, podcast and profile from real YTM mixed payload`, () => {
    const raw = parseYtmSearch(fixture.mixed);
    const filtered = filterMusicSearchResult(raw);

    // Every emitted entity (including top.entity and top.items) must be strictly musical.
    const flatTypes = filtered.blocks.flatMap(b => (
      b.type === 'top' ? [b.entity?.type, ...(b.items || []).map(x => x.type)]
        : b.type === 'shelf' ? (b.items || []).map(x => x.type)
        : [b.type]
    ));
    assert.ok(flatTypes.length > 0);
    for (const type of flatTypes) {
      assert.ok(MUSIC_ENTITY_TYPES.has(type), `unexpected type ${type}`);
      assert.ok(!EXCLUDED_ENTITY_TYPES.has(type), `excluded type leaked: ${type}`);
    }

    // Strict canonical chip order and exclusion of Videos, Episodes, Podcasts, Profiles.
    assert.deepEqual(filtered.chips.map(c => c.kind), ['artists', 'songs', 'albums', 'playlists']);
    assert.deepEqual(filtered.chips.map(c => c.label), ['Artistas', 'Canciones', 'Álbumes', 'Listas']);
    const playlistsChip = filtered.chips.find(c => c.kind === 'playlists');
    assert.equal(playlistsChip.variants?.length, 2);
    assert.deepEqual(playlistsChip.variants.map(v => v.variant), ['community', 'featured']);
  });

  test(`${hl} chip classification is 100% language-independent via Innertube protobuf params`, () => {
    // Scramble all chip text labels to "???" and reverse chip order.
    const localized = JSON.parse(
      JSON.stringify(fixture.mixed, (k, v) => (k === 'text' && typeof v === 'string' ? '???' : v)),
    );
    const raw = parseYtmSearch(localized);
    const reversed = { ...raw, chips: [...raw.chips].reverse() };
    const filtered = filterMusicSearchResult(reversed);

    assert.deepEqual(filtered.chips.map(c => c.kind), ['artists', 'songs', 'albums', 'playlists']);
    assert.deepEqual(filtered.chips.map(c => c.label), ['Artistas', 'Canciones', 'Álbumes', 'Listas']);
  });

  test(`${hl} suggestions keep queries and musical entities only`, () => {
    const parsed = parseSuggestions(fixture.suggestions);
    const polluted = [
      ...parsed,
      { type: 'video', id: 'vid00000001', title: 'Lyrics Video' },
      { type: 'episode', id: 'epi00000001', title: 'Podcast Episode' },
      { type: 'podcast', playlistId: 'MPSP123', title: 'Talk Show' },
      { type: 'profile', artistId: 'UCuser123', title: 'bugsun' },
    ];
    const clean = filterMusicSuggestions(polluted);
    assert.deepEqual(clean.map(r => r.type), ['query', 'query', 'artist', 'song']);
  });
}

test('drops non-musical TopResult (video/episode/podcast) while preserving valid musical sub-items', () => {
  const page = {
    chips: [
      { label: 'Vídeos', params: 'EgWKAQIQAWoSEAQQAxAFEAkQChAVEA4QEBAR' },
      { label: 'Canciones', params: 'EgWKAQIIAWoSEAQQAxAFEAkQChAVEA4QEBAR' },
      { label: 'Episodios', params: 'EgWKAQJIAWoSEAQQAxAFEAkQChAVEA4QEBAR' },
    ],
    blocks: [
      {
        type: 'top',
        entity: { type: 'video', id: 'mimgWuGJKqE', title: 'OUT OF MY MIND', artist: 'Kanye West' },
        items: [
          { type: 'song', id: 'xJy1bCLx_Kc', title: 'OUT OF MY MIND', artist: 'Kanye West' },
          { type: 'video', id: 'bad00000001', title: 'Fan upload' },
        ],
      },
      { type: 'episode', id: 'ep1', title: 'Drink Champs' },
      { type: 'podcast', playlistId: 'MPSP1', title: 'No Fear Network' },
      { type: 'profile', artistId: 'UCp1', title: 'bugsun' },
      { type: 'artist', artistId: 'UCRY5dYsbIN5TylSbd7gVnZg', title: 'Kanye West' },
    ],
    continuation: 'NEXT',
  };

  const out = filterMusicSearchResult(page);
  assert.deepEqual(out.chips.map(c => c.label), ['Canciones']);
  assert.equal(out.droppedTopTitle, 'OUT OF MY MIND');
  assert.deepEqual(out.blocks.map(b => b.type), ['song', 'artist']);
  assert.equal(out.blocks[0].id, 'xJy1bCLx_Kc');
  assert.equal(out.continuation, 'NEXT');
});

test('filters continuation pages and shelves cleanly and drops empty non-musical shelves', () => {
  const contPage = {
    chips: [],
    blocks: [
      { type: 'video', id: 'v1', title: 'Live clip' },
      { type: 'song', id: 's1', title: 'Heartless', artist: 'Kanye West' },
      { type: 'episode', id: 'e1', title: 'Interview' },
      {
        type: 'shelf',
        title: 'Vídeos relacionados',
        params: 'EgWKAQIQAWoSEAUQCRADEAQQChAQEBUQDhAR',
        items: [{ type: 'song', id: 'shouldDropByShelfParams', title: 'Noise' }],
      },
      {
        type: 'shelf',
        title: 'Otros álbumes',
        params: 'albums',
        items: [
          { type: 'video', id: 'v2', title: 'Noise' },
          { type: 'album', albumId: 'MPRE1', title: 'Graduation' },
        ],
      },
    ],
    continuation: 'PAGE_3',
  };

  const out = filterMusicSearchResult(contPage);
  assert.equal(out.blocks.length, 2);
  assert.equal(out.blocks[0].id, 's1');
  assert.equal(out.blocks[1].type, 'shelf');
  assert.deepEqual(out.blocks[1].items.map(i => i.albumId), ['MPRE1']);
});

test('handles legacy Innertube params, synthetic params, selected featured playlists and malformed inputs safely', () => {
  assert.equal(classifyChipParams('Eg-KAQwIARAAGAAgACgAMABqChAEEAMQCRAFEAo='), 'songs');
  assert.equal(classifyChipParams('Eg-KAQwIABAAGAEgACgAMABqChAEEAMQCRAFEAo='), 'albums');
  assert.equal(classifyChipParams('Eg-KAQwIABAAGAAgASgAMABqChAEEAMQCRAFEAo='), 'artists');
  assert.equal(classifyChipParams('not-valid-base64!!!%'), null);
  assert.equal(classifyMusicChip({ label: 'Vídeos', params: 'custom' }), null);
  assert.equal(classifyRawChip({ label: 'Featured playlists', params: '' }), 'featured_playlists');
  assert.equal(classifyMusicChip({ label: 'Featured playlists', params: '' }), 'playlists');

  // If featured playlists is selected, the unified Listas chip reflects selected=true and featured params.
  const chips = normalizeMusicChips([
    { label: 'Listas de la comunidad', params: 'EgeKAQQoAEABahIQBRAJEAMQBBAKEBAQFRAOEBE%3D', selected: false },
    { label: 'Listas de reproducción destacadas', params: 'EgeKAQQoADgBahIQBRAJEAMQBBAKEBAQFRAOEBE%3D', selected: true },
  ]);
  assert.equal(chips.length, 1);
  assert.equal(chips[0].label, 'Listas');
  assert.equal(chips[0].selected, true);
  assert.equal(chips[0].params, 'EgeKAQQoADgBahIQBRAJEAMQBBAKEBAQFRAOEBE%3D');
  assert.equal(chips[0].variants.length, 2);

  // Re-normalizing already-normalized chips is idempotent and preserves variants.
  assert.deepEqual(normalizeMusicChips(chips), chips);

  // Defensive empty/null inputs.
  assert.deepEqual(filterMusicSearchResult(null), { chips: [], blocks: [], correction: null, continuation: null });
  assert.deepEqual(filterMusicSuggestions(null), []);
});

test('preserves single featured playlist variant, drops MPSP podcast shelves, and skips 64-bit protobuf varints', () => {
  // Single selected featured playlist chip without params keeps its variant and stays idempotent.
  const singleFeatured = normalizeMusicChips([
    { label: 'Listas de reproducción destacadas', params: '', selected: true },
  ]);
  assert.equal(singleFeatured.length, 1);
  assert.equal(singleFeatured[0].variant, 'featured');
  assert.equal(singleFeatured[0].selected, true);
  assert.deepEqual(normalizeMusicChips(singleFeatured), singleFeatured);

  // Podcast show shelves (browseId starting with MPSP) are dropped even if they lack excluded params.
  const podcastShelf = filterMusicSearchResult({
    chips: [],
    blocks: [
      {
        type: 'shelf',
        title: 'Show',
        browseId: 'MPSP_podcast_show',
        items: [{ type: 'song', id: 's1', title: 'Should drop' }],
      },
      { type: 'song', id: 's2', title: 'Keep Song', artist: 'Artist' },
    ],
  });
  assert.deepEqual(podcastShelf.blocks.map(b => b.id), ['s2']);

  // Protobuf params with a 64-bit varint (>5 bytes) in field 1 before field 2 -> field 17 (field 4 = artists).
  const bytes = Uint8Array.from([
    0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, // field 1, 9-byte varint
    0x12, 0x05, // field 2, len 5
    0x8a, 0x01, 0x02, // field 17, len 2
    0x20, 0x01, // field 4 (artists) = 1
  ]);
  const token = Buffer.from(bytes).toString('base64');
  assert.equal(classifyChipParams(token), 'artists');
});
