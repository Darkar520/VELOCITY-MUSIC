package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.Assert.*;

public class PlaybackCoordinatorTest {
    private static final String ORIGIN = "https://velocitymusic.uk";

    private static final class FakeClock implements PlaybackCoordinator.Clock {
        long now;
        @Override public long elapsedRealtime() { return now; }
    }

    private static final class FakePlayer implements PlaybackCoordinator.MediaPlayerPort {
        final List<TrackQueue.Item> items = new ArrayList<>();
        int index = -1;
        long positionMs;
        long durationMs = 200_000;
        int state = PlaybackCoordinator.STATE_IDLE;
        boolean playWhenReady;
        boolean playing;
        boolean suppressed;
        int repeatMode = TrackQueue.REPEAT_OFF;
        boolean shuffle;
        boolean pauseAtEnd;
        boolean stayBufferingOnPrepare;
        float volume = 1f;

        int prepareCalls;
        int playCalls;
        int pauseCalls;
        int setMediaItemsCalls;
        int replaceCalls;
        int seekCalls;
        int transitions;
        final List<String> transitionIds = new ArrayList<>();
        PlaybackCoordinator coordinator;

        private void emitTransition() {
            transitions++;
            String id = getCurrentMediaId();
            if (id != null) transitionIds.add(id);
            if (coordinator != null) coordinator.onMediaItemTransition();
        }

        @Override public int getMediaItemCount() { return items.size(); }
        @Override public int getCurrentMediaItemIndex() { return items.isEmpty() ? -1 : index; }
        @Override public String getCurrentMediaId() {
            return index >= 0 && index < items.size() ? items.get(index).id : null;
        }
        @Override public String getMediaIdAt(int i) { return items.get(i).id; }
        @Override public long getCurrentPosition() { return positionMs; }
        @Override public long getDuration() { return durationMs; }
        @Override public int getPlaybackState() { return state; }
        @Override public boolean getPlayWhenReady() { return playWhenReady; }
        @Override public boolean isPlaying() { return playing; }
        @Override public boolean isSuppressed() { return suppressed; }
        @Override public int getRepeatMode() { return repeatMode; }
        @Override public boolean getShuffleModeEnabled() { return shuffle; }
        @Override public boolean getPauseAtEndOfMediaItems() { return pauseAtEnd; }
        @Override public boolean hasNextMediaItem() {
            if (items.isEmpty() || index < 0) return false;
            return repeatMode == TrackQueue.REPEAT_ALL ? items.size() > 1 : index < items.size() - 1;
        }
        @Override public boolean hasPreviousMediaItem() {
            if (items.isEmpty() || index < 0) return false;
            return repeatMode == TrackQueue.REPEAT_ALL ? items.size() > 1 : index > 0;
        }
        @Override public void setMediaItems(List<TrackQueue.Item> next, int startIndex, long startPositionMs) {
            setMediaItemsCalls++;
            items.clear();
            items.addAll(next);
            index = items.isEmpty() ? -1 : startIndex;
            positionMs = startPositionMs;
            emitTransition();
        }
        @Override public void removeMediaItems(int from, int to) {
            items.subList(from, to).clear();
            if (index >= to) index -= (to - from);
            else if (index >= from) index = Math.min(from, items.size() - 1);
        }
        @Override public void addMediaItems(int at, List<TrackQueue.Item> added) {
            items.addAll(at, added);
            if (index >= at) index += added.size();
        }
        @Override public void replaceMediaItem(int at, TrackQueue.Item item) {
            replaceCalls++;
            items.set(at, item);
        }
        @Override public void seekTo(long ms) {
            seekCalls++;
            positionMs = ms;
        }
        @Override public void seekTo(int mediaItemIndex, long ms) {
            seekCalls++;
            boolean changed = mediaItemIndex != index;
            index = mediaItemIndex;
            positionMs = ms;
            if (changed) emitTransition();
        }
        @Override public void seekToNextMediaItem() {
            if (!hasNextMediaItem()) return;
            index = (index + 1) % items.size();
            positionMs = 0;
            emitTransition();
        }
        @Override public void seekToPreviousMediaItem() {
            if (!hasPreviousMediaItem()) return;
            index = (index - 1 + items.size()) % items.size();
            positionMs = 0;
            emitTransition();
        }
        @Override public void prepare() {
            prepareCalls++;
            if (stayBufferingOnPrepare) {
                state = PlaybackCoordinator.STATE_BUFFERING;
                playing = false;
            } else {
                state = PlaybackCoordinator.STATE_READY;
                if (playWhenReady) playing = true;
            }
            if (coordinator != null) coordinator.onPlaybackStateChanged(state);
        }
        @Override public void play() {
            playCalls++;
            playWhenReady = true;
            if (state == PlaybackCoordinator.STATE_READY) playing = true;
        }
        @Override public void pause() {
            pauseCalls++;
            playWhenReady = false;
            playing = false;
        }
        @Override public void setVolume(float v) { volume = v; }
        @Override public void setRepeatMode(int mode) { repeatMode = mode; }
        @Override public void setShuffleModeEnabled(boolean enabled) { shuffle = enabled; }
        @Override public void setPauseAtEndOfMediaItems(boolean p) { pauseAtEnd = p; }

