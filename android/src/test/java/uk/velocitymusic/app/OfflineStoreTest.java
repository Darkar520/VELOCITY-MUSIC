package uk.velocitymusic.app;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.*;
import static org.junit.Assert.*;

public class OfflineStoreTest {
    private File dir;
    private OfflineStore store;

    @Before public void setUp() throws IOException {
        dir = Files.createTempDirectory("velocity-offline").toFile();
        store = new OfflineStore(dir, 1024L * 1024 * 1024);
    }

    @After public void tearDown() {
        File[] files = dir.listFiles();
        if (files != null) for (File file : files) { //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        dir.delete();
    }

    private static byte[] bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    private static String sha(byte[] data) throws Exception {
        return OfflineStore.hex(MessageDigest.getInstance("SHA-256").digest(data));
    }

    private static byte[] part(byte[] data, int from, int to) {
        return Arrays.copyOfRange(data, from, to);
    }

    @Test public void urlPublicationDoesNotWaitForDiskAfterLoaderWakeup() throws Exception {
        PlaybackService.Sources sources = new PlaybackService.Sources();
        ExecutorService threads = Executors.newFixedThreadPool(2);
        CountDownLatch requested = new CountDownLatch(1);
        java.util.concurrent.atomic.AtomicReference<Thread> worker = new java.util.concurrent.atomic.AtomicReference<>();
        byte[] data = bytes("a");
        try {
            Future<String> load = threads.submit(() -> {
                worker.set(Thread.currentThread());
                return sources.resolve("a",store,requested::countDown,System::currentTimeMillis);
            });
            assertTrue(requested.await(3,TimeUnit.SECONDS));
            synchronized (store) {
                store.put("a",0,1,1,sha(data),"",data);
                sources.put("a",null);
                // notifyAll also briefly blocks the loader on Sources. Only a
                // snapshot waiting on our disk monitor exercises this regression.
                Thread loader = worker.get();
                long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
                while (true) {
                    StackTraceElement[] stack = loader.getStackTrace();
                    if (stack.length > 0 && stack[0].getClassName().equals(OfflineStore.class.getName())
                            && stack[0].getMethodName().equals("has")
                            && loader.getState() == Thread.State.BLOCKED) break;
                    if (System.nanoTime() >= end) fail("Loader did not block on OfflineStore.has: " + Arrays.toString(stack));
                    Thread.sleep(5);
                }
                Future<String> main = threads.submit(() -> { sources.put("b","fresh"); return sources.get("b"); });
                assertEquals("fresh", main.get(2, TimeUnit.SECONDS));
            }
            assertNull(load.get(3,TimeUnit.SECONDS));
        } finally { threads.shutdownNow(); }
    }

    @Test public void storesPartsAndIndexesTheRecording() throws Exception {
        byte[] data = new byte[600_000];
        new java.util.Random(7).nextBytes(data);
        String digest = sha(data);
        store.put("r1", 0, 2, data.length, digest, "audio/mpeg", part(data, 0, 512 * 1024));
        assertFalse(store.has("r1")); // invisible until the last part verifies
        store.put("r1", 1, 2, data.length, digest, "audio/mpeg", part(data, 512 * 1024, data.length));
        assertTrue(store.has("r1"));
        assertEquals(data.length, store.totalBytes());
        List<String> ids = store.index();
        assertEquals(Arrays.asList("r1"), ids);
        assertEquals(store.fileOf("r1"), new File(store.fileOf("r1").getPath()));
        assertTrue(store.fileOf("r1").length() == data.length);
    }

    @Test public void rejectsBadDigestSizeAndSequence() throws Exception {
        byte[] data = bytes("velocity");
        assertTrue(store.fileOf("r1").getPath().endsWith(OfflineStore.keyOf("r1") + ".audio"));
        try {
            store.put("r1", 0, 1, data.length + 1, sha(data), "audio/mpeg", data);
            fail("size mismatch must reject");
        } catch (IOException expected) { }
        try {
            store.put("r2", 0, 1, data.length, "0".repeat(64), "audio/mpeg", data);
            fail("wrong digest must reject");
        } catch (IOException expected) { }
        try {
            store.put("r3", 1, 2, data.length, sha(data), "audio/mpeg", data);
            fail("missing first part must reject");
        } catch (IOException expected) { }
        assertFalse(store.has("r1"));
        assertFalse(store.has("r2"));
        assertFalse(store.has("r3"));
        assertTrue(store.index().isEmpty());
    }

    @Test public void protectsNewWriteAndActiveEvenWithTiedOrFutureTimes() throws Exception {
        OfflineStore tiny = new OfflineStore(dir, 2);
        byte[] data = bytes("a");
        for (String id : List.of("active", "other")) {
            tiny.put(id, 0, 1, 1, sha(data), "", data);
            assertTrue(tiny.fileOf(id).setLastModified(System.currentTimeMillis() + 100000));
        }
        assertEquals(List.of("other"), tiny.put("new", 0, 1, 1, sha(data), "", data, "active"));
        assertTrue(tiny.has("active") && tiny.has("new"));
        store.put("other",0,1,1,sha(data),"",data);
        // FAT/exFAT timestamps cannot represent the Unix epoch.
        long tied = 1_700_000_000_000L;
        for (String id : List.of("active","new","other")) {
            assertTrue(tiny.fileOf(id).setLastModified(tied));
            assertEquals(tied, tiny.fileOf(id).lastModified());
        }
        assertEquals(List.of("other"), tiny.evict("active","new",List.of()));
    }

    @Test public void backgroundStopsAtCapacityAndForegroundProtectsNextThree() throws Exception {
        OfflineStore tiny = new OfflineStore(dir, 5);
        byte[] data = bytes("a");
        List<String> next = List.of("s2","s3","s4");
        for (String id : List.of("s1","s2","s3","s4","far")) {
            tiny.put(id, 0, 1, 1, sha(data), "", data);
        }
        try {
            tiny.put("last",0,1,1,sha(data),"",data,"s1", next, true);
            fail("background migration should stop");
        } catch (IOException full) { assertEquals("offline-capacity",full.getMessage()); }
        assertTrue(tiny.has("far"));
        assertEquals(List.of("far"),tiny.put("last",0,1,1,sha(data),"",data,"s1", next, false));
        assertTrue(tiny.index().containsAll(List.of("s1","s2","s3","s4","last")));
    }

    @Test public void deleteRemovesEveryTrace() throws Exception {
        byte[] data = bytes("hello velocity");
        store.put("r1", 0, 1, data.length, sha(data), "audio/mpeg", data);
        assertTrue(store.has("r1"));
        store.delete(Arrays.asList("r1", "unknown"));
        assertFalse(store.has("r1"));
        assertTrue(store.index().isEmpty());
        assertEquals(0, store.totalBytes());
    }

    @Test public void lruEvictionKeepsTheStoreUnderTheCap() throws Exception {
        byte[] a = new byte[100_000], b = new byte[100_000];
        new java.util.Random(1).nextBytes(a);
        new java.util.Random(2).nextBytes(b);
        OfflineStore tiny = new OfflineStore(dir, 150_000);
        tiny.put("old", 0, 1, a.length, sha(a), "audio/mpeg", a);
        tiny.fileOf("old").setLastModified(System.currentTimeMillis() - 60_000);
        // The insertion of the second file already runs the LRU eviction.
        tiny.put("new", 0, 1, b.length, sha(b), "audio/mpeg", b);
        tiny.evict();
        assertFalse(tiny.has("old"));
        assertTrue(tiny.has("new"));
        assertTrue(tiny.totalBytes() <= 150_000);
    }

    @Test public void keysAreStableSha256Hex() {
        assertEquals(64, OfflineStore.keyOf("rec1").length());
        assertEquals(OfflineStore.keyOf("rec1"), OfflineStore.keyOf("rec1"));
        assertNotEquals(OfflineStore.keyOf("rec1"), OfflineStore.keyOf("rec2"));
    }

    @Test public void touchUpdatesLruProtectIdSkipsActiveAndEvictReturnsIds() throws Exception {
        byte[] a = new byte[60_000], b = new byte[60_000], c = new byte[60_000];
        new java.util.Random(10).nextBytes(a);
        new java.util.Random(11).nextBytes(b);
        new java.util.Random(12).nextBytes(c);
        OfflineStore tiny = new OfflineStore(dir, 130_000);
        tiny.put("first", 0, 1, a.length, sha(a), "audio/mpeg", a);
        tiny.fileOf("first").setLastModified(1_000L);
        tiny.put("second", 0, 1, b.length, sha(b), "audio/mpeg", b);
        tiny.fileOf("second").setLastModified(2_000L);
        // Touching "first" makes "second" the least recently used entry.
        tiny.touch("first");
        List<String> evicted = tiny.put("third", 0, 1, c.length, sha(c), "audio/mpeg", c, "second");
        // Protecting "second" forces eviction of "first" instead of the active track.
        assertEquals(Arrays.asList("first"), evicted);
        assertFalse(tiny.has("first"));
        assertTrue(tiny.has("second"));
        assertTrue(tiny.has("third"));
        // Orphaned .meta without .audio is excluded from index().
        assertTrue(tiny.fileOf("second").delete());
        assertFalse(tiny.index().contains("second"));
    }

    @Test public void rejectsControlCharsOutOfOrderAndOversizedParts() throws Exception {
        byte[] data = bytes("0123456789");
        String digest = sha(data);
        for (String bad : Arrays.asList("a\tb", "a\nb", "a\rb")) {
            try {
                store.put(bad, 0, 1, data.length, digest, "audio/mpeg", data);
                fail("control char in id must reject");
            } catch (IOException expected) { }
        }
        store.put("seq", 0, 3, data.length, digest, "audio/mpeg", part(data, 0, 3));
        try {
            store.put("seq", 2, 3, data.length, digest, "audio/mpeg", part(data, 3, 10));
            fail("skipped part must reject");
        } catch (IOException expected) { }
        store.put("over", 0, 2, 6, digest, "audio/mpeg", part(data, 0, 4));
        try {
            store.put("over", 1, 2, 6, digest, "audio/mpeg", part(data, 0, 4));
            fail("bytes exceeding declared size must reject");
        } catch (IOException expected) { }
        assertFalse(store.has("seq"));
        assertFalse(store.has("over"));
    }
}
