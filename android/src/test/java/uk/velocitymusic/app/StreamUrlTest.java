package uk.velocitymusic.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class StreamUrlTest {
    private static final String ORIGIN = "https://velocitymusic.uk";
    private static final String GOOD = ORIGIN + "/api/stream-proxy?transport=2&id=r1&exp=9999999999&sig=abc";

    @Test public void acceptsOnlySameOriginProxyUrls() {
        assertTrue(StreamUrl.sameOrigin(GOOD, ORIGIN));
        assertFalse(StreamUrl.sameOrigin("https://evil.example/api/stream-proxy?sig=1&exp=2", ORIGIN));
        assertFalse(StreamUrl.sameOrigin(ORIGIN + "/api/other?sig=1&exp=2", ORIGIN));
        assertFalse(StreamUrl.sameOrigin(ORIGIN + "/api/stream-proxy", ORIGIN));
        assertFalse(StreamUrl.sameOrigin(GOOD + "&pad=" + "x".repeat(6000), ORIGIN));
        assertFalse(StreamUrl.sameOrigin(null, ORIGIN));
    }

    @Test public void signatureAndExpiry() {
        assertTrue(StreamUrl.signed(GOOD));
        assertFalse(StreamUrl.signed(ORIGIN + "/api/stream-proxy?id=r1&exp=1"));
        assertFalse(StreamUrl.signed(ORIGIN + "/api/stream-proxy?id=r1&sig=s"));
        assertEquals("r1", StreamUrl.idOf(GOOD));
        long now = System.currentTimeMillis();
        assertFalse(StreamUrl.expired(GOOD, now));
        assertTrue(StreamUrl.expired(ORIGIN + "/api/stream-proxy?id=r1&exp=1&sig=s", now));
        assertTrue(StreamUrl.expired(ORIGIN + "/api/stream-proxy?id=r1&exp=abc&sig=s", now));
    }

    @Test public void continuousDeliveryIsIdempotent() {
        String once = StreamUrl.continuous(GOOD);
        assertEquals(GOOD + "&delivery=continuous", once);
        assertEquals(once, StreamUrl.continuous(once));
    }

    @Test public void recoveryRenewsOncePerAttempt() {
        String first = StreamUrl.recovery(GOOD, 1);
        assertTrue(first.contains("purpose=recovery&_r=1"));
        assertFalse(first.contains("_r=1&_r"));
        String second = StreamUrl.recovery(first + "&purpose=download", 2);
        assertTrue(second.contains("purpose=recovery&_r=2"));
        assertFalse(second.contains("purpose=download"));
        assertEquals(1, count(second, "purpose="));
        assertEquals(1, count(second, "_r="));
    }

    @Test public void artworkAllowlistMatchesFrontendAndExactQaOrigin() {
        String qa = "http://127.0.0.1:43817";
        assertTrue(StreamUrl.artworkAllowed("https://i.ytimg.com/vi/abc/hqdefault.jpg", ORIGIN));
        assertTrue(StreamUrl.artworkAllowed("https://lh3.googleusercontent.com/cover", ORIGIN));
        assertTrue(StreamUrl.artworkAllowed("https://yt3.ggpht.com/cover", ORIGIN));
        assertTrue(StreamUrl.artworkAllowed("https://is1-ssl.mzstatic.com/image/thumb/a.jpg", ORIGIN));
        assertTrue(StreamUrl.artworkAllowed(qa + "/cover.jpg", qa));
        assertFalse(StreamUrl.artworkAllowed("https://evil.example/cover.jpg", ORIGIN));
        assertFalse(StreamUrl.artworkAllowed("https://user:pass@i.ytimg.com/a.jpg", ORIGIN));
        assertFalse(StreamUrl.artworkAllowed("https://i.ytimg.com:8443/a.jpg", ORIGIN));
        assertFalse(StreamUrl.artworkAllowed("https://i.ytimg.com/" + "a".repeat(2050), ORIGIN));
        assertFalse(StreamUrl.artworkAllowed(qa + ".evil.com/cover.jpg", qa));
        assertFalse(StreamUrl.artworkAllowed("http://i.ytimg.com/a.jpg", qa));
    }

    @Test public void artworkNormalizationExtractsProxyAndFallsBackById() {
        String inner = "https://lh3.googleusercontent.com/cover=w512";
        assertEquals(inner, StreamUrl.normalizeArtwork(
                "/img?u=" + java.net.URLEncoder.encode(inner, java.nio.charset.StandardCharsets.UTF_8) + "&id=PkiIPzG37vQ",
                "PkiIPzG37vQ", ORIGIN));
        assertEquals("https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg",
                StreamUrl.normalizeArtwork("", "PkiIPzG37vQ", ORIGIN));
        assertEquals("https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg",
                StreamUrl.normalizeArtwork("https://evil.example/cover.jpg", "PkiIPzG37vQ", ORIGIN));
        assertEquals("", StreamUrl.normalizeArtwork("https://evil.example/cover.jpg", "short", ORIGIN));
        assertEquals("", StreamUrl.normalizeArtwork("data:image/png;base64,abc", "short", ORIGIN));
        assertTrue(StreamUrl.isVideoId("PkiIPzG37vQ"));
        assertFalse(StreamUrl.isVideoId("short"));
    }

    @Test public void artworkFallbackForUriOnlyDerivesFromViPaths() {
        assertEquals("https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg",
                StreamUrl.artworkFallbackForUri("https://i.ytimg.com/vi/PkiIPzG37vQ/maxresdefault.jpg"));
        assertEquals("", StreamUrl.artworkFallbackForUri("https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg"));
        assertEquals("", StreamUrl.artworkFallbackForUri("https://lh3.googleusercontent.com/cover"));
        assertEquals("", StreamUrl.artworkFallbackForUri("https://i.ytimg.com/vi/short/hqdefault.jpg"));
        assertEquals("", StreamUrl.artworkFallbackForUri(null));
    }

    @Test public void fallbackArtworkFromUsesStoredHqForDeadGoogleHosts() {
        String hq = "https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg";
        assertEquals(hq, StreamUrl.fallbackArtworkFrom(
                "https://yt3.googleusercontent.com/dead.jpg", hq));
        assertEquals(hq, StreamUrl.fallbackArtworkFrom(
                "https://lh3.googleusercontent.com/dead.jpg", hq));
        assertEquals(hq, StreamUrl.fallbackArtworkFrom(
                "https://i.ytimg.com/vi/PkiIPzG37vQ/maxresdefault.jpg", null));
        assertEquals("", StreamUrl.fallbackArtworkFrom(
                "https://yt3.googleusercontent.com/dead.jpg", "https://evil.example/hqdefault.jpg"));
        assertEquals("", StreamUrl.fallbackArtworkFrom(
                "https://yt3.googleusercontent.com/dead.jpg", "https://i.ytimg.com/vi/short/hqdefault.jpg"));
        assertEquals("", StreamUrl.fallbackArtworkFrom(
                "https://yt3.googleusercontent.com/dead.jpg", null));
    }

    private static int count(String url, String needle) {
        int n = 0;
        for (int i = url.indexOf(needle); i >= 0; i = url.indexOf(needle, i + needle.length())) n++;
        return n;
    }
}
