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

    private static int count(String url, String needle) {
        int n = 0;
        for (int i = url.indexOf(needle); i >= 0; i = url.indexOf(needle, i + needle.length())) n++;
        return n;
    }
}
