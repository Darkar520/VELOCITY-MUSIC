package uk.velocitymusic.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class UrlRequestsTest {
    @Test public void aFailedRequestCanBeStartedAgainAfterFinish() {
        UrlRequests requests = new UrlRequests();
        assertTrue(requests.begin("track"));
        assertFalse(requests.begin("track"));
        requests.finish("track");
        assertTrue(requests.begin("track"));
    }

    @Test public void oneTrackDoesNotBlockAnother() {
        UrlRequests requests = new UrlRequests();
        assertTrue(requests.begin("a"));
        assertTrue(requests.begin("b"));
        requests.finish("a");
        assertFalse(requests.begin("b"));
        assertTrue(requests.begin("a"));
    }
}
