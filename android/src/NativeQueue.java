package uk.velocitymusic.app;

import android.net.Uri;
import android.os.*;
import org.json.*;
import java.util.ArrayList;

// A foreground plan is a bounded grant for this exact playback serial.
// All transitions run on the media service looper, even if WebView freezes.
// No account token, arbitrary endpoint or persistent queue is accepted.
final class NativeQueue {
    private final PlaybackService service;
    private final NativePlayer player;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ArrayList<JSONObject> tracks = new ArrayList<>();
    private static long sequence = 1000000000L;
    private long root, serial, ms, duration, lastUpdate;
    private int cursor = -1, failures;
    private boolean repeat, wrap, paused, buffering, closed;
    private final Runnable timeout = () -> {
        if (detached() && !paused) failed();
    };

    NativeQueue(PlaybackService service, NativePlayer player) {
        this.service = service;
        this.player = player;
    }

    boolean detached() { return cursor >= 0; }

    private void clear() {
        handler.removeCallbacks(timeout);
        cursor = -1;
        failures = 0;
        tracks.clear();
    }

    void close() {
        if (detached()) {
            paused = true;
            buffering = false;
            synchronize();
        }
        closed = true;
        clear();
    }

    boolean command(JSONObject packet) {
        String op = packet.optString("op");
        long id = packet.optLong("serial");
        // WebView can finish decoding after the service has taken over.
        // Accept only artwork for the original plan and exact recording.
        if ("cover".equals(op)) {
            if (id == root && packet.optString("jpeg").length() <= 120000) for (JSONObject song : tracks) {
                if (!song.optString("id").equals(packet.optString("id"))) continue;
                try { song.put("jpeg",packet.optString("jpeg")).put("color",packet.optString("color")); }
                catch (JSONException ignored) { }
                if (detached() && song == tracks.get(cursor)) service.acceptCover(song);
            }
            return true;
        }
        if (detached()) {
            if ("adopt".equals(op) && id == serial) {
                // A full lap leaves the React track id unchanged.
                if (repeat || (wrap && cursor == tracks.size()-1)) {
                    handler.removeCallbacks(timeout);
                    cursor = -1;
                    failures = 0;
                    root = id;
                } else clear();
            }
            return true;
        }
        if ("open".equals(op) || ("release".equals(op) && id == player.serial())) {
            clear();
            return false;
        }
        if ("plan".equals(op)) {
            if (id != player.serial()) return true;
            clear();
            JSONArray entries = packet.optJSONArray("entries");
            if (entries == null || entries.length() > 32) return true;
            root = id;
            repeat = packet.optBoolean("repeat");
            wrap = false;
            String origin = service.getPackageName().endsWith(".qa") ? "http://127.0.0.1:43817" : "https://velocitymusic.uk";
            for (int i = 0; i < entries.length(); i++) {
                JSONObject song = entries.optJSONObject(i);
                if (song == null) break;
                String url = song.optString("url"), key = song.optString("id");
                if (!url.startsWith(origin + "/api/stream-proxy?") || url.length() > 6000 || key.isEmpty()) break;
                Uri uri = Uri.parse(url);
                if (!key.equals(uri.getQueryParameter("id")) || uri.getQueryParameter("sig") == null ||
                        uri.getQueryParameter("exp") == null) break;
                tracks.add(song);
            }
            wrap = packet.optBoolean("wrap") && tracks.size() == entries.length();
            return true;
        }
        return false;
    }

    private void open(int index) {
        if (closed || index < 0 || index >= tracks.size()) return;
        cursor = index;
        serial = ++sequence;
        paused = false;
        buffering = true;
        lastUpdate = ms = duration = 0;
        publish();
        handler.removeCallbacks(timeout);
        handler.postDelayed(timeout,45000);
        try {
            player.command(new JSONObject().put("op","open").put("serial",serial)
                    .put("url",tracks.get(index).getString("url")).put("volume",player.volume()));
        } catch (JSONException invalid) { failed(); }
    }

