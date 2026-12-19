package uk.velocitymusic.app;

import org.junit.Test;
import static org.junit.Assert.*;

public class BridgeJsonTest {
    @Test public void extractsOpSeqAndSessionWithoutFullParse() {
        String large = "{\"op\":\"offline-put\",\"seq\":42,\"session\":\"s-1\",\"meta\":{\"op\":\"ignored\"},\"data\":\""
                + "A".repeat(700_000) + "\"}";
        assertEquals("offline-put", BridgeJson.peekString(large, "op"));
        assertEquals(42, BridgeJson.peekInt(large, "seq", 0));
        assertEquals("s-1", BridgeJson.peekString(large, "session"));
    }

    @Test public void handlesEscapesWhitespaceAndMalformedPayloads() {
        String json = " { \"nested\": [1, {\"op\": \"fake\"}], \"op\" : \"open\" , \"seq\": 7, \"id\": \"a\\\"b\" } ";
        assertEquals("open", BridgeJson.peekString(json, "op"));
        assertEquals(7, BridgeJson.peekInt(json, "seq", -1));
        assertEquals("a\"b", BridgeJson.peekString(json, "id"));
        assertEquals("", BridgeJson.peekString("{broken", "op"));
        assertEquals(-1, BridgeJson.peekInt("{\"seq\":\"bad\"}", "seq", -1));
        assertEquals("", BridgeJson.peekString(null, "op"));
    }
}
