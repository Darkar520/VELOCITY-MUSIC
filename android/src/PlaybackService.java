package uk.velocitymusic.app;

import android.app.*;
import android.content.*;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.*;
import org.json.*;

// The service owns the decoder, audio focus and notification.
public final class PlaybackService extends Service {
    private static final String CHANNEL = "playback";
    private static final int ID = 345;
    private static PlaybackService instance; // activity and service use the main looper
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable expire = () -> stopSelf();
    private MediaSession session;
    private NativePlayer player;
    private NativeQueue queue;
    private static final java.util.ArrayDeque<JSONObject> pending = new java.util.ArrayDeque<>();
    private PowerManager.WakeLock cpu;
    private String lastTitle, lastArtist;
    private long lastDuration;
    private long artworkKey;
    private String trackId = "";
    private ArtworkLoader loader;
    private Bitmap artwork;
    private int artworkColor;
    private int lastState = PlaybackState.STATE_NONE;

    static boolean audioActive() {
        return !pending.isEmpty() || (instance != null &&
                (instance.lastState == PlaybackState.STATE_PLAYING || instance.lastState == PlaybackState.STATE_BUFFERING));
    }

    static void update(Context context, String data, boolean visible) {
        if (data == null || data.length() > 140000) return;
        try {
            JSONObject event = new JSONObject(data);
            if (event.has("op")) {
                if (instance != null) instance.command(event);
                else if (visible && pending.size() < 32) {
                    if ("open".equals(event.optString("op"))) {
                        pending.clear();
                        update(context, "{\"state\":\"buffering\"}", true);
                    }
                    pending.add(event);
                }
                return;
            }
            String state = event.getString("state");
            if (instance != null && instance.queue.detached() && !"stop".equals(state)) return;
            if ("stop".equals(state)) {
                pending.clear();
                context.stopService(new Intent(context, PlaybackService.class));
                return;
            }
            if (!"playing".equals(state) && !"buffering".equals(state) && !"paused".equals(state)) return;
            if (instance != null) {
                instance.publish(event);
            } else if (visible && !"paused".equals(state)) {
                // Android may deny a start if the user left during dispatch.
                try {
                    context.startForegroundService(new Intent(context, PlaybackService.class).putExtra("event", data));
                } catch (IllegalStateException denied) { /* try on next visible update */ }
            }
        } catch (JSONException ignored) { }
    }

