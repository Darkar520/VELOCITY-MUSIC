package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Queue;

import static org.junit.Assert.*;

public class ConnectControllerTest {
    private static final String ORIGIN = "https://velocitymusic.uk";
    private static final String KEY = "a".repeat(32);

    private static final class ScheduledTask implements ConnectController.Cancellable {
        final long atMs;
        final long seq;
        final Runnable task;
        boolean cancelled;

        ScheduledTask(long atMs, long seq, Runnable task) {
            this.atMs = atMs;
            this.seq = seq;
            this.task = task;
        }

        @Override public void cancel() { cancelled = true; }
    }

    private static final class FakeScheduler implements ConnectController.Scheduler {
        long now;
        long seq;
        final Queue<Runnable> mainQueue = new ArrayDeque<>();
        final Queue<Runnable> pollQueue = new ArrayDeque<>();
        final Queue<Runnable> rpcQueue = new ArrayDeque<>();
        final PriorityQueue<ScheduledTask> delayed = new PriorityQueue<>(
                Comparator.comparingLong((ScheduledTask t) -> t.atMs).thenComparingLong(t -> t.seq));
        boolean shutDown;

        @Override public void runOnMain(Runnable task) { mainQueue.add(task); }

        @Override public ConnectController.Cancellable postMainDelayed(Runnable task, long delayMs) {
            ScheduledTask entry = new ScheduledTask(now + Math.max(0L, delayMs), ++seq, task);
            delayed.add(entry);
            return entry;
        }

        @Override public void runPoll(Runnable task) { pollQueue.add(task); }
        @Override public void runRpc(Runnable task) { rpcQueue.add(task); }
        @Override public long nowMs() { return now; }
        @Override public void shutdown() { shutDown = true; }

        void drainImmediate() {
            int guard = 0;
            while (!mainQueue.isEmpty() || !rpcQueue.isEmpty()) {
                if (++guard > 200) fail("Unbounded task loop");
                while (!mainQueue.isEmpty()) mainQueue.remove().run();
                if (!rpcQueue.isEmpty()) rpcQueue.remove().run();
            }
        }

        void runNextPoll() {
            if (!pollQueue.isEmpty()) pollQueue.remove().run();
            drainImmediate();
        }

        void advance(long deltaMs) {
            long target = now + deltaMs;
            int guard = 0;
            while (true) {
                if (++guard > 200) fail("Unbounded timer loop");
                drainImmediate();
                ScheduledTask next = delayed.peek();
                while (next != null && next.cancelled) {
                    delayed.remove();
                    next = delayed.peek();
                }
                if (next == null || next.atMs > target) break;
                delayed.remove();
                now = next.atMs;
                next.task.run();
            }
            now = target;
            drainImmediate();
        }
    }

    private static final class FakePlayer implements ConnectController.PlayerPort {
        final List<ConnectController.TrackInfo> items = new ArrayList<>();
        boolean visible;
        int index = -1;
        boolean playing;
        boolean playWhenReady;
        boolean buffering;
        boolean suppressed;
        boolean ended;
        long positionMs;
        long durationMs = 180_000L;
        float volume = 1f;
        boolean shuffle;
        boolean repeatOne;
        int queueReplacedCalls;
        int uiPublishCalls;

        void seedTwoTracks() {
            items.clear();
            items.add(new ConnectController.TrackInfo("t1", "Song One", "Artist A", "ar1", "Album 1",
                    "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", 180_000L));
            items.add(new ConnectController.TrackInfo("t2", "Song Two", "Artist B", "ar2", "Album 2",
                    "https://i.ytimg.com/vi/lmnopqrstuv/hqdefault.jpg", 200_000L));
            index = 0;
            playWhenReady = true;
            playing = true;
            positionMs = 12_000L;
            durationMs = 180_000L;
        }

