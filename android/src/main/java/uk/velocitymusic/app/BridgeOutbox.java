package uk.velocitymusic.app;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/**
 * Commands wait for their transport; a blocked head preserves strict FIFO order.
 * Per-op replacement ensures a new open never drops queue, URL, artwork, hello
 * or offline mutations, and bounding never evicts offline-put or offline-delete.
 */
final class BridgeOutbox {
    static final int LIMIT = 64;
    static final int HARD_LIMIT = 512;

    record Command(String op, String data, boolean direct, boolean replaceable) {
        Command(String data, boolean direct, boolean replaceable) {
            this("", data, direct, replaceable);
        }
    }

    private final ArrayDeque<Command> commands = new ArrayDeque<>();

    void offer(String data, boolean direct, boolean replaces) {
        if (replaces) commands.removeIf(Command::replaceable);
        makeRoomForEvictable();
        commands.addLast(new Command("", data, direct, true));
    }

    void offerOffline(String data) {
        if (commands.size() >= HARD_LIMIT) return;
        if (commands.size() >= LIMIT) removeOldestReplaceable();
        commands.addLast(new Command("offline-put", data, true, false));
    }

    /** Unified in-process FIFO enqueue with per-op coalescing semantics. */
    void offerOp(String op, String data) {
        if ("offline-put".equals(op) || "offline-delete".equals(op)) {
            if (commands.size() >= HARD_LIMIT) return;
            if (commands.size() >= LIMIT) removeOldestReplaceable();
            commands.addLast(new Command(op, data, true, false));
            return;
        }
        if ("open".equals(op)) {
            commands.removeIf(c -> c.replaceable() && isSupersededByOpen(c.op()));
        } else if ("queue".equals(op) || "seek".equals(op) || "volume".equals(op)) {
            commands.removeIf(c -> c.replaceable() && op.equals(c.op()));
        }
        makeRoomForEvictable();
        commands.addLast(new Command(op, data, true, true));
    }

    private static boolean isSupersededByOpen(String priorOp) {
        return "open".equals(priorOp) || "seek".equals(priorOp) || "play".equals(priorOp)
                || "pause".equals(priorOp) || "next".equals(priorOp) || "prev".equals(priorOp);
    }

    private void makeRoomForEvictable() {
        while (commands.size() >= LIMIT) {
            if (!removeOldestReplaceable()) break;
        }
    }

    private boolean removeOldestReplaceable() {
        Iterator<Command> it = commands.iterator();
        while (it.hasNext()) {
            if (it.next().replaceable()) {
                it.remove();
                return true;
            }
        }
        return false;
    }

    List<Command> drain(boolean directReady, boolean controllerReady) {
        List<Command> ready = new ArrayList<>();
        while (!commands.isEmpty()) {
            Command next = commands.peekFirst();
            if (next.direct() ? !directReady : !controllerReady) break;
            ready.add(commands.removeFirst());
        }
        return ready;
    }

    void clear() { commands.clear(); }
    int size() { return commands.size(); }
}
