package uk.velocitymusic.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.Set;

/** Main-thread logical queue. Only the playable projection goes to Media3. */
final class StationQueue {
    final JSONObject station;
    final String id, quality;
    final boolean manual, shuffle;
    final int revision;
    String grant;
    JSONArray items;
    final JSONArray local;
    String lastBatch = "";

    StationQueue(JSONObject plan) throws JSONException {
        JSONObject radio = plan.getJSONObject("radio");
        station = radio.getJSONObject("station");
        id = station.getString("station");
        revision = station.optInt("revision");
        grant = radio.getString("grant");
        quality = radio.optString("quality","high");
        manual = radio.optBoolean("manualOffline");
        shuffle = plan.optBoolean("shuffle");
        items = plan.has("logical") ? plan.getJSONArray("logical") : plan.getJSONArray("items");
        local = plan.optJSONArray("local");
        for (int i=0; i<items.length(); i++) {
            JSONObject item = items.getJSONObject(i);
            item.remove("url");
            String cover = item.optString("artwork", item.optString("cover", ""));
            if (!cover.isEmpty()) item.put("artwork", StreamUrl.normalizeArtwork(cover, item.optString("id", ""), null));
        }
    }

    int index(String current) {
        for (int i=0; i<items.length(); i++)
            if (current.equals(items.optJSONObject(i).optString("id"))) return i;
        return -1;
    }

    // WebView may still be publishing the previous window while Media3 advances.
    // An explicit edit wins over automatic pages, even after a background refill.
    boolean accepts(StationQueue next) {
        if (!id.equals(next.id)) return true;
        if (revision!=next.revision) return next.revision>revision;
        return next.station.optLong("nativePage")>=station.optLong("nativePage");
    }

    JSONObject request(String current) throws JSONException {
        int at = index(current);
        JSONArray history = new JSONArray(), pending = new JSONArray();
        for (int i=Math.max(0,at-199); i<items.length(); i++)
            (i<=at ? history : pending).put(items.getJSONObject(i).getString("id"));
        return new JSONObject().put("station",id).put("quality",quality).put("pending",pending)
                .put("history",history).put("removed",station.optJSONArray("removed"))
                .put("skipped",station.optJSONArray("skipped"));
    }

    JSONObject plan(String current, Set<String> available) throws JSONException {
        JSONArray playable = new JSONArray();
        int at = index(current);
        int start=Math.max(0,Math.min(at-50,items.length()-TrackQueue.MAX_ITEMS));
        for (int i=start; i<items.length() && playable.length()<TrackQueue.MAX_ITEMS; i++) {
            JSONObject item = items.getJSONObject(i);
            if (available==null || i==at || available.contains(item.getString("id"))) playable.put(item);
        }
        return new JSONObject().put("items",playable).put("currentId",current)
                .put("repeat","off").put("shuffle",shuffle && available==null);
    }

    // Move a downloaded selection in front of deferred online items. Their
    // relative order survives both offline advances and reconnection.
    void advanceLocal(String previous, String current) throws JSONException {
        int before=index(previous), after=index(current);
        if (before<0 || after<=before+1) return;
        JSONArray reordered=new JSONArray();
        for (int i=0; i<items.length(); i++) {
            if (i!=after) reordered.put(items.getJSONObject(i));
            if (i==before) reordered.put(items.getJSONObject(after));
        }
        items=reordered;
    }

    void borrow(String current, Set<String> available) throws JSONException {
        for (int i=index(current)+1; i<items.length(); i++)
            if (available.contains(items.getJSONObject(i).getString("id"))) return;
        for (int i=0; local!=null && i<local.length(); i++) {
            JSONObject t=local.getJSONObject(i);
            String key=t.getString("id");
            if (available.contains(key) && index(key)<0) { items.put(t); return; }
        }
        // Rotate the oldest playable entry only after exhausting new choices.
        int at=index(current);
        for (int i=0; i<at; i++) {
            String key=items.getJSONObject(i).getString("id");
            if (!key.equals(current) && available.contains(key)) {
                items.put(items.remove(i));
                return;
            }
        }
    }

    boolean append(String current, JSONObject response, String origin, java.util.Map<String,String> urls) throws JSONException {
        if (!id.equals(response.optString("station")) || lastBatch.equals(response.optString("batch"))) return false;
        int at = index(current);
        if (at<0) return false;
        Set<String> reserved = new HashSet<>();
        JSONArray removed = station.optJSONArray("removed");
        if (removed!=null) for (int i=0;i<removed.length();i++) reserved.add(removed.getString(i));
        for (int i=at; i<items.length(); i++) reserved.add(items.getJSONObject(i).getString("id"));
        JSONArray tracks = response.getJSONArray("tracks"), added=new JSONArray();
        for (int i=0; i<tracks.length() && added.length()<12; i++) {
            JSONObject t=tracks.getJSONObject(i);
            String key=t.getString("id"), url=origin+t.getString("url");
            if (!StreamUrl.sameOrigin(url,origin) || !StreamUrl.signed(url) || !reserved.add(key)) continue;
            urls.put(key,url);
            added.put(new JSONObject().put("id",key).put("title",t.getString("title"))
                    .put("artist",t.getString("artist")).put("artistId",t.optString("artistId"))
                    .put("album",t.optString("album")).put("durationMs",Math.round(t.optDouble("durationSeconds",0)*1000))
                    .put("artwork",StreamUrl.normalizeArtwork(t.optString("cover",t.optString("artworkUrl","")),key,origin)));
        }
        if (added.length()==0) return false;
        JSONArray merged=new JSONArray();
        for (int i=Math.max(0,at-199); i<items.length(); i++) {
            JSONObject t=items.getJSONObject(i);
            if (i>=at || !urls.containsKey(t.getString("id"))) merged.put(t);
        }
        for (int i=0; i<added.length() && merged.length()<TrackQueue.MAX_ITEMS; i++) merged.put(added.get(i));
        items=merged;
        station.put("nativePage",station.optLong("nativePage")+1);
        lastBatch=response.getString("batch");
        grant=response.optString("grant",grant);
        return true;
    }

    JSONObject snapshot(String current,long ms) throws JSONException {
        return new JSONObject().put("station",station).put("currentId",current).put("items",items)
                .put("positionMs",ms).put("ts",System.currentTimeMillis());
    }
}
