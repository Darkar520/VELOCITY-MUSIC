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
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Complete audio files under filesDir/offline-audio, keyed by SHA-256 of the
 * recording id. Parts arrive over the bridge in strict monotonic sequence, the
 * digest is verified before the file becomes visible, and an LRU cap bounds
 * total disk usage while protecting the actively playing item. java.io only:
 * the JVM tests exercise it against a temp directory.
 */
final class OfflineStore {
    private static final int MAX_PART_BYTES = 700 * 1024; // one 512 KiB part, base64-expanded
    private static final long MAX_FILE_BYTES = 256L * 1024 * 1024;

    private static final class UploadState {
        int nextPart;
        final int total;
        final long size;
        final String sha256;
        long bytes;

        UploadState(int total, long size, String sha256) {
            this.nextPart = 0;
            this.total = total;
            this.size = size;
            this.sha256 = sha256;
            this.bytes = 0;
        }
    }

    private final File dir;
    private final long capBytes;
    private final Map<String, UploadState> uploads = new HashMap<>();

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

    static boolean validId(String id) {
        return id != null && !id.isEmpty() && id.indexOf('\t') < 0 && id.indexOf('\n') < 0 && id.indexOf('\r') < 0;
    }

    File fileOf(String id) {
        return new File(dir, keyOf(id) + ".audio");
    }

    synchronized boolean has(String id) {
        return validId(id) && fileOf(id).isFile();
    }

    /** Refreshes lastModified so eviction follows real recency of use (LRU). */
    synchronized void touch(String id) {
        if (!validId(id)) return;
        File file = fileOf(id);
        if (file.isFile()) {
            //noinspection ResultOfMethodCallIgnored
            file.setLastModified(System.currentTimeMillis());
        }
    }

    synchronized List<String> put(String id, int part, int total, long size, String sha256, String mime, byte[] data)
            throws IOException {
        return put(id, part, total, size, sha256, mime, data, null);
    }

    /**
     * Appends one part in strict monotonic order (0, 1, ..., total - 1). The
     * completing part verifies size and digest, renames atomically, writes the
     * meta sidecar, runs LRU eviction (skipping {@code protectId}) and returns
     * any evicted recording ids.
     */
    synchronized List<String> put(String id, int part, int total, long size, String sha256, String mime,
            byte[] data, String protectId) throws IOException {
        return put(id, part, total, size, sha256, mime, data, protectId, List.of(), false);
    }

