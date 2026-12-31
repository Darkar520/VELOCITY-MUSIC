package uk.velocitymusic.app;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Pure playback state/command coordinator shared by PlaybackService and JVM
 * unit tests. Owns sequence/session tracking, non-destructive timeline edits,
 * retry/skip policy, real-playback failure resets, and error retention.
 */
final class PlaybackCoordinator {
    static final int STATE_IDLE = 1;
    static final int STATE_BUFFERING = 2;
    static final int STATE_READY = 3;
    static final int STATE_ENDED = 4;
    static final int PAUSE_NONE = 0, PAUSE_USER = 1, PAUSE_FOCUS = 2, PAUSE_NOISY = 3;

    interface Clock {
        long elapsedRealtime();
    }

    interface MediaPlayerPort {
        int getMediaItemCount();
        int getCurrentMediaItemIndex();
        String getCurrentMediaId();
        String getMediaIdAt(int index);
        long getCurrentPosition();
        long getDuration();
        int getPlaybackState();
        boolean getPlayWhenReady();
        boolean isPlaying();
        boolean isSuppressed();
        int getRepeatMode();
        boolean getShuffleModeEnabled();
        boolean getPauseAtEndOfMediaItems();
        boolean hasNextMediaItem();
        boolean hasPreviousMediaItem();
        void setMediaItems(List<TrackQueue.Item> items, int startIndex, long startPositionMs);
        void removeMediaItems(int fromIndex, int toIndex);
        void addMediaItems(int index, List<TrackQueue.Item> items);
        void replaceMediaItem(int index, TrackQueue.Item item);
        void seekTo(long positionMs);
        void seekTo(int mediaItemIndex, long positionMs);
        void seekToNextMediaItem();
        void seekToPreviousMediaItem();
        void prepare();
        void play();
        void pause();
        void setVolume(float volume);
        void setRepeatMode(int mode);
        void setShuffleModeEnabled(boolean enabled);
        void setPauseAtEndOfMediaItems(boolean pauseAtEnd);
    }

    record StatePacket(JSONObject json, boolean hasError, int errorId, boolean audioLive, boolean scheduleTick) { }

    private final MediaPlayerPort player;
    private final String origin;
    private final Clock clock;

    private TrackQueue queue = new TrackQueue();
    private final List<TrackQueue.Item> mirroredItems = new ArrayList<>();
    private boolean manualEnded, itemErrored, hostVisible = true;
    private int itemRetries, consecutiveFailures, errorSerial, lastSeq, pauseCause = PAUSE_NONE;
    private int errorCode;
    private String errorNative, errorMessage, bridgeSession = "";
    private volatile String recoveringId;
    private long playingSinceMs = -1;
    private long itemPlayedMs;

    PlaybackCoordinator(MediaPlayerPort player, String origin, Clock clock) {
        this.player = player;
        this.origin = origin;
        this.clock = clock;
    }

    String recoveringId() { return recoveringId; }
    String activeTrackId() { return player.getCurrentMediaId(); }
    boolean hostVisible() { return hostVisible; }
    void setHostVisible(boolean visible) { this.hostVisible = visible; }
    boolean shouldPost(boolean forcePost) { return forcePost || hostVisible; }
    boolean manualEnded() { return manualEnded; }
    int consecutiveFailures() { return consecutiveFailures; }
    int itemRetries() { return itemRetries; }
    int lastSeq() { return lastSeq; }
    String bridgeSession() { return bridgeSession; }
    String pendingErrorNative() { return errorNative; }

    void trackSessionAndSeq(String session, int seq) {
        if (session != null && !session.isEmpty() && !session.equals(bridgeSession)) {
            bridgeSession = session;
            lastSeq = 0;
        }
        if (seq > lastSeq) lastSeq = seq;
    }

    void ensurePrepared() {
        if (player.getPlaybackState() == STATE_IDLE && player.getMediaItemCount() > 0) {
            player.prepare();
        }
    }