        @Override public boolean hostVisible() { return visible; }
        @Override public int mediaItemCount() { return items.size(); }
        @Override public int currentIndex() { return items.isEmpty() ? -1 : index; }
        @Override public ConnectController.TrackInfo currentTrack() {
            return index >= 0 && index < items.size() ? items.get(index) : null;
        }
        @Override public ConnectController.TrackInfo trackAt(int i) {
            return i >= 0 && i < items.size() ? items.get(i) : null;
        }
        @Override public boolean isPlaying() { return playing; }
        @Override public boolean isPlayWhenReady() { return playWhenReady; }
        @Override public boolean isBuffering() { return buffering; }
        @Override public boolean isSuppressed() { return suppressed; }
        @Override public boolean isEnded() { return ended; }
        @Override public long positionMs() { return positionMs; }
        @Override public long durationMs() { return durationMs; }
        @Override public float volume() { return volume; }
        @Override public boolean isShuffle() { return shuffle; }
        @Override public boolean isRepeatOne() { return repeatOne; }
        @Override public void pause() { playWhenReady = false; playing = false; }
        @Override public void resume() { playWhenReady = true; playing = true; ended = false; }
        @Override public void next() {
            if (index + 1 < items.size()) { index++; positionMs = 0L; durationMs = items.get(index).durationMs; }
        }
        @Override public void previous() {
            if (positionMs > 3000L) positionMs = 0L;
            else if (index > 0) { index--; positionMs = 0L; durationMs = items.get(index).durationMs; }
        }
        @Override public void seekMs(long ms) { positionMs = ms; }
        @Override public void setVolume(float v) { volume = v; }
        @Override public void setShuffle(boolean enabled) { shuffle = enabled; }
        @Override public void setRepeatOne(boolean enabled) { repeatOne = enabled; }
        @Override public void jumpTo(int idx) {
            if (idx >= 0 && idx < items.size()) { index = idx; positionMs = 0L; playWhenReady = true; playing = true; }
        }
        @Override public void removeAt(int idx) {
            if (idx >= 0 && idx < items.size()) {
                items.remove(idx);
                if (index >= idx && index > 0) index--;
            }
        }
        @Override public void moveItem(int from, int to) {
            ConnectController.TrackInfo moved = items.remove(from);
            items.add(to, moved);
            if (index == from) index = to;
        }
        @Override public void addAfterCurrent(TrackQueue.Item item) {
            int at = Math.min(items.size(), Math.max(0, index + 1));
            items.add(at, new ConnectController.TrackInfo(item.id, item.title, item.artist, "", item.album, item.artwork, item.durationMs));
        }
        @Override public void replaceQueue(List<TrackQueue.Item> next, int startIndex, long startPosMs, boolean play) {
            items.clear();
            for (TrackQueue.Item i : next) {
                items.add(new ConnectController.TrackInfo(i.id, i.title, i.artist, "", i.album, i.artwork, i.durationMs));
            }
            index = startIndex;
            positionMs = startPosMs;
            durationMs = items.get(startIndex).durationMs;
            playWhenReady = play;
            playing = play;
            ended = false;
        }
        @Override public void onQueueReplacedByConnect() { queueReplacedCalls++; }
        @Override public void publishUiState() { uiPublishCalls++; }
    }

    private static final class FakeUrls implements ConnectController.UrlSink {
        final Map<String, String> signed = new HashMap<>();
        @Override public boolean hasFreshUrl(String id, long nowMs) {
            String url = signed.get(id);
            return url != null && !StreamUrl.expired(url, nowMs);
        }
        @Override public void putUrl(String id, String signedUrl) { signed.put(id, signedUrl); }
    }

    private static final class FakeWeb implements ConnectController.WebBridge {
        String lastId;
        boolean lastActive;
        int deliveredCommands;
        boolean acceptDelivery = true;

        @Override public void emitDeviceId(String id, boolean active) {
            lastId = id;
            lastActive = active;
        }
        @Override public boolean deliverCommand(JSONObject command, String receipt) {
            deliveredCommands++;
            return acceptDelivery;
        }
    }

