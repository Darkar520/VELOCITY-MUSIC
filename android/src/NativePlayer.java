package uk.velocitymusic.app;

import android.content.*;
import android.media.*;
import android.net.Uri;
import android.os.*;
import android.util.Base64;
import java.io.*;
import org.json.*;

// All callbacks run on the service looper. A released MediaPlayer can never
// advance the next item. Bytes for signed streams go directly to Android.
final class NativePlayer {
    private final PlaybackService context;
    private final AudioManager audio;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build();
    private final AudioFocusRequest focus;
    private final String origin;
    private final Runnable heartbeat;
    private MediaPlayer player;
    private FileOutputStream output;
    private File temporary;
    private long serial, offset, bytes;
    private float volume;
    private boolean playingRequested, prepared, hasFocus, buffering;

    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(i.getAction())) interrupt();
        }
    };
    private final Runnable tick = new Runnable() {
        public void run() {
            if (player == null || !prepared || !playingRequested) return;
            if (player.isPlaying() && !buffering) heartbeat.run();
            report("timeupdate");
            handler.postDelayed(this, 500);
        }
    };

    NativePlayer(PlaybackService context, Runnable heartbeat) {
        this.context = context;
        this.heartbeat = heartbeat;
        origin = context.getPackageName().endsWith(".qa") ? "http://127.0.0.1:43817" : "https://velocitymusic.uk";
        audio = context.getSystemService(AudioManager.class);
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(change -> {
                    if (change < 0) interrupt();
                }, handler).setWillPauseWhenDucked(true).build();
        IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(noisy, filter, Context.RECEIVER_NOT_EXPORTED);
        else context.registerReceiver(noisy, filter);
        temporary = new File(context.getCacheDir(), "current-audio.tmp");
        temporary.delete();
    }

    private void report(String event) {
        try {
            JSONObject message = new JSONObject().put("event",event).put("serial",serial);
            if (prepared && player != null) {
                message.put("ms", Math.max(0,player.getCurrentPosition()));
                message.put("duration",player.getDuration());
            }
            context.nativeEvent(message);
        } catch (JSONException | IllegalStateException ignored) { }
    }

    long serial() { return serial; }
    float volume() { return volume; }

    void command(JSONObject event) {
        long id = event.optLong("serial",-1);
        String op = event.optString("op");
        if (id <= 0 || (id != serial && !"open".equals(op))) return;
        try {
            switch (op) {
                case "open":
                    release();
                    serial = id;
                    volume = level(event);
                    offset = Math.max(0, event.optLong("ms"));
                    playingRequested = true;
                    String url = event.getString("url");
                    if ("offline".equals(url)) {
                        bytes = 0;
                        output = new FileOutputStream(temporary);
                    } else {
                        Uri uri = Uri.parse(url);
                        if (!url.startsWith(origin + "/api/stream-proxy?") || !"/api/stream-proxy".equals(uri.getEncodedPath())
                                || uri.getQueryParameter("sig") == null || uri.getQueryParameter("exp") == null)
                            throw new IOException("Invalid audio path");
                        prepare(url);
                    }
                    break;
                case "chunk":
                    if (output == null) return;
                    byte[] block = Base64.decode(event.getString("data"), Base64.NO_WRAP);
                    bytes += block.length;
                    if (bytes > 256L * 1024 * 1024) throw new IOException("Oversized track");
                    output.write(block);
                    if (event.optBoolean("last")) {
                        output.close();
                        output = null;
                        prepare(null);
                    } else report("chunk");
                    break;
                case "pause": pause(); break;
                case "resume": playingRequested = true; start(); break;
                case "seek":
                    offset = Math.max(0, event.optLong("ms"));
                    if (prepared) player.seekTo(offset, MediaPlayer.SEEK_CLOSEST);
                    break;
                case "volume":
                    volume = level(event);
                    if (prepared) player.setVolume(volume,volume);
                    break;
                case "release": release(); break;
            }
        } catch (IOException | JSONException | RuntimeException invalid) { fail(); }
    }

    private float level(JSONObject event) {
        return (float)Math.max(0, Math.min(1, event.optDouble("volume",1)));
    }

    private void prepare(String url) throws IOException {
        MediaPlayer p = player = new MediaPlayer();
        p.setAudioAttributes(attrs);
        p.setWakeMode(context, PowerManager.PARTIAL_WAKE_LOCK);
        p.setOnPreparedListener(mp -> {
            if (player != mp) return;
            prepared = true;
            report("prepared");
            if (offset > 0) mp.seekTo(offset, MediaPlayer.SEEK_CLOSEST);
            start();
        });
        p.setOnSeekCompleteListener(mp -> { if (player == mp) report("seeked"); });
        p.setOnCompletionListener(mp -> {
            if (player != mp || !playingRequested) return;
            handler.removeCallbacks(tick);
            playingRequested = false;
            report("ended");
        });
        p.setOnInfoListener((mp, what, extra) -> {
            if (mp != player || !prepared || !playingRequested) return false;
            if (what == MediaPlayer.MEDIA_INFO_BUFFERING_START) {
                buffering = true;
                report("waiting");
            } else if (what == MediaPlayer.MEDIA_INFO_BUFFERING_END) {
                buffering = false;
                report("playing");
            }
            return false;
        });
        p.setOnErrorListener((mp, what, extra) -> {
            if (player == mp) fail();
            return true;
        });
        if (url != null) p.setDataSource(url);
        else {
            try (FileInputStream in = new FileInputStream(temporary)) { p.setDataSource(in.getFD()); }
            temporary.delete();
        }
        p.prepareAsync();
    }

    private void start() {
        if (!prepared || !playingRequested) return;
        if (!hasFocus) hasFocus = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        if (!hasFocus) { interrupt(); return; }
        player.setVolume(volume,volume);
        player.start();
        report("playing");
        handler.removeCallbacks(tick);
        handler.post(tick);
    }

    private void interrupt() {
        if (!playingRequested) return;
        pause();
        context.interrupted();
    }

    void pause() {
        playingRequested = false;
        handler.removeCallbacks(tick);
        if (prepared && player.isPlaying()) player.pause();
        if (hasFocus) audio.abandonAudioFocusRequest(focus);
        hasFocus = false;
    }

    private void fail() {
        prepared = false;
        report("error");
        release();
    }

    private void release() {
        prepared = buffering = false;
        pause();
        if (player != null) { player.release(); player = null; }
        if (output != null) {
            try { output.close(); } catch (IOException ignored) { }
            output = null;
        }
        temporary.delete();
    }

    void close() {
        if (serial > 0) report("expired");
        release();
        context.unregisterReceiver(noisy);
    }
}
