package xyz.echomancer.app;

import static org.junit.Assert.*;
import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.junit.Test;

public class ReaderProtocolTest {
    @Test public void onlyRetryableFailuresPreserveTheContinuation() {
        assertTrue(ReaderStream.httpFailure(429).retryable);
        assertTrue(ReaderStream.httpFailure(503).retryable);
        assertTrue(ReaderStream.streamFailure("IN_PROGRESS").retryable);
        assertTrue(ReaderStream.streamFailure("RATE_LIMITED").retryable);
        assertTrue(ReaderStream.streamFailure("READER_FAILED").retryable);
        assertFalse(ReaderStream.httpFailure(401).retryable);
        assertFalse(ReaderStream.streamFailure("VOICE_UNAVAILABLE").retryable);
        assertFalse(ReaderStream.streamFailure("ALREADY_GENERATED").retryable);
    }

    @Test public void replayUsesPrivateCiphertextAndAnEphemeralKey() throws Exception {
        java.io.File root = java.nio.file.Files.createTempDirectory("reader-replay-test").toFile();
        try {
            ReaderReplay replay = new ReaderReplay(root);
            byte[] audio = "fake audio bytes".getBytes(StandardCharsets.UTF_8);
            java.io.File clip = replay.save(audio);
            assertArrayEquals(audio, replay.load(clip));
            assertFalse(new String(java.nio.file.Files.readAllBytes(clip.toPath()), StandardCharsets.ISO_8859_1)
                .contains("fake audio bytes"));
            replay.invalidate();
            assertThrows(java.io.IOException.class, () -> replay.load(clip));
            assertThrows(java.io.IOException.class, () -> replay.save(audio));
            replay.delete();
            assertFalse(clip.exists());
        } finally { ReaderReplay.clearOrphans(root); }
    }

    @Test public void sameBoundariesAsWeb() {
        assertEquals(List.of(new ReaderPieces.Span(2, 18), new ReaderPieces.Span(20, 26)),
            ReaderPieces.split("  Dr. King speaks.\n\nHello!  "));
        assertEquals(List.of(new ReaderPieces.Span(0, 5)), ReaderPieces.split("Hello"));
        assertEquals(List.of(), ReaderPieces.split("\u00a0 \n"));
        String text = "a" + new String(Character.toChars(0x1f30d)).repeat(1200);
        int offset = 0;
        for (var span : ReaderPieces.split(text)) {
            assertEquals(offset, span.start());
            assertTrue(span.end() - span.start() <= 800);
            assertFalse(Character.isHighSurrogate(text.charAt(span.end() - 1)));
            offset = span.end();
        }
        assertEquals(text.length(), offset);
    }

    @Test public void readsBinaryByLengthWithoutScanningForBoundaries() throws Exception {
        var reader = response("--abc\r\nContent-Type: audio/mpeg\r\nContent-Length: 9\r\n\r\nx\r\n--abc!\r\n--abc--\r\n");
        assertEquals("audio/mpeg", reader.next().mime());
        assertNull(reader.next());
    }

    @Test public void doesNotDeliverTruncatedPart() {
        var prefix = "--abc\r\nContent-Type: audio/mpeg\r\nContent-Length: 9\r\n\r\nx";
        assertThrows(EOFException.class, () -> response(prefix).next());
    }

    private ReaderMultipart response(String value) throws Exception {
        return new ReaderMultipart("multipart/mixed; boundary=abc", new ByteArrayInputStream(value.getBytes(StandardCharsets.UTF_8)));
    }
}
