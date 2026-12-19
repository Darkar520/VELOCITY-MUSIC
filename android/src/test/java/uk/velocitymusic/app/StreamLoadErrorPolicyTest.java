package uk.velocitymusic.app;

import androidx.media3.common.C;
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy;
import org.junit.Test;
import java.io.IOException;
import static org.junit.Assert.*;

public class StreamLoadErrorPolicyTest {
    private static LoadErrorHandlingPolicy.LoadErrorInfo errorInfo(IOException ex) {
        return new LoadErrorHandlingPolicy.LoadErrorInfo(null, null, ex, 1);
    }

    @Test public void doesNotRetryDirectOrWrappedNoUrlErrors() {
        StreamLoadErrorPolicy policy = new StreamLoadErrorPolicy();
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(errorInfo(new NoUrlException("velocity-no-url"))));
        IOException wrapped = new IOException("wrapper", new NoUrlException("velocity-no-url"));
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(errorInfo(wrapped)));
    }

    @Test public void keepsDefaultBackoffForOrdinaryIoErrors() {
        StreamLoadErrorPolicy policy = new StreamLoadErrorPolicy();
        long delay = policy.getRetryDelayMsFor(errorInfo(new IOException("temporary")));
        assertTrue(delay >= 0 && delay != C.TIME_UNSET);
    }
}
