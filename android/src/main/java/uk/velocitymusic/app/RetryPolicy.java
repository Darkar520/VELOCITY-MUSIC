package uk.velocitymusic.app;

/**
 * Failure policy of the native player: an error this close to the end is the
 * end of the track, one retry per item, then automatic skips with a bounded
 * budget of consecutive failures. Pure decisions; the service applies them.
 */
final class RetryPolicy {
    static final long END_TOLERANCE_MS = 2000;
    static final int MAX_ITEM_RETRIES = 1;
    static final int MAX_CONSECUTIVE_ITEMS = 3;
    static final long SUCCESS_RESET_MS = 5000;

    enum AfterError { RETRY_SAME, SKIP_NEXT, STOP }
    enum NearEndAction { REPEAT, NEXT, END }

    private RetryPolicy() { }

    /** Media3 reported a failure inside the last sample window of a finite item. */
    static boolean nearEnd(long positionMs, long durationMs) {
        return durationMs > END_TOLERANCE_MS && positionMs >= durationMs - END_TOLERANCE_MS;
    }

    static NearEndAction nearEndAction(boolean repeatOne, boolean hasNext, boolean pauseAtEnd) {
        if (repeatOne) return NearEndAction.REPEAT;
        if (hasNext && !pauseAtEnd) return NearEndAction.NEXT;
        return NearEndAction.END;
    }

    /** One retry, then skip; three consecutive failed items stop playback. */
    static AfterError afterError(int itemRetries, int consecutiveFailedItems, boolean hasNext) {
        return afterError(itemRetries, consecutiveFailedItems, hasNext, true);
    }

    static AfterError afterError(int itemRetries, int consecutiveFailedItems, boolean hasNext, boolean allowRetrySame) {
        if (allowRetrySame && itemRetries < MAX_ITEM_RETRIES) return AfterError.RETRY_SAME;
        if (!hasNext || consecutiveFailedItems + 1 >= MAX_CONSECUTIVE_ITEMS) return AfterError.STOP;
        return AfterError.SKIP_NEXT;
    }

    /** Five seconds of real playback clear the consecutive-failure budget. */
    static boolean resetsFailures(long playedMs) {
        return playedMs >= SUCCESS_RESET_MS;
    }

    /**
     * HTMLMediaElement code (1 aborted, 2 network, 3 decode, 4 unsupported)
     * from the media3 error name, plus the native code the service reports.
     */
    static int mediaCode(String errorCode) {
        if (errorCode == null) return 2;
        if (errorCode.startsWith("ERROR_CODE_IO")) return 2;
        if (errorCode.startsWith("ERROR_CODE_DECODER") || errorCode.startsWith("ERROR_CODE_AUDIO_TRACK")) return 3;
        if (errorCode.startsWith("ERROR_CODE_PARSING") || errorCode.contains("BEYOND_LIVE_WINDOW")) return 4;
        if (errorCode.startsWith("ERROR_CODE_UNSPECIFIED")) return 1;
        return 2;
    }
}
