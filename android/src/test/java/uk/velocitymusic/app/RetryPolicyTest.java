package uk.velocitymusic.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class RetryPolicyTest {

    @Test public void endToleranceTreatsTheLastTwoSecondsAsTheEnd() {
        assertTrue(RetryPolicy.nearEnd(199_000, 200_000));
        assertTrue(RetryPolicy.nearEnd(200_000, 200_000));
        assertFalse(RetryPolicy.nearEnd(197_999, 200_000));
        assertFalse(RetryPolicy.nearEnd(0, 0)); // unknown duration
        assertFalse(RetryPolicy.nearEnd(500, 3_000)); // outside the tolerance window
        assertTrue(RetryPolicy.nearEnd(1_000, 3_000)); // boundary is inclusive
    }

    @Test public void nearEndErrorsRespectRepeatAndAutoplayPolicies() {
        assertEquals(RetryPolicy.NearEndAction.REPEAT,
                RetryPolicy.nearEndAction(true, false, false));
        assertEquals(RetryPolicy.NearEndAction.REPEAT,
                RetryPolicy.nearEndAction(true, true, true));
        assertEquals(RetryPolicy.NearEndAction.NEXT,
                RetryPolicy.nearEndAction(false, true, false));
        assertEquals(RetryPolicy.NearEndAction.END,
                RetryPolicy.nearEndAction(false, true, true));
        assertEquals(RetryPolicy.NearEndAction.END,
                RetryPolicy.nearEndAction(false, false, false));
    }

    @Test public void oneRetryThenSkipWithABoundedBudget() {
        assertEquals(RetryPolicy.AfterError.RETRY_SAME, RetryPolicy.afterError(0, 0, true));
        assertEquals(RetryPolicy.AfterError.RETRY_SAME, RetryPolicy.afterError(0, 2, true));
        assertEquals(RetryPolicy.AfterError.SKIP_NEXT, RetryPolicy.afterError(1, 0, true));
        assertEquals(RetryPolicy.AfterError.SKIP_NEXT, RetryPolicy.afterError(1, 1, true));
        assertEquals(RetryPolicy.AfterError.STOP, RetryPolicy.afterError(1, 2, true)); // third consecutive item
        assertEquals(RetryPolicy.AfterError.STOP, RetryPolicy.afterError(1, 0, false)); // nothing left to skip
    }

    @Test public void fiveSecondsOfPlaybackRenewTheBudget() {
        assertTrue(RetryPolicy.resetsFailures(5_000));
        assertTrue(RetryPolicy.resetsFailures(9_000));
        assertFalse(RetryPolicy.resetsFailures(4_999));
    }

    @Test public void mapsMedia3ErrorsToMediaCodes() {
        assertEquals(2, RetryPolicy.mediaCode("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED"));
        assertEquals(2, RetryPolicy.mediaCode("ERROR_CODE_IO_BAD_HTTP_STATUS"));
        assertEquals(3, RetryPolicy.mediaCode("ERROR_CODE_DECODER_INIT_FAILED"));
        assertEquals(3, RetryPolicy.mediaCode("ERROR_CODE_AUDIO_TRACK_INIT_FAILED"));
        assertEquals(4, RetryPolicy.mediaCode("ERROR_CODE_PARSING_CONTAINER_MALFORMED"));
        assertEquals(4, RetryPolicy.mediaCode("ERROR_CODE_BEYOND_LIVE_WINDOW"));
        assertEquals(1, RetryPolicy.mediaCode("ERROR_CODE_UNSPECIFIED"));
        assertEquals(2, RetryPolicy.mediaCode(null));
        assertEquals(2, RetryPolicy.mediaCode("ERROR_CODE_REMOTE_ERROR"));
    }
}
