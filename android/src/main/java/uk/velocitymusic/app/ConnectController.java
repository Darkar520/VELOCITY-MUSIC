package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * Native Connect receiver owned by PlaybackService so Android TV and Auto stay
 * reachable and execute remote commands even while MainActivity/WebView is
 * stopped by a screensaver or wallpaper. All player mutations happen strictly
 * on the main thread; HTTP long-polling and stream signing run on dedicated
 * background executors. The session token lives in memory only.
 */
final class ConnectController {
    static final int POLL_TIMEOUT_MS = 20_000;
    static final int RPC_TIMEOUT_MS = 10_000;
    static final int CONNECT_TIMEOUT_MS = 5_000;
    static final long SUPERSEDED_BACKOFF_MS = 5_000L;
    static final long ERROR_BACKOFF_MS = 3_000L;
    static final long REJOIN_COOLDOWN_MS = 1_500L;
    static final long WEB_ACK_TIMEOUT_MS = 800L;
    static final long HEARTBEAT_PLAYING_MS = 15_000L;
    static final long HEARTBEAT_IDLE_MS = 30_000L;
    static final long STATE_DEBOUNCE_MS = 150L;
    static final int SIGN_WINDOW = 5;
    static final int MAX_ITEMS = 500;
    static final int MAX_RESPONSE_BYTES = 512_000;

    private static final Pattern KEY_PATTERN = Pattern.compile("^[a-f0-9]{32}$");
    private static final Pattern TRACK_ID_PATTERN = Pattern.compile("^[\\w.~-][\\w.:~-]{0,179}$");

    static final class TrackInfo {
        final String id, title, artist, artistId, album, artwork;
        final long durationMs;

        TrackInfo(String id, String title, String artist, String artistId,
                  String album, String artwork, long durationMs) {
            this.id = id == null ? "" : id;
            this.title = title == null ? "" : title;
            this.artist = artist == null ? "" : artist;
            this.artistId = artistId == null ? "" : artistId;
            this.album = album == null ? "" : album;
            this.artwork = artwork == null ? "" : artwork;
            this.durationMs = Math.max(0L, durationMs);
        }

        TrackQueue.Item toQueueItem(String signedUrl) {
            return new TrackQueue.Item(id, signedUrl, title, artist, album, artwork, durationMs);
        }

        JSONObject toConnectJson() throws JSONException {
            return new JSONObject()
                    .put("id", id)
                    .put("title", title)
                    .put("artist", artist)
                    .put("artistId", artistId)
                    .put("album", album)
                    .put("durationSeconds", durationMs / 1000.0)
                    .put("cover", artwork);
        }
    }

    interface PlayerPort {
        boolean hostVisible();
        int mediaItemCount();
        int currentIndex();
        TrackInfo currentTrack();
        TrackInfo trackAt(int index);
        boolean isPlaying();
        boolean isPlayWhenReady();
        boolean isBuffering();
        boolean isSuppressed();
        boolean isEnded();
        long positionMs();
        long durationMs();
        float volume();
        boolean isShuffle();
        boolean isRepeatOne();
        void pause();
        void resume();
        void next();
        void previous();
        void seekMs(long ms);
        void setVolume(float volume);
        void setShuffle(boolean enabled);
        void setRepeatOne(boolean enabled);
        void jumpTo(int index);
        void removeAt(int index);
        void moveItem(int fromIndex, int toIndex);
        void addAfterCurrent(TrackQueue.Item item);
        void replaceQueue(List<TrackQueue.Item> items, int startIndex, long startPositionMs, boolean play);
        void onQueueReplacedByConnect();
        void publishUiState();
    }

    interface UrlSink {
        boolean hasFreshUrl(String id, long nowMs);
        void putUrl(String id, String signedUrl);
    }

    interface WebBridge {
        void emitDeviceId(String id, boolean active);
        boolean deliverCommand(JSONObject command, String receipt);
    }

    interface HttpClient {
        record Response(int status, String body) { }
        Response postJson(String url, String bearerToken, String jsonBody, int readTimeoutMs);
        Response get(String url, String bearerToken, int readTimeoutMs);
    }

    interface Cancellable {
        void cancel();
    }

    interface Scheduler {
        void runOnMain(Runnable task);
        Cancellable postMainDelayed(Runnable task, long delayMs);
        void runPoll(Runnable task);
        void runRpc(Runnable task);
        long nowMs();
        void shutdown();
    }

    private static final class PendingWebCommand {
        final String receipt;
        final JSONObject command;
        final int gen;

