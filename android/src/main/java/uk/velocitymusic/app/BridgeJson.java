package uk.velocitymusic.app;

/**
 * Lightweight top-level JSON field reader used on the Main Thread so large
 * base64 offline-put payloads are never parsed into a full JSONObject until
 * they reach the background disk executor.
 */
final class BridgeJson {
    private BridgeJson() { }

    static String peekString(String json, String key) {
        int valueStart = findTopLevelValue(json, key);
        if (valueStart < 0 || json.charAt(valueStart) != '"') return "";
        StringBuilder out = new StringBuilder();
        return readString(json, valueStart, out) >= 0 ? out.toString() : "";
    }

    static int peekInt(String json, String key, int fallback) {
        int valueStart = findTopLevelValue(json, key);
        if (valueStart < 0) return fallback;
        int end = valueStart;
        if (end < json.length() && json.charAt(end) == '-') end++;
        int digitsStart = end;
        while (end < json.length() && Character.isDigit(json.charAt(end))) end++;
        if (end == digitsStart) return fallback;
        try {
            return Integer.parseInt(json.substring(valueStart, end));
        } catch (NumberFormatException invalid) {
            return fallback;
        }
    }

    private static int findTopLevelValue(String json, String key) {
        if (json == null || key == null || key.isEmpty()) return -1;
        int len = json.length();
        int i = skipWs(json, 0);
        if (i >= len || json.charAt(i) != '{') return -1;
        i++;
        StringBuilder token = new StringBuilder();
        while (i < len) {
            i = skipWs(json, i);
            if (i >= len || json.charAt(i) == '}') return -1;
            if (json.charAt(i) == ',') { i++; continue; }
            if (json.charAt(i) != '"') return -1;
            token.setLength(0);
            int afterKey = readString(json, i, token);
            if (afterKey < 0) return -1;
            i = skipWs(json, afterKey);
            if (i >= len || json.charAt(i) != ':') return -1;
            int valueStart = skipWs(json, i + 1);
            if (valueStart >= len) return -1;
            if (key.equals(token.toString())) return valueStart;
            int next = skipValue(json, valueStart);
            if (next < 0) return -1;
            i = next;
        }
        return -1;
    }

    private static int skipWs(String s, int i) {
        while (i < s.length()) {
            char c = s.charAt(i);
            if (c != ' ' && c != '\t' && c != '\r' && c != '\n') break;
            i++;
        }
        return i;
    }

    private static int readString(String s, int start, StringBuilder out) {
        int i = start + 1;
        int len = s.length();
        while (i < len) {
            char c = s.charAt(i++);
            if (c == '"') return i;
            if (c == '\\') {
                if (i >= len) return -1;
                char esc = s.charAt(i++);
                switch (esc) {
                    case '"': case '\\': case '/': if (out != null) out.append(esc); break;
                    case 'b': if (out != null) out.append('\b'); break;
                    case 'f': if (out != null) out.append('\f'); break;
                    case 'n': if (out != null) out.append('\n'); break;
                    case 'r': if (out != null) out.append('\r'); break;
                    case 't': if (out != null) out.append('\t'); break;
                    case 'u':
                        if (i + 4 > len) return -1;
                        if (out != null) {
                            try {
                                out.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            } catch (NumberFormatException invalid) {
                                return -1;
                            }
                        }
                        i += 4;
                        break;
                    default:
                        return -1;
                }
            } else if (out != null) {
                out.append(c);
            }
        }
        return -1;
    }

    private static int skipValue(String s, int start) {
        char c = s.charAt(start);
        if (c == '"') return readString(s, start, null);
        if (c == '{' || c == '[') {
            int depth = 1;
            int i = start + 1;
            int len = s.length();
            while (i < len && depth > 0) {
                char ch = s.charAt(i);
                if (ch == '"') {
                    int end = readString(s, i, null);
                    if (end < 0) return -1;
                    i = end;
                    continue;
                }
                if (ch == '{' || ch == '[') depth++;
                else if (ch == '}' || ch == ']') depth--;
                i++;
            }
            return depth == 0 ? i : -1;
        }
        int i = start;
        while (i < s.length()) {
            char ch = s.charAt(i);
            if (ch == ',' || ch == '}' || ch == ']' || ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') break;
            i++;
        }
        return i > start ? i : -1;
    }
}
