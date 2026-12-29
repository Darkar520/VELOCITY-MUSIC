package uk.velocitymusic.app;

import org.json.JSONObject;
import org.json.JSONArray;
import org.junit.Test;
import java.util.*;
import static org.junit.Assert.*;

public class StationQueueTest {
    private static final String ORIGIN="https://velocitymusic.uk";
    JSONObject item(String id) throws Exception {
        return new JSONObject().put("id",id).put("title","Title").put("artist","Artist")
                .put("url","/api/stream-proxy?id="+id+"&exp=9000000000&sig=qa");
    }
    StationQueue create() throws Exception {
        JSONObject station=new JSONObject().put("station","s").put("account","u").put("removed",new JSONArray().put("removed"));
        JSONObject plan=new JSONObject().put("radio",new JSONObject().put("station",station).put("grant","privateGrant"))
                .put("items",new JSONArray().put(item("a")).put(item("b")).put(item("c")));
        return new StationQueue(plan);
    }
    @Test public void twoIndependentBatchesAndUserEdits() throws Exception {
        StationQueue q=create();
        for (String id:new String[]{"d","e"}) {
            JSONObject r=new JSONObject().put("station","s").put("batch",id).put("tracks",
                    new JSONArray().put(item("removed")).put(item("b")).put(item(id)));
            Map<String,String> urls=new HashMap<>();
            assertTrue(q.append("a",r,ORIGIN,urls));
            assertEquals(Collections.singleton(id),urls.keySet());
            assertFalse(q.append("a",r,ORIGIN,urls));
            assertFalse(q.append("a",r.put("station","old"),ORIGIN,urls));
        }
        assertEquals(5,q.items.length());
        assertEquals(1,q.index("b"));
        String snapshot=q.snapshot("a",42000).toString();
        assertFalse(snapshot.contains("privateGrant"));
        assertFalse(snapshot.contains("sig="));
    }
    @Test public void appendedRadioItemsNormalizeProxyCoverAndFallbackById() throws Exception {
        StationQueue q = create();
        String inner = "https://lh3.googleusercontent.com/radio=w512";
        JSONObject track = new JSONObject().put("id", "PkiIPzG37vQ").put("title", "Radio")
                .put("artist", "Artist").put("url", "/api/stream-proxy?id=PkiIPzG37vQ&exp=9000000000&sig=qa")
                .put("cover", "/img?u=" + java.net.URLEncoder.encode(inner, java.nio.charset.StandardCharsets.UTF_8) + "&id=PkiIPzG37vQ");
        JSONObject response = new JSONObject().put("station", "s").put("batch", "radio")
                .put("tracks", new JSONArray().put(track));
        assertTrue(q.append("a", response, ORIGIN, new HashMap<>()));
        assertEquals(inner, q.items.getJSONObject(q.index("PkiIPzG37vQ")).optString("artwork"));
    }

    @Test public void appendedRadioItemWithoutCoverFallsBackToHqdefault() throws Exception {
        StationQueue q = create();
        JSONObject track = new JSONObject().put("id", "PkiIPzG37vQ").put("title", "Radio")
                .put("artist", "Artist").put("url", "/api/stream-proxy?id=PkiIPzG37vQ&exp=9000000000&sig=qa");
        JSONObject response = new JSONObject().put("station", "s").put("batch", "nocover")
                .put("tracks", new JSONArray().put(track));
        assertTrue(q.append("a", response, ORIGIN, new HashMap<>()));
        assertEquals("https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg",
                q.items.getJSONObject(q.index("PkiIPzG37vQ")).optString("artwork"));
    }

    @Test public void lateWebViewWindowCannotUndoNativeRefill() throws Exception {
        StationQueue q=create();
        StationQueue previous=create();
        assertTrue(q.accepts(previous));
        JSONObject page=new JSONObject().put("station","s").put("batch","first")
                .put("tracks",new JSONArray().put(item("added")));
        assertTrue(q.append("b",page,ORIGIN,new HashMap<>()));
        assertFalse(q.accepts(previous));
        assertTrue(previous.accepts(q));
        assertFalse(q.append("b",page,ORIGIN,new HashMap<>()));
        assertEquals(1,q.station.getLong("nativePage"));
        assertEquals(3,q.index("added"));
    }

    @Test public void localAdvanceRetainsPendingInOrder() throws Exception {
        StationQueue q=create();
        assertEquals(2,q.plan("a",Collections.singleton("c")).getJSONArray("items").length());
        q.advanceLocal("a","c");
        assertEquals(1,q.index("c"));
        assertEquals(2,q.index("b"));
        assertEquals("b",q.request("c").getJSONArray("pending").getString(0));
    }

    @Test public void windowAdvancesWithoutLosingTheEndOfALongCollection() throws Exception {
        StationQueue q=create();
        for (int i=3;i<760;i++) q.items.put(item("t"+i));
        JSONArray first=q.plan("a",null).getJSONArray("items");
        assertEquals(500,first.length());
        JSONArray next=q.plan("t496",null).getJSONArray("items");
        assertEquals("t759",next.getJSONObject(next.length()-1).getString("id"));
        assertEquals(760,q.items.length());
    }

    @Test public void offlineCycleDoesNotDropDeferredOnlineItems() throws Exception {
        StationQueue q=create();
        Set<String> saved=new HashSet<>(Arrays.asList("a","c"));
        q.advanceLocal("a","c");
        q.borrow("c",saved);
        assertEquals("a",q.plan("c",saved).getJSONArray("items").getJSONObject(1).getString("id"));
        assertEquals("b",q.request("c").getJSONArray("pending").getString(0));
        assertEquals(3,q.items.length());
    }
}