        List<String> ids() {
            List<String> out = new ArrayList<>();
            for (TrackQueue.Item item : items) out.add(item.id);
            return out;
        }
    }

    private static JSONObject queueJson(String currentId, String... ids) throws Exception {
        JSONArray arr = new JSONArray();
        for (String id : ids) {
            arr.put(new JSONObject().put("id", id).put("title", "Title " + id).put("artist", "A").put("durationMs", 200_000));
        }
        return new JSONObject().put("op", "queue").put("currentId", currentId).put("repeat", "off").put("items", arr);
    }

    private static PlaybackCoordinator setup(FakePlayer player, FakeClock clock) {
        PlaybackCoordinator coordinator = new PlaybackCoordinator(player, ORIGIN, clock);
        player.coordinator = coordinator;
        return coordinator;
    }

    @Test public void switchPlaylistBeforeOpenPreservesWholePlanAndModes() throws Exception {
        FakePlayer p = new FakePlayer();
        PlaybackCoordinator c = setup(p, new FakeClock());
        c.applyQueue(queueJson("A1", "A1", "A2"));
        c.open(new JSONObject().put("id","A1").put("play",true));
        c.applyQueue(queueJson("B1","B1","B2","B3").put("repeat","all").put("shuffle",true));
        assertEquals("A1", p.getCurrentMediaId());
        assertFalse(p.shuffle);
        c.open(new JSONObject().put("id","B1").put("ms",1234).put("play",true));
        assertEquals(Arrays.asList("B1","B2","B3"), p.ids());
        assertEquals("B1", p.getCurrentMediaId());
        assertEquals(0, p.index);
        assertEquals(1234, p.positionMs);
        assertEquals(TrackQueue.REPEAT_ALL, p.repeatMode);
        assertTrue(p.shuffle && p.hasNextMediaItem() && p.playing);
        assertEquals(PlaybackCoordinator.STATE_READY, p.state);
    }

    @Test public void switchOverlappingPlaylistBeforeOpenAppliesNewPlanAndModes() throws Exception {
        FakePlayer p = new FakePlayer();
        PlaybackCoordinator c = setup(p, new FakeClock());
        c.applyQueue(queueJson("A1", "A1", "B1", "A3"));
        c.open(new JSONObject().put("id", "A1").put("play", true));
        c.applyQueue(queueJson("B1", "B1", "B2", "B3").put("repeat", "all").put("shuffle", true));
        assertEquals("A1", p.getCurrentMediaId());
        assertEquals(Arrays.asList("A1", "B1", "A3"), p.ids());
        assertFalse(p.shuffle);
        int setCallsBefore = p.setMediaItemsCalls;
        c.open(new JSONObject().put("id", "B1").put("ms", 500).put("play", true));
        assertEquals(setCallsBefore, p.setMediaItemsCalls);
        assertEquals(Arrays.asList("B1", "B2", "B3"), p.ids());
        assertEquals("B1", p.getCurrentMediaId());
        assertEquals(0, p.index);
        assertEquals(500, p.positionMs);
        assertEquals(TrackQueue.REPEAT_ALL, p.repeatMode);
        assertTrue(p.shuffle && p.hasNextMediaItem() && p.playing);
        assertEquals(PlaybackCoordinator.STATE_READY, p.state);
    }

    @Test public void notificationResumeAfterStopRestoresRetryBudget() throws Exception {
        FakePlayer p = new FakePlayer();
        PlaybackCoordinator c = setup(p, new FakeClock());
        c.open(new JSONObject().put("id","A1").put("play",true));
        c.onPlayerError("HTTP",false);
        c.onPlayerError("HTTP",false);
        assertTrue(c.itemRetries() > 0 && c.consecutiveFailures() > 0);
        c.onPlayWhenReadyChanged(true, PlaybackCoordinator.PAUSE_NONE);
        assertEquals(0, c.itemRetries());
        assertEquals(0, c.consecutiveFailures());
        assertNull(c.pendingErrorNative());
    }

