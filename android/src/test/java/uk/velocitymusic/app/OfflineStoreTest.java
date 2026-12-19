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
}
