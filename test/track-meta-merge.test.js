import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTrackMetadata } from '../src/repositories/trackMetaMerge.js';
import { createPgTrackMetaRepo } from '../src/repositories/postgres.js';
import { normalizeDurationSeconds } from '../src/lib/durationSeconds.js';

test('track metadata merge preserves existing values when incoming metadata is partial', () => {
  const previous = {
    id: 't1',
    title: 'Known title',
    artist: 'Known artist',
    artistId: 'a1',
    album: 'Known album',
    albumId: 'al1',
    genre: 'Rock',
    cover: 'https://img/known.jpg',
    durationSeconds: 240,
  };

  assert.deepEqual(mergeTrackMetadata(previous, { id: 't1', title: '', artist: '', duration: 0 }), previous);
});

test('track metadata merge accepts non-empty improvements without losing identifiers', () => {
  const merged = mergeTrackMetadata(
    { id: 't1', title: 'Old', artist: 'Artist', artistId: 'a1', durationSeconds: 120 },
    { id: 't1', title: 'New', cover: 'https://img/new.jpg', duration: 180 },
  );

  assert.equal(merged.title, 'New');
  assert.equal(merged.cover, 'https://img/new.jpg');
  assert.equal(merged.durationSeconds, 180);
  assert.equal(merged.artist, 'Artist');
  assert.equal(merged.artistId, 'a1');
});

test('PostgreSQL metadata upsert uses conservative field-wise updates', async () => {
  const statements = [];
  const repo = createPgTrackMetaRepo(async (sql, params) => {
    statements.push({ sql, params });
    return { rows: [] };
  });

  await repo.upsertMany([{ id: 't1', title: '', artist: '', duration: 0 }]);
  const sql = statements[0].sql;
  assert.match(sql, /title=COALESCE\(NULLIF\(EXCLUDED\.title, ''\), track_meta\.title\)/);
  assert.match(sql, /artist=COALESCE\(NULLIF\(EXCLUDED\.artist, ''\), track_meta\.artist\)/);
  assert.match(sql, /duration_seconds=CASE WHEN EXCLUDED\.duration_seconds > 0/);
});

test('shared track metadata requires verified audio and a real artist for YouTube recordings',async()=>{
  const ids=[];
  const repo=createPgTrackMetaRepo(async (sql,params)=>ids.push(params[0]));
  const track={id:'HVTPxnzLvUk',artist:'Fred again..',title:'Victory Lap',type:'song',artistId:'UCfred',musicVideoType:'MUSIC_VIDEO_TYPE_ATV'};
  await repo.upsertMany([track,{...track,artistId:'VLbad'},{...track,type:'video'},
    {...track,musicVideoType:'MUSIC_VIDEO_TYPE_UGC'},{...track,cover:'/img?u=https%3A%2F%2Fi.ytimg.com%2Fvi'},
    {id:'Jwr_JwnupUs',artist:'BJ MusicHD'}]);
  assert.deepEqual(ids,['HVTPxnzLvUk']);
});

test('PostgreSQL metadata upsert stores catalog duration labels as integer seconds', async () => {
  const durations = [];
  const repo = createPgTrackMetaRepo(async (_sql, params) => {
    durations.push(params[8]);
    return { rows: [] };
  });
  await repo.upsertMany([
    { id: 'a', durationSeconds: '4:12' },
    { id: 'b', durationSeconds: '1:02:03' },
    { id: 'c', duration: 184.6 },
    { id: 'd', durationSeconds: '184' },
    { id: 'e', durationSeconds: 'live' },
    { id: 'f', durationSeconds: -3, duration: '0:07' },
  ]);
  assert.deepEqual(durations, [252, 3723, 185, 184, 0, 7]);
  assert.ok(durations.every(Number.isInteger));
});

test('duration normalization accepts only non-negative integer seconds', () => {
  for (const [value, expected] of [['4:12', 252], ['04:05', 245], ['1:02:03', 3723], [' 61 ', 61], [12.4, 12],
    [NaN, 0], [-1, 0], [-5, 0], [Infinity, 0], [-Infinity, 0], ['', 0], ['4:75', 0], ['1:2:3:4', 0],
    ['9'.repeat(400), 0], ['9999999999', 0], [3_000_000_000, 0],
    [2_147_483_647, 2_147_483_647], [2_147_483_648, 0], [2_147_483_647.4, 2_147_483_647], [2_147_483_647.6, 0],
    [null, 0], [undefined, 0], [{}, 0]]) {
    assert.equal(normalizeDurationSeconds(value), expected, String(value));
  }
});

test('trackMetaMerge normalizes incoming and previous durations within INT4 bounds', () => {
  assert.equal(
    mergeTrackMetadata({ id: 't1', durationSeconds: 120 }, { id: 't1', duration: '9'.repeat(400) }).durationSeconds,
    120,
  );
  assert.equal(
    mergeTrackMetadata({ id: 't1', durationSeconds: 3_000_000_000 }, { id: 't1', durationSeconds: '9999999999' }).durationSeconds,
    0,
  );
  assert.equal(
    mergeTrackMetadata({ id: 't1', durationSeconds: 0 }, { id: 't1', durationSeconds: '4:12' }).durationSeconds,
    252,
  );
});
