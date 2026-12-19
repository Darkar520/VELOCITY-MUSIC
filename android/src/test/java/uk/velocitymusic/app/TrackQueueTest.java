package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class TrackQueueTest {
    private static final String ORIGIN = "https://velocitymusic.uk";

    private static JSONObject item(String id, String url) throws org.json.JSONException {
        JSONObject entry = new JSONObject();
        entry.put("id", id);
        if (url != null) entry.put("url", url);
        entry.put("title", "T " + id).put("artist", "A").put("album", "L").put("durationMs", 200000);
        return entry;
    }

    private static JSONObject plan(int count, String currentId) throws org.json.JSONException {
        JSONArray items = new JSONArray();
        for (int i = 0; i < count; i++) {
            String id = "r" + i;
            items.put(item(id, ORIGIN + "/api/stream-proxy?transport=2&id=" + id + "&exp=9999999999&sig=s" + i));
        }
        return new JSONObject().put("items", items).put("currentId", currentId)
                .put("repeat", "all").put("shuffle", false).put("pauseAtEnd", false);
    }

    @Test public void parsesWindowsBeyondTheLegacyPlanLimit() throws Exception {
        TrackQueue queue = TrackQueue.parse(plan(120, "r7"), ORIGIN);
        assertEquals(120, queue.items.size()); // legacy MediaPlayer capped at 32
        assertEquals(7, queue.indexOf("r7"));
        assertEquals("r7", queue.currentId);
        assertEquals(TrackQueue.REPEAT_ALL, queue.repeatMode);
        assertFalse(queue.pauseAtEnd);
    }

    @Test public void capsOversizedPlansAndKeepsTheHead() throws Exception {
        TrackQueue queue = TrackQueue.parse(plan(600, "r0"), ORIGIN);
        assertEquals(TrackQueue.MAX_ITEMS, queue.items.size());
        assertEquals("r0", queue.items.get(0).id);
    }

    @Test public void repeatModesAndPauseAtEnd() throws Exception {
        assertEquals(TrackQueue.REPEAT_ONE, TrackQueue.repeatOf("one"));
        assertEquals(TrackQueue.REPEAT_ALL, TrackQueue.repeatOf("all"));
        assertEquals(TrackQueue.REPEAT_OFF, TrackQueue.repeatOf("off"));
        assertEquals(TrackQueue.REPEAT_OFF, TrackQueue.repeatOf("bogus"));
        JSONObject stop = plan(2, "r0").put("repeat", "off").put("pauseAtEnd", true);
        TrackQueue queue = TrackQueue.parse(stop, ORIGIN);
        assertTrue(queue.pauseAtEnd);
        assertEquals(TrackQueue.REPEAT_OFF, queue.repeatMode);
    }

    @Test public void timelineRebuildOnlyWhenThePlanReallyNeedsIt() {
        java.util.List<String> nativeIds = java.util.Arrays.asList("a", "b", "c", "d");
        // An empty native timeline fills from any plan.
        assertTrue(TrackQueue.needsTimeline(java.util.Collections.emptyList(), "a", nativeIds));
        assertFalse(TrackQueue.needsTimeline(java.util.Collections.emptyList(), "a", java.util.Collections.emptyList()));
        // The plan does not own the native item: native keeps control.
        assertFalse(TrackQueue.needsTimeline(nativeIds, "a", java.util.Arrays.asList("x", "y")));
        // Same window, same cursor: no rebuild.
        assertFalse(TrackQueue.needsTimeline(nativeIds, "a", nativeIds));
        // Items right after the cursor changed: rebuild.
        assertTrue(TrackQueue.needsTimeline(nativeIds, "a", java.util.Arrays.asList("a", "x", "c", "d")));
        // The queue was truncated near the cursor: rebuild.
        assertTrue(TrackQueue.needsTimeline(nativeIds, "a", java.util.Arrays.asList("a", "b")));
        // Full runway: the native timeline keeps playing without a rebuild.
        java.util.List<String> deep = new java.util.ArrayList<>();
        for (int i = 0; i < 500; i++) deep.add("t" + i);
        assertFalse(TrackQueue.needsTimeline(deep, "t50", deep));
        // Runway runs dry while the plan still has items ahead: refill.
        java.util.List<String> shortNative = deep.subList(50, 82); // cursor t50, 31 ahead
        assertTrue(TrackQueue.needsTimeline(shortNative, "t50", deep));
        // Starting on the last track must still pull in items before the cursor.
        assertTrue(TrackQueue.needsTimeline(java.util.Collections.singletonList("t12"), 0, "t12",
                java.util.Arrays.asList("t1", "t2", "t3", "t12")));
        // Deleting an item beyond +8 must trigger sync instead of leaving a ghost.
        java.util.List<String> deletedFar = new java.util.ArrayList<>(deep.subList(0, 20));
        java.util.List<String> nativeFar = new java.util.ArrayList<>(deletedFar);
        deletedFar.remove(15);
        assertTrue(TrackQueue.needsTimeline(nativeFar, 0, "t0", deletedFar));
        // Reordering before the cursor must trigger sync.
        assertTrue(TrackQueue.needsTimeline(java.util.Arrays.asList("a", "b", "c", "d"), 3, "d",
                java.util.Arrays.asList("b", "a", "c", "d")));
        // Duplicate ids use nativeIndex and neighbor context.
        java.util.List<String> dupNative = java.util.Arrays.asList("A", "B", "A", "C");
        java.util.List<String> dupSame = java.util.Arrays.asList("A", "B", "A", "C");
        java.util.List<String> dupChanged = java.util.Arrays.asList("A", "B", "A", "D");
        assertEquals(2, TrackQueue.findAnchorIndex(dupNative, 2, "A", dupSame));
        assertFalse(TrackQueue.needsTimeline(dupNative, 2, "A", dupSame));
        assertTrue(TrackQueue.needsTimeline(dupNative, 2, "A", dupChanged));
    }

    @Test public void repeatNamesRoundTrip() {
        assertEquals("off", TrackQueue.nameOf(TrackQueue.repeatOf("off")));
        assertEquals("one", TrackQueue.nameOf(TrackQueue.repeatOf("one")));
        assertEquals("all", TrackQueue.nameOf(TrackQueue.repeatOf("all")));
    }

    @Test public void mixedOfflineQueueKeepsIdsButDropsUnsafeUrls() throws Exception {
        JSONArray items = new JSONArray();
        items.put(item("signed", ORIGIN + "/api/stream-proxy?transport=2&id=signed&exp=9999999999&sig=s"));
        items.put(item("offline", null));
        items.put(item("foreign", "https://cdn.example/audio.mp4"));
        items.put(item("unsigned", ORIGIN + "/api/stream-proxy?transport=2&id=unsigned"));
        items.put(new JSONObject().put("title", "no id"));
        JSONObject plan = new JSONObject().put("items", items).put("currentId", "offline");
        TrackQueue queue = TrackQueue.parse(plan, ORIGIN);
        assertEquals(4, queue.items.size());
        assertNotNull(queue.items.get(0).url);
        assertNull(queue.items.get(1).url); // plays from the offline copy
        assertNull(queue.items.get(2).url); // never handed to the player
        assertNull(queue.items.get(3).url); // asks for a signature when reached
        assertTrue(queue.contains("offline"));
        assertFalse(queue.contains("missing"));
        assertEquals(-1, queue.indexOf("missing"));
    }
}
