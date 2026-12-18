package uk.velocitymusic.app;

import android.app.Activity;
import android.content.*;
import android.graphics.Color;
import android.net.Uri;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.FrameLayout;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.Collections;

public final class MainActivity extends Activity {
    private static final String SITE = "https://velocitymusic.uk";
    private static final String FALLBACK = "/?velocity-bundled=1";
    private String origin;
    private WebView web;
    private WebMessagePort channel;
    private AppUpdates updates;
    private String pendingLogin;
    private ValueCallback<Uri[]> picker;
    private boolean visible;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = new WeakReference<>(this);
        boolean qa = getPackageName().equals("uk.velocitymusic.app.qa");
        origin = qa ? "http://127.0.0.1:43817" : SITE;
        updates = new AppUpdates(this, origin);
        WebView.setWebContentsDebuggingEnabled(false);
        FrameLayout frame = new FrameLayout(this);
        int background = Color.rgb(6, 10, 15);
        frame.setBackgroundColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            frame.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        frame.addView(web);
        setContentView(frame);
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
        web.loadUrl(origin + (qa ? "/qa" : "/"));
        receiveLogin(getIntent());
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
            disconnect();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (!trusted(Uri.parse(url)) || !url.equals(view.getUrl()) || channel != null) return;
            WebMessagePort[] pair = view.createWebMessageChannel();
            channel = pair[0];
            channel.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort from, WebMessage msg) {
                    if (from == channel) PlaybackService.update(MainActivity.this, msg.getData(), visible);
                }
            });
            view.postWebMessage(new WebMessage("velocity-media-v1", new WebMessagePort[]{pair[1]}), Uri.parse(origin));
            updates.connect(view);
            deliverLogin();
        }
    }

    static void control(String action) {
        MainActivity owner = current.get();
        if (owner != null && owner.channel != null) owner.channel.postMessage(new WebMessage(action));
    }

    private void disconnect() {
        updates.disconnect();
        if (channel != null) {
            channel.close();
            channel = null;
            stopService(new Intent(this, PlaybackService.class));
        }
    }

    @Override protected void onStart() { super.onStart(); visible = true; }
    static boolean foreground() {
        MainActivity owner = current.get();
        return owner != null && owner.visible;
    }

    @Override protected void onResume() { super.onResume(); updates.resume(); PlaybackService.synchronizeQueue(); }
    @Override protected void onPause() { updates.pause(); super.onPause(); }
    // The service owns audio. Keep queue changes and signed URL retries active.
    @Override protected void onStop() { visible = false; super.onStop(); }
    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }
    @Override public void onDestroy() {
        disconnect();
        if (picker != null) picker.onReceiveValue(null);
        ((ViewGroup)web.getParent()).removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
