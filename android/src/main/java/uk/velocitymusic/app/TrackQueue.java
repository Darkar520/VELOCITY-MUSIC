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

        boolean sameMetadata(Item other) {
            return other != null
                    && title.equals(other.title)
                    && artist.equals(other.artist)
                    && album.equals(other.album)
                    && artwork.equals(other.artwork)
                    && durationMs == other.durationMs;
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
     * Finds the index of {@code playing} in {@code planIds} that best aligns
     * with {@code nativeIndex} inside {@code nativeIds}. When an id appears
     * multiple times in a queue, matching neighbor context (and falling back to
     * nearest index) prevents jumping the cursor to an earlier duplicate.
     */
    static int findAnchorIndex(List<String> nativeIds, int nativeIndex, String playing, List<String> planIds) {
        if (playing == null || planIds == null || planIds.isEmpty()) return -1;
        int best = -1;
        int bestScore = -1;
        int bestDist = Integer.MAX_VALUE;
        for (int i = 0; i < planIds.size(); i++) {
            if (!playing.equals(planIds.get(i))) continue;
            int score = 0;
            if (nativeIds != null && nativeIndex >= 0 && nativeIndex < nativeIds.size()) {
                for (int d = 1; d <= 3; d++) {
                    if (nativeIndex - d >= 0 && i - d >= 0
                            && nativeIds.get(nativeIndex - d).equals(planIds.get(i - d))) {
                        score += (4 - d);
                    }
                    if (nativeIndex + d < nativeIds.size() && i + d < planIds.size()
                            && nativeIds.get(nativeIndex + d).equals(planIds.get(i + d))) {
                        score += (4 - d);
                    }
                }
            }
            int dist = nativeIndex >= 0 ? Math.abs(i - nativeIndex) : i;
            if (score > bestScore || (score == bestScore && dist < bestDist)) {
                bestScore = score;
                bestDist = dist;
                best = i;
            }
        }
        return best;
    }

    static boolean needsTimeline(List<String> nativeIds, String playing, List<String> planIds) {
        int nativeIndex = (nativeIds == null || playing == null) ? -1 : nativeIds.indexOf(playing);
        return needsTimeline(nativeIds, nativeIndex, playing, planIds);
    }

    /**
     * Exact structural check both before and after the active cursor. Because
     * PlaybackCoordinator mutates only the prefix and suffix around the active
     * item, keeping both sides synchronized is non-destructive and cheap.
     * A plan that does not contain the playing item owns nothing.
     */
    static boolean needsTimeline(List<String> nativeIds, int nativeIndex, String playing, List<String> planIds) {
        if (planIds == null || planIds.isEmpty()) return false;
        if (nativeIds == null || nativeIds.isEmpty() || playing == null) return true;
        int resolvedNative = nativeIndex;
        if (resolvedNative < 0 || resolvedNative >= nativeIds.size() || !playing.equals(nativeIds.get(resolvedNative))) {
            resolvedNative = nativeIds.indexOf(playing);
        }
        if (resolvedNative < 0) return true;
        int planIndex = findAnchorIndex(nativeIds, resolvedNative, playing, planIds);
        if (planIndex < 0) return false;
        return !nativeIds.equals(planIds) || resolvedNative != planIndex;
    }
}
