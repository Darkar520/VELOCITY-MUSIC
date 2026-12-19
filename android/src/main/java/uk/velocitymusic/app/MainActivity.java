package uk.velocitymusic.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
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
import androidx.media3.session.SessionCommand;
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
    // Media3 owns playback; every web command rides this session command.
    static final SessionCommand BRIDGE = new SessionCommand("velocity-bridge", android.os.Bundle.EMPTY);
    // The binder buffer rejects large payloads, so they stay in-process.
    private static final int BINDER_LIMIT = 300_000;
    private static final int OPCODE_LIMIT = 1_600_000;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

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
        buildController();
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
            settings.setUserAgentString(settings.getUserAgentString() + " VelocityAndroid/" + version);
        } catch (android.content.pm.PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (!trusted(Uri.parse(view.getUrl()))) return false;
                if (picker != null) picker.onReceiveValue(null);
                picker = callback;
                try { startActivityForResult(params.createIntent(), 1); }
                catch (ActivityNotFoundException unavailable) { picker = null; callback.onReceiveValue(null); }
                return true;
            }
        });
    }

    private void buildController() {
        if (destroyed) return;
        try {
            SessionToken token = new SessionToken(this, new ComponentName(this, PlaybackService.class));
            connecting = new MediaController.Builder(this, token)
                    .setListener(new MediaController.Listener() {
                        @Override public void onDisconnected(MediaController dead) {
                            MAIN.post(() -> {
                                if (controller != null && controller.equals(dead)) controller = null;
                                rebuildController();
                            });
                        }
                    })
                    .buildAsync();
            connecting.addListener(() -> MAIN.post(() -> {
                try {
                    controller = connecting.get();
                    flush();
                } catch (Throwable failure) {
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
        MAIN.postDelayed(this::buildController, 1000);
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
            boolean google = "accounts.google.com".equals(url.getEncodedAuthority())
                    && "/o/oauth2/v2/auth".equals(url.getEncodedPath()) && trusted(Uri.parse(view.getUrl()));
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
            if (!trusted(Uri.parse(url)) || !url.equals(view.getUrl()) || channel != null) return;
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

    /** Large payloads stay in-process; all commands share one ordered outbox. */
    private void route(String data) {
        if (data == null || !data.startsWith("{") || data.length() > OPCODE_LIMIT) return;
        String op;
        try {
            op = new JSONObject(data).optString("op");
        } catch (Exception invalid) {
            return;
        }
        if (op.isEmpty()) return;
        if ("offline-put".equals(op)) pending.offerOffline(data);
        else pending.offer(data, data.length() > BINDER_LIMIT, "open".equals(op));
        flush();
    }

    private void flush() {
        MediaController active = controller;
        for (BridgeOutbox.Command command : pending.drain(PlaybackService.ready(),
                active != null && active.isConnected())) {
            if (command.direct()) {
                PlaybackService.dispatch(command.data());
            } else {
                android.os.Bundle args = new android.os.Bundle();
                args.putString("json", command.data());
                active.sendCustomCommand(BRIDGE, args);
            }
        }
    }

    /** The service publishes state and offline events to the live page. */
    static void post(String json) {
        MAIN.post(() -> {
            MainActivity owner = current.get();
            if (owner == null || owner.channel == null) return;
            try {
                owner.channel.postMessage(new WebMessage(json));
            } catch (IllegalStateException closed) { }
        });
    }

    private void disconnect() {
        updates.disconnect();
        pending.clear();
        if (channel != null) {
            channel.close();
            channel = null;
        }
    }

    @Override protected void onResume() { super.onResume(); updates.resume(); }
    @Override protected void onPause() { updates.pause(); super.onPause(); }
    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override public void onDestroy() {
        destroyed = true;
        // The service owns audio: it keeps playing and stops on its own rules.
        disconnect();
        if (picker != null) picker.onReceiveValue(null);
        if (connecting != null) connecting.cancel(true);
        if (controller != null) controller.release();
        controller = null;
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
