package xyz.echomancer.app;

import android.content.Context;
import android.net.Uri;
import android.os.SystemClock;
import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.regex.Pattern;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

final class ReaderApi {
    static final String ORIGIN = "https://sonalit.io";
    static final String CALLBACK = ORIGIN + "/auth/companion/android-return";
    private static final String CLIENT = "xyz.echomancer.app";
    private static final String TOKEN = "/api/auth/companion/token";
    private static final MediaType JSON = MediaType.get("application/json");
    private static final Pattern OPAQUE = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .readTimeout(310, java.util.concurrent.TimeUnit.SECONDS).build();
    private static ReaderApi instance;
    private final ReaderCredentials store;
    private String access;
    private long accessUntil;
    private Pending pending;
    private volatile boolean disconnecting;

    private record Pending(String state, String verifier, long expires) {}

    static synchronized ReaderApi get(Context context) {
        if (instance == null) instance = new ReaderApi(context.getApplicationContext());
        return instance;
    }

    private ReaderApi(Context context) { store = new ReaderCredentials(context); }

    private static String encode(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static String random() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return encode(bytes);
    }

    boolean disconnecting() { return disconnecting; }

    boolean connected() { return !disconnecting && store.exists(); }

    synchronized Uri consent() throws Exception {
        if (connected() || disconnecting) throw new IOException("Already connected or signing out.");
        String verifier = random();
        String state = random();
        pending = new Pending(state, verifier, SystemClock.elapsedRealtime() + 15 * 60_000);
        String challenge = encode(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
        return Uri.parse(ORIGIN + "/auth/companion").buildUpon()
            .appendQueryParameter("client_id", CLIENT).appendQueryParameter("redirect_uri", CALLBACK)
            .appendQueryParameter("code_challenge", challenge).appendQueryParameter("code_challenge_method", "S256")
            .appendQueryParameter("state", state).build();
    }

    synchronized boolean complete(Uri uri) throws Exception {
        if (uri == null || !uri.isHierarchical() || uri.getFragment() != null ||
            !CALLBACK.equals(uri.buildUpon().clearQuery().build().toString()) ||
            uri.getQueryParameters("state").size() != 1 || pending == null || disconnecting ||
            pending.expires() <= SystemClock.elapsedRealtime() || !pending.state().equals(uri.getQueryParameter("state"))) {
            throw new IOException("Start connecting again from Sonalit.");
        }
        Pending proof = pending;
        if (uri.getQueryParameterNames().size() != 2) throw new IOException("Invalid reader callback.");
        if (uri.getQueryParameters("error").size() == 1 && "access_denied".equals(uri.getQueryParameter("error"))) {
            pending = null;
            return false;
        }
        String code = uri.getQueryParameter("code");
        if (uri.getQueryParameters("code").size() != 1 || !opaque(code)) throw new IOException("Invalid reader callback.");
        // Keep the proof until the new credentials have been durably installed.
        // A network failure or an expired single-use code can then be retried
        // with a freshly issued code from the same consent page.
        JSONObject credentials = token(new JSONObject().put("grantType", "authorization_code").put("clientId", CLIENT)
            .put("redirectUri", CALLBACK).put("code", code).put("state", proof.state()).put("verifier", proof.verifier()));
        install(credentials);
        if (pending == proof) pending = null;
        return true;
    }

    private static boolean opaque(String value) { return value != null && OPAQUE.matcher(value).matches(); }

    private static Request makeRequest(String path, String method, JSONObject body, String access, boolean prefix) {
        Request.Builder request = new Request.Builder().url(ORIGIN + path);
        if (access != null) request.header("Authorization", "Bearer " + access);
        if (prefix) request.header("X-Reader-Delivery", "prefix");
        return request.method(method, body == null ? null : RequestBody.create(body.toString(), JSON)).build();
    }

    private JSONObject token(JSONObject body) throws IOException, JSONException {
        try (Response response = HTTP.newCall(makeRequest(TOKEN, "POST", body, null, false)).execute()) {
            if (response.code() == 401) {
                access = null;
                store.clear();
                throw new IOException("Connect the Android reader again.");
            }
            if (!response.isSuccessful() || response.body() == null) throw new IOException("Could not connect to Sonalit.");
            return new JSONObject(response.body().string());
        }
    }

    private void install(JSONObject pair) throws IOException, JSONException {
        String nextAccess = pair.getString("accessToken");
        String nextRefresh = pair.getString("refreshToken");
        long lifetime = pair.getLong("expiresIn");
        if (!opaque(nextAccess) || !opaque(nextRefresh) || lifetime <= 0 || lifetime > 900) throw new IOException("Invalid reader connection.");
        store.save(nextRefresh);
        access = nextAccess;
        accessUntil = SystemClock.elapsedRealtime() + lifetime * 1000;
    }

    private synchronized String currentAccess() throws IOException, JSONException {
        if (disconnecting) throw new IOException("Connect the Android reader again.");
        if (access != null && SystemClock.elapsedRealtime() < accessUntil - 30_000) return access;
        refresh();
        return access;
    }

    private void refresh() throws IOException, JSONException {
        String refresh = store.load();
        if (refresh == null) throw new IOException("Connect the Android reader again.");
        install(token(new JSONObject().put("grantType", "refresh_token").put("refreshToken", refresh)));
    }

    Call call(String path, String method, JSONObject body, boolean prefix) throws IOException, JSONException {
        return HTTP.newCall(makeRequest("/api/reader/" + path, method, body, currentAccess(), prefix));
    }

    synchronized void rejected() {
        access = null;
        store.clear();
    }

    void disconnect() { disconnecting = true; }

    synchronized boolean revoke() {
        try {
            pending = null;
            if (!store.exists()) return true;
            if (access == null || SystemClock.elapsedRealtime() >= accessUntil - 30_000) refresh();
            try (Response response = HTTP.newCall(makeRequest("/api/reader/connection", "DELETE", null, access, false)).execute()) {
                return response.code() == 204 || response.code() == 401;
            }
        } catch (Exception error) {
            return !store.exists();
        } finally {
            rejected();
            disconnecting = false;
        }
    }
}