    @Override public void onCreate() {
        super.onCreate();
        NotificationChannel channel = new NotificationChannel(CHANNEL, "Reproducción", NotificationManager.IMPORTANCE_LOW);
        channel.setSound(null, null);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
        cpu = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VelocityMusic:playback");
        cpu.setReferenceCounted(false);
        player = new NativePlayer(this, () -> {
            handler.removeCallbacks(expire);
            handler.postDelayed(expire, 120000L);
        });
        queue = new NativeQueue(this, player);
        loader = new ArtworkLoader(handler, getPackageName().endsWith(".qa"));
        session = new MediaSession(this, "Velocity Music");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { transport("play"); }
            @Override public void onPause() { transport("pause"); }
            @Override public void onStop() { transport("stop"); }
            @Override public void onSkipToNext() { transport("nexttrack"); }
            @Override public void onSkipToPrevious() { transport("previoustrack"); }
            @Override public void onSeekTo(long ms) { transport("seek:" + Math.max(0, ms)); }
        });
        session.setSessionActivity(openApp());
        session.setActive(true);
        instance = this;
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String data = intent == null ? null : intent.getStringExtra("event");
        if (data != null) {
            try { publish(new JSONObject(data)); } catch (JSONException invalid) { stopSelf(); }
            while (!pending.isEmpty()) command(pending.remove());
        } else if (intent != null && intent.getAction() != null && lastTitle != null) {
            transport(intent.getAction());
        } else stopSelf();
        return START_NOT_STICKY;
    }

    static void synchronizeQueue() {
        if (instance != null) instance.queue.synchronize();
    }

    void nativeEvent(JSONObject packet) {
        if (!queue.receive(packet)) MainActivity.control(packet.toString());
    }

    void interrupted() {
        if (!queue.transport("pause")) MainActivity.control("pause");
    }

    private void command(JSONObject packet) {
        if (!queue.command(packet)) player.command(packet);
    }

    private void transport(String action) {
        if ("stop".equals(action)) {
            player.pause();
            MainActivity.control("stop");
            stopSelf();
        } else if (!queue.transport(action)) {
            if ("pause".equals(action)) player.pause();
            MainActivity.control(action);
        }
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification.Action button(String command, String label, int icon) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(command);
        PendingIntent pending = PendingIntent.getService(this, 0, intent, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, icon), label, pending).build();
    }

    private boolean updateArtwork(JSONObject event) {
        long key = event.optLong("artKey");
        String id = event.optString("id");
        // Adoption changes the native serial to a WebView generation. Keep
        // an already decoded cover across that handoff for the same recording.
        boolean changed = !trackId.equals(id) || (id.isEmpty() && artworkKey != key);
        artworkKey = key;
        if (changed) {
            loader.cancel();
            trackId = id;
            artwork = null;
            artworkColor = Notification.COLOR_DEFAULT;
        }
        if (key == 0 || artwork != null || !event.has("jpeg")) return changed;
        String jpeg = event.optString("jpeg", "");
        if (jpeg.isEmpty() || jpeg.length() > 120000) return changed;
        try {
            byte[] bytes = android.util.Base64.decode(jpeg, android.util.Base64.NO_WRAP);
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
            if (!"image/jpeg".equals(bounds.outMimeType) || bounds.outWidth != bounds.outHeight ||
                    bounds.outWidth < 1 || bounds.outWidth > 384) return changed;
            artwork = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            String color = event.optString("color", "");
            if (color.matches("#[0-9a-fA-F]{6}")) artworkColor = Color.parseColor(color);
        } catch (IllegalArgumentException invalid) { return changed; }
        return changed || artwork != null;
    }

    void acceptCover(JSONObject song) {
        if (artwork == null && trackId.equals(song.optString("id")) &&
                artworkKey == song.optLong("artKey") && updateArtwork(song) && artwork != null) {
            loader.cancel();
            display(true);
        }
    }

    void publish(JSONObject event) {
        String title = event.optString("title", "Velocity Music");
        String artist = event.optString("artist", "");
        long duration = Math.max(0, event.optLong("duration"));
        long position = Math.max(0, event.optLong("position"));
        String name = event.optString("state");
        boolean paused = "paused".equals(name);
        int state = paused ? PlaybackState.STATE_PAUSED : "playing".equals(name)
                ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_BUFFERING;
        boolean changed = updateArtwork(event) || !title.equals(lastTitle) || !artist.equals(lastArtist) || lastDuration != duration;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_STOP;
        session.setPlaybackState(new PlaybackState.Builder().setActions(actions)
                .setState(state, position, state == PlaybackState.STATE_PLAYING ? 1f : 0f).build());
        boolean transition = state != lastState;
        lastTitle = title;
        lastArtist = artist;
        lastDuration = duration;
        lastState = state;
        if (changed || transition) display(changed);
        if (artwork != null) loader.cancel();
        else loader.request(trackId, event.optString("artSource"), bitmap -> {
            artwork = bitmap;
            artworkColor = Bitmap.createScaledBitmap(bitmap,1,1,true).getPixel(0,0);
            display(true);
        });
        // Expire if the renderer stops reporting progress, even during a stalled request.
        if (!paused || transition) {
            handler.removeCallbacks(expire);
            handler.postDelayed(expire, paused ? 30000L : 120000L);
        }
        if (!paused) cpu.acquire(120000L);
        else if (cpu.isHeld()) cpu.release();
    }

    // A delayed bitmap must not rewind the playback clock or renew a wake lock.
    private void display(boolean changed) {
        boolean paused = lastState == PlaybackState.STATE_PAUSED;
        if (changed) {
            MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, lastTitle)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, lastArtist)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, lastDuration);
            if (!trackId.isEmpty()) metadata.putString(MediaMetadata.METADATA_KEY_MEDIA_ID, trackId);
            if (artwork != null) {
                // MediaMetadata.equals ignores bitmaps. Make the transition to
                // an illustrated description observable even with identical text.
                metadata.putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, lastTitle)
                        .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, lastArtist)
                        .putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, artwork)
                        .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork)
                        .putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
            }
            session.setMetadata(metadata.build());
        }
        Notification.Builder notification = new Notification.Builder(this, CHANNEL)
                    .setSmallIcon(R.drawable.ic_music).setContentTitle(lastTitle).setContentText(lastArtist)
                    .setVisibility(Notification.VISIBILITY_PUBLIC)
                    .setContentIntent(openApp()).setOnlyAlertOnce(true).setShowWhen(false)
                    .setOngoing(!paused).setCategory(Notification.CATEGORY_TRANSPORT)
                    .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0,1,2))
                    .addAction(button("previoustrack","Anterior",android.R.drawable.ic_media_previous))
                    .addAction(paused ? button("play","Reproducir",android.R.drawable.ic_media_play)
                            : button("pause","Pausar",android.R.drawable.ic_media_pause))
                    .addAction(button("nexttrack","Siguiente",android.R.drawable.ic_media_next));
        if (artwork != null) notification.setLargeIcon(artwork).setColor(artworkColor).setColorized(true);
        startForeground(ID, notification.build());
    }

    @Override public void onTaskRemoved(Intent task) { MainActivity.control("stop"); stopSelf(); }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() {
        instance = null;
        loader.close();
        pending.clear();
        queue.close();
        player.close();
        handler.removeCallbacks(expire);
        if (cpu.isHeld()) cpu.release();
        session.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
