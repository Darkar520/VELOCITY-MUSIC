package uk.velocitymusic.app;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;

import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONObject;

import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.Collections;

public final class MainActivity extends Activity {
    private static final String SITE = "https://velocitymusic.uk";
    private static final String FALLBACK = "/?velocity-bundled=1";
    private static final String MEDIA_CHANNEL = "velocity-media-v2";
    // Media3 owns playback; commands ride one strictly ordered FIFO in-process
    // queue once MediaController binds the service, avoiding Binder size limits
    // and dual-transport reordering.
    private static final int OPCODE_LIMIT = 1_600_000;
    private static final int REQ_NOTIFICATIONS = 1001;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static WeakReference<MainActivity> current = new WeakReference<>(null);
    private static volatile boolean hostVisible;

    private FrameLayout frame;
    private WebView web;
    private WebMessagePort channel;
    private AppUpdates updates;
    private MediaController controller;
    private ListenableFuture<MediaController> connecting;
    private final BridgeOutbox pending = new BridgeOutbox();
    private String origin, pendingLogin;
    private ValueCallback<Uri[]> picker;
    private boolean qa, destroyed;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = new WeakReference<>(this);
        qa = getPackageName().equals("uk.velocitymusic.app.qa");
        origin = qa ? "http://127.0.0.1:43817" : SITE;
        updates = new AppUpdates(this, origin);
        WebView.setWebContentsDebuggingEnabled(false);
        frame = new FrameLayout(this);
        int background = Color.rgb(6, 10, 15);
        frame.setBackgroundColor(background);
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(frame);
        buildWeb();
        web.loadUrl(origin + (qa ? "/qa" : "/"));
        receiveLogin(getIntent());
        maybeRequestNotifications();
        buildController();
    }

    private void maybeRequestNotifications() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        SharedPreferences prefs = getSharedPreferences("permissions", MODE_PRIVATE);
        if (prefs.getBoolean("notif_requested", false)) return;
        prefs.edit().putBoolean("notif_requested", true).apply();
        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
    }

    private void buildWeb() {
        web = new WebView(this);
        frame.addView(web);
        int background = Color.rgb(6, 10, 15);
        web.setBackgroundColor(background);
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        try {
            String version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            settings.setUserAgentString(settings.getUserAgentString() + displayHint() + " VelocityAndroid/" + version);
        } catch (android.content.pm.PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                String currentUrl = view.getUrl();
                if (currentUrl == null || !trusted(Uri.parse(currentUrl))) return false;
                if (picker != null) picker.onReceiveValue(null);
                picker = callback;
                try { startActivityForResult(params.createIntent(), 1); }
                catch (ActivityNotFoundException unavailable) { picker = null; callback.onReceiveValue(null); }
                return true;
            }
        });
    }

    private final Runnable reconnect = this::buildController;

    private void buildController() {
        if (destroyed || controller != null || connecting != null) return;
        try {
            SessionToken token = new SessionToken(this, new ComponentName(this, PlaybackService.class));
            final ListenableFuture<MediaController> future = new MediaController.Builder(this, token)
                    .setListener(new MediaController.Listener() {
                        @Override public void onDisconnected(MediaController dead) {
                            MAIN.post(() -> {
                                if (destroyed || controller != dead) return;
                                controller = null;
                                rebuildController();
                            });
                        }
                    })
                    .buildAsync();
            connecting = future;
            future.addListener(() -> MAIN.post(() -> {
                if (destroyed) {
                    MediaController.releaseFuture(future);
                    return;
                }
                if (connecting != future) {
                    MediaController.releaseFuture(future);
                    return;
                }
                try {
                    controller = future.get();
                    connecting = null;
                    flush();
                } catch (Throwable failure) {
                    connecting = null;
                    android.util.Log.e("VelocityMedia", "MediaController connection failed", failure);
                    rebuildController();
                }
            }), Runnable::run);
        } catch (Exception unavailable) {
            android.util.Log.e("VelocityMedia", "MediaController build failed", unavailable);
            rebuildController();
        }
    }

    private void rebuildController() {
        if (destroyed) return;
        MAIN.removeCallbacks(reconnect);
        MAIN.postDelayed(reconnect, 1000);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        receiveLogin(intent);
    }

    private void receiveLogin(Intent intent) {
        Uri uri = intent.getData();
        if (!Intent.ACTION_VIEW.equals(intent.getAction()) || uri == null
                || !"uk.velocitymusic.app".equals(uri.getScheme()) || !"auth".equals(uri.getEncodedAuthority())
                || !"/finish".equals(uri.getEncodedPath())) return;
        String state = uri.getQueryParameter("state");
        String code = uri.getQueryParameter("code");
        if (state == null || !state.matches("[A-Za-z0-9_-]{43}") ||
                code == null || !code.matches("[A-Za-z0-9_-]{43}")) return;
        pendingLogin = "velocity-login:" + state + ":" + code;
        deliverLogin();
    }

    private void deliverLogin() {
        if (pendingLogin == null || channel == null) return;
        web.postWebMessage(new WebMessage(pendingLogin), Uri.parse(origin));
        pendingLogin = null;
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != 1 || picker == null) return;
        Uri[] selected = WebChromeClient.FileChooserParams.parseResult(result, data);
        if (selected != null) {
            for (Uri uri : selected) {
                if (uri == null || !"content".equals(uri.getScheme())) { selected = null; break; }
            }
        }
        picker.onReceiveValue(selected);
        picker = null;
    }

    private boolean trusted(Uri uri) {
        return uri != null && origin.equals(uri.getScheme() + "://" + uri.getEncodedAuthority());
    }

    private final class Client extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri url = req.getUrl();
            if (!req.isForMainFrame() || trusted(url)) return false;
            String currentUrl = view.getUrl();
            boolean google = "accounts.google.com".equals(url.getEncodedAuthority())
                    && "/o/oauth2/v2/auth".equals(url.getEncodedPath())
                    && currentUrl != null && trusted(Uri.parse(currentUrl));
            if ((req.hasGesture() || google) && "https".equals(url.getScheme())) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, url)); }
                catch (ActivityNotFoundException ignored) { }
            }
            return true;
        }

        // Network first for automatic web updates. Only packaged, content-hashed
        // files and the offline entry point may be resolved from the APK.
        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
            Uri url = req.getUrl();
            if (!trusted(url) || !"GET".equals(req.getMethod())) return null;
            String path = url.getEncodedPath();
            String mime;
            if (req.isForMainFrame() && (origin + FALLBACK).equals(url.toString())) {
                path = "/index.html";
                mime = "text/html";
            } else if (path != null && path.matches("/assets/[a-zA-Z0-9_-]+[.](js|css)")) {
                mime = path.endsWith(".js") ? "text/javascript" : "text/css";
            } else return null;
            try {
                return new WebResourceResponse(mime, "utf-8", 200, "OK",
                        Collections.singletonMap("Cache-Control","no-store"), getAssets().open(path.substring(1)));
            } catch (IOException newBuild) { return null; }
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError error) {
            if (error.getErrorCode() != ERROR_FAILED_SSL_HANDSHAKE) fallback(view, req);
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse resp) {
            if (resp.getStatusCode() >= 500) fallback(view, req);
        }

        private void fallback(WebView view, WebResourceRequest req) {
            if (req.isForMainFrame() && trusted(req.getUrl()) && !req.getUrl().toString().equals(origin + FALLBACK))
                view.loadUrl(origin + FALLBACK);
        }

        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
            // The old page is gone; its commands must never reach the new one.
            disconnect();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (url == null || !trusted(Uri.parse(url)) || !url.equals(view.getUrl()) || channel != null) return;
            WebMessagePort[] pair = view.createWebMessageChannel();
            channel = pair[0];
            channel.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort from, WebMessage msg) {
                    if (from == channel) route(msg.getData());
                }
            });
            view.postWebMessage(new WebMessage(MEDIA_CHANNEL, new WebMessagePort[]{pair[1]}), Uri.parse(origin));
            updates.connect(view);
            deliverLogin();
        }

        // Native audio keeps playing across a dead renderer: rebuild the shell.
        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != web) return false;
            disconnect();
            frame.removeView(web);
            web.destroy();
            buildWeb();
            web.loadUrl(origin + (qa ? "/qa" : "/"));
            return true;
        }
    }

    /** Every command rides one strictly ordered FIFO in-process outbox. */
    private void route(String data) {
        if (data == null || !data.startsWith("{")) return;
        String op = BridgeJson.peekString(data, "op");
        if (op.isEmpty()) return;
        if (data.length() > OPCODE_LIMIT) {
            try {
                postNow(new JSONObject().put("event", "command-rejected")
                        .put("reason", "too-large").put("op", op).toString());
            } catch (Exception ignored) { }
            return;
        }
        pending.offerOp(op, data);
        flush();
    }

    private void flush() {
        MediaController active = controller;
        boolean connected = PlaybackService.ready() && active != null && active.isConnected();
        for (BridgeOutbox.Command command : pending.drain(connected, connected)) {
            PlaybackService.dispatch(command.data());
        }
    }

    static boolean isHostVisible() { return hostVisible; }

    /** Synchronous post on the main thread; returns true iff delivered to a live port. */
    static boolean postNow(String json) {
        MainActivity owner = current.get();
        if (owner == null || owner.channel == null) return false;
        try {
            owner.channel.postMessage(new WebMessage(json));
            return true;
        } catch (IllegalStateException closed) {
            return false;
        }
    }

    /** The service publishes state and offline events to the live page. */
    static void post(String json) {
        MAIN.post(() -> postNow(json));
    }

    private void disconnect() {
        updates.disconnect();
        pending.clear();
        if (channel != null) {
            channel.close();
            channel = null;
        }
    }

    @Override protected void onStart() {
        super.onStart();
        hostVisible = true;
        PlaybackService.setHostVisible(true);
    }
    @Override protected void onResume() {
        super.onResume();
        hostVisible = true;
        PlaybackService.setHostVisible(true);
        updates.resume();
    }
    @Override protected void onPause() { updates.pause(); super.onPause(); }
    @Override protected void onStop() {
        hostVisible = false;
        PlaybackService.setHostVisible(false);
        super.onStop();
    }
    private String displayHint() {
        int type = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_TYPE_MASK;
        if (type == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION ||
                getPackageManager().hasSystemFeature("android.software.leanback") ||
                getIntent().hasCategory(Intent.CATEGORY_LEANBACK_LAUNCHER)) return " VelocityTV";
        if (type == android.content.res.Configuration.UI_MODE_TYPE_CAR ||
                getPackageManager().hasSystemFeature("android.hardware.type.automotive")) return " VelocityCar";
        return "";
    }

    @Override public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (web != null && event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER) &&
                event.getActionMasked() == MotionEvent.ACTION_SCROLL) {
            float delta = event.getAxisValue(MotionEvent.AXIS_SCROLL);
            if (delta != 0) {
                int direction = delta > 0 ? -1 : 1;
                web.evaluateJavascript("if(window.velocityRotate)window.velocityRotate(" + direction +
                        ");else window.scrollBy(0," + (direction * 64) + ")", null);
                return true;
            }
        }
        return super.dispatchGenericMotionEvent(event);
    }

    @Override public void onBackPressed() {
        if (web == null) { moveTaskToBack(true); return; }
        web.evaluateJavascript("window.velocityDisplayBack ? window.velocityDisplayBack() : null", result -> {
            if (destroyed || "true".equals(result)) return;
            if ("false".equals(result)) moveTaskToBack(true);
            else browserBack();
        });
    }

    private void browserBack() {
        if (web != null && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override public void onDestroy() {
        destroyed = true;
        MAIN.removeCallbacks(reconnect);
        if (current.get() == this) {
            hostVisible = false;
            PlaybackService.setHostVisible(false);
        }
        // The service owns audio: it keeps playing and stops on its own rules.
        disconnect();
        if (picker != null) picker.onReceiveValue(null);
        if (connecting != null) {
            MediaController.releaseFuture(connecting);
            connecting = null;
        }
        if (controller != null) {
            controller.release();
            controller = null;
        }
        if (web != null) {
            if (web.getParent() instanceof ViewGroup parent) parent.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
