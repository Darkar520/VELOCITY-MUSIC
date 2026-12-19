package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/**
 * The Media3 timeline exactly as the WebView planned it: a window around the
 * cursor with progressive signatures. Pure parsing and cursor math; the service
 * owns the player. Values of repeatMode match Player.REPEAT_* (0 off, 1 one,
 * 2 all) without importing media3 here.
 */
final class TrackQueue {
    static final int MAX_ITEMS = 500;
    static final int REPEAT_OFF = 0, REPEAT_ONE = 1, REPEAT_ALL = 2;

    static final class Item {
        final String id;
        final String url; // null: offline copy or a signature still to come
        final String title, artist, album, artwork;
        final long durationMs;

        Item(String id, String url, String title, String artist, String album, String artwork, long durationMs) {
            this.id = id;
            this.url = url;
            this.title = title;
            this.artist = artist;
            this.album = album;
            this.artwork = artwork;
            this.durationMs = durationMs;
        }
    }

    final List<Item> items = new ArrayList<>();
    String currentId;
    int repeatMode = REPEAT_OFF;
    boolean shuffle, pauseAtEnd;

    int indexOf(String id) {
        if (id == null) return -1;
        for (int i = 0; i < items.size(); i++) {
            if (id.equals(items.get(i).id)) return i;
        }
        return -1;
    }

    boolean contains(String id) { return indexOf(id) >= 0; }

    /**
     * Parses a queue plan. Unsigned or foreign entries keep their id (they ask
     * for a signature when Media3 reaches them) but drop the URL, so no
     * arbitrary endpoint is ever handed to the player.
     */
    static TrackQueue parse(JSONObject plan, String origin) throws JSONException {
        TrackQueue queue = new TrackQueue();
        if (plan == null) return queue;
        queue.currentId = plan.optString("currentId", "");
        queue.repeatMode = repeatOf(plan.optString("repeat", "off"));
        queue.shuffle = plan.optBoolean("shuffle");
        queue.pauseAtEnd = plan.optBoolean("pauseAtEnd");
        JSONArray entries = plan.optJSONArray("items");
        if (entries == null) return queue;
        for (int i = 0; i < entries.length() && queue.items.size() < MAX_ITEMS; i++) {
            JSONObject entry = entries.optJSONObject(i);
            if (entry == null) continue;
            String id = entry.optString("id", "");
            if (id.isEmpty()) continue;
            String url = entry.optString("url", "");
            if (url.isEmpty() || !StreamUrl.sameOrigin(url, origin) || !StreamUrl.signed(url)) url = null;
            queue.items.add(new Item(id, url, entry.optString("title", ""),
                    entry.optString("artist", ""), entry.optString("album", ""),
                    entry.optString("artwork", ""), Math.max(0, entry.optLong("durationMs"))));
        }
        return queue;
    }

    static int repeatOf(String name) {
        if ("one".equals(name)) return REPEAT_ONE;
        if ("all".equals(name)) return REPEAT_ALL;
        return REPEAT_OFF;
    }

    static String nameOf(int mode) {
        if (mode == REPEAT_ONE) return "one";
        if (mode == REPEAT_ALL) return "all";
        return "off";
    }

    /**
     * Whether the native timeline must be rebuilt from a newer plan. The
     * window re-centers on every transition, so a naive diff would rebuild
     * (and interrupt) every track: the native timeline only needs a refill
     * when its runway runs dry, when the items right after the cursor change
     * (reorder or removal), or when the plan truncates the queue near the
     * cursor. A plan that does not contain the playing item owns nothing.
     */
    static boolean needsTimeline(java.util.List<String> nativeIds, String playing, java.util.List<String> planIds) {
        if (planIds == null || planIds.isEmpty()) return false;
        if (nativeIds == null || nativeIds.isEmpty() || playing == null) return true;
        int planIndex = planIds.indexOf(playing);
        if (planIndex < 0) return false;
        int nativeIndex = nativeIds.indexOf(playing);
        if (nativeIndex < 0) return true;
        int planAhead = planIds.size() - planIndex - 1;
        int nativeAhead = nativeIds.size() - nativeIndex - 1;
        if (planAhead > nativeAhead && nativeAhead < 32) return true;
        int near = Math.min(8, planAhead);
        for (int i = 1; i <= near; i++) {
            String planned = planIds.get(planIndex + i);
            String nativeId = i <= nativeAhead ? nativeIds.get(nativeIndex + i) : null;
            if (!planned.equals(nativeId)) return true;
        }
        return planAhead < 8 && planAhead != nativeAhead;
    }
}