    void open(JSONObject msg) {
        String id = msg.optString("id");
        if (id.isEmpty()) return;
        double level = msg.optDouble("volume", 1);
        player.setVolume((float) Math.max(0, Math.min(1, level)));
        long ms = Math.max(0, msg.optLong("ms"));
        boolean wantPlay = msg.optBoolean("play");
        String current = player.getCurrentMediaId();
        int state = player.getPlaybackState();
        if (id.equals(current)) {
            // A duplicate open for the live playing track with ms=0 never rewinds to 0:00.
            boolean duplicateLive = (player.isPlaying()
                    || (player.getPlayWhenReady() && state != STATE_IDLE && state != STATE_ENDED))
                    && ms == 0 && player.getCurrentPosition() > 0;
            if (!duplicateLive && (ms > 0 || state == STATE_ENDED || manualEnded)) {
                player.seekTo(ms);
                manualEnded = false;
            }
            if (state == STATE_IDLE || state == STATE_ENDED || itemErrored) {
                consecutiveFailures = 0;
                resetItem();
            } else if (wantPlay && !player.isPlaying()) {
                consecutiveFailures = 0;
            }
            if (wantPlay) {
                ensurePrepared();
                player.play();
            }
            return;
        }
        int existing = findPlayerIndex(id);
        consecutiveFailures = 0;
        resetItem();
        if (existing >= 0) {
            player.seekTo(existing, ms);
            manualEnded = false;
            if (queue.contains(id)) applyTimeline(queue);
            if (wantPlay) {
                ensurePrepared();
                player.play();
            } else if (state != STATE_IDLE) {
                ensurePrepared();
            }
            return;
        }
        // A playlist may arrive while the previous source is still active.
        // No anchor was available then. Install the whole plan on open.
        int target = queue.indexOf(id);
        if (target >= 0) {
            setTimeline(queue, target, ms);
            player.prepare();
            if (wantPlay) player.play();
            return;
        }
        JSONObject meta = msg.optJSONObject("meta");
        TrackQueue.Item item = new TrackQueue.Item(id, null,
                meta == null ? "" : meta.optString("title", ""),
                meta == null ? "" : meta.optString("artist", ""),
                meta == null ? "" : meta.optString("album", ""),
                meta == null ? "" : meta.optString("artwork", ""),
                meta == null ? 0 : Math.max(0, meta.optLong("durationMs")));
        mirroredItems.clear();
        mirroredItems.add(item);
        player.setMediaItems(Collections.singletonList(item), 0, ms);
        player.prepare();
        if (wantPlay) player.play();
    }

    void play(JSONObject msg) {
        String id = msg.optString("id");
        String current = player.getCurrentMediaId();
        if (!id.isEmpty() && current != null && !id.equals(current)) return;
        int state = player.getPlaybackState();
        consecutiveFailures = 0;
        if (itemErrored || state == STATE_IDLE) resetItem();
        if (state == STATE_ENDED || manualEnded || msg.optBoolean("restart")) {
            int idx = Math.max(0, player.getCurrentMediaItemIndex());
            player.seekTo(idx, 0);
            manualEnded = false;
        }
        ensurePrepared();
        player.play();
    }

    void pause() {
        pauseCause = PAUSE_USER;
        player.pause();
    }

    void seek(JSONObject msg) {
        String id = msg.optString("id");
        if (id.isEmpty() || !id.equals(player.getCurrentMediaId())) return;
        long ms = Math.max(0, msg.optLong("ms"));
        long duration = player.getDuration();
        if (duration > 0 && ms >= duration) ms = Math.max(0, duration - 1);
        player.seekTo(ms);
        manualEnded = false;
    }

    void discardQueue() {
        pause();
        queue = new TrackQueue();
        mirroredItems.clear();
        resetItem();
    }

    void next() {
        if (!player.hasNextMediaItem()) return;
        manualEnded = false;
        consecutiveFailures = 0;
        resetItem();
        player.seekToNextMediaItem();
        ensurePrepared();
    }

    void jumpTo(int index) {
        if (index < 0 || index >= player.getMediaItemCount()) return;
        manualEnded = false;
        consecutiveFailures = 0;
        resetItem();
        player.seekTo(index, 0L);
        ensurePrepared();
        player.play();
    }