        PendingWebCommand(String receipt, JSONObject command, int gen) {
            this.receipt = receipt;
            this.command = command;
            this.gen = gen;
        }
    }

    private final String origin;
    private final PlayerPort player;
    private final UrlSink urls;
    private final WebBridge web;
    private final HttpClient http;
    private final Scheduler scheduler;

    private final LinkedHashMap<String, TrackInfo> knownTracks = new LinkedHashMap<>(128, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, TrackInfo> eldest) {
            return size() > 600;
        }
    };

    private volatile boolean closed;
    private volatile boolean active;
    private volatile boolean ready;
    private volatile int generation;

    private String token = "";
    private String key = "";
    private String kind = "";
    private String name = "";
    private String quality = "high";
    private String deviceId = "";
    private long revision;
    private long lastRejoinAt = Long.MIN_VALUE / 4;

    private Cancellable pollTimer;
    private Cancellable rejoinTimer;
    private Cancellable heartbeatTimer;
    private Cancellable stateTimer;
    private Cancellable ackTimer;
    private PendingWebCommand pendingWeb;

    ConnectController(String origin, PlayerPort player, UrlSink urls, WebBridge web,
                      HttpClient http, Scheduler scheduler) {
        this.origin = origin;
        this.player = player;
        this.urls = urls;
        this.web = web;
        this.http = http;
        this.scheduler = scheduler;
        this.revision = scheduler.nowMs();
    }

    boolean isActive() { return active; }
    boolean isReady() { return ready; }
    String deviceId() { return deviceId; }

    void configure(boolean enabled, String nextToken, String nextKey, String nextKind,
                   String nextName, String nextQuality) {
        scheduler.runOnMain(() -> {
            if (closed) return;
            String cleanToken = nextToken == null ? "" : nextToken.trim();
            String cleanKind = nextKind == null ? "" : nextKind.trim();
            String cleanName = sanitizeName(nextName);
            String cleanQuality = sanitizeQuality(nextQuality);
            String cleanKey = (nextKey != null && KEY_PATTERN.matcher(nextKey).matches()) ? nextKey : "";
            boolean supportedKind = "tv".equals(cleanKind) || "car".equals(cleanKind);
            if (!enabled || cleanToken.isEmpty() || !supportedKind) {
                stopInternal(true);
                return;
            }
            if (active && cleanToken.equals(token) && cleanKind.equals(kind)) {
                name = cleanName;
                quality = cleanQuality;
                if (!deviceId.isEmpty()) web.emitDeviceId(deviceId, true);
                if (ready) publishStateAsync(generation);
                return;
            }
            if (cleanKey.isEmpty()) {
                stopInternal(true);
                return;
            }
            if (active && !token.isEmpty() && !key.isEmpty()) {
                sendLeaveBestEffort(token, key);
            }
            cancelTimers();
            pendingWeb = null;
            int gen = ++generation;
            token = cleanToken;
            key = cleanKey;
            kind = cleanKind;
            name = cleanName;
            quality = cleanQuality;
            deviceId = "";
            active = true;
            ready = false;
            lastRejoinAt = Long.MIN_VALUE / 4;
            scheduleListen(gen, 0L);
            scheduleHeartbeat(gen);
        });
    }

    void stop(boolean sendLeave) {
        scheduler.runOnMain(() -> {
            if (closed) return;
            stopInternal(sendLeave);
        });
    }

    void onPlayerStateChanged() {
        scheduler.runOnMain(() -> {
            if (closed || !active || !ready || stateTimer != null) return;
            int gen = generation;
            stateTimer = scheduler.postMainDelayed(() -> {
                stateTimer = null;
                if (!closed && active && ready && gen == generation) {
                    publishStateAsync(gen);
                }
            }, STATE_DEBOUNCE_MS);
        });
    }

    void onWebAck(String receipt, boolean accepted, JSONObject state) {
        scheduler.runOnMain(() -> {
            if (closed || !active || pendingWeb == null || receipt == null
                    || !receipt.equals(pendingWeb.receipt)) {
                return;
            }
            PendingWebCommand done = pendingWeb;
            pendingWeb = null;
            cancelAckTimer();
            if (done.gen != generation) return;
            JSONObject payloadState = state;
            if (payloadState == null) {
                try {
                    payloadState = buildState(done.command.optString("type").equals("transfer") ? 499 : 12);
                } catch (JSONException ignored) {
                    payloadState = new JSONObject();
                }
            }
            publishReceiptAndContinue(done.gen, done.receipt, accepted, payloadState);
        });
    }

    void renew(String id) {
        if (closed || !active || id == null || id.isEmpty()) return;
        scheduler.runOnMain(() -> {
            if (closed || !active || token.isEmpty() || urls.hasFreshUrl(id, scheduler.nowMs())) return;
            TrackInfo info = lookupTrack(id);
            if (info == null || info.title.isEmpty() || info.artist.isEmpty()) return;
            String curToken = token;
            String curQuality = quality;
            int gen = generation;
            scheduler.runRpc(() -> {
                if (closed || !active || gen != generation) return;
                String signed = signTrack(info, curToken, curQuality);
                if (signed != null && !closed && active && gen == generation) {
                    urls.putUrl(info.id, signed);
                }
            });
        });
    }

    void close() {
        closed = true;
        active = false;
        ready = false;
        generation++;
        token = "";
        key = "";
        deviceId = "";
        cancelTimers();
        pendingWeb = null;
        scheduler.shutdown();
    }

    private void stopInternal(boolean sendLeave) {
        String oldToken = token;
        String oldKey = key;
        boolean wasActive = active;
        generation++;
        cancelTimers();
        pendingWeb = null;
        active = false;
        ready = false;
        token = "";
        key = "";
        deviceId = "";
        web.emitDeviceId("", false);
        if (sendLeave && wasActive && !oldToken.isEmpty() && !oldKey.isEmpty()) {
            sendLeaveBestEffort(oldToken, oldKey);
        }
    }

    private void sendLeaveBestEffort(String oldToken, String oldKey) {
        try {
            String body = new JSONObject().put("action", "leave").put("key", oldKey).toString();
            scheduler.runRpc(() -> http.postJson(origin + "/api/connect", oldToken, body, RPC_TIMEOUT_MS));
        } catch (JSONException ignored) { }
    }

    private void scheduleListen(int gen, long delayMs) {
        if (closed || !active || gen != generation) return;
        if (pollTimer != null) {
            pollTimer.cancel();
            pollTimer = null;
        }
        if (delayMs <= 0L) {
            runListen(gen);
            return;
        }
        pollTimer = scheduler.postMainDelayed(() -> {
            pollTimer = null;
            runListen(gen);
        }, delayMs);
    }

    private void runListen(int gen) {
        if (closed || !active || gen != generation) return;
        JSONObject payload;
        try {
            payload = new JSONObject()
                    .put("action", "listen")
                    .put("key", key)
                    .put("kind", kind)
                    .put("state", buildState(12));
            if (!name.isEmpty()) payload.put("name", name);
        } catch (JSONException invalid) {
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        String curToken = token;
        String body = payload.toString();
        scheduler.runPoll(() -> {
            if (closed || !active || gen != generation) return;
            HttpClient.Response resp = http.postJson(origin + "/api/connect", curToken, body, POLL_TIMEOUT_MS);
            scheduler.runOnMain(() -> onListenResponse(gen, resp));
        });
    }

    private void onListenResponse(int gen, HttpClient.Response resp) {
        if (closed || !active || gen != generation) return;
        if (resp == null) {
            ready = false;
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        if (resp.status() == 401) {
            stopInternal(false);
            return;
        }
        if (resp.status() != 200 || resp.body() == null) {
            ready = false;
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        try {
            JSONObject data = new JSONObject(resp.body());
            String id = data.optString("id", "");
            if (!id.isEmpty() && !id.equals(deviceId)) {
                deviceId = id;
                web.emitDeviceId(id, true);
            }
            if (data.optBoolean("superseded")) {
                ready = false;
                scheduleListen(gen, SUPERSEDED_BACKOFF_MS);
                return;
            }
            ready = true;
            if (data.optBoolean("ready")) {
                takeCommand(gen);
            } else {
                scheduleListen(gen, 0L);
            }
        } catch (JSONException invalid) {
            ready = false;
            scheduleListen(gen, ERROR_BACKOFF_MS);
        }
    }

    private void takeCommand(int gen) {
        if (closed || !active || gen != generation) return;
        String curToken = token;
        String body;
        try {
            body = new JSONObject().put("action", "take").put("key", key).toString();
        } catch (JSONException invalid) {
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        scheduler.runRpc(() -> {
            if (closed || !active || gen != generation) return;
            HttpClient.Response resp = http.postJson(origin + "/api/connect", curToken, body, RPC_TIMEOUT_MS);
            scheduler.runOnMain(() -> onTakeResponse(gen, resp));
        });
    }

    private void onTakeResponse(int gen, HttpClient.Response resp) {
        if (closed || !active || gen != generation) return;
        if (resp == null) {
            ready = false;
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        if (resp.status() == 401) {
            stopInternal(false);
            return;
        }
        if (resp.status() == 404) {
            scheduleRejoin(gen);
            return;
        }
        if (resp.status() != 200 || resp.body() == null) {
            ready = false;
            scheduleListen(gen, ERROR_BACKOFF_MS);
            return;
        }
        try {
            JSONObject data = new JSONObject(resp.body());
            JSONObject command = data.optJSONObject("command");
            String receipt = data.optString("receipt", "");
            if (command == null || receipt.isEmpty()) {
                scheduleListen(gen, 0L);
                return;
            }
            handleCommand(gen, command, receipt);
        } catch (JSONException invalid) {
            scheduleListen(gen, 0L);
        }
    }

    private void handleCommand(int gen, JSONObject command, String receipt) {
        String type = command.optString("type", "");
        if ("play".equals(type) || "add".equals(type)) {
            if (player.hostVisible() && web.deliverCommand(command, receipt)) {
                pendingWeb = new PendingWebCommand(receipt, command, gen);
                cancelAckTimer();
                ackTimer = scheduler.postMainDelayed(() -> {
                    ackTimer = null;
                    if (pendingWeb == null || !receipt.equals(pendingWeb.receipt)) return;
                    PendingWebCommand timedOut = pendingWeb;
                    pendingWeb = null;
                    executeNativePlayOrAdd(timedOut.gen, timedOut.command, timedOut.receipt);
                }, WEB_ACK_TIMEOUT_MS);
                return;
            }
            executeNativePlayOrAdd(gen, command, receipt);
            return;
        }
        try {
            boolean wasResume = player.isPlayWhenReady() && !player.isEnded();
            boolean accepted = applyDirectCommand(command, type);
            int limit = "transfer".equals(type) ? 499 : 12;
            JSONObject state = buildState(limit);
            if ("transfer".equals(type)) state.put("resume", wasResume);
            if ("queue".equals(type) || "remove".equals(type) || "move".equals(type)) {
                state.put("timeline", buildTimeline());
            }
            player.publishUiState();
            publishReceiptAndContinue(gen, receipt, accepted, state);
        } catch (JSONException invalid) {
            scheduleListen(gen, 0L);
        }
    }

    private boolean applyDirectCommand(JSONObject cmd, String type) {
        switch (type) {
            case "volume":
                player.setVolume((float) clamp(cmd.optDouble("value", 1.0), 0.0, 1.0));
                return true;
            case "shuffle":
                player.setShuffle(cmd.optBoolean("value"));
                return true;
            case "repeat":
                player.setRepeatOne(cmd.optBoolean("value"));
                return true;
            case "queue":
                return true;
            case "jump": {
                int idx = findTrackIndex(cmd.optString("id", ""));
                if (idx < 0) return false;
                TrackInfo info = player.trackAt(idx);
                if (info != null) {
                    rememberTrack(info);
                    renew(info.id);
                }
                player.jumpTo(idx);
                return true;
            }
            case "remove": {
                String id = cmd.optString("id", "");
                TrackInfo cur = player.currentTrack();
                if (cur != null && id.equals(cur.id)) return false;
                int idx = findTrackIndex(id);
                if (idx < 0) return false;
                player.removeAt(idx);
                return true;
            }
            case "move": {
                int from = findTrackIndex(cmd.optString("id", ""));
                int to = findTrackIndex(cmd.optString("to", ""));
                if (from < 0 || to < 0) return false;
                player.moveItem(from, to);
                return true;
            }
            default:
                break;
        }
        TrackInfo cur = player.currentTrack();
        if (cur == null || cur.id.isEmpty()) return false;
        boolean playing = player.isPlayWhenReady() && !player.isEnded();
        switch (type) {
            case "transfer":
            case "pause":
                if (playing) player.pause();
                return true;
            case "resume":
                if (!playing) player.resume();
                return true;
            case "next":
                player.next();
                return true;
            case "previous":
                player.previous();
                return true;
            case "seek": {
                long duration = player.durationMs();
                long requestedMs = Math.round(Math.max(0.0, cmd.optDouble("value", 0.0)) * 1000.0);
                if (duration > 0L) requestedMs = Math.min(duration, requestedMs);
                player.seekMs(requestedMs);
                return true;
            }
            default:
                return false;
        }
    }

    private void executeNativePlayOrAdd(int gen, JSONObject command, String receipt) {
        if (closed || !active || gen != generation) return;
        String type = command.optString("type", "");
        if ("add".equals(type)) {
            TrackInfo item = parseTrack(command.optJSONObject("track"));
            if (item == null) {
                publishRejectedAndContinue(gen, receipt);
                return;
            }
            rememberTrack(item);
            String curToken = token;
            String curQuality = quality;
            scheduler.runRpc(() -> {
                if (closed || !active || gen != generation) return;
                String signed = urls.hasFreshUrl(item.id, scheduler.nowMs()) ? null : signTrack(item, curToken, curQuality);
                scheduler.runOnMain(() -> {
                    if (closed || !active || gen != generation) return;
                    if (signed != null) urls.putUrl(item.id, signed);
                    TrackQueue.Item qItem = item.toQueueItem(signed);
                    if (player.mediaItemCount() == 0) {
                        player.onQueueReplacedByConnect();
                        player.replaceQueue(Collections.singletonList(qItem), 0, 0L, true);
                    } else {
                        player.addAfterCurrent(qItem);
                    }
                    player.publishUiState();
                    try {
                        publishReceiptAndContinue(gen, receipt, true, buildState(12));
                    } catch (JSONException ignored) {
                        scheduleListen(gen, 0L);
                    }
                });
            });
            return;
        }

        JSONArray rawTracks = command.optJSONArray("tracks");
        String targetId = command.optString("id", "");
        if (rawTracks == null || rawTracks.length() == 0 || targetId.isEmpty()) {
            publishRejectedAndContinue(gen, receipt);
            return;
        }
        List<TrackInfo> parsed = new ArrayList<>(Math.min(rawTracks.length(), MAX_ITEMS));
        int targetIndex = -1;
        for (int i = 0; i < rawTracks.length() && parsed.size() < MAX_ITEMS; i++) {
            TrackInfo info = parseTrack(rawTracks.optJSONObject(i));
            if (info == null) continue;
            rememberTrack(info);
            if (targetIndex < 0 && targetId.equals(info.id)) targetIndex = parsed.size();
            parsed.add(info);
        }
        if (parsed.isEmpty() || targetIndex < 0) {
            publishRejectedAndContinue(gen, receipt);
            return;
        }
        final int startIndex = targetIndex;
        final long startPosMs = Math.round(Math.max(0.0, command.optDouble("position", 0.0)) * 1000.0);
        final boolean startPlaying = !command.optBoolean("paused", false);
        final TrackInfo target = parsed.get(startIndex);
        final String curToken = token;
        final String curQuality = quality;
        final List<TrackInfo> windowAfter = new ArrayList<>(SIGN_WINDOW - 1);
        for (int offset = 1; offset < SIGN_WINDOW && startIndex + offset < parsed.size(); offset++) {
            windowAfter.add(parsed.get(startIndex + offset));
        }

        scheduler.runRpc(() -> {
            if (closed || !active || gen != generation) return;
            String signedTarget = urls.hasFreshUrl(target.id, scheduler.nowMs())
                    ? null : signTrack(target, curToken, curQuality);
            boolean canPlay = signedTarget != null || urls.hasFreshUrl(target.id, scheduler.nowMs());
            scheduler.runOnMain(() -> {
                if (closed || !active || gen != generation) return;
                if (signedTarget != null) urls.putUrl(target.id, signedTarget);
                if (!canPlay) {
                    publishRejectedAndContinue(gen, receipt);
                    return;
                }
                List<TrackQueue.Item> queueItems = new ArrayList<>(parsed.size());
                for (int i = 0; i < parsed.size(); i++) {
                    TrackInfo info = parsed.get(i);
                    queueItems.add(info.toQueueItem(i == startIndex ? signedTarget : null));
                }
                player.onQueueReplacedByConnect();
                player.replaceQueue(queueItems, startIndex, startPosMs, startPlaying);
                player.publishUiState();
                try {
                    publishReceiptAndContinue(gen, receipt, true, buildState(12));
                } catch (JSONException ignored) {
                    scheduleListen(gen, 0L);
                }
                if (!windowAfter.isEmpty()) {
                    scheduler.runRpc(() -> {
                        for (TrackInfo upcoming : windowAfter) {
                            if (closed || !active || gen != generation) return;
                            if (urls.hasFreshUrl(upcoming.id, scheduler.nowMs())) continue;
                            String signed = signTrack(upcoming, curToken, curQuality);
                            if (signed != null && !closed && active && gen == generation) {
                                urls.putUrl(upcoming.id, signed);
                            }
                        }
                    });
                }
            });
        });
    }

    private void publishRejectedAndContinue(int gen, String receipt) {
        try {
            publishReceiptAndContinue(gen, receipt, false, buildState(12));
        } catch (JSONException ignored) {
            scheduleListen(gen, 0L);
        }
    }

    private void publishReceiptAndContinue(int gen, String receipt, boolean accepted, JSONObject state) {
        if (closed || !active || gen != generation) return;
        JSONObject payload;
        try {
            payload = new JSONObject()
                    .put("action", "publish")
                    .put("key", key)
                    .put("revision", nextRevision())
                    .put("receipt", receipt)
                    .put("accepted", accepted)
                    .put("state", state);
        } catch (JSONException invalid) {
            scheduleListen(gen, 0L);
            return;
        }
        String curToken = token;
        String body = payload.toString();
        scheduler.runRpc(() -> {
            if (closed || !active || gen != generation) return;
            HttpClient.Response resp = http.postJson(origin + "/api/connect", curToken, body, RPC_TIMEOUT_MS);
            scheduler.runOnMain(() -> {
                if (closed || !active || gen != generation) return;
                if (resp != null && resp.status() == 401) {
                    stopInternal(false);
                    return;
                }
                if (resp != null && resp.status() == 404) {
                    scheduleRejoin(gen);
                    return;
                }
                scheduleListen(gen, 0L);
            });
        });
    }

    private void publishStateAsync(int gen) {
        if (closed || !active || !ready || gen != generation) return;
        JSONObject payload;
        try {
            payload = new JSONObject()
                    .put("action", "publish")
                    .put("key", key)
                    .put("revision", nextRevision())
                    .put("state", buildState(12));
        } catch (JSONException invalid) {
            return;
        }
        String curToken = token;
        String body = payload.toString();
        scheduler.runRpc(() -> {
            if (closed || !active || gen != generation) return;
            HttpClient.Response resp = http.postJson(origin + "/api/connect", curToken, body, RPC_TIMEOUT_MS);
            scheduler.runOnMain(() -> {
                if (closed || !active || gen != generation) return;
                if (resp != null && resp.status() == 401) {
                    stopInternal(false);
                } else if (resp != null && resp.status() == 404) {
                    scheduleRejoin(gen);
                }
            });
        });
    }

    private void scheduleRejoin(int gen) {
        ready = false;
        if (closed || !active || gen != generation) return;
        long now = scheduler.nowMs();
        long elapsed = now - lastRejoinAt;
        if (elapsed >= REJOIN_COOLDOWN_MS) {
            lastRejoinAt = now;
            if (rejoinTimer != null) {
                rejoinTimer.cancel();
                rejoinTimer = null;
            }
            scheduleListen(gen, 0L);
        } else if (rejoinTimer == null) {
            if (pollTimer != null) {
                pollTimer.cancel();
                pollTimer = null;
            }
            long wait = REJOIN_COOLDOWN_MS - elapsed;
            rejoinTimer = scheduler.postMainDelayed(() -> {
                rejoinTimer = null;
                if (closed || !active || gen != generation) return;
                lastRejoinAt = scheduler.nowMs();
                scheduleListen(gen, 0L);
            }, wait);
        }
    }

    private void scheduleHeartbeat(int gen) {
        if (closed || !active || gen != generation) return;
        long delay = (player.isPlayWhenReady() && !player.isEnded())
                ? HEARTBEAT_PLAYING_MS : HEARTBEAT_IDLE_MS;
        heartbeatTimer = scheduler.postMainDelayed(() -> {
            heartbeatTimer = null;
            if (closed || !active || gen != generation) return;
            if (ready) publishStateAsync(gen);
            scheduleHeartbeat(gen);
        }, delay);
    }

    private String signTrack(TrackInfo item, String curToken, String curQuality) {
        if (item == null || item.id.isEmpty() || item.title.isEmpty() || item.artist.isEmpty()) return null;
        try {
            StringBuilder q = new StringBuilder();
            appendQuery(q, "artist", item.artist);
            appendQuery(q, "title", item.title);
            appendQuery(q, "id", item.id);
            appendQuery(q, "quality", curQuality);
            String durStr = formatDurationSeconds(item.durationMs);
            if (durStr != null) appendQuery(q, "durationSeconds", durStr);
            HttpClient.Response resp = http.get(origin + "/api/stream-sign?" + q, curToken, RPC_TIMEOUT_MS);
            if (resp == null || resp.status() != 200 || resp.body() == null) return null;
            JSONObject data = new JSONObject(resp.body());
            long exp = data.optLong("exp", 0L);
            String sig = data.optString("sig", "");
            if (exp <= 0L || sig.isEmpty()) return null;
            StringBuilder streamQ = new StringBuilder();
            appendQuery(streamQ, "transport", "2");
            appendQuery(streamQ, "artist", item.artist);
            appendQuery(streamQ, "title", item.title);
            appendQuery(streamQ, "id", item.id);
            appendQuery(streamQ, "quality", curQuality);
            if (durStr != null) appendQuery(streamQ, "durationSeconds", durStr);
            appendQuery(streamQ, "exp", Long.toString(exp));
            appendQuery(streamQ, "sig", sig);
            String signedUrl = origin + "/api/stream-proxy?" + streamQ;
            return (StreamUrl.sameOrigin(signedUrl, origin) && StreamUrl.signed(signedUrl)) ? signedUrl : null;
        } catch (Exception invalid) {
            return null;
        }
    }

    private JSONObject buildState(int queueLimit) throws JSONException {
        TrackInfo current = player.currentTrack();
        int idx = player.currentIndex();
        int count = player.mediaItemCount();
        JSONArray queue = new JSONArray();
        if (idx >= 0 && count > idx + 1) {
            for (int i = idx + 1; i < count && queue.length() < queueLimit; i++) {
                TrackInfo item = player.trackAt(i);
                if (item != null && !item.id.isEmpty() && !item.title.isEmpty() && !item.artist.isEmpty()) {
                    queue.put(item.toConnectJson());
                }
            }
        }
        boolean ended = player.isEnded();
        boolean playWhenReady = player.isPlayWhenReady();
        boolean playing = playWhenReady && !ended && !player.isSuppressed();
        boolean loading = playWhenReady && player.isBuffering() && !ended;
        long durationMs = player.durationMs();
        if (durationMs <= 0L && current != null) durationMs = current.durationMs;
        JSONObject state = new JSONObject()
                .put("track", (current != null && !current.id.isEmpty() && !current.title.isEmpty()
                        && !current.artist.isEmpty()) ? current.toConnectJson() : JSONObject.NULL)
                .put("playing", playing)
                .put("loading", loading)
                .put("shuffle", player.isShuffle())
                .put("repeat", player.isRepeatOne())
                .put("seed", JSONObject.NULL)
                .put("mode", "all")
                .put("collection", false)
                .put("needsGesture", false)
                .put("time", Math.max(0L, player.positionMs()) / 1000.0)
                .put("duration", Math.max(0L, durationMs) / 1000.0)
                .put("volume", clamp(player.volume(), 0.0, 1.0))
                .put("queue", queue);
        return state;
    }

    private JSONArray buildTimeline() throws JSONException {
        int count = player.mediaItemCount();
        int idx = player.currentIndex();
        int start = Math.max(0, Math.min(Math.max(0, idx), count - MAX_ITEMS));
        JSONArray timeline = new JSONArray();
        for (int i = start; i < count && timeline.length() < MAX_ITEMS; i++) {
            TrackInfo item = player.trackAt(i);
            if (item != null && !item.id.isEmpty() && !item.title.isEmpty() && !item.artist.isEmpty()) {
                timeline.put(item.toConnectJson());
            }
        }
        return timeline;
    }

    private int findTrackIndex(String id) {
        if (id == null || id.isEmpty()) return -1;
        int count = player.mediaItemCount();
        for (int i = 0; i < count; i++) {
            TrackInfo item = player.trackAt(i);
            if (item != null && id.equals(item.id)) return i;
        }
        return -1;
    }

    private TrackInfo parseTrack(JSONObject raw) {
        if (raw == null) return null;
        String id = raw.optString("id", "").trim();
        String title = sanitizeText(raw.optString("title", ""), 220);
        String artist = sanitizeText(raw.optString("artist", ""), 220);
        if (!TRACK_ID_PATTERN.matcher(id).matches() || title.isEmpty() || artist.isEmpty()) return null;
        String artistId = sanitizeText(raw.optString("artistId", ""), 140);
        String album = sanitizeText(raw.optString("album", ""), 220);
        String rawCover = raw.optString("cover", raw.optString("artworkUrl", ""));
        String artwork = StreamUrl.normalizeArtwork(rawCover, id, origin);
        double durationSec = raw.optDouble("durationSeconds", 0.0);
        long durationMs = Double.isFinite(durationSec) && durationSec > 0.0
                ? Math.round(Math.min(86400.0, durationSec) * 1000.0) : 0L;
        return new TrackInfo(id, title, artist, artistId, album, artwork, durationMs);
    }

    private void rememberTrack(TrackInfo info) {
        if (info == null || info.id.isEmpty()) return;
        synchronized (knownTracks) {
            knownTracks.put(info.id, info);
        }
    }

    private TrackInfo lookupTrack(String id) {
        synchronized (knownTracks) {
            TrackInfo cached = knownTracks.get(id);
            if (cached != null) return cached;
        }
        int idx = findTrackIndex(id);
        return idx >= 0 ? player.trackAt(idx) : null;
    }

    private long nextRevision() {
        revision = Math.max(scheduler.nowMs(), revision + 1L);
        return revision;
    }

    private void cancelTimers() {
        if (pollTimer != null) { pollTimer.cancel(); pollTimer = null; }
        if (rejoinTimer != null) { rejoinTimer.cancel(); rejoinTimer = null; }
        if (heartbeatTimer != null) { heartbeatTimer.cancel(); heartbeatTimer = null; }
        if (stateTimer != null) { stateTimer.cancel(); stateTimer = null; }
        cancelAckTimer();
    }

    private void cancelAckTimer() {
        if (ackTimer != null) { ackTimer.cancel(); ackTimer = null; }
    }

    static String formatDurationSeconds(long durationMs) {
        if (durationMs <= 0L) return null;
        if (durationMs % 1000L == 0L) return Long.toString(durationMs / 1000L);
        return Double.toString(durationMs / 1000.0);
    }

    private static void appendQuery(StringBuilder sb, String k, String v) {
        if (sb.length() > 0) sb.append('&');
        sb.append(URLEncoder.encode(k, StandardCharsets.UTF_8))
                .append('=')
                .append(URLEncoder.encode(v, StandardCharsets.UTF_8));
    }

    private static double clamp(double value, double min, double max) {
        if (!Double.isFinite(value)) return min;
        return Math.max(min, Math.min(max, value));
    }

    private static String sanitizeName(String value) {
        return sanitizeText(value, 48);
    }

    private static String sanitizeQuality(String value) {
        if ("high".equals(value) || "medium".equals(value) || "low".equals(value)
                || "high-aac".equals(value) || "medium-aac".equals(value) || "low-aac".equals(value)) {
            return value;
        }
        return "medium";
    }

    private static String sanitizeText(String value, int max) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder(Math.min(value.length(), max));
        for (int i = 0; i < value.length() && out.length() < max; i++) {
            char c = value.charAt(i);
            out.append(c < 0x20 || c == 0x7f ? ' ' : c);
        }
        return out.toString().trim();
    }

    static final class UrlConnectionHttpClient implements HttpClient {
        @Override public Response postJson(String url, String bearerToken, String jsonBody, int readTimeoutMs) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
                conn.setDoOutput(true);
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = conn.getOutputStream()) { out.write(bytes); }
                int code = conn.getResponseCode();
                return new Response(code, code == 200 ? readBody(conn.getInputStream()) : null);
            } catch (Exception unavailable) {
                return null;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        @Override public Response get(String url, String bearerToken, int readTimeoutMs) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken);
                int code = conn.getResponseCode();
                return new Response(code, code == 200 ? readBody(conn.getInputStream()) : null);
            } catch (Exception unavailable) {
                return null;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }

        private static String readBody(InputStream stream) throws Exception {
            if (stream == null) return null;
            try (BufferedReader in = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                StringBuilder text = new StringBuilder();
                char[] buf = new char[4096];
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (text.length() + n > MAX_RESPONSE_BYTES) return null;
                    text.append(buf, 0, n);
                }
                return text.toString();
            }
        }
    }

    static final class AndroidScheduler implements Scheduler {
        private final android.os.Handler main;
        private final ExecutorService pollExec = Executors.newSingleThreadExecutor();
        private final ExecutorService rpcExec = Executors.newFixedThreadPool(2);

        AndroidScheduler(android.os.Handler main) {
            this.main = main;
        }

        @Override public void runOnMain(Runnable task) {
            main.post(task);
        }

        @Override public Cancellable postMainDelayed(Runnable task, long delayMs) {
            main.postDelayed(task, delayMs);
            return () -> main.removeCallbacks(task);
        }

        @Override public void runPoll(Runnable task) {
            pollExec.execute(task);
        }

        @Override public void runRpc(Runnable task) {
            rpcExec.execute(task);
        }

        @Override public long nowMs() {
            return System.currentTimeMillis();
        }

        @Override public void shutdown() {
            pollExec.shutdownNow();
            rpcExec.shutdownNow();
        }
    }
}
