package uk.velocitymusic.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.os.Handler;
import android.os.Looper;
import androidx.media3.common.Player;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One owner for native replenishment. All queue mutations occur on the player looper. */
final class StationController {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService http = Executors.newFixedThreadPool(2);
    private final ConnectivityManager network;
    private final SharedPreferences snapshots;
    private final Player player;
    private final PlaybackCoordinator coordinator;
    private final OfflineStore files;
    private final PlaybackService.Sources sources;
    private final String origin;
    private final Runnable changed;
    private StationQueue queue;
    private String cursor="";
    private boolean offline, dirty, loading, closed;
    private int failures;
    private long retryAt, savedAt;
    private final Runnable check = this::check;

    StationController(Context app,Player player,PlaybackCoordinator coordinator,OfflineStore files,
                      PlaybackService.Sources sources,String origin,Runnable changed) {
        this.player=player;
        this.coordinator=coordinator;
        this.files=files;
        this.sources=sources;
        this.origin=origin;
        this.changed=changed;
        network=app.getSystemService(ConnectivityManager.class);
        snapshots=app.getSharedPreferences("station-v1",Context.MODE_PRIVATE);
    }

    boolean install(JSONObject plan) throws JSONException {
        StationQueue next=plan.optJSONObject("radio")!=null ? new StationQueue(plan) : null;
        if (next!=null && queue!=null && !queue.accepts(next)) return false;
        if (queue==null || next==null || !queue.id.equals(next.id)) {
            failures=0;
            retryAt=0;
            cursor="";
        } else {
            next.lastBatch=queue.lastBatch;
        }
        queue=next;
        dirty=true;
        savedAt=0;
        offline=false;
        schedule();
        return true;
    }

    void schedule() {
        main.removeCallbacks(check);
        if (!closed && queue!=null) main.post(check);
    }

