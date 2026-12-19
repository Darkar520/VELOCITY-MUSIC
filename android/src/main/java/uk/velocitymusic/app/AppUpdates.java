package uk.velocitymusic.app;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.*;
import android.content.pm.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.webkit.*;
import java.io.*;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.*;
import org.json.*;

// The web client selects a release, never a URL, file, package or installer.
// Only Android's DownloadManager owns the transfer, even across process death.
final class AppUpdates {
    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();
    private static final String MIME = "application/vnd.android.package-archive";
    // WORK is static: a strong Activity reference here would leak the whole
    // activity through every queued task, so only a weak ref may travel.
    private final java.lang.ref.WeakReference<Activity> ownerRef;
    private final String origin;
    private final SharedPreferences prefs;
    private final DownloadManager downloads;
    private final Handler main = new Handler(Looper.getMainLooper());
    private WebMessagePort port;
    private boolean resumed;
    private final Runnable poll = () -> run("status", null);

    AppUpdates(Activity owner, String origin) {
        this.ownerRef = new java.lang.ref.WeakReference<>(owner);
        this.origin = origin;
        prefs = owner.getSharedPreferences("apk-updates", Context.MODE_PRIVATE);
        downloads = owner.getSystemService(DownloadManager.class);
    }

    void connect(WebView web) {
        WebMessagePort[] pair = web.createWebMessageChannel();
        port = pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                String data = message.getData();
                if (sender != port || data == null || data.length() > 512) return;
                try {
                    JSONObject cmd = new JSONObject(data);
                    String op = cmd.getString("op");
                    if ("status".equals(op) || (resumed && ("download".equals(op) ||
                            "install".equals(op) || "cancel".equals(op)))) run(op, cmd);
                } catch (JSONException invalid) { /* unknown protocol */ }
            }
        });
        web.postWebMessage(new WebMessage("velocity-update-v1", new WebMessagePort[]{pair[1]}), Uri.parse(origin));
        if (resumed) run("status", null);
    }

    void disconnect() {
        main.removeCallbacks(poll);
        if (port != null) port.close();
        port = null;
    }

    void pause() { resumed = false; main.removeCallbacks(poll); }
    void resume() { resumed = true; if (port != null) run("status", null); }

    private void run(String op, JSONObject cmd) {
        WebMessagePort source = port;
        main.removeCallbacks(poll);
        WORK.execute(() -> {
            try {
                Activity activity = ownerRef.get();
                if (activity == null) return;
                if ("cancel".equals(op)) clear();
                if ("download".equals(op) && !prefs.contains("id")) enqueue(cmd, activity);
                inspect(source, "install".equals(op), activity);
            } catch (Exception failure) {
                try { clear(); } catch (RuntimeException ignored) { }
                report(source, "error", "", 0, null);
            }
        });
    }

    private void clear() {
        long id = prefs.getLong("id", -1);
        prefs.edit().clear().commit();
        if (id >= 0) downloads.remove(id);
    }

    private static int code(String name) throws IOException {
        if (!name.matches("[1-9][0-9]{0,2}([.](0|[1-9][0-9]{0,2})){2}")) throw new IOException();
        String[] v = name.split("[.]");
        return Integer.parseInt(v[0])*1000000 + Integer.parseInt(v[1])*1000 + Integer.parseInt(v[2]);
    }

    private void enqueue(JSONObject cmd, Activity activity) throws Exception {
        String name = cmd.getString("version"), hash = cmd.getString("sha256");
        long bytes = cmd.getLong("size");
        PackageInfo installed = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        if (code(name) <= installed.versionCode || !hash.matches("[a-f0-9]{64}") ||
                bytes < 1 || bytes > 100000000) throw new IOException();
        String filename = "Velocity-Music-" + name + ".apk";
        boolean wifi = cmd.getBoolean("wifi");
        DownloadManager.Request request = new DownloadManager.Request(Uri.parse(origin + "/downloads/" + filename))
                .setTitle("Velocity Music " + name).setMimeType(MIME)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                .setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, filename);
        if (wifi) request.setAllowedNetworkTypes(DownloadManager.Request.NETWORK_WIFI).setAllowedOverMetered(false);
        File file = archive(activity, name);
        if (file.exists() && !file.delete()) throw new IOException();
        long id = downloads.enqueue(request);
        prefs.edit().putLong("id", id).putString("version", name).putString("sha256", hash)
                .putLong("size", bytes).putBoolean("wifi", wifi).commit();
    }

    private File archive(Activity activity, String version) throws IOException {
        File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) throw new IOException();
        return new File(dir, "Velocity-Music-" + version + ".apk");
    }

    private void inspect(WebMessagePort source, boolean install, Activity activity) throws Exception {
        long id = prefs.getLong("id", -1);
        String name = prefs.getString("version", "");
        if (id >= 0 && code(name) <= activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionCode) {
            clear();
            id = -1;
        }
        if (id < 0) { report(source, "idle", "", 0, null); return; }
        try (Cursor row = downloads.query(new DownloadManager.Query().setFilterById(id))) {
            if (row == null || !row.moveToFirst()) throw new IOException();
            int status = row.getInt(row.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            long done = row.getLong(row.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            long size = prefs.getLong("size", 0);
            if (status == DownloadManager.STATUS_FAILED || done > size) throw new IOException();
            if (status != DownloadManager.STATUS_SUCCESSFUL) {
                report(source, status == DownloadManager.STATUS_PAUSED ? "waiting" : "downloading",
                        name, (int)Math.max(0, Math.min(99, 100*done/size)), null);
                return;
            }
        }
        // Revalidate the exact archive on every install attempt, including after Settings.
        if (!verified(activity, name)) {
            clear();
            report(source, "invalid", name, 0, null);
            return;
        }
        Uri uri = downloads.getUriForDownloadedFile(id);
        if (uri == null || !"content".equals(uri.getScheme())) throw new IOException();
        report(source, "ready", name, 100, install ? uri : null);
    }

    private static Signature[] signers(PackageInfo info) {
        // GET_SIGNATURES on newer APIs and stripped archives both yield null
        // signing info; a null dereference here would kill the install flow.
        if (Build.VERSION.SDK_INT >= 28) {
            return info.signingInfo == null ? new Signature[0] : info.signingInfo.getApkContentsSigners();
        }
        return info.signatures == null ? new Signature[0] : info.signatures;
    }

    private boolean verified(Activity activity, String name) throws Exception {
        File file = archive(activity, name);
        if (file.length() != prefs.getLong("size", 0)) return false;
        MessageDigest hash = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[32768];
            for (int n; (n = input.read(buffer)) != -1;) hash.update(buffer, 0, n);
        }
        StringBuilder hex = new StringBuilder(64);
        for (byte b : hash.digest()) hex.append(Integer.toHexString((b & 255) + 256).substring(1));
        if (!hex.toString().equals(prefs.getString("sha256", ""))) return false;
        PackageManager pm = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo before = pm.getPackageInfo(activity.getPackageName(), flags);
        PackageInfo after = pm.getPackageArchiveInfo(file.getPath(), flags);
        return after != null && before.packageName.equals(after.packageName) && name.equals(after.versionName)
                && after.versionCode == code(name) && after.versionCode > before.versionCode
                && signers(before).length == 1 && Arrays.equals(signers(before), signers(after));
    }

    private void report(WebMessagePort source, String state, String name, int percent, Uri install) {
        boolean wifi = prefs.getBoolean("wifi", false);
        Activity activity = ownerRef.get();
        main.post(() -> {
            if (source != port || port == null) return;
            String result = state;
            if (install != null && resumed && activity != null && name.equals(prefs.getString("version", ""))) {
                try {
                    if (PlaybackService.audioActive()) result = "playing";
                    else if (!activity.getPackageManager().canRequestPackageInstalls()) {
                        result = "permission";
                        activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:" + activity.getPackageName())));
                    } else {
                        activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(install, MIME)
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                    }
                } catch (ActivityNotFoundException | SecurityException denied) { result = "blocked"; }
            }
            try {
                port.postMessage(new WebMessage(new JSONObject().put("state", result).put("version", name)
                        .put("percent", percent).put("wifi", wifi).toString()));
            } catch (JSONException | IllegalStateException closed) { return; }
            main.removeCallbacks(poll);
            if (resumed && ("downloading".equals(state) || "waiting".equals(state)))
                main.postDelayed(poll, "waiting".equals(state) ? 3000 : 700);
        });
    }
}
