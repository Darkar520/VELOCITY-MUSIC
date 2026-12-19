package uk.velocitymusic.app;

import android.app.PendingIntent;
import android.content.Intent;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;

import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSourceBitmapLoader;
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
import androidx.media3.session.SessionCommands;
import androidx.media3.session.SessionResult;

import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;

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
    private static final int PAUSE_NONE = 0, PAUSE_USER = 1, PAUSE_FOCUS = 2, PAUSE_NOISY = 3;

    // Read from any thread: dispatch() and audioActive() come from workers.
    private static volatile PlaybackService instance;
    private volatile boolean audioLive;
    private volatile String recoveringId;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Object urlLock = new Object();
    private final HashMap<String, String> urls = new HashMap<>();
    private final UrlRequests urlRequests = new UrlRequests();
    private final LinkedHashMap<String, byte[]> artwork = new LinkedHashMap<String, byte[]>(12, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) { return size() > 12; }
    };
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (player == null) return;
            publish();
            if (player.getPlayWhenReady()) main.postDelayed(this, TICK_MS);
        }
    };
    private final ResolvingDataSource.Resolver resolver = new ResolvingDataSource.Resolver() {
        @Override public DataSpec resolveDataSpec(DataSpec spec) throws IOException {
            String id = spec.uri.getSchemeSpecificPart();
            if (id == null || id.isEmpty()) throw new IOException("velocity-no-id");
            File local = store.fileOf(id);
            if (local.isFile()) return spec.buildUpon().setUri(Uri.fromFile(local)).build();
            String url = null;
            long deadline = SystemClock.elapsedRealtime() + URL_WAIT_MS;
            while (SystemClock.elapsedRealtime() < deadline) {
                synchronized (urlLock) { url = urls.get(id); }
                if (url != null && !StreamUrl.expired(url, System.currentTimeMillis())) break;
                requestUrl(id);
                try {
                    synchronized (urlLock) { urlLock.wait(400); }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            synchronized (urlLock) {
                url = urls.get(id);
                if (url != null && StreamUrl.expired(url, System.currentTimeMillis())) {
                    urls.remove(id);
                    url = null;
                }
            }
            if (url == null) {
                urlRequests.finish(id);
                throw new IOException("velocity-no-url");
            }
            String framed = StreamUrl.continuous(url);
            if (id.equals(recoveringId)) framed = StreamUrl.recovery(framed, 1);
            return spec.buildUpon().setUri(Uri.parse(framed)).build();
        }
    };
    private final MediaSession.Callback callback = new MediaSession.Callback() {
        @Override public MediaSession.ConnectionResult onConnect(MediaSession session, MediaSession.ControllerInfo controller) {
            return new MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                    .setAvailableSessionCommands(MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS
                            .buildUpon().add(BRIDGE).build())
                    .build();
        }

        @Override public ListenableFuture<SessionResult> onCustomCommand(MediaSession session,
                MediaSession.ControllerInfo controller, SessionCommand command, Bundle args) {
            String json = args == null ? null : args.getString("json");
            if (json != null) receive(json);
            return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
        }
    };
    private final Player.Listener listener = new Player.Listener() {
        @Override public void onPlaybackStateChanged(int state) {
            if (state == Player.STATE_ENDED) manualEnded = true;
            publish();
        }

        @Override public void onIsPlayingChanged(boolean playing) { publish(); }

        @Override public void onPlayWhenReadyChanged(boolean ready, int reason) {
            if (ready) pauseCause = PAUSE_NONE;
            else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS) pauseCause = PAUSE_FOCUS;
            else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY) pauseCause = PAUSE_NOISY;
            else pauseCause = PAUSE_USER;
            publish();
        }

        @Override public void onPlaybackSuppressionReasonChanged(int reason) { publish(); }

        @Override public void onMediaItemTransition(MediaItem item, int reason) {
            long played = SystemClock.elapsedRealtime() - itemStartWall;
            if (!itemErrored && RetryPolicy.resetsFailures(played)) consecutiveFailures = 0;
            itemRetries = 0;
            itemErrored = false;
            recoveringId = null;
            manualEnded = false;
            itemStartWall = SystemClock.elapsedRealtime();
            publish();
        }

        @Override public void onPositionDiscontinuity(Player.PositionInfo oldPosition,
                Player.PositionInfo newPosition, int reason) {
            manualEnded = false;
            publish();
        }

        @Override public void onRepeatModeChanged(int mode) { publish(); }

        @Override public void onShuffleModeEnabledChanged(boolean enabled) { publish(); }

        @Override public void onPlayerError(PlaybackException error) {
            itemErrored = true;
            long position = Math.max(0, player.getCurrentPosition());
            long duration = player.getDuration();
            if (RetryPolicy.nearEnd(position, duration)) {
                RetryPolicy.NearEndAction action = RetryPolicy.nearEndAction(
                        player.getRepeatMode() == Player.REPEAT_MODE_ONE,
                        player.hasNextMediaItem(), player.getPauseAtEndOfMediaItems());
                manualEnded = action == RetryPolicy.NearEndAction.END;
                if (action == RetryPolicy.NearEndAction.REPEAT) {
                    player.seekTo(0);
                    player.prepare();
                } else if (action == RetryPolicy.NearEndAction.NEXT) {
                    player.seekToNextMediaItem();
                }
                publish();
                return;
            }
            boolean hasNext = player.hasNextMediaItem();
            RetryPolicy.AfterError action = RetryPolicy.afterError(itemRetries, consecutiveFailures, hasNext);
            if (action == RetryPolicy.AfterError.RETRY_SAME) {
                itemRetries++;
                recoveringId = currentId();
                player.seekTo(position);
                player.prepare();
            } else if (action == RetryPolicy.AfterError.SKIP_NEXT) {
                consecutiveFailures++;
                player.seekToNextMediaItem();
            } else {
                consecutiveFailures++;
                player.pause();
                errorNative = PlaybackException.getErrorCodeName(error.errorCode);
                errorCode = RetryPolicy.mediaCode(errorNative);
                errorMessage = "";
                errorSerial++;
            }
            publish();
        }
    };

    private ExoPlayer player;
    private MediaSession session;
    private OfflineStore store;
    private ExecutorService disk;
    private String origin, userAgent;
    private TrackQueue queue = new TrackQueue();
    private boolean manualEnded, itemErrored;
    private int itemRetries, consecutiveFailures, errorSerial, lastSeq, pauseCause = PAUSE_NONE;
    private int errorCode;
    private String errorNative, errorMessage;
    private long itemStartWall = SystemClock.elapsedRealtime();

    static boolean ready() { return instance != null; }

    /** MainActivity hands over payloads too large for the binder buffer. */
    static void dispatch(String json) {
        PlaybackService service = instance;
        if (service != null) service.main.post(() -> service.receive(json));
    }

    /** AppUpdates refuses an install while native audio is live. */
    static boolean audioActive() {
        PlaybackService service = instance;
        return service != null && service.audioLive;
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
        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(sources))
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
        player.addListener(listener);
        session = new MediaSession.Builder(this, player)
                .setSessionActivity(sessionActivity())
                .setBitmapLoader(new CacheBitmapLoader(new DataSourceBitmapLoader(this)))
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
        if (player != null) player.pause();
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override public IBinder onBind(Intent intent) {
        return super.onBind(intent);
    }

    @Override public void onDestroy() {
        instance = null;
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
        try {
            command(new JSONObject(json));
        } catch (JSONException invalid) {
            publish();
        }
    }

    private void command(JSONObject msg) throws JSONException {
        String op = msg.optString("op");
        int seq = msg.optInt("seq", 0);
        if (seq > 0) lastSeq = seq;
        switch (op) {
            case "open": open(msg); break;
            case "play": play(msg); break;
            case "pause": pauseCause = PAUSE_USER; player.pause(); break;
            case "seek": seek(msg); break;
            case "next":
                if (player.hasNextMediaItem()) {
                    manualEnded = false;
                    player.seekToNextMediaItem();
                }
                break;
            case "prev": previous(); break;
            case "volume": {
                double level = msg.optDouble("volume", 1);
                player.setVolume((float) Math.max(0, Math.min(1, level)));
                break;
            }
            case "queue": queue(msg); break;
            case "urls": urls(msg); break;
            case "art": art(msg); break;
            case "offline-index": index(); break;
            case "offline-put": put(msg); break;
            case "offline-delete": delete(msg); break;
            case "hello":
            case "sync":
            default:
                break;
        }
        publish();
    }

    private void open(JSONObject msg) {
        String id = msg.optString("id");
        if (id.isEmpty()) return;
        String url = msg.optString("url");
        if (!url.isEmpty() && StreamUrl.sameOrigin(url, origin) && StreamUrl.signed(url)) putUrl(id, url);
        double level = msg.optDouble("volume", 1);
        player.setVolume((float) Math.max(0, Math.min(1, level)));
        long ms = Math.max(0, msg.optLong("ms"));
        String current = currentId();
        if (id.equals(current)) {
            // A duplicate open never restarts the track from 0:00.
            player.seekTo(ms);
        } else {
            int existing = player.getMediaItemCount() == 0 ? -1 : playerIds().indexOf(id);
            if (existing >= 0) {
                player.seekTo(existing, ms);
                manualEnded = false;
            } else {
                JSONObject meta = msg.optJSONObject("meta");
                TrackQueue.Item item = new TrackQueue.Item(id, null,
                        meta == null ? "" : meta.optString("title", ""),
                        meta == null ? "" : meta.optString("artist", ""),
                        meta == null ? "" : meta.optString("album", ""),
                        meta == null ? "" : meta.optString("artwork", ""),
                        meta == null ? 0 : Math.max(0, meta.optLong("durationMs")));
                player.setMediaItems(Collections.singletonList(mediaItem(item)));
                player.seekTo(0, ms);
                player.prepare();
                resetItem();
            }
        }
        if (msg.optBoolean("play")) player.play();
    }

    private void play(JSONObject msg) {
        String id = msg.optString("id");
        if (!id.isEmpty() && currentId() != null && !id.equals(currentId())) return;
        if (player.getPlaybackState() == Player.STATE_ENDED || manualEnded || msg.optBoolean("restart")) {
            player.seekTo(player.getCurrentMediaItemIndex(), 0);
            manualEnded = false;
        }
        player.play();
    }

    private void seek(JSONObject msg) {
        String id = msg.optString("id");
        if (id.isEmpty() || !id.equals(currentId())) return;
        long ms = Math.max(0, msg.optLong("ms"));
        long duration = player.getDuration();
        if (duration > 0 && ms >= duration) ms = Math.max(0, duration - 1);
        player.seekTo(ms);
        manualEnded = false;
    }

    private void previous() {
        if (player.hasPreviousMediaItem()) {
            manualEnded = false;
            player.seekToPreviousMediaItem();
        } else if (player.getCurrentPosition() > 3000) {
            manualEnded = false;
            player.seekTo(0);
        }
    }

    private void queue(JSONObject msg) throws JSONException {
        TrackQueue plan = TrackQueue.parse(msg, origin);
        if (plan.items.isEmpty()) return;
        queue = plan;
        for (TrackQueue.Item item : plan.items) {
            if (item.url != null) putUrl(item.id, item.url);
        }
        player.setRepeatMode(plan.repeatMode);
        player.setShuffleModeEnabled(plan.shuffle);
        player.setPauseAtEndOfMediaItems(plan.pauseAtEnd);
        applyTimeline(plan);
    }

    /** The timeline is rebuilt only when the plan really needs it; URL
     * refreshes and window re-centering never interrupt the playing item. */
    private void applyTimeline(TrackQueue plan) {
        String playing = currentId();
        List<String> nativeIds = playerIds();
        List<String> planIds = new ArrayList<>();
        for (TrackQueue.Item item : plan.items) planIds.add(item.id);
        if (!TrackQueue.needsTimeline(nativeIds, playing, planIds)) return;
        int position = (int) Math.max(0, player.getCurrentPosition());
        boolean prepared = player.getPlaybackState() != Player.STATE_IDLE;
        List<MediaItem> items = new ArrayList<>();
        for (TrackQueue.Item item : plan.items) items.add(mediaItem(item));
        player.setMediaItems(items);
        int target = playing == null ? -1 : planIds.indexOf(playing);
        if (target >= 0) player.seekTo(target, nativeIds.indexOf(playing) >= 0 ? position : 0);
        if (prepared || player.getPlayWhenReady()) player.prepare();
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
        MediaItem current = player.getCurrentMediaItem();
        if (current != null && id.equals(current.mediaId)) {
            MediaMetadata updated = current.mediaMetadata.buildUpon()
                    .setArtworkData(bytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                    .build();
            player.replaceMediaItem(player.getCurrentMediaItemIndex(),
                    current.buildUpon().setMediaMetadata(updated).build());
        }
    }

    private void index() {
        disk.execute(() -> {
            JSONObject packet = new JSONObject();
            try {
                packet.put("event", "offline-index");
                packet.put("ids", new JSONArray(store.index()));
            } catch (JSONException impossible) {
                return;
            }
            MainActivity.post(packet.toString());
        });
    }

    private void put(JSONObject msg) {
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
        disk.execute(() -> {
            String failure = null;
            try {
                store.put(id, part, msg.optInt("total", 0), msg.optLong("size", 0),
                        msg.optString("sha256"), msg.optString("mime"), bytes);
            } catch (IOException rejected) {
                failure = rejected.getMessage();
            }
            ack(id, part, failure == null, failure);
        });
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
        for (int i = 0; i < ids.length() && i < 1000; i++) list.add(ids.optString(i));
        if (list.isEmpty()) return;
        disk.execute(() -> store.delete(list));
    }

    private void putUrl(String id, String url) {
        synchronized (urlLock) {
            urls.put(id, url);
            urlRequests.finish(id);
            urlLock.notifyAll();
        }
    }

    private String urlFor(String id) {
        synchronized (urlLock) { return urls.get(id); }
    }

    /** One need-urls request per id while a loader waits for a signature. */
    private void requestUrl(String id) {
        if (!urlRequests.begin(id)) return;
        try {
            MainActivity.post(new JSONObject().put("event", "need-urls")
                    .put("ids", new JSONArray(Collections.singletonList(id))).toString());
        } catch (JSONException ignored) { }
    }

    private void resetItem() {
        itemRetries = 0;
        itemErrored = false;
        recoveringId = null;
        manualEnded = false;
        itemStartWall = SystemClock.elapsedRealtime();
    }

    private String currentId() {
        MediaItem item = player.getCurrentMediaItem();
        return item == null ? null : item.mediaId;
    }

    private List<String> playerIds() {
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < player.getMediaItemCount(); i++) ids.add(player.getMediaItemAt(i).mediaId);
        return ids;
    }

    private MediaItem mediaItem(TrackQueue.Item item) {
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .setTitle(item.title.isEmpty() ? "Velocity Music" : item.title)
                .setArtist(item.artist)
                .setAlbumTitle(item.album);
        if (item.durationMs > 0) meta.setDurationMs(item.durationMs);
        if (!item.artwork.isEmpty() && artworkAllowed(item.artwork)) meta.setArtworkUri(Uri.parse(item.artwork));
        byte[] jpeg;
        synchronized (artwork) { jpeg = artwork.get(item.id); }
        if (jpeg != null) meta.setArtworkData(jpeg, MediaMetadata.PICTURE_TYPE_FRONT_COVER);
        return new MediaItem.Builder()
                .setMediaId(item.id)
                .setUri(Uri.parse(TRACK_SCHEME + item.id))
                .setMediaMetadata(meta.build())
                .build();
    }

    private boolean artworkAllowed(String url) {
        return url.startsWith("https://") || (origin.startsWith("http://") && url.startsWith(origin));
    }

    private PendingIntent sessionActivity() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
                PendingIntent.FLAG_IMMUTABLE);
    }

    /** The state packet the WebView mirrors. ack >= the last transport seq. */
    private void publish() {
        if (player == null) return;
        String id = currentId();
        boolean ready = player.getPlayWhenReady();
        int state = player.getPlaybackState();
        boolean playing = player.isPlaying();
        boolean buffering = state == Player.STATE_BUFFERING || (ready && player.isLoading());
        long position = Math.max(0, player.getCurrentPosition());
        long duration = player.getDuration();
        boolean hasNext = player.hasNextMediaItem();
        // A pause inside the last 50 ms of a finite item is the natural end:
        // pauseAtEndOfMediaItems never enters STATE_ENDED on its own.
        boolean ended = state == Player.STATE_ENDED || manualEnded
                || (duration > 0 && !ready && position >= duration - 50 && !hasNext
                        && state == Player.STATE_READY);
        JSONObject packet = new JSONObject();
        try {
            packet.put("event", "state")
                    .put("ack", lastSeq)
                    .put("trackId", id == null ? "" : id)
                    .put("index", player.getCurrentMediaItemIndex())
                    .put("count", player.getMediaItemCount())
                    .put("positionMs", position)
                    .put("durationMs", duration > 0 ? duration : 0)
                    .put("playWhenReady", ready)
                    .put("playing", playing)
                    .put("buffering", buffering)
                    .put("suppressed", ready
                            && player.getPlaybackSuppressionReason() != Player.PLAYBACK_SUPPRESSION_REASON_NONE)
                    .put("ended", ended)
                    .put("repeat", TrackQueue.nameOf(player.getRepeatMode()))
                    .put("shuffle", player.getShuffleModeEnabled())
                    .put("hasNext", hasNext)
                    .put("hasPrevious", player.hasPreviousMediaItem());
            String url = id == null ? null : urlFor(id);
            packet.put("url", url == null ? JSONObject.NULL : url);
            if (!ready) {
                packet.put("pauseReason", pauseCause == PAUSE_FOCUS ? "focus-loss"
                        : pauseCause == PAUSE_NOISY ? "noisy" : "user");
            }
            if (errorNative != null) {
                packet.put("error", new JSONObject().put("code", errorCode)
                        .put("nativeCode", errorNative).put("http", 0).put("message", errorMessage));
                packet.put("errorId", errorSerial);
                errorNative = null;
            }
        } catch (JSONException ignored) {
            return;
        }
        audioLive = playing || buffering;
        MainActivity.post(packet.toString());
        main.removeCallbacks(tick);
        if (ready && state != Player.STATE_ENDED) main.postDelayed(tick, TICK_MS);
    }
}
