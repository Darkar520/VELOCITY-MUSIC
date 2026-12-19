package uk.velocitymusic.app;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Complete audio files under filesDir/offline-audio, keyed by SHA-256 of the
 * recording id. Parts arrive over the bridge, the digest is verified before the
 * file becomes visible, and an LRU cap bounds total disk usage. java.io only:
 * the JVM tests exercise it against a temp directory.
 */
final class OfflineStore {
    private static final int MAX_PART_BYTES = 700 * 1024; // one 512 KiB part, base64-expanded
    private static final long MAX_FILE_BYTES = 256L * 1024 * 1024;

    private final File dir;
    private final long capBytes;

    OfflineStore(File dir, long capBytes) {
        this.dir = dir;
        this.capBytes = capBytes;
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
    }

    static String hex(byte[] digest) {
        StringBuilder out = new StringBuilder(digest.length * 2);
        for (byte b : digest) out.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return out.toString();
    }

    static String keyOf(String id) {
        try {
            return hex(MessageDigest.getInstance("SHA-256").digest(id.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    File fileOf(String id) {
        return new File(dir, keyOf(id) + ".audio");
    }

    synchronized boolean has(String id) {
        return fileOf(id).isFile();
    }

    /**
     * Appends one base64 part. The completing part verifies size and digest,
     * renames atomically and writes the meta line; failures clean up.
     */
    synchronized void put(String id, int part, int total, long size, String sha256, String mime, byte[] data)
            throws IOException {
        if (id == null || id.isEmpty() || part < 0 || total <= 0 || part >= total
                || size <= 0 || size > MAX_FILE_BYTES || data == null || data.length > MAX_PART_BYTES
                || sha256 == null || !sha256.matches("[a-f0-9]{64}")) {
            throw new IOException("offline-args");
        }
        File partial = new File(dir, keyOf(id) + ".part");
        boolean fresh = part == 0;
        if (fresh) partial.delete();
        if (!fresh && !partial.isFile()) throw new IOException("offline-sequence");
        try (OutputStream out = new FileOutputStream(partial, true)) {
            out.write(data);
        }
        if (part < total - 1) return;
        if (partial.length() != size || !sha256.equals(digestOf(partial))) {
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            throw new IOException("offline-digest");
        }
        File done = fileOf(id);
        if (!partial.renameTo(done)) {
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            throw new IOException("offline-rename");
        }
        done.setLastModified(System.currentTimeMillis());
        writeMeta(new File(dir, keyOf(id) + ".meta"), id + "\t" + size + "\t" + (mime == null ? "" : mime) + "\t" + sha256);
        evict();
    }

    private static String digestOf(File file) throws IOException {
        try {
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            try (java.io.FileInputStream in = new java.io.FileInputStream(file)) {
                byte[] buffer = new byte[64 * 1024];
                for (int n; (n = in.read(buffer)) != -1; ) hash.update(buffer, 0, n);
            }
            return hex(hash.digest());
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static void writeMeta(File meta, String line) throws IOException {
        try (OutputStream out = new FileOutputStream(meta)) {
            out.write(line.getBytes(StandardCharsets.UTF_8));
        }
        meta.setLastModified(System.currentTimeMillis());
    }

    /** Every stored recording id, from the meta sidecars. */
    synchronized List<String> index() {
        List<String> ids = new ArrayList<>();
        File[] metas = dir.listFiles((d, name) -> name.endsWith(".meta"));
        if (metas == null) return ids;
        for (File meta : metas) {
            try {
                byte[] raw = java.nio.file.Files.readAllBytes(meta.toPath());
                String line = new String(raw, StandardCharsets.UTF_8);
                int tab = line.indexOf('\t');
                if (tab > 0) ids.add(line.substring(0, tab));
            } catch (IOException ignored) { }
        }
        return ids;
    }

    synchronized void delete(List<String> ids) {
        if (ids == null) return;
        for (String id : ids) {
            if (id == null || id.isEmpty()) continue;
            String key = keyOf(id);
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".audio").delete();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".meta").delete();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".part").delete();
        }
    }

    synchronized long totalBytes() {
        long total = 0;
        File[] files = dir.listFiles((d, name) -> name.endsWith(".audio"));
        if (files == null) return 0;
        for (File file : files) total += file.length();
        return total;
    }

    /** Keeps the store under the cap, oldest first. */
    synchronized void evict() {
        File[] files = dir.listFiles((d, name) -> name.endsWith(".audio"));
        if (files == null) return;
        long total = 0;
        for (File file : files) total += file.length();
        if (total <= capBytes) return;
        Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (File file : files) {
            if (total <= capBytes) break;
            total -= file.length();
            String key = file.getName().substring(0, file.getName().length() - ".audio".length());
            //noinspection ResultOfMethodCallIgnored
            file.delete();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".meta").delete();
        }
    }
}
