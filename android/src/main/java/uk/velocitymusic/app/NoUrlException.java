package uk.velocitymusic.app;

import java.io.IOException;

/**
 * Raised when neither an offline file nor a valid signed stream URL is
 * available after waiting. Retrying the loader immediately would only multiply
 * the wait timeout, so the load error policy fails it without backoff.
 */
final class NoUrlException extends IOException {
    private static final int MAX_CAUSE_DEPTH = 8;

    NoUrlException(String message) {
        super(message);
    }

    static boolean causedBy(Throwable error) {
        Throwable current = error;
        for (int depth = 0; current != null && depth < MAX_CAUSE_DEPTH; depth++) {
            if (current instanceof NoUrlException) return true;
            current = current.getCause();
        }
        return false;
    }
}
