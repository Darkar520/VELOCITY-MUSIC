package uk.velocitymusic.app;

import java.util.HashSet;
import java.util.Set;

/** In-flight signature requests; timeout or completion permits a new attempt. */
final class UrlRequests {
    private final Set<String> pending = new HashSet<>();

    synchronized boolean begin(String id) { return pending.add(id); }
    synchronized void finish(String id) { pending.remove(id); }
}