    synchronized List<String> put(String id, int part, int total, long size, String sha256, String mime,
            byte[] data, String protectId, List<String> upcoming, boolean background) throws IOException {
        if (!validId(id) || part < 0 || total <= 0 || part >= total
                || size <= 0 || size > MAX_FILE_BYTES || data == null || data.length > MAX_PART_BYTES
                || sha256 == null || !sha256.matches("[a-f0-9]{64}")) {
            throw new IOException("offline-args");
        }
        String key = keyOf(id);
        File partial = new File(dir, key + ".part");
        boolean fresh = part == 0;
        UploadState state;
        if (fresh) {
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            uploads.remove(key);
            if (background && totalBytes() - fileOf(id).length() + size > capBytes) {
                throw new IOException("offline-capacity");
            }
            state = new UploadState(total, size, sha256);
            uploads.put(key, state);
        } else {
            state = uploads.get(key);
            if (state == null || !partial.isFile() || part != state.nextPart
                    || state.total != total || state.size != size || !state.sha256.equals(sha256)) {
                uploads.remove(key);
                //noinspection ResultOfMethodCallIgnored
                partial.delete();
                throw new IOException("offline-sequence");
            }
        }
        if (state.bytes + data.length > size) {
            uploads.remove(key);
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            throw new IOException("offline-size");
        }
        try (OutputStream out = new FileOutputStream(partial, true)) {
            out.write(data);
        }
        state.bytes += data.length;
        state.nextPart = part + 1;
        if (part < total - 1) return List.of();
        uploads.remove(key);
        if (partial.length() != size || !sha256.equals(digestOf(partial))) {
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            throw new IOException("offline-digest");
        }
        File done = fileOf(id);
        // A foreground write may have completed between chunks. Background
        // migration must never make room by evicting an earlier recording.
        if (background && totalBytes() - done.length() + size > capBytes) {
            partial.delete();
            throw new IOException("offline-capacity");
        }
        if (!partial.renameTo(done)) {
            //noinspection ResultOfMethodCallIgnored
            partial.delete();
            throw new IOException("offline-rename");
        }
        //noinspection ResultOfMethodCallIgnored
        done.setLastModified(System.currentTimeMillis());
        String cleanMime = mime == null ? "" : mime.replace('\t', ' ').replace('\n', ' ').replace('\r', ' ');
        writeMeta(new File(dir, key + ".meta"), id + "\t" + size + "\t" + cleanMime + "\t" + sha256);
        return evict(protectId, id, upcoming);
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

    private static String readId(File meta) {
        if (!meta.isFile()) return null;
        try {
            byte[] raw = java.nio.file.Files.readAllBytes(meta.toPath());
            String line = new String(raw, StandardCharsets.UTF_8);
            int tab = line.indexOf('\t');
            return tab > 0 ? line.substring(0, tab) : null;
        } catch (IOException ignored) {
            return null;
        }
    }

    private static void writeMeta(File meta, String line) throws IOException {
        File tmp = new File(meta.getPath() + ".tmp");
        try (OutputStream out = new FileOutputStream(tmp)) {
            out.write(line.getBytes(StandardCharsets.UTF_8));
        }
        if (!tmp.renameTo(meta)) {
            try (OutputStream out = new FileOutputStream(meta)) {
                out.write(line.getBytes(StandardCharsets.UTF_8));
            }
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        meta.setLastModified(System.currentTimeMillis());
    }

    /** Every stored recording id whose backing .audio file exists. */
    synchronized List<String> index() {
        List<String> ids = new ArrayList<>();
        File[] metas = dir.listFiles((d, name) -> name.endsWith(".meta"));
        if (metas == null) return ids;
        for (File meta : metas) {
            String name = meta.getName();
            String key = name.substring(0, name.length() - ".meta".length());
            if (!new File(dir, key + ".audio").isFile()) continue;
            String id = readId(meta);
            if (id != null && !id.isEmpty()) ids.add(id);
        }
        return ids;
    }

    synchronized void delete(List<String> ids) {
        if (ids == null) return;
        for (String id : ids) {
            if (!validId(id)) continue;
            String key = keyOf(id);
            uploads.remove(key);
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

    synchronized List<String> evict() {
        return evict(null);
    }

    /**
     * Keeps the store under the cap, oldest lastModified first, skipping the
     * protected active item. Returns the recording ids removed from disk.
     */
    synchronized List<String> evict(String protectId) {
        return evict(protectId, null, List.of());
    }

    synchronized List<String> evict(String protectId, String written, List<String> upcoming) {
        List<String> evicted = new ArrayList<>();
        File[] files = dir.listFiles((d, name) -> name.endsWith(".audio"));
        if (files == null) return evicted;
        long total = 0;
        for (File file : files) total += file.length();
        if (total <= capBytes) return evicted;
        java.util.Set<String> protectedKeys = new java.util.HashSet<>();
        if (validId(protectId)) protectedKeys.add(keyOf(protectId));
        if (validId(written)) protectedKeys.add(keyOf(written));
        for (String next : upcoming) if (validId(next)) protectedKeys.add(keyOf(next));
        Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (File file : files) {
            if (total <= capBytes) break;
            String key = file.getName().substring(0, file.getName().length() - ".audio".length());
            if (protectedKeys.contains(key)) continue;
            File meta = new File(dir, key + ".meta");
            String id = readId(meta);
            total -= file.length();
            //noinspection ResultOfMethodCallIgnored
            file.delete();
            //noinspection ResultOfMethodCallIgnored
            meta.delete();
            if (id != null && !id.isEmpty()) evicted.add(id);
        }
        return evicted;
    }
}