    void replaceQueue(List<TrackQueue.Item> items, int startIndex, long startPositionMs, boolean play) {
        if (items == null || items.isEmpty()) return;
        int target = Math.max(0, Math.min(startIndex, items.size() - 1));
        consecutiveFailures = 0;
        resetItem();
        TrackQueue next = new TrackQueue();
        next.items.addAll(items);
        next.currentId = items.get(target).id;
        next.repeatMode = player.getRepeatMode();
        next.shuffle = player.getShuffleModeEnabled();
        next.pauseAtEnd = false;
        queue = next;
        mirroredItems.clear();
        mirroredItems.addAll(items);
        player.setMediaItems(items, target, Math.max(0L, startPositionMs));
        player.prepare();
        if (play) player.play();
        else player.pause();
    }

    void previous() {
        if (player.getCurrentPosition() > 3000) {
            manualEnded = false;
            player.seekTo(0);
            ensurePrepared();
        } else if (player.hasPreviousMediaItem()) {
            manualEnded = false;
            consecutiveFailures = 0;
            resetItem();
            player.seekToPreviousMediaItem();
            ensurePrepared();
        }
    }

    TrackQueue applyQueue(JSONObject msg) throws JSONException {
        TrackQueue plan = TrackQueue.parse(msg, origin);
        if (plan.items.isEmpty()) return plan;
        queue = plan;
        applyTimeline(plan);
        return plan;
    }

    private void setModes(TrackQueue plan) {
        player.setRepeatMode(plan.repeatMode);
        player.setShuffleModeEnabled(plan.shuffle);
        player.setPauseAtEndOfMediaItems(plan.pauseAtEnd);
    }

    private void setTimeline(TrackQueue plan, int target, long position) {
        setModes(plan);
        mirroredItems.clear();
        mirroredItems.addAll(plan.items);
        player.setMediaItems(plan.items, target, position);
    }

    /**
     * Mutates the native timeline non-destructively around the active item so
     * playback, buffers, shuffle order and history are never interrupted.
     * Falls back to 3-arg setMediaItems only when empty or no active item.
     */
    void applyTimeline(TrackQueue plan) {
        List<String> nativeIds = playerIds();
        int nativeIndex = player.getCurrentMediaItemIndex();
        String playing = player.getCurrentMediaId();
        List<String> planIds = new ArrayList<>(plan.items.size());
        for (TrackQueue.Item item : plan.items) planIds.add(item.id);
        if (nativeIds.isEmpty() || playing == null || nativeIndex < 0) {
            int target = Math.max(0, plan.indexOf(plan.currentId));
            setTimeline(plan, target, 0L);
            if (player.getPlayWhenReady()) player.prepare();
            return;
        }
        if (nativeIndex >= nativeIds.size() || !playing.equals(nativeIds.get(nativeIndex))) {
            nativeIndex = nativeIds.indexOf(playing);
        }
        int planIndex = TrackQueue.findAnchorIndex(nativeIds, nativeIndex, playing, planIds);
        if (planIndex < 0) return;
        setModes(plan);

        boolean structureChanged = TrackQueue.needsTimeline(nativeIds, nativeIndex, playing, planIds);
        int retainedStart = 0, retainedEnd = plan.items.size();
        if (structureChanged) {
            // 1. Mutate suffix after active item, keeping longest common prefix.
            int nativeAfter = nativeIds.size() - nativeIndex - 1;
            int planAfter = planIds.size() - planIndex - 1;
            int afterKeep = 0;
            while (afterKeep < nativeAfter && afterKeep < planAfter
                    && nativeIds.get(nativeIndex + 1 + afterKeep).equals(planIds.get(planIndex + 1 + afterKeep))) {
                afterKeep++;
            }
            if (nativeAfter > afterKeep) {
                player.removeMediaItems(nativeIndex + 1 + afterKeep, nativeIds.size());
            }
            if (planAfter > afterKeep) {
                player.addMediaItems(nativeIndex + 1 + afterKeep,
                        new ArrayList<>(plan.items.subList(planIndex + 1 + afterKeep, plan.items.size())));
            }

            // 2. Mutate prefix before active item, keeping longest common suffix.
            int beforeKeep = 0;
            while (beforeKeep < nativeIndex && beforeKeep < planIndex
                    && nativeIds.get(nativeIndex - 1 - beforeKeep).equals(planIds.get(planIndex - 1 - beforeKeep))) {
                beforeKeep++;
            }
            if (nativeIndex > beforeKeep) {
                player.removeMediaItems(0, nativeIndex - beforeKeep);
            }
            if (planIndex > beforeKeep) {
                player.addMediaItems(0,
                        new ArrayList<>(plan.items.subList(0, planIndex - beforeKeep)));
            }
            retainedStart = planIndex - beforeKeep;
            retainedEnd = planIndex + 1 + afterKeep;
        }

        // Inserted ranges already have fresh metadata. Retained items moved
        // by the cursor offset, including the active item opened without art.
        for (int i = retainedStart; i < retainedEnd; i++) {
            int old = nativeIndex + i - planIndex;
            TrackQueue.Item next = plan.items.get(i);
            TrackQueue.Item prev = old >= 0 && old < mirroredItems.size() ? mirroredItems.get(old) : null;
            if (prev == null || !prev.id.equals(next.id) || !prev.sameMetadata(next)) {
                player.replaceMediaItem(i, next);
            }
        }
        mirroredItems.clear();
        mirroredItems.addAll(plan.items);
    }

