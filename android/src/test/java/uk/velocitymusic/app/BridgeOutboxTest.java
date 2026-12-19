package uk.velocitymusic.app;

import org.junit.Test;
import java.util.List;
import static org.junit.Assert.*;

public class BridgeOutboxTest {
    @Test public void directCommandsWaitForServiceEvenWhenControllerIsReady() {
        BridgeOutbox outbox = new BridgeOutbox();
        outbox.offer("offline-part", true, false);
        assertTrue(outbox.drain(false, true).isEmpty());
        assertEquals(1, outbox.size());
        List<BridgeOutbox.Command> ready = outbox.drain(true, false);
        assertEquals(1, ready.size());
        assertEquals("offline-part", ready.get(0).data());
        assertTrue(ready.get(0).direct());
    }

    @Test public void controllerCommandsWaitForConnection() {
        BridgeOutbox outbox = new BridgeOutbox();
        outbox.offer("open", false, true);
        assertTrue(outbox.drain(true, false).isEmpty());
        assertEquals(1, outbox.drain(false, true).size());
    }

    @Test public void aBlockedHeadPreservesCommandOrder() {
        BridgeOutbox outbox = new BridgeOutbox();
        outbox.offer("offline-part", true, false);
        outbox.offer("play", false, false);
        assertTrue(outbox.drain(false, true).isEmpty());
        List<BridgeOutbox.Command> ready = outbox.drain(true, true);
        assertEquals(2, ready.size());
        assertEquals("offline-part", ready.get(0).data());
        assertEquals("play", ready.get(1).data());
    }

    @Test public void openDoesNotCancelOfflineUploadsAwaitingAcknowledgement() {
        BridgeOutbox outbox = new BridgeOutbox();
        outbox.offerOffline("offline-part");
        outbox.offer("open", false, true);
        assertEquals(2, outbox.size());
        List<BridgeOutbox.Command> ready = outbox.drain(true, true);
        assertEquals("offline-part", ready.get(0).data());
        assertEquals("open", ready.get(1).data());
    }

    @Test public void freshOpenSupersedesStaleCommandsAndQueueIsBounded() {
        BridgeOutbox outbox = new BridgeOutbox();
        outbox.offer("stale", false, false);
        outbox.offer("open", false, true);
        assertEquals(1, outbox.size());
        for (int i = 0; i < 70; i++) outbox.offer("command-" + i, false, false);
        assertEquals(64, outbox.size());
        List<BridgeOutbox.Command> ready = outbox.drain(false, true);
        assertEquals("command-6", ready.get(0).data());
        assertEquals("command-69", ready.get(63).data());
    }
}
