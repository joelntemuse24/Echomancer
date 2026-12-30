package xyz.echomancer.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.WebResourceResponse;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;

/**
 * Holds the most recent Android share (ACTION_SEND) until the web app picks it up.
 * Shared files are copied into the app cache (content:// URIs from other apps are only
 * readable while the grant lasts) and served to the page from a same-origin path that
 * never reaches the network.
 */
public final class ShareStore {
    private static final String TAG = "EchomancerShare";
    public static final String FILE_PATH = "/__echomancer_native_share__";

    private static String kind; // "text" | "url" | "file"
    private static String text;
    private static String mime;
    private static String name;
    private static File file;
    private static long id = 0;

    private ShareStore() {}

    public static synchronized void capture(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        clearFile();
        kind = null;
        text = null;
        mime = null;
        name = null;

        Uri stream = null;
        try {
            stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        } catch (RuntimeException e) {
            Log.w(TAG, "Bad EXTRA_STREAM", e);
        }
        String type = intent.getType();

        if (stream != null) {
            if (!"content".equals(stream.getScheme()) && !"file".equals(stream.getScheme())) {
                Log.w(TAG, "Ignoring shared stream with scheme " + stream.getScheme());
                return;
            }
            try {
                ContentResolver cr = context.getContentResolver();
                String display = queryDisplayName(cr, stream);
                String resolved = type != null ? type : cr.getType(stream);
                File dir = new File(context.getCacheDir(), "shared");
                if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("mkdir failed");
                File out = new File(dir, "share-" + System.currentTimeMillis() + "-" + sanitize(display));
                try (InputStream in = cr.openInputStream(stream); OutputStream os = new FileOutputStream(out)) {
                    if (in == null) throw new IllegalStateException("no stream");
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                }
                file = out;
                name = display != null ? display : out.getName();
                mime = resolved != null ? resolved : guessMime(name);
                kind = "file";
                id++;
            } catch (Exception e) {
                Log.w(TAG, "Could not copy shared file", e);
                clearFile();
            }
            return;
        }

        CharSequence extra = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (extra == null) return;
        String value = extra.toString().trim();
        if (value.isEmpty()) return;
        text = value;
        mime = "text/plain";
        CharSequence subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        name = subject != null ? subject.toString() : null;
        kind = value.matches("(?is)^https?://\\S+$") ? "url" : "text";
        id++;
    }

    public static synchronized boolean hasPending() {
        return kind != null;
    }

    /** JSON describing the pending share, or null. Does not clear it. */
    public static synchronized String peekJson() {
        if (kind == null) return null;
        try {
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("kind", kind);
            if (text != null) o.put("text", text);
            if (mime != null) o.put("mime", mime);
            if (name != null) o.put("name", name);
            if ("file".equals(kind) && file != null) {
                o.put("size", file.length());
                o.put("url", FILE_PATH + "?id=" + id);
            }
            return o.toString();
        } catch (Exception e) {
            return null;
        }
    }

    public static synchronized void clear(long which) {
        if (which != id) return;
        kind = null;
        text = null;
        clearFile();
    }

    /** Serve the copied shared file for the in-page fetch; null if the request is not ours. */
    public static synchronized WebResourceResponse intercept(Uri uri) {
        if (uri == null || !("sonalit.io".equals(uri.getHost()) || "echomancer.xyz".equals(uri.getHost())) || !FILE_PATH.equals(uri.getPath())) return null;
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        if (file == null || !file.exists() || !"file".equals(kind)) {
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, null);
        }
        try {
            return new WebResourceResponse(
                mime != null ? mime : "application/octet-stream",
                null,
                200,
                "OK",
                headers,
                new FileInputStream(file)
            );
        } catch (Exception e) {
            return new WebResourceResponse("text/plain", "utf-8", 500, "Error", headers, null);
        }
    }

    private static void clearFile() {
        if (file != null && file.exists() && !file.delete()) Log.d(TAG, "old share file not deleted");
        file = null;
    }

    private static String queryDisplayName(ContentResolver cr, Uri uri) {
        if (!"content".equals(uri.getScheme())) return uri.getLastPathSegment();
        try (Cursor c = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return c.getString(idx);
            }
        } catch (RuntimeException e) {
            Log.d(TAG, "display name query failed");
        }
        return uri.getLastPathSegment();
    }

    private static String sanitize(String raw) {
        String s = raw == null ? "shared" : raw.replaceAll("[^A-Za-z0-9._-]", "_");
        if (s.length() > 80) s = s.substring(s.length() - 80);
        return s.isEmpty() ? "shared" : s;
    }

    private static String guessMime(String filename) {
        String f = filename == null ? "" : filename.toLowerCase();
        if (f.endsWith(".pdf")) return "application/pdf";
        if (f.endsWith(".epub")) return "application/epub+zip";
        if (f.endsWith(".txt")) return "text/plain";
        return "application/octet-stream";
    }
}