    void onPlaybackStateChanged(int state) {
        if (state == STATE_ENDED) {
            syncPlayClock(false);
            manualEnded = true;
        } else if (state == STATE_READY && player.getPlayWhenReady()) {
            recoveringId = null;
        }
    }

    void onIsPlayingChanged(boolean playing) {
        syncPlayClock(playing);
        if (playing) recoveringId = null;
    }

    void onPlayWhenReadyChanged(boolean ready, int pauseReasonKind) {
        if (ready) {
            if (itemErrored) {
                consecutiveFailures = 0;
                resetItem();
            }
            pauseCause = PAUSE_NONE;
            manualEnded = false;
        } else if (pauseReasonKind == PAUSE_END_OF_ITEM) {
            manualEnded = true;
            pauseCause = PAUSE_NONE;
        } else {
            pauseCause = pauseReasonKind;
        }
    }

    static final int PAUSE_END_OF_ITEM = 5;

    void onMediaItemTransition() {
        syncPlayClock(false);
        if (!itemErrored && RetryPolicy.resetsFailures(itemPlayedMs)) consecutiveFailures = 0;
        itemRetries = 0;
        itemErrored = false;
        recoveringId = null;
        manualEnded = false;
        itemPlayedMs = 0;
        if (player.isPlaying()) playingSinceMs = clock.elapsedRealtime();
    }

    void onPositionDiscontinuity() {
        manualEnded = false;
    }

    void onPlayerError(String nativeErrorName, boolean noUrl) {
        syncPlayClock(false);
        itemErrored = true;
        long position = Math.max(0, player.getCurrentPosition());
        long duration = player.getDuration();
        if (RetryPolicy.nearEnd(position, duration)) {
            RetryPolicy.NearEndAction action = RetryPolicy.nearEndAction(
                    player.getRepeatMode() == TrackQueue.REPEAT_ONE,
                    player.hasNextMediaItem(),
                    player.getPauseAtEndOfMediaItems());
            manualEnded = action == RetryPolicy.NearEndAction.END;
            if (action == RetryPolicy.NearEndAction.REPEAT) {
                player.seekTo(0);
                player.prepare();
            } else if (action == RetryPolicy.NearEndAction.NEXT) {
                player.seekToNextMediaItem();
                player.prepare();
            } else {
                player.pause();
            }
            return;
        }
        boolean hasNext = player.hasNextMediaItem();
        RetryPolicy.AfterError action = RetryPolicy.afterError(itemRetries, consecutiveFailures, hasNext, !noUrl);
        if (action == RetryPolicy.AfterError.RETRY_SAME) {
            itemRetries++;
            recoveringId = player.getCurrentMediaId();
            player.seekTo(position);
            player.prepare();
        } else if (action == RetryPolicy.AfterError.SKIP_NEXT) {
            consecutiveFailures++;
            player.seekToNextMediaItem();
            player.prepare();
        } else {
            consecutiveFailures++;
            player.pause();
            errorNative = nativeErrorName == null ? "ERROR_CODE_IO_UNSPECIFIED" : nativeErrorName;
            errorCode = RetryPolicy.mediaCode(errorNative);
            errorMessage = "";
            errorSerial++;
        }
    }