    private boolean disconnected() {
        if (queue.manual) return true;
        NetworkCapabilities caps=network.getNetworkCapabilities(network.getActiveNetwork());
        return caps==null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    void restore(String account) throws JSONException {
        if (account.isEmpty() || player.getCurrentMediaItem()!=null) return;
        String raw=snapshots.getString(account,null);
        if (raw!=null) MainActivity.post(new JSONObject(raw).put("event","station-saved").toString());
    }

    void clear() {
        main.removeCallbacks(check);
        queue=null;
        cursor="";
    }

    void signOut() {
        clear();
        snapshots.edit().clear().apply();
    }

    void decorate(JSONObject state, boolean force) throws JSONException {
        if (queue==null || (!dirty && !force)) return;
        String id=state.optString("trackId");
        if (queue.index(id)<0) return;
        state.put("radio",queue.snapshot(id,player.getCurrentPosition()));
        dirty=false;
    }

    private void persist() throws JSONException {
        if (queue==null || queue.index(cursor)<0) return;
        snapshots.edit().putString(queue.station.getString("account"),
                queue.snapshot(cursor,player.getCurrentPosition()).toString()).apply();
        savedAt=System.currentTimeMillis();
    }

    private void check() {
        if (closed || queue==null) return;
        String id=coordinator.activeTrackId();
        if (id==null || queue.index(id)<0) return;
        try {
            boolean transition=!id.equals(cursor);
            if (transition && offline) queue.advanceLocal(cursor,id);
            cursor=id;
            boolean down=disconnected();
            boolean shift=transition && queue.items.length()>TrackQueue.MAX_ITEMS &&
                    player.getMediaItemCount()-player.getCurrentMediaItemIndex()<=5;
            if (down!=offline || (down && transition) || shift) {
                offline=down;
                Set<String> available=down ? new HashSet<>(files.index()) : null;
                if (down) queue.borrow(id,available);
                else retryAt=0;
                updateTimeline(available);
            }
            long now=System.currentTimeMillis();
            if (transition || dirty || now-savedAt>=6000 || !player.getPlayWhenReady()) persist();
            if (!canContinue()) return;
            if (!offline && !loading && now>=retryAt && queue.items.length()-queue.index(id)<=5)
                request(queue,queue.request(id).toString());
            main.removeCallbacks(check);
            main.postDelayed(check,offline ? 2500 : 6000);
        } catch (JSONException invalid) { queue=null; }
    }

    private boolean canContinue() {
        return player.getPlayWhenReady()
                && player.getPlaybackSuppressionReason()==Player.PLAYBACK_SUPPRESSION_REASON_NONE;
    }

    private void updateTimeline(Set<String> available) throws JSONException {
        boolean ended=player.getPlaybackState()==Player.STATE_ENDED;
        dirty=true;
        coordinator.applyQueue(queue.plan(cursor,available));
        if (ended && canContinue() && player.hasNextMediaItem()) coordinator.next();
        changed.run();
    }

    private void request(StationQueue target,String body) {
        loading=true;
        String ticket=target.grant;
        http.execute(()->{
            JSONObject response=post(ticket,body);
            main.post(()->{
                loading=false;
                if (closed || queue==null || !canContinue()) return;
                if (queue!=target || disconnected()) {
                    schedule();
                    return;
                }
                try {
                    String current=coordinator.activeTrackId();
                    if (current==null || queue.index(current)<0) return;
                    HashMap<String,String> urls=new HashMap<>();
                    if (response!=null && queue.append(current,response,origin,urls)) {
                        urls.forEach(sources::put);
                        cursor=current;
                        retryAt=0;
                        failures=0;
                        updateTimeline(null);
                        persist();
                    } else {
                        failures=Math.min(5,failures+1);
                        retryAt=System.currentTimeMillis()+(1000L<<failures);
                    }
                    schedule();
                } catch (JSONException invalid) { retryAt=System.currentTimeMillis()+30000; }
            });
        });
    }

    void renew(String id) {
        if (closed || queue==null || disconnected()) return;
        int i=queue.index(id);
        if (i<0) return;
        try {
            StationQueue target=queue;
            JSONObject item=queue.items.getJSONObject(i);
            String body=new JSONObject().put("station",queue.id).put("quality",queue.quality)
                    .put("renew",new JSONObject().put("id",id).put("artist",item.optString("artist"))
                            .put("title",item.optString("title")).put("durationSeconds",item.optLong("durationMs")/1000.0)).toString();
            String ticket=queue.grant;
            http.execute(()->{
                JSONObject result=post(ticket,body);
                if (result==null) return;
                String url=origin+result.optString("url");
                main.post(()->{
                    if (!closed && queue==target && StreamUrl.sameOrigin(url,origin) && StreamUrl.signed(url)) sources.put(id,url);
                });
            });
        } catch (JSONException ignored) { }
    }

    private JSONObject post(String grant,String body) {
        HttpURLConnection connection=null;
        try {
            connection=(HttpURLConnection)new URL(origin+"/api/radio/continue").openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(24000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type","application/json");
            connection.setRequestProperty("Authorization","Bearer "+grant);
            connection.setDoOutput(true);
            try (OutputStream out=connection.getOutputStream()) { out.write(body.getBytes(StandardCharsets.UTF_8)); }
            if (connection.getResponseCode()!=200) return null;
            try (BufferedReader in=new BufferedReader(new InputStreamReader(connection.getInputStream(),StandardCharsets.UTF_8))) {
                StringBuilder text=new StringBuilder();
                char[] buf=new char[4096];
                int n;
                while ((n=in.read(buf))!=-1) {
                    if (text.length()+n>512000) return null;
                    text.append(buf,0,n);
                }
                return new JSONObject(text.toString());
            }
        } catch (Exception unavailable) { return null; }
        finally { if (connection!=null) connection.disconnect(); }
    }

    void close() {
        closed=true;
        main.removeCallbacks(check);
        http.shutdownNow();
    }
}
