package uk.velocitymusic.app;

import android.app.PendingIntent;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.util.Base64;

import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.BitmapLoader;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSourceBitmapLoader;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.ResolvingDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.CacheBitmapLoader;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import androidx.media3.session.SessionCommand;
import androidx.media3.session.SessionResult;

import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.SettableFuture;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The single source of truth for audio: an ExoPlayer behind a MediaSession.
 * The WebView never decodes audio; it sends commands and mirrors the state
 * this service publishes. Signed same-origin stream URLs resolve per load,
 * offline copies win over the network, and the notification, lock screen and
 * every item transition belong to the native timeline.
 */
@OptIn(markerClass = UnstableApi.class)
public final class PlaybackService extends MediaSessionService {
    static final SessionCommand BRIDGE = new SessionCommand("velocity-bridge", Bundle.EMPTY);

    private static final String TRACK_SCHEME = "velocity-track:";
    private static final long URL_WAIT_MS = 8000;
    private static final long OFFLINE_CAP_BYTES = 1536L * 1024 * 1024;
    private static final int TICK_MS = 1000;
    private static final int ART_MAX_CHARS = 200_000;
    private static final int ART_MAX_PX = 384;
    private static final int DELETE_HARD_LIMIT = 50_000;

    // Read from any thread: dispatch(), setHostVisible() and audioActive().
    private static volatile PlaybackService instance;
    private volatile boolean audioLive;
    private volatile String activeTrackId;
    private volatile List<String> upcoming = Collections.emptyList();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Sources sources = new Sources();
    private final LinkedHashMap<String, byte[]> artwork = new LinkedHashMap<String, byte[]>(12, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) { return size() > 12; }
    };
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (player == null || coordinator == null) return;
            publish(false);
        }
    };
    // The main thread only calls get/put. The loader can block on disk
    // without holding this monitor, even when awakened by an offline write.
    static final class Sources {
        private final LinkedHashMap<String, String> urls = new LinkedHashMap<>(512,0.75f,true) {
            @Override protected boolean removeEldestEntry(Map.Entry<String,String> e) { return size()>1000; }
        };
        private final UrlRequests urlRequests = new UrlRequests();
        private volatile long offlineRevision;

        synchronized String get(String id) { return urls.get(id); }

        synchronized void put(String id, String url) {
            if (url == null) offlineRevision++;
            else urls.put(id, url);
            urlRequests.finish(id);
            notifyAll();
        }

        // A null result means the recording is available locally.
        String resolve(String id, OfflineStore store, Runnable request, PlaybackCoordinator.Clock clock)
                throws NoUrlException {
            String url = null;
            long deadline = clock.elapsedRealtime() + URL_WAIT_MS;
            while (true) {
                // Never acquire the disk monitor under the main thread's URL
                // lock. Recheck the revision to avoid losing a concurrent put.
                long revision = offlineRevision;
                if (store.has(id)) {
                    store.touch(id);
                    urlRequests.finish(id);
                    return null;
                }
                synchronized (this) {
                    if (revision != offlineRevision) continue;
                    url = urls.get(id);
                    if (url != null && StreamUrl.expired(url, System.currentTimeMillis())) {
                        urls.remove(id);
                        url = null;
                    }
                    if (url != null) break;
                    if (clock.elapsedRealtime() >= deadline) break;
                }
                if (urlRequests.begin(id)) request.run();
                synchronized (this) {
                    if (revision != offlineRevision || urls.containsKey(id)) continue;
                    long waitMs = Math.min(400, deadline - clock.elapsedRealtime());
                    if (waitMs <= 0) break;
                    try {
                        wait(waitMs);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
            if (url == null) {
                urlRequests.finish(id);
                throw new NoUrlException("velocity-no-url");
            }
            return url;
        }
    }

    private final ResolvingDataSource.Resolver resolver = new ResolvingDataSource.Resolver() {
        @Override public DataSpec resolveDataSpec(DataSpec spec) throws IOException {
            String id = spec.uri.getSchemeSpecificPart();
            if (id == null || id.isEmpty()) throw new NoUrlException("velocity-no-id");
            String url = sources.resolve(id, store, () -> requestUrl(id), SystemClock::elapsedRealtime);
            if (url == null) return spec.buildUpon().setUri(Uri.fromFile(store.fileOf(id))).build();
            String framed = StreamUrl.continuous(url);
            if (id.equals(coordinator.recoveringId())) framed = StreamUrl.recovery(framed, 1);
            return spec.buildUpon().setUri(Uri.parse(framed)).build();
        }
    };
    private final MediaSession.Callback callback = new MediaSession.Callback() {
        @Override public MediaSession.ConnectionResult onConnect(MediaSession session, MediaSession.ControllerInfo controller) {
            boolean trusted = isTrustedController(controller);
            var commands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon();
            if (trusted) commands.add(BRIDGE);
            return new MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                    .setAvailableSessionCommands(commands.build())
                    .build();
        }

        @Override public ListenableFuture<SessionResult> onCustomCommand(MediaSession session,
                MediaSession.ControllerInfo controller, SessionCommand command, Bundle args) {
            if (!BRIDGE.equals(command) || !isTrustedController(controller)) {
                return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED));
            }
            String json = args == null ? null : args.getString("json");
            if (json != null) receive(json);
            return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
        }
    };
    private final Player.Listener listener = new Player.Listener() {
        @Override public void onPlaybackStateChanged(int state) {
            coordinator.onPlaybackStateChanged(state);
            if (state==Player.STATE_ENDED) station.schedule();
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onIsPlayingChanged(boolean playing) {
            coordinator.onIsPlayingChanged(playing);
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onPlayWhenReadyChanged(boolean ready, int reason) {
            int mapped = PlaybackCoordinator.PAUSE_USER;
            if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) {
                mapped = PlaybackCoordinator.PAUSE_FOCUS;
            } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) {
                mapped = PlaybackCoordinator.PAUSE_NOISY;
            } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
                mapped = PlaybackCoordinator.PAUSE_END_OF_ITEM;
            }
            coordinator.onPlayWhenReadyChanged(ready, mapped);
            station.schedule();
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onPlaybackSuppressionReasonChanged(int reason) {
            station.schedule();
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onMediaItemTransition(MediaItem item, int reason) {
            activeTrackId = item == null ? null : item.mediaId;
            coordinator.onMediaItemTransition();
            station.schedule();
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onPositionDiscontinuity(Player.PositionInfo oldPosition,
                Player.PositionInfo newPosition, int reason) {
            coordinator.onPositionDiscontinuity();
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onRepeatModeChanged(int mode) {
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onShuffleModeEnabledChanged(boolean enabled) {
            if (connect != null) connect.onPlayerStateChanged();
            publish(true);
        }

        @Override public void onPlayerError(PlaybackException error) {
            String name = PlaybackException.getErrorCodeName(error.errorCode);
            coordinator.onPlayerError(name, NoUrlException.causedBy(error));
            publish(true);
        }
    };

    private ExoPlayer player;
    private PlaybackCoordinator coordinator;
    private StationController station;
    private ConnectController connect;
    private MediaSession session;
    private OfflineStore store;
    private ExecutorService disk;
    private String origin, userAgent;

    static boolean ready() { return instance != null; }

    /** Single strictly-ordered FIFO in-process command channel from MainActivity. */
    static void dispatch(String json) {
        PlaybackService service = instance;
        if (service != null) service.main.post(() -> service.receive(json));
    }

    /** MainActivity pauses the 1 s state tick while hidden and refreshes on return. */
    static void setHostVisible(boolean visible) {
        PlaybackService service = instance;
        if (service == null) return;
        service.main.post(() -> {
            if (service.coordinator == null || service.player == null) return;
            service.coordinator.setHostVisible(visible);
            if (visible) {
                service.publish(true);
            } else {
                service.main.removeCallbacks(service.tick);
            }
        });
    }

    /** AppUpdates refuses an install while native audio is live. */
    static boolean audioActive() {
        PlaybackService service = instance;
        return service != null && service.audioLive;
    }

    private boolean isTrustedController(MediaSession.ControllerInfo controller) {
        return controller != null
                && getPackageName().equals(controller.getPackageName())
                && controller.getUid() == Process.myUid();
    }

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        origin = getPackageName().endsWith(".qa") ? "http://127.0.0.1:43817" : "https://velocitymusic.uk";
        store = new OfflineStore(new File(getFilesDir(), "offline-audio"), OFFLINE_CAP_BYTES);
        disk = Executors.newSingleThreadExecutor();
        String version = "0";
        try {
            version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception unknown) { }
        userAgent = "VelocityAndroid/" + version + " Media3";
        DataSource.Factory sources = () -> new ResolvingDataSource(
                new DefaultDataSource(this, new DefaultHttpDataSource.Factory()
                        .setUserAgent(userAgent)
                        .setConnectTimeoutMs(15_000)
                        .setReadTimeoutMs(50_000)
                        .createDataSource()),
                resolver);
        DefaultMediaSourceFactory mediaSourceFactory = new DefaultMediaSourceFactory(sources)
                .setLoadErrorHandlingPolicy(new StreamLoadErrorPolicy());
        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(mediaSourceFactory)
                .setLoadControl(new DefaultLoadControl.Builder()
                        .setBufferDurationsMs(50_000, 900_000, 1_000, 2_500)
                        .build())
                .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                        .build(), true)
                .setHandleAudioBecomingNoisy(true)
                .setWakeMode(C.WAKE_MODE_NETWORK)
                .build();
        coordinator = new PlaybackCoordinator(new ExoPlayerPort(), origin, SystemClock::elapsedRealtime);
        station = new StationController(this,player,coordinator,store,this.sources,origin,()->publish(true));
        connect = new ConnectController(origin, new ConnectPlayerPort(), new ConnectUrlSink(),
                new ConnectWebBridge(), new ConnectController.UrlConnectionHttpClient(),
                new ConnectController.AndroidScheduler(main));
        coordinator.setHostVisible(MainActivity.isHostVisible());
        player.addListener(listener);
        session = new MediaSession.Builder(this, player)
                .setSessionActivity(sessionActivity())
                .setBitmapLoader(new CacheBitmapLoader(new HqFallbackBitmapLoader(new DataSourceBitmapLoader(this))))
                .setCallback(callback)
                .build();
        setMediaNotificationProvider(new DefaultMediaNotificationProvider.Builder(this)
                .setChannelId("playback")
                .build());
    }

    @Override public MediaSession onGetSession(MediaSession.ControllerInfo controller) {
        return session;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        return super.onStartCommand(intent, flags, startId);
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        // Keep playing when the user swipes the task away during active playback.
        if (player == null || !player.getPlayWhenReady()) {
            if (player != null) player.pause();
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override public IBinder onBind(Intent intent) {
        return super.onBind(intent);
    }

    @Override public void onDestroy() {
        instance = null;
        if (connect != null) connect.close();
        if (station!=null) station.close();
        main.removeCallbacks(tick);
        if (disk != null) disk.shutdownNow();
        if (session != null) {
            session.release();
            session = null;
        }
        if (player != null) {
            player.release();
            player = null;
        }
        super.onDestroy();
    }

    void receive(String json) {
        if (player == null || coordinator == null) return;
        String op = BridgeJson.peekString(json, "op");
        if ("offline-put".equals(op)) {
            coordinator.trackSessionAndSeq(BridgeJson.peekString(json, "session"),
                    BridgeJson.peekInt(json, "seq", 0));
            disk.execute(() -> putRaw(json));
            return;
        }
        try {
            command(new JSONObject(json));
        } catch (JSONException invalid) {
            publish(false);
        }
    }

    private void command(JSONObject msg) throws JSONException {
        String op = msg.optString("op");
        coordinator.trackSessionAndSeq(msg.optString("session"), msg.optInt("seq", 0));
        switch (op) {
            case "open": {
                String id = msg.optString("id");
                String url = msg.optString("url");
                if (!id.isEmpty() && !url.isEmpty() && StreamUrl.sameOrigin(url, origin) && StreamUrl.signed(url)) {
                    putUrl(id, url);
                }
                coordinator.open(msg);
                activeTrackId = coordinator.activeTrackId();
                break;
            }
            case "play": coordinator.play(msg); break;
            case "pause": coordinator.pause(); break;
            case "seek": coordinator.seek(msg); break;
            case "next":
                coordinator.next();
                activeTrackId = coordinator.activeTrackId();
                break;
            case "prev":
                coordinator.previous();
                activeTrackId = coordinator.activeTrackId();
                break;
            case "volume": {
                double level = msg.optDouble("volume", 1);
                player.setVolume((float) Math.max(0, Math.min(1, level)));
                break;
            }
            case "queue": {
                TrackQueue parsed = TrackQueue.parse(msg, origin);
                if (!station.install(msg)) break;
                for (TrackQueue.Item item : parsed.items) {
                    if (item.url != null) putUrl(item.id, item.url);
                }
                coordinator.applyQueue(msg);
                activeTrackId = coordinator.activeTrackId();
                break;
            }
            case "station-restore": station.restore(msg.optString("account")); break;
            case "connect-config":
                if (connect != null) {
                    connect.configure(msg.optBoolean("enabled"), msg.optString("token"),
                            msg.optString("key"), msg.optString("kind"),
                            msg.optString("name"), msg.optString("quality", "medium"));
                }
                break;
            case "connect-stop":
                if (connect != null) connect.stop(true);
                break;
            case "connect-ack":
                if (connect != null) {
                    connect.onWebAck(msg.optString("receipt"), msg.optBoolean("accepted"),
                            msg.optJSONObject("state"));
                }
                break;
            case "station-signout":
                if (connect != null) connect.stop(true);
                station.signOut();
                coordinator.discardQueue();
                player.clearMediaItems();
                break;
            case "urls": urls(msg); break;
            case "art": art(msg); break;
            case "offline-index": index(); break;
            case "offline-delete": delete(msg); break;
            case "hello":
            case "sync":
            default:
                break;
        }
        publish(true);
    }

    private void urls(JSONObject msg) {
        JSONObject fresh = msg.optJSONObject("urls");
        if (fresh == null) return;
        Iterator<String> keys = fresh.keys();
        while (keys.hasNext()) {
            String id = keys.next();
            String url = fresh.optString(id);
            if (StreamUrl.sameOrigin(url, origin) && StreamUrl.signed(url)) putUrl(id, url);
        }
    }

    private void art(JSONObject msg) {
        String id = msg.optString("id");
        String jpeg = msg.optString("jpeg");
        if (id.isEmpty() || jpeg.isEmpty() || jpeg.length() > ART_MAX_CHARS) return;
        byte[] bytes;
        try {
            bytes = Base64.decode(jpeg, Base64.DEFAULT);
        } catch (IllegalArgumentException invalid) {
            return;
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
        if (!"image/jpeg".equals(bounds.outMimeType) || bounds.outWidth != bounds.outHeight
                || bounds.outWidth < 1 || bounds.outWidth > ART_MAX_PX) return;
        synchronized (artwork) { artwork.put(id, bytes); }
        if (player == null) return;
        // Update every timeline entry with this id (not only the current one):
        // pre-sent art must already be on the item the lock screen advances
        // to, without touching position or playback.
        int count = player.getMediaItemCount();
        for (int i = 0; i < count; i++) {
            MediaItem item = player.getMediaItemAt(i);
            if (item != null && id.equals(item.mediaId)) {
                MediaMetadata updated = item.mediaMetadata.buildUpon()
                        .setArtworkData(bytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                        .build();
                player.replaceMediaItem(i, item.buildUpon().setMediaMetadata(updated).build());
            }
        }
    }

    private void index() {
        disk.execute(() -> {
            JSONObject packet = new JSONObject();
            try {
                packet.put("event", "offline-index");
                packet.put("ids", new JSONArray(store.index()));
                packet.put("bytes", store.totalBytes()).put("cap", OFFLINE_CAP_BYTES);
            } catch (JSONException impossible) {
                return;
            }
            MainActivity.post(packet.toString());
        });
    }

    /** Runs wholly on the single-threaded disk executor: no 700 KB parse/decode on Main. */
    private void putRaw(String json) {
        JSONObject msg;
        try {
            msg = new JSONObject(json);
        } catch (JSONException invalid) {
            ack("", -1, false, "offline-args");
            return;
        }
        String id = msg.optString("id");
        String data = msg.optString("data");
        int part = msg.optInt("part", -1);
        if (id.isEmpty() || data.isEmpty()) {
            ack(id, part, false, "offline-args");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(data, Base64.DEFAULT);
        } catch (IllegalArgumentException invalid) {
            ack(id, part, false, "offline-decode");
            return;
        }
        String failure = null;
        List<String> evicted = Collections.emptyList();
        try {
            evicted = store.put(id, part, msg.optInt("total", 0), msg.optLong("size", 0),
                    msg.optString("sha256"), msg.optString("mime"), bytes, activeTrackId,
                    upcoming, msg.optBoolean("background"));
            if (store.has(id)) sources.put(id, null);
        } catch (IOException rejected) {
            failure = rejected.getMessage();
        }
        ack(id, part, failure == null, failure);
        if (!evicted.isEmpty()) {
            try {
                MainActivity.post(new JSONObject().put("event", "offline-evicted")
                        .put("ids", new JSONArray(evicted)).toString());
            } catch (JSONException ignored) { }
        }
    }

    private void ack(String id, int part, boolean ok, String error) {
        try {
            JSONObject packet = new JSONObject().put("event", "offline-ack")
                    .put("id", id).put("part", part).put("ok", ok);
            if (error != null) packet.put("error", error);
            MainActivity.post(packet.toString());
        } catch (JSONException ignored) { }
    }

    private void delete(JSONObject msg) {
        JSONArray ids = msg.optJSONArray("ids");
        if (ids == null) return;
        List<String> list = new ArrayList<>();
        for (int i = 0; i < ids.length() && i < DELETE_HARD_LIMIT; i++) {
            String id = ids.optString(i);
            if (!id.isEmpty()) list.add(id);
        }
        if (list.isEmpty()) return;
        disk.execute(() -> store.delete(list));
    }

    private void putUrl(String id, String url) {
        sources.put(id, url);
    }

    private String urlFor(String id) {
        return sources.get(id);
    }

    /** One need-urls request per id while a loader waits for a signature. */
    private void requestUrl(String id) {
        main.post(() -> {
            station.renew(id);
            if (connect != null) connect.renew(id);
        });
        try {
            MainActivity.post(new JSONObject().put("event", "need-urls")
                    .put("ids", new JSONArray(Collections.singletonList(id))).toString());
        } catch (JSONException ignored) { }
    }

    private MediaItem mediaItem(TrackQueue.Item item) {
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .setTitle(item.title.isEmpty() ? "Velocity Music" : item.title)
                .setArtist(item.artist)
                .setAlbumTitle(item.album);
        if (item.durationMs > 0) meta.setDurationMs(item.durationMs);
        if (!item.artwork.isEmpty() && StreamUrl.artworkAllowed(item.artwork, origin)) {
            meta.setArtworkUri(Uri.parse(item.artwork));
            String fallback = StreamUrl.hqFallback(item.id);
            if (!fallback.isEmpty() && !fallback.equals(item.artwork)) {
                Bundle extras = new Bundle();
                extras.putString("velocity.fallbackArtwork", fallback);
                meta.setExtras(extras);
            }
        }
        byte[] jpeg;
        synchronized (artwork) { jpeg = artwork.get(item.id); }
        if (jpeg != null) meta.setArtworkData(jpeg, MediaMetadata.PICTURE_TYPE_FRONT_COVER);
        return new MediaItem.Builder()
                .setMediaId(item.id)
                .setUri(Uri.parse(TRACK_SCHEME + item.id))
                .setMediaMetadata(meta.build())
                .build();
    }

    private PendingIntent sessionActivity() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE);
    }

    /** The state packet the WebView mirrors. ack >= last transport seq in session. */
    private void publish(boolean forcePost) {
        if (player == null || coordinator == null) return;
        String id = coordinator.activeTrackId();
        activeTrackId = id;
        int current = player.getCurrentMediaItemIndex();
        List<String> next = new ArrayList<>(3);
        int count = player.getMediaItemCount();
        for (int offset = 1; current >= 0 && offset < count && offset <= 3; offset++) {
            next.add(player.getMediaItemAt((current + offset) % count).mediaId);
        }
        upcoming = next;
        PlaybackCoordinator.StatePacket state;
        try {
            state = coordinator.buildState(id == null ? null : urlFor(id));
        } catch (JSONException ignored) {
            return;
        }
        audioLive = state.audioLive();
        if (coordinator.shouldPost(forcePost)) {
            try {
                station.decorate(state.json(), forcePost);
                decorateMetadata(state.json());
            } catch (JSONException ignored) { }
            boolean delivered = MainActivity.postNow(state.json().toString());
            if (delivered && state.hasError()) coordinator.acknowledgeError(state.errorId());
        }
        main.removeCallbacks(tick);
        if (state.scheduleTick()) main.postDelayed(tick, TICK_MS);
    }

    private void decorateMetadata(JSONObject json) throws JSONException {
        MediaItem item = player.getCurrentMediaItem();
        if (item == null || item.mediaMetadata == null) return;
        MediaMetadata meta = item.mediaMetadata;
        if (meta.title != null && meta.title.length() > 0) json.put("title", meta.title.toString());
        if (meta.artist != null && meta.artist.length() > 0) json.put("artist", meta.artist.toString());
        if (meta.albumTitle != null && meta.albumTitle.length() > 0) json.put("album", meta.albumTitle.toString());
        if (meta.artworkUri != null) {
            String uri = meta.artworkUri.toString();
            if (StreamUrl.artworkAllowed(uri, origin)) json.put("artwork", uri);
        }
    }

    private ConnectController.TrackInfo trackInfoOf(MediaItem item) {
        if (item == null || item.mediaId == null || item.mediaId.isEmpty()) return null;
        MediaMetadata meta = item.mediaMetadata;
        String title = meta != null && meta.title != null ? meta.title.toString() : "";
        String artist = meta != null && meta.artist != null ? meta.artist.toString() : "";
        String album = meta != null && meta.albumTitle != null ? meta.albumTitle.toString() : "";
        String artwork = meta != null && meta.artworkUri != null ? meta.artworkUri.toString() : "";
        long durationMs = meta != null && meta.durationMs != null ? Math.max(0L, meta.durationMs) : 0L;
        return new ConnectController.TrackInfo(item.mediaId, title, artist, "", album, artwork, durationMs);
    }

    private final class ConnectPlayerPort implements ConnectController.PlayerPort {
        @Override public boolean hostVisible() { return coordinator.hostVisible(); }
        @Override public int mediaItemCount() { return player.getMediaItemCount(); }
        @Override public int currentIndex() { return player.getCurrentMediaItemIndex(); }
        @Override public ConnectController.TrackInfo currentTrack() { return trackInfoOf(player.getCurrentMediaItem()); }
        @Override public ConnectController.TrackInfo trackAt(int index) {
            return index >= 0 && index < player.getMediaItemCount() ? trackInfoOf(player.getMediaItemAt(index)) : null;
        }
        @Override public boolean isPlaying() { return player.isPlaying(); }
        @Override public boolean isPlayWhenReady() { return player.getPlayWhenReady(); }
        @Override public boolean isBuffering() { return player.getPlaybackState() == Player.STATE_BUFFERING; }
        @Override public boolean isSuppressed() {
            return player.getPlaybackSuppressionReason() != Player.PLAYBACK_SUPPRESSION_REASON_NONE;
        }
        @Override public boolean isEnded() {
            return player.getPlaybackState() == Player.STATE_ENDED || coordinator.manualEnded();
        }
        @Override public long positionMs() { return Math.max(0L, player.getCurrentPosition()); }
        @Override public long durationMs() { return Math.max(0L, player.getDuration()); }
        @Override public float volume() { return player.getVolume(); }
        @Override public boolean isShuffle() { return player.getShuffleModeEnabled(); }
        @Override public boolean isRepeatOne() { return player.getRepeatMode() == Player.REPEAT_MODE_ONE; }
        @Override public void pause() { coordinator.pause(); }
        @Override public void resume() {
            String id = coordinator.activeTrackId();
            if (id == null) return;
            try { coordinator.play(new JSONObject().put("id", id)); } catch (JSONException ignored) { }
        }
        @Override public void next() {
            coordinator.next();
            activeTrackId = coordinator.activeTrackId();
        }
        @Override public void previous() {
            coordinator.previous();
            activeTrackId = coordinator.activeTrackId();
        }
        @Override public void seekMs(long ms) {
            String id = coordinator.activeTrackId();
            if (id == null) return;
            try { coordinator.seek(new JSONObject().put("id", id).put("ms", ms)); } catch (JSONException ignored) { }
        }
        @Override public void setVolume(float volume) { player.setVolume(volume); }
        @Override public void setShuffle(boolean enabled) { player.setShuffleModeEnabled(enabled); }
        @Override public void setRepeatOne(boolean enabled) {
            player.setRepeatMode(enabled ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
        }
        @Override public void jumpTo(int index) {
            coordinator.jumpTo(index);
            activeTrackId = coordinator.activeTrackId();
        }
        @Override public void removeAt(int index) {
            player.removeMediaItem(index);
        }
        @Override public void moveItem(int fromIndex, int toIndex) {
            player.moveMediaItem(fromIndex, toIndex);
        }
        @Override public void addAfterCurrent(TrackQueue.Item item) {
            int insertAt = Math.min(player.getMediaItemCount(), Math.max(0, player.getCurrentMediaItemIndex() + 1));
            player.addMediaItem(insertAt, mediaItem(item));
        }
        @Override public void replaceQueue(List<TrackQueue.Item> items, int startIndex, long startPositionMs, boolean play) {
            coordinator.replaceQueue(items, startIndex, startPositionMs, play);
            activeTrackId = coordinator.activeTrackId();
        }
        @Override public void onQueueReplacedByConnect() {
            if (station != null) station.clear();
        }
        @Override public void publishUiState() { publish(true); }
    }

    private final class ConnectUrlSink implements ConnectController.UrlSink {
        @Override public boolean hasFreshUrl(String id, long nowMs) {
            String existing = sources.get(id);
            return existing != null && !StreamUrl.expired(existing, nowMs);
        }
        @Override public void putUrl(String id, String signedUrl) {
            if (StreamUrl.sameOrigin(signedUrl, origin) && StreamUrl.signed(signedUrl)) {
                PlaybackService.this.putUrl(id, signedUrl);
            }
        }
    }

    private final class ConnectWebBridge implements ConnectController.WebBridge {
        @Override public void emitDeviceId(String id, boolean active) {
            try {
                MainActivity.post(new JSONObject()
                        .put("event", "connect-id")
                        .put("id", id == null ? "" : id)
                        .put("active", active)
                        .toString());
            } catch (JSONException ignored) { }
        }
        @Override public boolean deliverCommand(JSONObject command, String receipt) {
            try {
                return MainActivity.postNow(new JSONObject()
                        .put("event", "connect-command")
                        .put("command", command)
                        .put("receipt", receipt)
                        .toString());
            } catch (JSONException ignored) {
                return false;
            }
        }
    }

    /**
     * Thin wrapper over DataSourceBitmapLoader: if a remote artwork load
     * fails and the URI itself is an i.ytimg.com /vi/<11>/... URL that is
     * not already hqdefault.jpg, retry once with hqdefault.jpg. The
     * StreamUrl.artworkAllowed boundary is unchanged.
     */
    private static final class HqFallbackBitmapLoader implements BitmapLoader {
        private static final Executor DIRECT = r -> r.run();
        private final BitmapLoader delegate;

        HqFallbackBitmapLoader(BitmapLoader delegate) { this.delegate = delegate; }

        @Override public boolean supportsMimeType(String mimeType) { return delegate.supportsMimeType(mimeType); }

        @Override public ListenableFuture<Bitmap> decodeBitmap(byte[] bytes) { return delegate.decodeBitmap(bytes); }

        @Override public ListenableFuture<Bitmap> loadBitmap(Uri uri) {
            String fallback = StreamUrl.artworkFallbackForUri(uri == null ? null : uri.toString());
            if (fallback.isEmpty()) return delegate.loadBitmap(uri);
            return withFallback(delegate.loadBitmap(uri), () -> delegate.loadBitmap(Uri.parse(fallback)));
        }

        @Override public ListenableFuture<Bitmap> loadBitmapFromMetadata(MediaMetadata metadata) {
            if (metadata != null && metadata.artworkData != null) {
                return delegate.loadBitmapFromMetadata(metadata);
            }
            Uri uri = metadata == null ? null : metadata.artworkUri;
            String extra = metadata != null && metadata.extras != null
                    ? metadata.extras.getString("velocity.fallbackArtwork") : null;
            String fallback = StreamUrl.fallbackArtworkFrom(uri == null ? null : uri.toString(), extra);
            if (fallback.isEmpty()) return delegate.loadBitmapFromMetadata(metadata);
            return withFallback(delegate.loadBitmapFromMetadata(metadata),
                    () -> delegate.loadBitmap(Uri.parse(fallback)));
        }

        private ListenableFuture<Bitmap> withFallback(ListenableFuture<Bitmap> primary,
                java.util.function.Supplier<ListenableFuture<Bitmap>> retry) {
            SettableFuture<Bitmap> result = SettableFuture.create();
            primary.addListener(() -> {
                try {
                    result.set(primary.get());
                } catch (Exception failed) {
                    try {
                        ListenableFuture<Bitmap> second = retry.get();
                        second.addListener(() -> {
                            try { result.set(second.get()); }
                            catch (Exception secondFailed) { result.setException(secondFailed); }
                        }, DIRECT);
                    } catch (Exception retryFailed) { result.setException(retryFailed); }
                }
            }, DIRECT);
            return result;
        }
    }

    private final class ExoPlayerPort implements PlaybackCoordinator.MediaPlayerPort {
        @Override public int getMediaItemCount() { return player.getMediaItemCount(); }
        @Override public int getCurrentMediaItemIndex() { return player.getCurrentMediaItemIndex(); }
        @Override public String getCurrentMediaId() {
            MediaItem item = player.getCurrentMediaItem();
            return item == null ? null : item.mediaId;
        }
        @Override public String getMediaIdAt(int index) { return player.getMediaItemAt(index).mediaId; }
        @Override public long getCurrentPosition() { return Math.max(0, player.getCurrentPosition()); }
        @Override public long getDuration() { return player.getDuration(); }
        @Override public int getPlaybackState() { return player.getPlaybackState(); }
        @Override public boolean getPlayWhenReady() { return player.getPlayWhenReady(); }
        @Override public boolean isPlaying() { return player.isPlaying(); }
        @Override public boolean isSuppressed() {
            return player.getPlaybackSuppressionReason() != Player.PLAYBACK_SUPPRESSION_REASON_NONE;
        }
        @Override public int getRepeatMode() { return player.getRepeatMode(); }
        @Override public boolean getShuffleModeEnabled() { return player.getShuffleModeEnabled(); }
        @Override public boolean getPauseAtEndOfMediaItems() { return player.getPauseAtEndOfMediaItems(); }
        @Override public boolean hasNextMediaItem() { return player.hasNextMediaItem(); }
        @Override public boolean hasPreviousMediaItem() { return player.hasPreviousMediaItem(); }
        @Override public void setMediaItems(List<TrackQueue.Item> items, int startIndex, long startPositionMs) {
            List<MediaItem> converted = new ArrayList<>(items.size());
            for (TrackQueue.Item item : items) converted.add(mediaItem(item));
            player.setMediaItems(converted, startIndex, startPositionMs);
        }
        @Override public void removeMediaItems(int fromIndex, int toIndex) {
            player.removeMediaItems(fromIndex, toIndex);
        }
        @Override public void addMediaItems(int index, List<TrackQueue.Item> items) {
            List<MediaItem> converted = new ArrayList<>(items.size());
            for (TrackQueue.Item item : items) converted.add(mediaItem(item));
            player.addMediaItems(index, converted);
        }
        @Override public void replaceMediaItem(int index, TrackQueue.Item item) {
            player.replaceMediaItem(index, mediaItem(item));
        }
        @Override public void seekTo(long positionMs) { player.seekTo(positionMs); }
        @Override public void seekTo(int mediaItemIndex, long positionMs) { player.seekTo(mediaItemIndex, positionMs); }
        @Override public void seekToNextMediaItem() { player.seekToNextMediaItem(); }
        @Override public void seekToPreviousMediaItem() { player.seekToPreviousMediaItem(); }
        @Override public void prepare() { player.prepare(); }
        @Override public void play() { player.play(); }
        @Override public void pause() { player.pause(); }
        @Override public void setVolume(float volume) { player.setVolume(volume); }
        @Override public void setRepeatMode(int mode) { player.setRepeatMode(mode); }
        @Override public void setShuffleModeEnabled(boolean enabled) { player.setShuffleModeEnabled(enabled); }
        @Override public void setPauseAtEndOfMediaItems(boolean pauseAtEnd) { player.setPauseAtEndOfMediaItems(pauseAtEnd); }
    }
}
