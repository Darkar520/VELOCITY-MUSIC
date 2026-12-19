package uk.velocitymusic.app;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/** Commands wait for their actual transport; a blocked head preserves order. */
final class BridgeOutbox {
    static final int LIMIT = 64;
    record Command(String data, boolean direct, boolean replaceable) { }

    private final ArrayDeque<Command> commands = new ArrayDeque<>();

    void offer(String data, boolean direct, boolean replaces) {
        if (replaces) commands.removeIf(Command::replaceable);
        if (commands.size() >= LIMIT) commands.removeFirst();
        commands.addLast(new Command(data, direct, true));
    }

    void offerOffline(String data) {
        if (commands.size() >= LIMIT) commands.removeFirst();
        commands.addLast(new Command(data, true, false));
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