    private void publish() {
        JSONObject song = tracks.get(cursor);
        try {
            song.put("state",paused ? "paused" : buffering ? "buffering" : "playing")
                    .put("position",ms).put("duration",duration).put("artKey",serial);
            service.publish(song);
            lastUpdate = SystemClock.elapsedRealtime();
        } catch (JSONException ignored) { }
    }

    private void failed() {
        handler.removeCallbacks(timeout);
        final long failedSerial = serial;
        if (++failures > 2) {
            paused = true;
            buffering = false;
            player.pause();
            publish();
            return;
        }
        handler.postDelayed(() -> {
            if (detached() && serial == failedSerial && !paused)
                open(failures == 1 || cursor+1 == tracks.size() ? cursor : cursor+1);
        }, 500);
    }

    boolean receive(JSONObject event) {
        if (closed) return !"expired".equals(event.optString("event"));
        final String type = event.optString("event");
        if (!detached()) {
            if (!"ended".equals(type) || MainActivity.foreground() || tracks.isEmpty() ||
                    root != event.optLong("serial") || !PlaybackService.audioActive()) return false;
            open(0);
            return true;
        }
        if (serial != event.optLong("serial")) return true;
        ms = Math.max(0,event.optLong("ms",ms));
        duration = Math.max(0,event.optLong("duration",duration));
        if ("ended".equals(type)) {
            if (!paused) {
                failures = 0;
                if (repeat) open(cursor);
                else if (cursor+1 < tracks.size() || wrap) open((cursor+1) % tracks.size());
                else { paused = true; publish(); }
            }
        } else if ("error".equals(type)) failed();
        else if ("waiting".equals(type)) {
            if (!buffering && !paused) {
                buffering = true;
                handler.removeCallbacks(timeout);
                handler.postDelayed(timeout,45000);
                publish();
            }
        } else if ("playing".equals(type)) {
            handler.removeCallbacks(timeout);
            buffering = false;
            publish();
        } else if ("timeupdate".equals(type)) {
            if (SystemClock.elapsedRealtime()-lastUpdate >= 5000) publish();
        } else if ("seeked".equals(type)) publish();
        return true;
    }

    boolean transport(String action) {
        if (!detached()) {
            if ("nexttrack".equals(action) && !MainActivity.foreground() && !tracks.isEmpty()
                    && root == player.serial() && PlaybackService.audioActive()) {
                open(0);
                return true;
            }
            return false;
        }
        try {
            if ("nexttrack".equals(action)) open(wrap ? (cursor+1) % tracks.size() : cursor+1);
            else if ("previoustrack".equals(action)) open(ms > 3000 ? cursor : Math.max(0,cursor-1));
            else if ("pause".equals(action)) {
                paused = true;
                player.pause();
                handler.removeCallbacks(timeout);
                publish();
            } else if ("play".equals(action)) {
                paused = false;
                if (failures > 2 || buffering || (duration > 0 && ms >= duration)) { failures = 0; open(cursor); }
                else player.command(new JSONObject().put("op","resume").put("serial",serial));
            } else if (action.startsWith("seek:")) {
                player.command(new JSONObject().put("op","seek").put("serial",serial)
                        .put("ms",Long.parseLong(action.substring(5))));
            }
        } catch (JSONException | NumberFormatException invalid) { }
        return true;
    }

    // Do not queue one handoff per song into a frozen page. Only the current
    // serial is synchronized on return and acknowledged before WebView takes over.
    void synchronize() {
        if (!detached() || closed) return;
        JSONObject song = tracks.get(cursor);
        try {
            MainActivity.control(new JSONObject().put("event","handoff").put("from",root).put("serial",serial)
                    .put("id",song.getString("id")).put("url",song.getString("url"))
                    .put("ms",ms).put("duration",duration).put("buffering",buffering).put("paused",paused).toString());
        } catch (JSONException ignored) { }
    }
}