    @Test public void coldStartQueueThenOpenPreparesAndPlays() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);

        c.applyQueue(queueJson("t2", "t1", "t2", "t3"));
        assertEquals(PlaybackCoordinator.STATE_IDLE, p.state);
        assertEquals("t2", p.getCurrentMediaId());
        assertEquals(0, p.prepareCalls);

        c.open(new JSONObject().put("op", "open").put("id", "t2").put("ms", 0).put("play", true));
        assertEquals(1, p.prepareCalls);
        assertEquals(1, p.playCalls);
        assertTrue(p.playing);
        assertEquals(PlaybackCoordinator.STATE_READY, p.state);
    }

    @Test public void nearEndAndSkipNextPrepareFromIdleAndEndPauses() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);
        c.applyQueue(queueJson("t1", "t1", "t2", "t3", "t4"));
        c.open(new JSONObject().put("id", "t1").put("play", true));

        // Simulate ExoPlayer dropping to STATE_IDLE on error near end.
        p.state = PlaybackCoordinator.STATE_IDLE;
        p.playing = false;
        p.positionMs = 199_500;
        int preparesBefore = p.prepareCalls;
        c.onPlayerError("ERROR_CODE_IO_BAD_HTTP_STATUS", false);
        assertEquals("t2", p.getCurrentMediaId());
        assertEquals(preparesBefore + 1, p.prepareCalls);

        // Near-end with pauseAtEnd=true pauses instead of leaving playWhenReady=true.
        p.pauseAtEnd = true;
        p.state = PlaybackCoordinator.STATE_IDLE;
        p.positionMs = 199_500;
        c.onPlayerError("ERROR_CODE_IO_BAD_HTTP_STATUS", false);
        assertTrue(c.manualEnded());
        assertFalse(p.playWhenReady);

        // Skip-next retries once, skips and prepares; 3rd consecutive failure stops.
        p.pauseAtEnd = false;
        p.playWhenReady = true;
        p.state = PlaybackCoordinator.STATE_IDLE;
        p.positionMs = 5_000;
        c.onPlayerError("ERROR_CODE_IO_BAD_HTTP_STATUS", false); // retry t2
        assertEquals("t2", p.getCurrentMediaId());
        p.state = PlaybackCoordinator.STATE_IDLE;
        c.onPlayerError("ERROR_CODE_IO_BAD_HTTP_STATUS", false); // skip -> t3 (fail #1)
        assertEquals("t3", p.getCurrentMediaId());
        assertEquals(1, c.consecutiveFailures());
        assertEquals(PlaybackCoordinator.STATE_READY, p.state);

        // NoUrl skips RETRY_SAME immediately.
        p.state = PlaybackCoordinator.STATE_IDLE;
        c.onPlayerError("ERROR_CODE_IO_UNSPECIFIED", true); // skip -> t4 (fail #2)
        assertEquals("t4", p.getCurrentMediaId());
        assertEquals(2, c.consecutiveFailures());
        p.state = PlaybackCoordinator.STATE_IDLE;
        c.onPlayerError("ERROR_CODE_IO_UNSPECIFIED", true); // stop (fail #3)
        assertFalse(p.playWhenReady);
        assertNotNull(c.pendingErrorNative());

        // Recovery from STOP via play(), next(), previous() all call prepare().
        int beforeRecover = p.prepareCalls;
        p.state = PlaybackCoordinator.STATE_IDLE;
        c.play(new JSONObject().put("id", "t4"));
        assertEquals(beforeRecover + 1, p.prepareCalls);
        assertEquals(0, c.consecutiveFailures());

        p.state = PlaybackCoordinator.STATE_IDLE;
        p.positionMs = 0;
        c.previous();
        assertEquals("t3", p.getCurrentMediaId());
        assertEquals(beforeRecover + 2, p.prepareCalls);

        p.state = PlaybackCoordinator.STATE_IDLE;
        c.next();
        assertEquals("t4", p.getCurrentMediaId());
        assertEquals(beforeRecover + 3, p.prepareCalls);
    }

    @Test public void applyTimelineMutatesAroundActiveItemWithoutInterruptingIt() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);

        c.open(new JSONObject().put("id", "T5").put("ms", 45_000).put("play", true));
        p.positionMs = 45_000;
        p.setMediaItemsCalls = 0;
        p.transitionIds.clear();

        c.applyQueue(queueJson("T5", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10"));
        assertEquals(0, p.setMediaItemsCalls);
        assertEquals(1, p.replaceCalls);
        assertEquals("Title T5", p.items.get(4).title);
        assertTrue(p.transitionIds.isEmpty());
        assertEquals(Arrays.asList("T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10"), p.ids());
        assertEquals(4, p.index);
        assertEquals("T5", p.getCurrentMediaId());
        assertEquals(45_000, p.positionMs);
        JSONObject edited = queueJson("T5", "T4","T5","T6","T11");
        edited.getJSONArray("items").getJSONObject(2).put("title","Edited");
        c.applyQueue(edited);
        assertEquals("Edited", p.items.get(2).title);
        assertEquals(2, p.replaceCalls);
        assertEquals(45_000, p.positionMs);
        assertTrue(p.transitionIds.isEmpty());
    }

    @Test public void duplicateOpenDoesNotRewindAndPreviousChecksThreeSecondsFirst() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);
        c.applyQueue(queueJson("T2", "T1", "T2", "T3"));
        c.open(new JSONObject().put("id", "T2").put("play", true));
        p.positionMs = 30_000;
        p.seekCalls = 0;

        c.open(new JSONObject().put("id", "T2").put("ms", 0).put("play", true));
        assertEquals(30_000, p.positionMs);
        assertEquals(0, p.seekCalls);

        c.previous();
        assertEquals("T2", p.getCurrentMediaId());
        assertEquals(0, p.positionMs);
    }

    @Test public void sessionResetErrorRetentionAndRealPlayClockWork() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);
        c.trackSessionAndSeq("session-1", 100);
        assertEquals(100, c.lastSeq());
        c.trackSessionAndSeq("session-2", 1);
        assertEquals(1, c.lastSeq());

        c.applyQueue(queueJson("T1", "T1", "T2"));
        c.open(new JSONObject().put("id", "T1").put("play", true));
        // Pause-at-end reason emits ended even when hasNext=true.
        c.onPlayWhenReadyChanged(false, PlaybackCoordinator.PAUSE_END_OF_ITEM);
        PlaybackCoordinator.StatePacket endState = c.buildState(null);
        assertTrue(endState.json().getBoolean("ended"));
        assertFalse(endState.json().getBoolean("buffering"));

        // Hidden host suppresses tick scheduling; visible resumes it.
        c.onPlayWhenReadyChanged(true, 0);
        c.setHostVisible(false);
        assertFalse(c.buildState(null).scheduleTick());
        c.setHostVisible(true);
        assertTrue(c.buildState(null).scheduleTick());

        // Real playback clock: 10 s paused does NOT clear consecutive failures; 5 s playing does.
        c.onPlayerError("ERROR_CODE_IO_UNSPECIFIED", true);
        assertEquals(1, c.consecutiveFailures());
        p.playing = false;
        c.onIsPlayingChanged(false);
        clock.now += 15_000;
        c.maybeResetFailures();
        assertEquals(1, c.consecutiveFailures());
        p.playing = true;
        c.onIsPlayingChanged(true);
        clock.now += 5_000;
        c.maybeResetFailures();
        assertEquals(0, c.consecutiveFailures());

        // Recovering id stays set while buffering and clears on ready/isPlaying.
        p.playing = false;
        p.stayBufferingOnPrepare = true;
        c.onIsPlayingChanged(false);
        c.onPlayerError("ERROR_CODE_IO_BAD_HTTP_STATUS", false);
        assertEquals("T2", c.recoveringId());
        p.stayBufferingOnPrepare = false;
        p.state = PlaybackCoordinator.STATE_READY;
        p.playing = true;
        c.onIsPlayingChanged(true);
        assertNull(c.recoveringId());

        // Error retained until acknowledged.
        c.onPlayerError("ERROR_CODE_IO_UNSPECIFIED", true);
        p.items.remove(0);
        p.index = 0;
        c.onPlayerError("ERROR_CODE_IO_UNSPECIFIED", true);
        PlaybackCoordinator.StatePacket first = c.buildState(null);
        PlaybackCoordinator.StatePacket second = c.buildState(null);
        assertTrue(first.hasError());
        assertTrue(second.hasError());
        c.acknowledgeError(first.errorId());
        assertFalse(c.buildState(null).hasError());
    }

    @Test public void hiddenHostSuppressesTickButAllowsForcedTransitions() throws Exception {
        FakePlayer p = new FakePlayer();
        FakeClock clock = new FakeClock();
        PlaybackCoordinator c = setup(p, clock);
        c.applyQueue(queueJson("T1"));
        c.open(new JSONObject().put("id", "T1").put("play", true));
        c.onPlayWhenReadyChanged(true, 0);

        c.setHostVisible(false);
        assertFalse(c.shouldPost(false));
        assertFalse(c.buildState(null).scheduleTick());
        assertTrue(c.shouldPost(true));

        c.setHostVisible(true);
        assertTrue(c.shouldPost(false));
        assertTrue(c.shouldPost(true));
        assertTrue(c.buildState(null).scheduleTick());
    }
}