    private static final class RecordedRequest {
        final String method;
        final String url;
        final String token;
        final JSONObject body;
        final int readTimeoutMs;

        RecordedRequest(String method, String url, String token, JSONObject body, int readTimeoutMs) {
            this.method = method;
            this.url = url;
            this.token = token;
            this.body = body;
            this.readTimeoutMs = readTimeoutMs;
        }
    }

    private static final class FakeHttp implements ConnectController.HttpClient {
        final List<RecordedRequest> requests = new ArrayList<>();
        final Queue<Response> listenQueue = new ArrayDeque<>();
        final Queue<Response> takeQueue = new ArrayDeque<>();
        final Queue<Response> publishQueue = new ArrayDeque<>();
        final List<String> signUrls = new ArrayList<>();
        int signStatus = 200;

        @Override public Response postJson(String url, String bearerToken, String jsonBody, int readTimeoutMs) {
            JSONObject body;
            try { body = new JSONObject(jsonBody); } catch (Exception e) { throw new RuntimeException(e); }
            requests.add(new RecordedRequest("POST", url, bearerToken, body, readTimeoutMs));
            String action = body.optString("action");
            if ("listen".equals(action)) {
                return listenQueue.isEmpty() ? new Response(200, "{\"id\":\"abcd1234\",\"ready\":false}") : listenQueue.remove();
            }
            if ("take".equals(action)) {
                return takeQueue.isEmpty() ? new Response(200, "{}") : takeQueue.remove();
            }
            if ("publish".equals(action)) {
                return publishQueue.isEmpty() ? new Response(200, "{\"ok\":true}") : publishQueue.remove();
            }
            return new Response(200, "{\"ok\":true}");
        }

        @Override public Response get(String url, String bearerToken, int readTimeoutMs) {
            requests.add(new RecordedRequest("GET", url, bearerToken, null, readTimeoutMs));
            signUrls.add(url);
            if (signStatus != 200) return new Response(signStatus, null);
            return new Response(200, "{\"exp\":9999999999,\"sig\":\"mock-sig\"}");
        }

        List<JSONObject> publishes() {
            List<JSONObject> out = new ArrayList<>();
            for (RecordedRequest r : requests) {
                if (r.body != null && "publish".equals(r.body.optString("action"))) out.add(r.body);
            }
            return out;
        }

        List<JSONObject> leaves() {
            List<JSONObject> out = new ArrayList<>();
            for (RecordedRequest r : requests) {
                if (r.body != null && "leave".equals(r.body.optString("action"))) out.add(r.body);
            }
            return out;
        }
    }

    private record Harness(ConnectController controller, FakePlayer player, FakeUrls urls,
                           FakeWeb web, FakeHttp http, FakeScheduler scheduler) { }

    private Harness create() {
        FakePlayer player = new FakePlayer();
        player.seedTwoTracks();
        FakeUrls urls = new FakeUrls();
        FakeWeb web = new FakeWeb();
        FakeHttp http = new FakeHttp();
        FakeScheduler scheduler = new FakeScheduler();
        ConnectController controller = new ConnectController(ORIGIN, player, urls, web, http, scheduler);
        return new Harness(controller, player, urls, web, http, scheduler);
    }

