package uk.velocitymusic.app;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Signed stream URLs. Validation, delivery framing and recovery renewal are
 * pure so the JVM tests can pin the security boundary: only same-origin
 * /api/stream-proxy URLs with an HMAC signature leave the resolver.
 */
final class StreamUrl {
    static final String PROXY_PATH = "/api/stream-proxy";
    static final int MAX_LENGTH = 6000;
    static final int MAX_ARTWORK_LENGTH = 2048;
    private static final Pattern VALUE = Pattern.compile("[?&](exp|sig|id|_r|purpose)=([^&#]*)");
    private static final Pattern ARTWORK_HOST = Pattern.compile("(^|\\.)(googleusercontent\\.com|ggpht\\.com|ytimg\\.com|mzstatic\\.com)$");
    private static final Pattern VIDEO_ID = Pattern.compile("^[A-Za-z0-9_-]{11}$");
    private static final Pattern YT_VI = Pattern.compile("^/vi/([A-Za-z0-9_-]{11})/(.+)$");

    private StreamUrl() { }

    /** Same allowlist as frontend/src/androidArtwork.js, plus exact QA origin. */
    static boolean artworkAllowed(String url, String origin) {
        if (url == null || url.isEmpty() || url.length() > MAX_ARTWORK_LENGTH) return false;
        URI parsed;
        try {
            parsed = new URI(url);
        } catch (Exception invalid) {
            return false;
        }
        String scheme = parsed.getScheme();
        String host = parsed.getHost();
        if (scheme == null || host == null || host.isEmpty() || parsed.getRawUserInfo() != null) return false;
        scheme = scheme.toLowerCase(Locale.ROOT);
        if ("https".equals(scheme)) {
            return parsed.getPort() == -1 && ARTWORK_HOST.matcher(host.toLowerCase(Locale.ROOT)).find();
        }
        if ("http".equals(scheme) && origin != null && origin.startsWith("http://")) {
            return url.startsWith(origin + "/");
        }
        return false;
    }

    /** Only an 11-char YouTube recording id can derive a thumbnail. */
    static boolean isVideoId(String id) {
        return id != null && VIDEO_ID.matcher(id).matches();
    }

    /** Deterministic YouTube thumbnail for a recording id, or "". */
    static String hqFallback(String id) {
        return isVideoId(id) ? "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg" : "";
    }

    /**
     * Normalize a cover to a native-safe artwork URL: extract the allowlisted
     * inner URL from a /img?u= proxy, keep an allowlisted direct URL, and
     * otherwise fall back to hqdefault for a real 11-char id. Never forwards
     * data:/blob:/foreign hosts.
     */
    static String normalizeArtwork(String cover, String id, String origin) {
        if (cover != null && !cover.isEmpty() && cover.startsWith("/img?")) {
            try {
                for (String pair : cover.substring(5).split("&")) {
                    int eq = pair.indexOf('=');
                    if (eq > 0 && "u".equals(pair.substring(0, eq))) {
                        String inner = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
                        if (artworkAllowed(inner, origin)) return inner;
                        break;
                    }
                }
            } catch (Exception ignored) { /* fall through to hq fallback */ }
            String fallback = hqFallback(id);
            return fallback.isEmpty() ? "" : fallback;
        }
        if (artworkAllowed(cover, origin)) return cover;
        return hqFallback(id);
    }

    /**
     * Fallback for a failed remote artwork load: only when the URI itself is
     * an i.ytimg.com /vi/<11>/... URL that is not already hqdefault.jpg.
     * Returns "" when the id cannot be derived from the URI.
     */
    static String artworkFallbackForUri(String uri) {
        if (uri == null || uri.isEmpty()) return "";
        try {
            URI parsed = new URI(uri);
            if (!"https".equalsIgnoreCase(parsed.getScheme()) || !"i.ytimg.com".equalsIgnoreCase(parsed.getHost())) return "";
            Matcher m = YT_VI.matcher(parsed.getPath() == null ? "" : parsed.getPath());
            if (!m.matches() || "hqdefault.jpg".equals(m.group(2))) return "";
            return "https://i.ytimg.com/vi/" + m.group(1) + "/hqdefault.jpg";
        } catch (Exception invalid) {
            return "";
        }
    }

    /**
     * Fallback extraction for a failed metadata artwork load: derive
     * hqdefault from an i.ytimg.com /vi/<11>/ URI first; otherwise use a
     * stored extras fallback only when it is an allowlisted
     * https://i.ytimg.com/vi/<11>/hqdefault.jpg URL.
     */
    static String fallbackArtworkFrom(String uri, String extra) {
        String derived = artworkFallbackForUri(uri);
        if (!derived.isEmpty()) return derived;
        if (extra != null && artworkAllowed(extra, null)
                && extra.startsWith("https://i.ytimg.com/vi/") && extra.endsWith("/hqdefault.jpg")) {
            String id = extra.substring("https://i.ytimg.com/vi/".length(),
                    extra.length() - "/hqdefault.jpg".length());
            if (isVideoId(id)) return extra;
        }
        return "";
    }

    /** Same origin, exact proxy path, bounded length. */
    static boolean sameOrigin(String url, String origin) {
        return url != null && url.length() <= MAX_LENGTH
                && url.startsWith(origin + PROXY_PATH + "?");
    }

    private static String query(String url, String key) {
        Matcher m = VALUE.matcher(url);
        while (m.find()) {
            if (key.equals(m.group(1))) return m.group(2);
        }
        return null;
    }

    /** The recording id embedded by the WebView in the signed URL. */
    static String idOf(String url) {
        return query(url, "id");
    }

    /** A URL is playable only when the HMAC signature and expiry exist. */
    static boolean signed(String url) {
        return query(url, "sig") != null && query(url, "exp") != null;
    }

    /** exp is unix seconds; report true when the signature is no longer fresh. */
    static boolean expired(String url, long nowMs) {
        String raw = query(url, "exp");
        if (raw == null) return true;
        try {
            long expMs = Long.parseLong(raw) * 1000L;
            return expMs <= nowMs;
        } catch (NumberFormatException invalid) {
            return true;
        }
    }

    /** Continuous delivery chains 512 KiB blocks behind one open range. */
    static String continuous(String url) {
        if (url == null || url.contains("delivery=")) return url;
        return url + "&delivery=continuous";
    }

    /**
     * Recovery framing for a failed block: purpose rides outside the HMAC and
     * a fresh _r defeats any prefix-only cache between us and the origin.
     * Rebuilt by query segments so consecutive framing pairs cannot survive.
     */
    static String recovery(String url, int attempt) {
        if (url == null) return null;
        int cut = url.indexOf('?');
        if (cut < 0) return url;
        StringBuilder query = new StringBuilder();
        for (String pair : url.substring(cut + 1).split("&")) {
            int eq = pair.indexOf('=');
            String key = eq >= 0 ? pair.substring(0, eq) : pair;
            if ("purpose".equals(key) || "_r".equals(key)) continue;
            query.append(pair).append('&');
        }
        if (query.length() == 0) return url.substring(0, cut) + "?purpose=recovery&_r=" + Math.max(1, attempt);
        query.setLength(query.length() - 1);
        return url.substring(0, cut) + '?' + query + "&purpose=recovery&_r=" + Math.max(1, attempt);
    }
}
