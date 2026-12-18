package uk.velocitymusic.app;

import android.app.*;
import android.content.*;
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
    private static final java.util.ArrayDeque<JSONObject> pending = new java.util.ArrayDeque<>();
    private PowerManager.WakeLock cpu;
    private String lastTitle, lastArtist;
    private long lastDuration;
    private int lastState = PlaybackState.STATE_NONE;

    static void update(Context context, String data, boolean visible) {
        if (data == null || data.length() > 140000) return;
        try {
            JSONObject event = new JSONObject(data);
            if (event.has("op")) {
                if (instance != null) instance.player.command(event);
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
        session = new MediaSession(this, "Velocity Music");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { MainActivity.control("play"); }
            @Override public void onPause() { player.pause(); MainActivity.control("pause"); }
            @Override public void onStop() { MainActivity.control("stop"); stopSelf(); }
            @Override public void onSkipToNext() { MainActivity.control("nexttrack"); }
            @Override public void onSkipToPrevious() { MainActivity.control("previoustrack"); }
            @Override public void onSeekTo(long ms) { MainActivity.control("seek:" + Math.max(0, ms)); }
        });
        session.setSessionActivity(openApp());
        session.setActive(true);
        instance = this;
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        String data = intent == null ? null : intent.getStringExtra("event");
        if (data != null) {
            try { publish(new JSONObject(data)); } catch (JSONException invalid) { stopSelf(); }
            while (!pending.isEmpty()) player.command(pending.remove());
        } else if (intent != null && intent.getAction() != null && lastTitle != null) {
            MainActivity.control(intent.getAction());
        } else stopSelf();
        return START_NOT_STICKY;
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification.Action button(String command, String label, int icon) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(command);
        PendingIntent pending = PendingIntent.getService(this, 0, intent, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(android.graphics.drawable.Icon.createWithResource(this, icon), label, pending).build();
    }

    private void publish(JSONObject event) {
        String title = event.optString("title", "Velocity Music");
        String artist = event.optString("artist", "");
        long duration = Math.max(0, event.optLong("duration"));
        long position = Math.max(0, event.optLong("position"));
        String name = event.optString("state");
        boolean paused = "paused".equals(name);
        int state = paused ? PlaybackState.STATE_PAUSED : "playing".equals(name)
                ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_BUFFERING;
        boolean changed = !title.equals(lastTitle) || !artist.equals(lastArtist) || lastDuration != duration;
        if (changed) {
            session.setMetadata(new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, duration).build());
        }
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
                | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SKIP_TO_NEXT
                | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_STOP;
        session.setPlaybackState(new PlaybackState.Builder().setActions(actions)
                .setState(state, position, state == PlaybackState.STATE_PLAYING ? 1f : 0f).build());
        if (changed || state != lastState) {
            Notification notification = new Notification.Builder(this, CHANNEL)
                    .setSmallIcon(R.drawable.ic_music).setContentTitle(title).setContentText(artist)
                    .setContentIntent(openApp()).setOnlyAlertOnce(true).setShowWhen(false)
                    .setOngoing(!paused).setCategory(Notification.CATEGORY_TRANSPORT)
                    .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0,1,2))
                    .addAction(button("previoustrack","Anterior",android.R.drawable.ic_media_previous))
                    .addAction(paused ? button("play","Reproducir",android.R.drawable.ic_media_play)
                            : button("pause","Pausar",android.R.drawable.ic_media_pause))
                    .addAction(button("nexttrack","Siguiente",android.R.drawable.ic_media_next)).build();
            startForeground(ID, notification);
        }
        // Expire if the renderer stops reporting progress, even during a stalled request.
        if (!paused || state != lastState) {
            handler.removeCallbacks(expire);
            handler.postDelayed(expire, paused ? 30000L : 120000L);
        }
        if (!paused) cpu.acquire(120000L);
        else if (cpu.isHeld()) cpu.release();
        lastTitle = title;
        lastArtist = artist;
        lastDuration = duration;
        lastState = state;
    }

    @Override public void onTaskRemoved(Intent task) { MainActivity.control("stop"); stopSelf(); }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onDestroy() {
        instance = null;
        pending.clear();
        player.close();
        handler.removeCallbacks(expire);
        if (cpu.isHeld()) cpu.release();
        session.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