    private void enqueueCommand(FakeHttp http, JSONObject cmd, String receipt) {
        http.listenQueue.add(new ConnectController.HttpClient.Response(200, "{\"id\":\"abcd1234\",\"ready\":true}"));
        try {
            JSONObject take = new JSONObject().put("command", cmd).put("receipt", receipt);
            http.takeQueue.add(new ConnectController.HttpClient.Response(200, take.toString()));
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    @Test public void executesDirectTransportCommandsWithHostHiddenAndPublishesReceipts() throws Exception {
        Harness h = create();
        h.player.visible = false;

        enqueueCommand(h.http, new JSONObject().put("type", "pause"), "r-pause");
        enqueueCommand(h.http, new JSONObject().put("type", "resume"), "r-resume");
        enqueueCommand(h.http, new JSONObject().put("type", "seek").put("value", 45.5), "r-seek");
        enqueueCommand(h.http, new JSONObject().put("type", "volume").put("value", 0.35), "r-vol");
        enqueueCommand(h.http, new JSONObject().put("type", "next"), "r-next");
        enqueueCommand(h.http, new JSONObject().put("type", "previous"), "r-prev");
        enqueueCommand(h.http, new JSONObject().put("type", "transfer"), "r-transfer");

        h.controller.configure(true, "jwt-secret", KEY, "tv", "TV Android", "high");
        h.scheduler.drainImmediate();
        assertNull(h.web.lastId);
        assertEquals(0, h.web.deliveredCommands);

        // pause (first poll also identifies device id)
        h.scheduler.runNextPoll();
        assertEquals("abcd1234", h.web.lastId);
        assertTrue(h.web.lastActive);
        assertFalse(h.player.playWhenReady);
        assertEquals("r-pause", h.http.publishes().get(0).getString("receipt"));
        assertTrue(h.http.publishes().get(0).getBoolean("accepted"));

        // resume
        h.scheduler.runNextPoll();
        assertTrue(h.player.playWhenReady);
        assertEquals("r-resume", h.http.publishes().get(1).getString("receipt"));

        // seek
        h.scheduler.runNextPoll();
        assertEquals(45_500L, h.player.positionMs);
        assertEquals("r-seek", h.http.publishes().get(2).getString("receipt"));

        // volume
        h.scheduler.runNextPoll();
        assertEquals(0.35f, h.player.volume, 0.001f);
        assertEquals("r-vol", h.http.publishes().get(3).getString("receipt"));

        // next
        h.scheduler.runNextPoll();
        assertEquals("t2", h.player.currentTrack().id);
        assertEquals("r-next", h.http.publishes().get(4).getString("receipt"));

        // previous (from pos 0 goes back to t1)
        h.scheduler.runNextPoll();
        assertEquals("t1", h.player.currentTrack().id);
        assertEquals("r-prev", h.http.publishes().get(5).getString("receipt"));

        // transfer pauses player and preserves resume=true with upcoming queue
        h.scheduler.runNextPoll();
        assertFalse(h.player.playWhenReady);
        JSONObject transferPub = h.http.publishes().get(6);
        assertEquals("r-transfer", transferPub.getString("receipt"));
        assertTrue(transferPub.getJSONObject("state").getBoolean("resume"));
        assertEquals(1, transferPub.getJSONObject("state").getJSONArray("queue").length());
        assertEquals(0, h.web.deliveredCommands);
    }

    @Test public void executesPlayNativelyWithMockStreamSignWhileHostIsHidden() throws Exception {
        Harness h = create();
        h.player.visible = false;

        JSONArray tracks = new JSONArray()
                .put(new JSONObject().put("id", "new1").put("title", "Track One").put("artist", "Band X")
                        .put("album", "LP").put("durationSeconds", 180).put("cover", "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"))
                .put(new JSONObject().put("id", "new2").put("title", "Track Two").put("artist", "Band Y")
                        .put("durationSeconds", 210));
        JSONObject playCmd = new JSONObject()
                .put("type", "play")
                .put("tracks", tracks)
                .put("id", "new1")
                .put("position", 10);
        enqueueCommand(h.http, playCmd, "r-play");

        h.controller.configure(true, "jwt-token", KEY, "tv", "TV Android", "high");
        h.scheduler.drainImmediate();
        h.scheduler.runNextPoll();

        assertEquals(0, h.web.deliveredCommands);
        assertEquals(1, h.player.queueReplacedCalls);
        assertEquals("new1", h.player.currentTrack().id);
        assertEquals(10_000L, h.player.positionMs);
        assertTrue(h.player.playWhenReady);
        assertTrue(h.urls.signed.containsKey("new1"));
        assertTrue(h.urls.signed.containsKey("new2"));
        assertTrue(StreamUrl.sameOrigin(h.urls.signed.get("new1"), ORIGIN));
        assertTrue(StreamUrl.signed(h.urls.signed.get("new1")));
        assertEquals(2, h.http.signUrls.size());
        assertTrue(h.http.signUrls.get(0).contains("/api/stream-sign?"));
        assertEquals("r-play", h.http.publishes().get(0).getString("receipt"));
        assertTrue(h.http.publishes().get(0).getBoolean("accepted"));
    }

    @Test public void fallsBackToNativePlayWhenVisibleHostDoesNotAckWithin800ms() throws Exception {
        Harness h = create();
        h.player.visible = true;
        h.web.acceptDelivery = true;

        JSONArray tracks = new JSONArray()
                .put(new JSONObject().put("id", "fb1").put("title", "Fallback").put("artist", "Artist")
                        .put("durationSeconds", 120));
        enqueueCommand(h.http, new JSONObject().put("type", "play").put("tracks", tracks).put("id", "fb1"), "r-fb");

        h.controller.configure(true, "jwt-token", KEY, "tv", "TV Android", "medium");
        h.scheduler.drainImmediate();
        h.scheduler.runNextPoll();

        assertEquals(1, h.web.deliveredCommands);
        assertEquals(0, h.player.queueReplacedCalls);
        h.scheduler.advance(799L);
        assertEquals(0, h.player.queueReplacedCalls);
        h.scheduler.advance(1L);
        assertEquals(1, h.player.queueReplacedCalls);
        assertEquals("fb1", h.player.currentTrack().id);
        assertEquals("r-fb", h.http.publishes().get(0).getString("receipt"));
    }

    @Test public void backsOff5000msOnSupersededAndStopsCleanlyOn401WithoutLeave() {
        Harness h = create();
        h.http.listenQueue.add(new ConnectController.HttpClient.Response(200,
                "{\"id\":\"abcd1234\",\"ready\":false,\"superseded\":true}"));
        h.http.listenQueue.add(new ConnectController.HttpClient.Response(401, null));

        h.controller.configure(true, "jwt-token", KEY, "tv", "TV Android", "medium");
        h.scheduler.drainImmediate();
        h.scheduler.runNextPoll();
        assertFalse(h.controller.isReady());
        assertTrue(h.scheduler.pollQueue.isEmpty());

        h.scheduler.advance(4999L);
        assertTrue(h.scheduler.pollQueue.isEmpty());
        h.scheduler.advance(1L);
        assertEquals(1, h.scheduler.pollQueue.size());

        h.scheduler.runNextPoll();
        assertFalse(h.controller.isActive());
        assertFalse(h.web.lastActive);
        assertTrue(h.http.leaves().isEmpty());
    }

    @Test public void stopSendsLeaveAndClearsState() {
        Harness h = create();
        h.controller.configure(true, "jwt-token", KEY, "car", "Auto", "medium");
        h.scheduler.drainImmediate();
        h.scheduler.runNextPoll();
        assertTrue(h.controller.isActive());
        assertTrue(h.controller.isReady());

        h.controller.stop(true);
        h.scheduler.drainImmediate();
        assertFalse(h.controller.isActive());
        assertFalse(h.web.lastActive);
        assertEquals(1, h.http.leaves().size());
        assertEquals("leave", h.http.leaves().get(0).optString("action"));
        assertEquals(KEY, h.http.leaves().get(0).optString("key"));
    }

    @Test public void ignoresNonTvNonCarKindsAndRecoversFromPublish404WithCooldown() {
        Harness h = create();
        h.controller.configure(true, "jwt-token", KEY, "desktop", "PC", "medium");
        h.scheduler.drainImmediate();
        assertFalse(h.controller.isActive());
        assertTrue(h.scheduler.pollQueue.isEmpty());

        h.http.listenQueue.add(new ConnectController.HttpClient.Response(200, "{\"id\":\"tv11\",\"ready\":false}"));
        h.http.publishQueue.add(new ConnectController.HttpClient.Response(404, null));
        h.controller.configure(true, "jwt-token", KEY, "tv", "TV Android", "medium");
        h.scheduler.drainImmediate();
        h.scheduler.runNextPoll();
        assertTrue(h.controller.isReady());

        // Advance to playing heartbeat (15s) -> publish returns 404 -> triggers immediate rejoin
        h.scheduler.pollQueue.clear();
        h.scheduler.advance(15_000L);
        assertFalse(h.controller.isReady());
        assertEquals(1, h.scheduler.pollQueue.size());
    }

    @Test public void executesQueueEditingModesAddAndHonorsEarlyWebAck() throws Exception {
        Harness h = create();
        h.player.visible = false;

        enqueueCommand(h.http, new JSONObject().put("type", "shuffle").put("value", true), "r-shuf");
        enqueueCommand(h.http, new JSONObject().put("type", "repeat").put("value", true), "r-rep");
        enqueueCommand(h.http, new JSONObject().put("type", "add").put("track",
                new JSONObject().put("id", "t3").put("title", "Song Three").put("artist", "Artist C")
                        .put("durationSeconds", 150)), "r-add");
        enqueueCommand(h.http, new JSONObject().put("type", "move").put("id", "t3").put("to", "t2"), "r-move");
        enqueueCommand(h.http, new JSONObject().put("type", "jump").put("id", "t3"), "r-jump");
        enqueueCommand(h.http, new JSONObject().put("type", "queue"), "r-queue");
        enqueueCommand(h.http, new JSONObject().put("type", "remove").put("id", "t1"), "r-rm");

        h.controller.configure(true, "jwt-token", KEY, "tv", "TV Android", "high");
        h.scheduler.drainImmediate();

        h.scheduler.runNextPoll();
        assertTrue(h.player.shuffle);
        h.scheduler.runNextPoll();
        assertTrue(h.player.repeatOne);
        h.scheduler.runNextPoll();
        assertEquals(3, h.player.mediaItemCount());
        assertEquals("t3", h.player.trackAt(1).id);
        assertTrue(h.urls.signed.containsKey("t3"));
        h.scheduler.runNextPoll();
        assertEquals("t3", h.player.trackAt(2).id);
        h.scheduler.runNextPoll();
        assertEquals("t3", h.player.currentTrack().id);
        h.scheduler.runNextPoll();
        JSONObject qPub = h.http.publishes().get(5);
        assertEquals("r-queue", qPub.getString("receipt"));
        assertTrue(qPub.getJSONObject("state").getJSONArray("timeline").length() >= 1);
        h.scheduler.runNextPoll();
        assertEquals("r-rm", h.http.publishes().get(6).getString("receipt"));
        assertEquals(2, h.player.mediaItemCount());

        // Visible host acks within 800ms -> native fallback must not fire
        h.player.visible = true;
        JSONArray tracks = new JSONArray().put(new JSONObject().put("id", "w1").put("title", "Web")
                .put("artist", "Artist").put("durationSeconds", 100));
        enqueueCommand(h.http, new JSONObject().put("type", "play").put("tracks", tracks).put("id", "w1"), "r-web");
        h.scheduler.runNextPoll();
        assertEquals(1, h.web.deliveredCommands);
        h.controller.onWebAck("r-web", true, new JSONObject().put("playing", true));
        h.scheduler.advance(1000L);
        assertEquals(0, h.player.queueReplacedCalls);
        assertEquals("r-web", h.http.publishes().get(7).getString("receipt"));
    }
}
