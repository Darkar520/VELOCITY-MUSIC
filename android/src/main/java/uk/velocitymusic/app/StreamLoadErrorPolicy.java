package uk.velocitymusic.app;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;

/**
 * Fails missing-URL errors immediately instead of letting DefaultLoadErrorHandlingPolicy
 * sleep through three redundant loader retries on top of the resolver wait window.
 */
@OptIn(markerClass = UnstableApi.class)
final class StreamLoadErrorPolicy extends DefaultLoadErrorHandlingPolicy {
    @Override
    public long getRetryDelayMsFor(LoadErrorInfo loadErrorInfo) {
        if (loadErrorInfo != null && NoUrlException.causedBy(loadErrorInfo.exception)) {
            return C.TIME_UNSET;
        }
        return super.getRetryDelayMsFor(loadErrorInfo);
    }
}
