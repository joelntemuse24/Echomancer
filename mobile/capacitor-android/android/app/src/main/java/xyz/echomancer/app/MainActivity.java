package xyz.echomancer.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.lang.ref.WeakReference;
import java.util.Collections;
import java.util.regex.Pattern;

public class MainActivity extends BridgeActivity {
    private static final String TAG = "EchomancerMain";
    private static final String APP_HOST = "sonalit.io";
    /** Pre-rename host. Links to it stay in the app and are rewritten onto {@link #APP_HOST}. */
    private static final String LEGACY_APP_HOST = "echomancer.xyz";
    private static final long IDLE_STOP_DELAY_MS = 20_000L;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile boolean webAudioPlaying = false;
    private boolean inForeground = false;
    private boolean notificationAsked = false;
    /** Auth callback URL waiting to be loaded, kept so the startup page cannot overwrite it. */
    private String pendingAuthUrl = null;
    private boolean authTargetStarted = false;
    private boolean firstPageLoaded = false;
    private boolean pendingAuthReapplied = false;
    private boolean activityCreated = false;
    private static final Pattern AUTH_CODE = Pattern.compile("^[A-Za-z0-9_-]{1,256}$");

    private final Runnable idleStop = new Runnable() {
        @Override
        public void run() {
            // A loaded native media session stays visible while paused. Only the
            // fallback keep-alive (pages without PlaybackProvider) uses this timer.
            if (!ReaderPlayback.ownsMedia() && !webAudioPlaying && !PlaybackKeepAliveService.isSessionActive()) {
                PlaybackKeepAliveService.stop(MainActivity.this);
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = new WeakReference<>(this);
        WebView webView = getBridge().getWebView();
        configureWebView(webView);
        installWebViewClient(webView);
        installBackButton(webView);
        ShareStore.capture(this, getIntent());
        activityCreated = true;
        // A restored activity already has its WebView state; replaying a one-time auth code would be wrong.
        if (savedInstanceState == null) {
            handleViewIntent(getIntent(), webView);
        }
    }

    private void configureWebView(WebView webView) {
        WebSettings s = webView.getSettings();
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);
        webView.setBackgroundColor(0xFF0A0A0A);
        webView.addJavascriptInterface(new NativeBridge(), "EchomancerNative");
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, "SonalitReaderNative", Collections.singleton("https://" + APP_HOST),
                (view, message, origin, mainFrame, reply) -> {
                    if (!mainFrame) return;
                    String command = message.getData();
                    if ("settings".equals(command)) startActivity(new Intent(this, ReaderActivity.class));
                });
        }
    }

    private void installWebViewClient(final WebView webView) {
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null && isSonalitLogout(request.isForMainFrame(), request.getMethod(),
                        url.getScheme(), url.getEncodedAuthority(), url.getEncodedPath())) {
                    handler.post(() -> ReaderPlayback.disconnect(MainActivity.this));
                }
                WebResourceResponse shared = ShareStore.intercept(url);
                if (shared != null) return shared;
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (request.isForMainFrame() && isExternalWebUrl(url)) {
                    openExternal(url);
                    return true;
                }
                // Old-host links stay in the app (see isAppHost) but load on
                // sonalit.io: the old host serves browsers the minimal page,
                // and cookies are scoped per host.
                if (request.isForMainFrame() && url != null && isLegacyAppHost(url.getHost())) {
                    view.loadUrl(toAppHostUrl(url));
                    return true;
                }
                return super.shouldOverrideUrlLoading(view, request);
            }
        });
        getBridge().addWebViewListener(new com.getcapacitor.WebViewListener() {
            @Override
            public void onPageStarted(WebView view) {
                noteAuthNavigation(view);
            }

            @Override
            public void onPageLoaded(WebView view) {
                view.evaluateJavascript(BRIDGE_JS, null);
                restorePendingAuthIfStartupWon(view);
                firstPageLoaded = true;
            }
        });
    }

    static boolean isSonalitLogout(boolean mainFrame, String method, String scheme, String authority, String path) {
        return mainFrame && "POST".equals(method) && "https".equals(scheme)
            && (APP_HOST.equals(authority) || ("www." + APP_HOST).equals(authority))
            && "/api/auth/logout".equals(path);
    }

    private static boolean isAppHost(String host) {
        return host != null && (host.equals(APP_HOST) || host.endsWith("." + APP_HOST) || isLegacyAppHost(host));
    }

    private static boolean isLegacyAppHost(String host) {
        return host != null && (host.equals(LEGACY_APP_HOST) || host.endsWith("." + LEGACY_APP_HOST));
    }

    /** Hosts that may carry an auth callback: apex and www on both domains. */
    private static boolean isAuthCallbackHost(String host) {
        return APP_HOST.equals(host) || ("www." + APP_HOST).equals(host)
            || LEGACY_APP_HOST.equals(host) || ("www." + LEGACY_APP_HOST).equals(host);
    }

    /**
     * Rewrite an old-host URL onto https://sonalit.io, keeping the same path,
     * query, and fragment. URLs on any other host are returned unchanged.
     */
    private static String toAppHostUrl(Uri url) {
        if (url == null) return null;
        if (!isLegacyAppHost(url.getHost())) return url.toString();
        return url.buildUpon().scheme("https").authority(APP_HOST).build().toString();
    }

    private static boolean isExternalWebUrl(Uri url) {
        if (url == null) return false;
        String scheme = url.getScheme();
        if (!"https".equals(scheme) && !"http".equals(scheme)) return false;
        return !isAppHost(url.getHost());
    }

    /** Open non-Echomancer pages (Google sign-in, billing, docs links…) in a Chrome Custom Tab. */
    private void openExternal(Uri url) {
        try {
            CustomTabsIntent tab = new CustomTabsIntent.Builder().setShowTitle(true).build();
            tab.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            tab.launchUrl(this, url);
        } catch (RuntimeException e) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (RuntimeException e2) {
                Log.w(TAG, "No app can open " + url, e2);
            }
        }
    }

    private void installBackButton(final WebView webView) {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
    }

    private void handleViewIntent(Intent intent, WebView webView) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) return;
        Uri data = intent.getData();
        String target = authCallbackUrl(data);
        if (target != null) {
            openAuthUrl(target, webView);
            return;
        }
        if ("https".equals(data.getScheme()) && isAppHost(data.getHost())) {
            // Old-host app links load on sonalit.io (same path and query).
            if (webView != null) webView.loadUrl(toAppHostUrl(data));
        }
    }

    /**
     * Map a handoff intent to the https URL that should load inside the WebView.
     * Custom scheme: echomancer://auth/callback?code=... loads
     * https://sonalit.io/auth/app-callback?code=... (scheme name unchanged).
     * App links: https://sonalit.io/auth/app-callback... or /sign-in/confirm...,
     * and the same paths on echomancer.xyz / www.echomancer.xyz (and
     * www.sonalit.io), rewritten onto https://sonalit.io with the same path
     * and query. The old host serves browsers the minimal page, and cookies
     * are scoped per host, so an old-host callback must not load as-is.
     */
    private static String authCallbackUrl(Uri data) {
        if (data == null) return null;
        String scheme = data.getScheme();
        String host = data.getHost();
        String path = data.getPath();
        if ("echomancer".equals(scheme) && "auth".equals(host) && "/callback".equals(path)) {
            String code = data.getQueryParameter("code");
            if (code == null || !AUTH_CODE.matcher(code).matches()) return null;
            return "https://" + APP_HOST + "/auth/app-callback?code=" + Uri.encode(code);
        }
        if ("https".equals(scheme) && isAuthCallbackHost(host) && path != null
                && (path.startsWith("/auth/app-callback") || path.startsWith("/sign-in/confirm"))) {
            return data.buildUpon().scheme("https").authority(APP_HOST).build().toString();
        }
        return null;
    }

    private void openAuthUrl(String url, WebView webView) {
        // Cold start: Capacitor is still loading the startup page, which can replace this navigation.
        if (!firstPageLoaded) {
            pendingAuthUrl = url;
            authTargetStarted = false;
            pendingAuthReapplied = false;
        }
        loadAuthUrl(webView, url);
    }

    private void loadAuthUrl(WebView webView, final String url) {
        if (webView == null || url == null) return;
        webView.post(new Runnable() {
            @Override
            public void run() {
                try {
                    webView.stopLoading();
                    webView.loadUrl(url);
                } catch (RuntimeException e) {
                    Log.w(TAG, "Could not load sign-in callback", e);
                }
            }
        });
    }

    private void noteAuthNavigation(WebView view) {
        String pending = pendingAuthUrl;
        if (pending == null || view == null) return;
        if (sameAuthTarget(view.getUrl(), pending)) authTargetStarted = true;
    }

    private void restorePendingAuthIfStartupWon(WebView view) {
        String pending = pendingAuthUrl;
        if (pending == null || view == null) return;
        String current = view.getUrl();
        if (sameAuthTarget(current, pending)) {
            pendingAuthUrl = null;
            return;
        }
        if (!authTargetStarted && isStartupUrl(current)) {
            if (!pendingAuthReapplied) {
                pendingAuthReapplied = true;
                loadAuthUrl(view, pending);
                return;
            }
            // Startup page is showing again after one retry. Stop, so a callback
            // that redirects home cannot be reloaded forever.
            pendingAuthUrl = null;
            return;
        }
        if (authTargetStarted) {
            // The callback started and then redirected, including to the home page.
            pendingAuthUrl = null;
        }
    }

    private static boolean sameAuthTarget(String current, String pending) {
        if (current == null || pending == null) return false;
        Uri a = Uri.parse(current);
        Uri b = Uri.parse(pending);
        String pathA = a.getPath() == null ? "" : a.getPath();
        String pathB = b.getPath() == null ? "" : b.getPath();
        String queryA = a.getQuery() == null ? "" : a.getQuery();
        String queryB = b.getQuery() == null ? "" : b.getQuery();
        return schemeEquals(a.getScheme(), b.getScheme())
            && hostEquals(a.getHost(), b.getHost())
            && pathA.equals(pathB)
            && queryA.equals(queryB);
    }

    private static boolean schemeEquals(String a, String b) {
        return a != null && a.equals(b);
    }

    private static boolean hostEquals(String a, String b) {
        return a != null && a.equals(b);
    }

    private static boolean isStartupUrl(String current) {
        if (current == null || current.isEmpty() || "about:blank".equals(current)) return true;
        Uri uri = Uri.parse(current);
        String host = uri.getHost();
        String path = uri.getPath();
        if (path == null || path.isEmpty()) path = "/";
        boolean root = "/".equals(path) || "/index.html".equals(path);
        if (!root) return false;
        // sonalit.io (APP_HOST), the old echomancer.xyz host, and localhost.
        return isAppHost(host) || "localhost".equals(host);
    }

    private static Uri safeAppStartUri(String url) {
        if (url == null || url.length() == 0 || url.length() > 2048) return null;
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (RuntimeException e) {
            return null;
        }
        if (!"https".equals(uri.getScheme())) return null;
        // The page sends its own origin: sonalit.io (or www) after the rename,
        // the old host while a page is still served from there. Both are safe;
        // the handoff always opens on https://sonalit.io.
        if (!isAuthCallbackHost(uri.getHost())) return null;
        if (uri.getUserInfo() != null) return null;
        int port = uri.getPort();
        if (port != -1 && port != 443) return null;
        if (!"/auth/app-start".equals(uri.getPath())) return null;
        if (APP_HOST.equals(uri.getHost())) return uri;
        return uri.buildUpon().scheme("https").authority(APP_HOST).build();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // Capacitor calls onNewIntent from load() during onCreate. Cold-start VIEW intents are handled there.
        if (!activityCreated) return;
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            ShareStore.capture(this, intent);
            webView.evaluateJavascript(BRIDGE_JS, null);
            // If the share arrived while the user was elsewhere in the app, go to the upload screen.
            String current = webView.getUrl();
            if (ShareStore.hasPending() && current != null && !Uri.parse(current).getPath().equals("/")) {
                webView.loadUrl("https://" + APP_HOST + "/");
            }
        } else {
            handleViewIntent(intent, webView);
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        inForeground = true;
        ReaderOverlay.sync(this);
        keepWebViewRunning();
        if (webAudioPlaying) PlaybackKeepAliveService.start(this);
        if (ShareStore.hasPending()) getBridge().getWebView().evaluateJavascript(BRIDGE_JS, null);
    }

    @Override
    public void onPause() {
        super.onPause();
        inForeground = false;
        // Never let the WebView freeze while audio is (or may be) playing in the background.
        keepWebViewRunning();
        CookieManager.getInstance().flush();
        if (webAudioPlaying) PlaybackKeepAliveService.start(this);
    }

    @Override
    public void onStop() {
        super.onStop();
        keepWebViewRunning();
    }

    private void keepWebViewRunning() {
        try {
            WebView webView = getBridge().getWebView();
            webView.onResume();
            webView.resumeTimers();
        } catch (RuntimeException e) {
            Log.w(TAG, "keepWebViewRunning failed", e);
        }
    }

    @Override
    public void onDestroy() {
        if (isFinishing()) PlaybackKeepAliveService.stop(this);
        super.onDestroy();
    }

    static void pauseForReader(Runnable paused) {
        MainActivity activity = current.get();
        if (activity == null || activity.isDestroyed()) { paused.run(); return; }
        activity.webAudioPlaying = false;
        activity.getBridge().getWebView().evaluateJavascript(
            "(function(){document.querySelectorAll('audio,video').forEach(function(m){m.pause();});return true;})()",
            result -> { if ("true".equals(result)) paused.run(); });
    }

    /** Stop action on the playback notification: pause whatever the page is playing. */
    static void requestPauseFromNotification() {
        requestMediaAction("pause", 0);
    }

    /**
     * Forward a lock-screen / notification / headset action into the page.
     * PlaybackProvider registers {@code window.__echomancerMediaAction}; pages
     * without it fall back to the first audio/video element.
     */
    static void requestMediaAction(final String action, final double value) {
        final MainActivity activity = current.get();
        if (activity == null || action == null) return;
        if (!isMediaAction(action)) return;
        final double safeValue = (Double.isNaN(value) || Double.isInfinite(value)) ? 0 : value;
        activity.handler.post(new Runnable() {
            @Override
            public void run() {
                // Reader can claim media after the notification callback but before this task runs.
                if (ReaderPlayback.ownsMedia() || ("play".equals(action) && !PlaybackKeepAliveService.canResumeAudiobook())) return;
                try {
                    String js =
                        "(function(){var a=" + jsonString(action) + ";var v=" + safeValue + ";" +
                        "if(typeof window.__echomancerMediaAction==='function'){" +
                        "var d={};if(a==='seekto')d.seekTime=v;" +
                        "if(a==='seekbackward'||a==='seekforward')d.seekOffset=v;" +
                        "window.__echomancerMediaAction(a,d);return;}" +
                        "var m=document.querySelector('audio,video');if(!m)return;" +
                        "try{if(a==='play'){m.play();}else if(a==='pause'||a==='stop'){m.pause();}" +
                        "else if(a==='seekbackward'){m.currentTime=Math.max(0,(m.currentTime||0)-(v||10));}" +
                        "else if(a==='seekforward'){m.currentTime=(m.currentTime||0)+(v||10);}" +
                        "else if(a==='seekto'){m.currentTime=Math.max(0,v);}}catch(e){}" +
                        "})();";
                    activity.getBridge().getWebView().evaluateJavascript(js, null);
                } catch (RuntimeException ignored) {
                }
            }
        });
    }

    private static boolean isMediaAction(String action) {
        return "play".equals(action)
            || "pause".equals(action)
            || "stop".equals(action)
            || "seekbackward".equals(action)
            || "seekforward".equals(action)
            || "seekto".equals(action)
            || "previoustrack".equals(action)
            || "nexttrack".equals(action);
    }

    private static String jsonString(String value) {
        return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
    }

    private static String clip(String value, int max) {
        if (value == null) return "";
        String trimmed = value.trim();
        if (trimmed.length() <= max) return trimmed;
        return trimmed.substring(0, max);
    }

    private static String httpsArtwork(String url) {
        if (url == null) return "";
        String trimmed = url.trim();
        if (trimmed.length() == 0 || trimmed.length() > 2048) return "";
        Uri uri;
        try {
            uri = Uri.parse(trimmed);
        } catch (RuntimeException e) {
            return "";
        }
        if (!"https".equals(uri.getScheme())) return "";
        if (uri.getHost() == null || uri.getHost().isEmpty()) return "";
        return trimmed;
    }

    private void onWebPlaybackChanged(final boolean playing) {
        handler.post(new Runnable() {
            @Override
            public void run() {
                if (playing) ReaderPlayback.stopReader();
                webAudioPlaying = playing;
                handler.removeCallbacks(idleStop);
                if (PlaybackKeepAliveService.isSessionActive()) {
                    // PlaybackProvider owns the native session, including pause.
                    if (playing) maybeAskNotificationPermission();
                    return;
                }
                if (playing) {
                    PlaybackKeepAliveService.start(MainActivity.this);
                    maybeAskNotificationPermission();
                } else {
                    handler.postDelayed(idleStop, IDLE_STOP_DELAY_MS);
                }
            }
        });
    }

    private void maybeAskNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33 || notificationAsked || !inForeground) return;
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        notificationAsked = true;
        ActivityCompat.requestPermissions(this, new String[] { Manifest.permission.POST_NOTIFICATIONS }, 4101);
    }

    private final class NativeBridge {
        @JavascriptInterface
        public void setPlaying(boolean playing) {
            onWebPlaybackChanged(playing);
        }

        @JavascriptInterface
        public String pendingShare() {
            return ShareStore.peekJson();
        }

        @JavascriptInterface
        public void clearShare(double id) {
            ShareStore.clear((long) id);
        }

        /** Open the Google sign-in handoff in a Chrome Custom Tab. Called from the page as EchomancerNative.openSignIn(url). */
        @JavascriptInterface
        public void openSignIn(String url) {
            final Uri uri = safeAppStartUri(url);
            if (uri == null) {
                Log.w(TAG, "Rejected sign-in URL");
                return;
            }
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    openExternal(uri);
                }
            });
        }

        @JavascriptInterface
        public void setMediaMetadata(String title, String artist, String album, String artworkUrl) {
            handler.post(() -> {
                PlaybackKeepAliveService.setMetadata(MainActivity.this, clip(title, 200), clip(artist, 200),
                    clip(album, 200), httpsArtwork(artworkUrl), !ReaderPlayback.ownsMedia());
            });
        }

        @JavascriptInterface
        public void setMediaPlaybackState(String state) {
            String next = state == null ? "" : state.trim();
            if (!"playing".equals(next) && !"paused".equals(next) && !"none".equals(next)) return;
            handler.post(() -> {
                if ("playing".equals(next)) ReaderPlayback.stopReader();
                if (!ReaderPlayback.ownsMedia()) PlaybackKeepAliveService.setPlaybackState(MainActivity.this, next);
            });
            if ("playing".equals(next)) {
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        maybeAskNotificationPermission();
                    }
                });
            }
        }

        @JavascriptInterface
        public void setMediaPositionState(double durationSec, double positionSec, double playbackRate) {
            if (Double.isNaN(durationSec) || Double.isInfinite(durationSec) || durationSec <= 0) return;
            if (Double.isNaN(positionSec) || Double.isInfinite(positionSec) || positionSec < 0) return;
            if (Double.isNaN(playbackRate) || Double.isInfinite(playbackRate) || playbackRate <= 0) return;
            double duration = Math.min(durationSec, 24 * 60 * 60);
            double position = Math.min(positionSec, duration);
            double rate = Math.min(Math.max(playbackRate, 0.25), 4);
            handler.post(() -> {
                if (!ReaderPlayback.ownsMedia()) {
                    PlaybackKeepAliveService.setPositionState(MainActivity.this, duration, position, rate);
                }
            });
        }

        @JavascriptInterface
        public void clearMediaSession() {
            handler.post(() -> {
                if (ReaderPlayback.ownsMedia()) PlaybackKeepAliveService.suspendForReader(MainActivity.this);
                else PlaybackKeepAliveService.clearSession(MainActivity.this);
            });
        }
    }

    /**
     * Injected after every page load on sonalit.io (and the old echomancer.xyz).
     * Reports <audio>/<video> playback to native code and hands any pending
     * Android share to the page.
     */
    private static final String BRIDGE_JS =
        "(function(){" +
        "if(!/(^|\\.)(echomancer\\.xyz|sonalit\\.io)$/.test(location.hostname))return;" +
        "var N=window.EchomancerNative;if(!N)return;" +
        "window.dispatchEvent(new Event('sonalit-native-ready'));" +
        "function isPlaying(){var m=document.querySelectorAll('audio,video');for(var i=0;i<m.length;i++){var e=m[i];if(!e.paused&&!e.ended&&e.readyState>0)return true;}return false;}" +
        "var last=null;function report(){if(window.__echomancerNativeMediaActive)return;var p=isPlaying();if(p!==last){last=p;try{N.setPlaying(p);}catch(e){}}}" +
        "if(!window.__echomancerNativeHooked){window.__echomancerNativeHooked=true;" +
        "['play','playing','pause','ended','emptied'].forEach(function(t){document.addEventListener(t,function(){setTimeout(report,50);},true);});" +
        "setInterval(report,3000);" +
        "document.addEventListener('visibilitychange',function(){setTimeout(report,50);});}" +
        "report();" +
        "function banner(msg){try{var b=document.createElement('div');b.setAttribute('role','status');b.textContent=msg;" +
        "b.style.cssText='position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;background:#1c1c1c;color:#f5f5f5;border:1px solid #333;padding:10px 16px;border-radius:10px;font:14px sans-serif;max-width:90vw;box-shadow:0 4px 16px rgba(0,0,0,.4)';" +
        "document.body.appendChild(b);setTimeout(function(){b.remove();},6000);}catch(e){}}" +
        "function setNativeValue(el,value){var proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;" +
        "var setter=Object.getOwnPropertyDescriptor(proto,'value').set;setter.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));}" +
        "function clickButton(label){var bs=document.querySelectorAll('button');for(var i=0;i<bs.length;i++){if((bs[i].textContent||'').trim().toLowerCase()===label){bs[i].click();return true;}}return false;}" +
        "function attempt(share,tries){" +
        "if(share.kind==='file'){var input=document.querySelector('input[type=file]');" +
        "if(!input){clickButton('upload');}" +
        "input=document.querySelector('input[type=file]');" +
        "if(input&&!input.disabled&&share.__file){try{var dt=new DataTransfer();dt.items.add(share.__file);input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));banner('Shared file added: '+(share.name||'file'));return true;}catch(e){}}}" +
        "else{var isUrl=share.kind==='url';var field=isUrl?document.querySelector('input[aria-label=\"Link\"]'):document.querySelector('textarea[aria-label=\"Text\"]');" +
        "if(!field){clickButton('paste');setTimeout(function(){clickButton(isUrl?'link':'text');},50);}" +
        "else if(!field.disabled){setNativeValue(field,share.text);banner(isUrl?'Shared link added':'Shared text added');return true;}}" +
        "if(tries>0){setTimeout(function(){attempt(share,tries-1);},400);return false;}" +
        "banner('Shared item received. Open the upload screen to use it.');return false;}" +
        "var raw=null;try{raw=N.pendingShare();}catch(e){}" +
        "if(!raw)return;var share;try{share=JSON.parse(raw);}catch(e){return;}" +
        "if(window.__echomancerDeliveredShare===share.id)return;window.__echomancerDeliveredShare=share.id;" +
        "function deliver(){window.__echomancerPendingShare=share;" +
        "try{window.dispatchEvent(new CustomEvent('echomancer-share',{detail:share}));}catch(e){}" +
        "attempt(share,15);try{N.clearShare(share.id);}catch(e){}}" +
        "if(share.kind==='file'){fetch(share.url,{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('share fetch '+r.status);return r.blob();}).then(function(b){" +
        "share.__file=new File([b],share.name||'shared',{type:share.mime||b.type||'application/octet-stream'});deliver();}).catch(function(e){console.warn('Echomancer share',e);});}" +
        "else{deliver();}" +
        "})();";
}
