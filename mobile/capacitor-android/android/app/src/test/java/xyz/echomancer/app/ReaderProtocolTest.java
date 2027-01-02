package xyz.echomancer.app;

import static org.junit.Assert.*;
import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;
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

    @Test public void transientFailureAfterAudioRetriesOnlyTheRemainingRange() throws Exception {
        String session = "f5be9765-d55e-480d-b7ad-67fe76088aaa";
        String opened = part("application/json", "{\"type\":\"session\",\"sessionId\":\"" + session + "\",\"voice\":\"Drew\"}");
        String first = opened + part("application/json", "{\"type\":\"audio\",\"start\":0,\"end\":2,\"sentenceIndex\":0,\"durationSeconds\":1,\"more\":true,\"resumeToken\":\"proof\"}")
            + part("audio/mpeg", "aa") + part("application/json", "{\"type\":\"failed\",\"code\":\"READER_FAILED\"}");
        String suffix = opened + part("application/json", "{\"type\":\"audio\",\"start\":2,\"end\":5,\"sentenceIndex\":0,\"durationSeconds\":1,\"more\":false}")
            + part("audio/mpeg", "bbb");
        List<JSONObject> requests = new ArrayList<>();
        List<String> paths = new ArrayList<>();
        OkHttpClient client = new OkHttpClient.Builder().addInterceptor(chain -> new Response.Builder().request(chain.request())
            .code(200).protocol(Protocol.HTTP_1_1).message("OK").header("Content-Type", "multipart/mixed; boundary=abc")
            .body(ResponseBody.create(requests.size() == 1 ? first : suffix, MediaType.get("multipart/mixed"))).build()).build();
        var stream = new ReaderStream(new ReaderStream.Transport() {
            @Override public Call call(String path, String method, JSONObject body, boolean prefix) {
                assertTrue(prefix);
                requests.add(body);
                paths.add(path);
                return client.newCall(new Request.Builder().url("https://example.test/").build());
            }
            @Override public void rejected(Call call) { fail("Unexpected authentication failure"); }
        }, "Hello");
        List<Integer> starts = new ArrayList<>();
        var listener = new ReaderStream.Listener() {
            @Override public void session(String voice) { assertEquals("Drew", voice); }
            @Override public void audio(int index, int start, int end, double duration, byte[] bytes) { starts.add(start); }
        };
        assertTrue(assertThrows(ReaderStream.ReaderError.class, () -> stream.next(listener)).retryable);
        stream.next(listener);
        assertFalse(stream.hasNext());
        assertEquals(List.of(0, 2), starts);
        assertEquals(List.of("sessions", "sessions/" + session + "/seek"), paths);
        assertEquals("Hello", requests.get(1).getString("text"));
        assertEquals(2, requests.get(1).getInt("resumeOffset"));
        assertEquals("proof", requests.get(1).getString("resumeToken"));
    }

    private String part(String mime, String payload) {
        return "--abc\r\nContent-Type: " + mime + "\r\nContent-Length: " + payload.length() + "\r\n\r\n" + payload + "\r\n";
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
