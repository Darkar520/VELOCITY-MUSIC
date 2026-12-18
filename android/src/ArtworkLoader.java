package uk.velocitymusic.app;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Handler;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

// One request for the current track only. No WebView timer, audio thread,
// account credentials or cross-origin redirects are involved.
final class ArtworkLoader {
    private static final int LIMIT = 2 * 1024 * 1024;
    private final ScheduledThreadPoolExecutor worker = new ScheduledThreadPoolExecutor(1);
    private final Handler main;
    private final String origin;
    private Future<?> pending;
    private String target = "";
    private long generation;

    interface Listener { void ready(Bitmap bitmap); }

    ArtworkLoader(Handler main, boolean qa) {
        this.main = main;
        origin = qa ? "http://127.0.0.1:43817" : "https://velocitymusic.uk";
        worker.setRemoveOnCancelPolicy(true);
    }

    static boolean allowed(String source) {
        if (source.isEmpty() || source.length() > 2048) return false;
        try {
            URI uri = URI.create(source);
            return "https".equals(uri.getScheme()) && uri.getUserInfo() == null && uri.getPort() == -1 &&
                    uri.getHost() != null && uri.getHost().matches("(?i)([a-z0-9-]+\\.)*(googleusercontent\\.com|ggpht\\.com|ytimg\\.com|mzstatic\\.com)");
        } catch (IllegalArgumentException invalid) { return false; }
    }

    void request(String id, String source, Listener listener) {
        if (id.isEmpty() || id.length() > 256 || !allowed(source)) { cancel(); return; }
        String url = origin + "/img?u=" + Uri.encode(source) + "&id=" + Uri.encode(id);
        if (url.equals(target)) return; // includes exhausted attempts
        cancel();
        target = url;
        // Give the page's cached JPEG a head start.
        schedule(url, generation, listener, 0);
    }

    private void schedule(String url, long ticket, Listener listener, int attempt) {
        pending = worker.schedule(() -> {
            Bitmap image = fetch(url);
            main.post(() -> {
                if (ticket != generation) return;
                if (image != null) listener.ready(image);
                else if (attempt < 2) schedule(url, ticket, listener, attempt + 1);
            });
        }, attempt == 0 ? 1200 : attempt * 3000, TimeUnit.MILLISECONDS);
    }

    void cancel() {
        generation++;
        target = "";
        if (pending != null) pending.cancel(true);
        pending = null;
    }

    void close() { cancel(); worker.shutdownNow(); }

    private static Bitmap fetch(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection)new URL(url).openConnection();
            connection.setConnectTimeout(4000);
            connection.setReadTimeout(5000);
            connection.setInstanceFollowRedirects(false);
            if (connection.getResponseCode() != 200 || connection.getContentLengthLong() > LIMIT ||
                    connection.getContentType() == null || !connection.getContentType().startsWith("image/")) return null;
            try (InputStream stream = connection.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] chunk = new byte[16384];
                int n;
                while ((n = stream.read(chunk)) != -1) {
                    if (Thread.currentThread().isInterrupted() || out.size() + n > LIMIT) return null;
                    out.write(chunk, 0, n);
                }
                byte[] bytes = out.toByteArray();
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
                int max = Math.max(opts.outHeight, opts.outWidth);
                if (Math.min(opts.outHeight, opts.outWidth) < 1 || max > 8192) return null;
                opts.inJustDecodeBounds = false;
                opts.inSampleSize = 1;
                while (max / opts.inSampleSize > 768) opts.inSampleSize *= 2;
                Bitmap image = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
                if (image == null) return null;
                int w = image.getWidth(), h = image.getHeight(), side = Math.min(w,h);
                Bitmap crop = Bitmap.createBitmap(image, (w-side)/2, (h-side)/2, side, side);
                return side > 384 ? Bitmap.createScaledBitmap(crop,384,384,true) : crop;
            }
        } catch (java.io.IOException | RuntimeException ignored) { return null; }
        finally { if (connection != null) connection.disconnect(); }
    }
}