    void acknowledgeError(int serial) {
        if (serial == errorSerial) errorNative = null;
    }

    void clearError() {
        errorNative = null;
    }

    void resetItem() {
        itemRetries = 0;
        itemErrored = false;
        recoveringId = null;
        manualEnded = false;
        errorNative = null;
        itemPlayedMs = 0;
        playingSinceMs = player.isPlaying() ? clock.elapsedRealtime() : -1;
    }

    void maybeResetFailures() {
        long played = currentPlayedMs(clock.elapsedRealtime());
        if (RetryPolicy.resetsFailures(played)) {
            consecutiveFailures = 0;
            itemErrored = false;
        }
    }

    private void syncPlayClock(boolean playing) {
        long now = clock.elapsedRealtime();
        if (playing) {
            if (playingSinceMs < 0) playingSinceMs = now;
        } else if (playingSinceMs >= 0) {
            itemPlayedMs += Math.max(0, now - playingSinceMs);
            playingSinceMs = -1;
        }
        if (RetryPolicy.resetsFailures(currentPlayedMs(now))) {
            consecutiveFailures = 0;
            itemErrored = false;
        }
    }

    private long currentPlayedMs(long now) {
        return itemPlayedMs + (playingSinceMs >= 0 ? Math.max(0, now - playingSinceMs) : 0);
    }

    StatePacket buildState(String resolvedUrl) throws JSONException {
        maybeResetFailures();
        String id = player.getCurrentMediaId();
        boolean ready = player.getPlayWhenReady();
        int state = player.getPlaybackState();
        boolean playing = player.isPlaying();
        boolean buffering = state == STATE_BUFFERING;
        long position = Math.max(0, player.getCurrentPosition());
        long duration = player.getDuration();
        boolean hasNext = player.hasNextMediaItem();
        boolean ended = state == STATE_ENDED || manualEnded
                || (duration > 0 && !ready && position >= duration - 50 && !hasNext && state == STATE_READY);
        boolean hasError = errorNative != null;
        JSONObject packet = new JSONObject()
                .put("event", "state")
                .put("session", bridgeSession)
                .put("ack", lastSeq)
                .put("trackId", id == null ? "" : id)
                .put("index", player.getCurrentMediaItemIndex())
                .put("count", player.getMediaItemCount())
                .put("positionMs", position)
                .put("durationMs", duration > 0 ? duration : 0)
                .put("playWhenReady", ready)
                .put("playing", playing)
                .put("buffering", buffering)
                .put("suppressed", ready && player.isSuppressed())
                .put("ended", ended)
                .put("repeat", TrackQueue.nameOf(player.getRepeatMode()))
                .put("shuffle", player.getShuffleModeEnabled())
                .put("hasNext", hasNext)
                .put("hasPrevious", player.hasPreviousMediaItem())
                .put("url", resolvedUrl == null ? JSONObject.NULL : resolvedUrl);
        if (!ready) {
            packet.put("pauseReason", pauseCause == PAUSE_FOCUS ? "focus-loss"
                    : pauseCause == PAUSE_NOISY ? "noisy" : "user");
        }
        if (hasError) {
            packet.put("error", new JSONObject().put("code", errorCode)
                    .put("nativeCode", errorNative).put("http", 0).put("message", errorMessage));
            packet.put("errorId", errorSerial);
        }
        boolean audioLive = playing || buffering;
        boolean scheduleTick = hostVisible && ready && state != STATE_ENDED;
        return new StatePacket(packet, hasError, errorSerial, audioLive, scheduleTick);
    }

    private int findPlayerIndex(String id) {
        for (int i = 0; i < player.getMediaItemCount(); i++) {
            if (id.equals(player.getMediaIdAt(i))) return i;
        }
        return -1;
    }

    private List<String> playerIds() {
        int count = player.getMediaItemCount();
        List<String> ids = new ArrayList<>(count);
        for (int i = 0; i < count; i++) ids.add(player.getMediaIdAt(i));
        return ids;
    }
}
