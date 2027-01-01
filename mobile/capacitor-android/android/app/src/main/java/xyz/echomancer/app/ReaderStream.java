package xyz.echomancer.app;

import java.io.EOFException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import okhttp3.Call;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;

final class ReaderStream {
    interface Listener {
        void session(String voice);
        void audio(int sentence, int start, int end, double duration, byte[] bytes) throws IOException;
    }
    interface Transport {
        Call call(String path, String method, JSONObject body, boolean prefix) throws Exception;
        void rejected(Call call);
    }

    private final Transport api;
    private final String key = UUID.randomUUID().toString();
    private String text;
    private List<ReaderPieces.Span> pieces;
    private volatile boolean cancelled;
    private volatile Call active;
    private volatile String session;
    private int index;
    private int offset;
    private String proof;

    ReaderStream(Transport api, String text) {
        this.api = api;
        this.text = text;
        pieces = ReaderPieces.split(text);
    }

    int nextIndex() { return index; }
    boolean hasNext() { return pieces != null && index < pieces.size(); }

    void releaseSource() {
        text = null;
        pieces = null;
        proof = null;
    }

    void next(Listener listener) throws Exception {
        if (!hasNext() || cancelled) return;
        var span = pieces.get(index);
        boolean opening = session == null;
        JSONObject payload = new JSONObject().put("sentenceIndex", index).put("start", span.start())
            .put("text", text.substring(span.start(), span.end()));
        if (opening) payload.put("idempotencyKey", key);
        if (proof != null) payload.put("resumeOffset", offset).put("resumeToken", proof);
        Call call = api.call(opening ? "sessions" : "sessions/" + session + "/seek", "POST", payload, true);
        active = call;
        if (cancelled) call.cancel();
        try (Response response = call.execute()) {
            ResponseBody body = response.body();
            if (response.code() == 401) api.rejected(call);
            if (!response.isSuccessful() || body == null) {
                throw httpFailure(response.code());
            }
            var multipart = new ReaderMultipart(response.header("Content-Type", ""), body.byteStream());
            boolean sawSession = false;
            ReaderMultipart.Part part;
            while (!cancelled && (part = multipart.next()) != null) {
                if (!part.mime().equals("application/json")) throw new IOException("Missing reader metadata.");
                JSONObject event = new JSONObject(new String(part.bytes(), StandardCharsets.UTF_8));
                String type = event.getString("type");
                if (!sawSession && !type.equals("session")) throw new IOException("Missing reader session.");
                switch (type) {
                    case "session" -> {
                        String id = event.getString("sessionId");
                        if (sawSession || !UUID.fromString(id).toString().equals(id) || (session != null && !session.equals(id))) throw new IOException();
                        session = id;
                        sawSession = true;
                        listener.session(event.getString("voice"));
                    }
                    case "audio" -> {
                        int start = event.getInt("start");
                        int end = event.getInt("end");
                        double duration = event.getDouble("durationSeconds");
                        boolean more = event.getBoolean("more");
                        String nextProof = more ? event.getString("resumeToken") : null;
                        if (event.getInt("sentenceIndex") != index || start != span.start() + offset || end <= start || end > span.end()
                            || (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1)))
                            || !Double.isFinite(duration) || duration <= 0 || (more && (end == span.end() || nextProof.isEmpty()))) throw new IOException();
                        var audio = multipart.next();
                        if (audio == null || !audio.mime().equals("audio/mpeg")) throw new EOFException();
                        listener.audio(index, start, end, duration, audio.bytes());
                        offset = end - span.start();
                        proof = nextProof;
                        if (!more && end == span.end()) {
                            index++;
                            offset = 0;
                            return;
                        }
                        if (!more) throw new ReaderError("Monthly reading hours used up.");
                    }
                    case "quota_reached" -> throw new ReaderError("Monthly reading hours used up.");
                    case "cancelled" -> throw new ReaderError("Reading stopped.");
                    case "failed" -> throw streamFailure(event.optString("code"));
                    default -> throw new IOException("Unexpected reader response.");
                }
            }
            if (!cancelled) throw new EOFException();
        } finally { active = null; }
    }

    void cancel() {
        cancelled = true;
        Call call = active;
        if (call != null) call.cancel();
    }

    void delete() {
        if (session == null) return;
        try (Response ignored = api.call("sessions/" + session, "DELETE", null, false).execute()) {
            // The server expires private copies even if the app is offline.
        } catch (Exception ignored) { }
    }

    static ReaderError httpFailure(int status) {
        return switch (status) {
            case 401 -> new ReaderError("Connect the Android reader again.");
            case 409 -> new ReaderError("Reading stopped or your reading voice is unavailable. Check Sonalit voice settings.");
            case 429 -> new ReaderError("Reading is busy. Tap Play to retry.", true);
            default -> status >= 500 ? new ReaderError("Could not start this part. Tap Play to retry.", true)
                : new ReaderError("Could not start this part.");
        };
    }

    static ReaderError streamFailure(String code) {
        return switch (code) {
            case "IN_PROGRESS", "RATE_LIMITED" -> new ReaderError("Reading is busy. Tap Play to retry.", true);
            case "READER_FAILED" -> new ReaderError("Could not read this part. Tap Play to retry.", true);
            case "VOICE_UNAVAILABLE" -> new ReaderError("Your reading voice is unavailable. Check Sonalit voice settings.");
            case "ALREADY_GENERATED" -> new ReaderError("This part was already generated but is no longer available.");
            default -> new ReaderError("Could not read this part.");
        };
    }

    static final class ReaderError extends IOException {
        final boolean retryable;
        ReaderError(String message) { this(message, false); }
        ReaderError(String message, boolean retryable) { super(message); this.retryable = retryable; }
    }
}
