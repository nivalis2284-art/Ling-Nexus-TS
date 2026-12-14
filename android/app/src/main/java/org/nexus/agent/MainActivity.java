package org.nexus.agent;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.os.IBinder;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.ByteArrayInputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final String INDEX = ORIGIN + "/assets/index.html";
    private static final int OPEN_DOCUMENT = 401;
    private static final int CREATE_EXPORT = 402;
    private static final int IMPORT_FRONTEND = 403;
    private static final int RESTORE_STATE = 404;
    private static final int NOTIFY = 405;
    private static final int INSTALL_PERMISSION = 406;
    private static final int INSTALL_UPDATE = 407;
    private final InstallPermission permission = new InstallPermission();
    private java.util.function.Consumer<String> installResult;
    private static final String CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; "
            + "style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; "
            + "connect-src 'self'; worker-src 'self'; frame-src 'none'; "
            + "object-src 'none'; base-uri 'none'; form-action 'none'";
    private WebView webView;
    private FrameLayout rootContainer;
    private NativeBridge bridge;
    private FrontendPacks frontends;
    private ValueCallback<Uri[]> fileChooser;
    private ValueCallback<Uri> exportChooser;
    private ValueCallback<Uri> frontendChooser;
    private ValueCallback<Uri> restoreChooser;
    private boolean agentBound;
    private boolean recoveryOffered;
    private final ServiceConnection agentConnection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            if (bridge != null) bridge.agentConnected((AgentService.LocalBinder) binder);
        }
        @Override public void onServiceDisconnected(ComponentName name) {
            if (bridge != null) bridge.agentDisconnected();
        }
        @Override public void onBindingDied(ComponentName name) {
            if (bridge == null) return;
            bridge.agentDisconnected();
            if (agentBound) unbindService(this);
            agentBound = bindService(new Intent(MainActivity.this, AgentService.class), this, BIND_AUTO_CREATE);
        }
        @Override public void onNullBinding(ComponentName name) {
            if (bridge != null) bridge.agentDisconnected();
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ApkUpdate.cache.clearOld(ApkUpdate.directory(this));
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            android.widget.TextView error = new android.widget.TextView(this);
            error.setText("请更新 Android System WebView 后重新打开 Nexus。");
            setContentView(error);
            return;
        }
        try {
            frontends = FrontendPacks.forActivity(this);
        } catch (java.io.IOException error) {
            android.widget.TextView message = new android.widget.TextView(this);
            message.setText("无法读取前端包设置：" + error.getMessage());
            setContentView(message);
            return;
        }
        webView = new WebView(this);
        FrameLayout container = new FrameLayout(this);
        rootContainer = container;
        container.addView(webView);
        if (Build.VERSION.SDK_INT >= 35) {
            getWindow().setDecorFitsSystemWindows(false);
            container.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
                return new WindowInsets.Builder(insets)
                        .setInsets(WindowInsets.Type.systemBars()
                                | WindowInsets.Type.displayCutout()
                                | WindowInsets.Type.ime(), android.graphics.Insets.NONE)
                        .setInsetsIgnoringVisibility(WindowInsets.Type.systemBars()
                                | WindowInsets.Type.displayCutout(), android.graphics.Insets.NONE)
                        .setDisplayCutout(null)
                        .build();
            });
        }
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                       FileChooserParams params) {
                if (params.getMode() != FileChooserParams.MODE_OPEN
                        && params.getMode() != FileChooserParams.MODE_OPEN_MULTIPLE) {
                    callback.onReceiveValue(null);
                    return true;
                }
                if (fileChooser != null) fileChooser.onReceiveValue(null);
                fileChooser = callback;
                try {
                    startActivityForResult(params.createIntent(), OPEN_DOCUMENT);
                } catch (ActivityNotFoundException error) {
                    fileChooser.onReceiveValue(null);
                    fileChooser = null;
                }
                return true;
            }
        });

        WebViewAssetLoader assets = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .addPathHandler("/frontends/", frontends::openAsset)
                .build();
        webView.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (bridge != null) bridge.pageStarted();
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isIndex(url)) return false;
                String scheme = url.getScheme();
                if (request.isForMainFrame() && request.hasGesture()
                        && ("http".equals(scheme) || "https".equals(scheme) || "mailto".equals(scheme) || "tel".equals(scheme))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, url)); }
                    catch (ActivityNotFoundException ignored) { }
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                String encodedPath = url.getEncodedPath();
                boolean escapedSeparator = encodedPath != null && encodedPath.startsWith("/frontends/")
                        && java.util.regex.Pattern.compile("%2f|%5c", java.util.regex.Pattern.CASE_INSENSITIVE)
                        .matcher(encodedPath).find();
                boolean local = "https".equals(url.getScheme())
                        && "appassets.androidplatform.net".equalsIgnoreCase(url.getEncodedAuthority())
                        && "GET".equals(request.getMethod()) && !escapedSeparator;
                WebResourceResponse response = local ? assets.shouldInterceptRequest(url) : null;
                if (response == null) {
                    response = new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                            Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                }
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", CSP);
                headers.put("X-Content-Type-Options", "nosniff");
                headers.put("Referrer-Policy", "no-referrer");
                headers.put("Cache-Control", "no-store");
                response.setResponseHeaders(headers);
                return response;
            }

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                getIntent().putExtra("rendererFailures", getIntent().getIntExtra("rendererFailures", 0) + 1);
                boolean retryAutomatically = getIntent().getIntExtra("rendererFailures", 0) <= 2;
                if (bridge != null) {
                    bridge.close();
                    bridge = null;
                }
                container.removeView(view);
                view.destroy();
                webView = null;
                if (retryAutomatically) {
                    recreate();
                } else {
                    android.widget.Button retry = new android.widget.Button(MainActivity.this);
                    retry.setText("界面进程已停止，点击重新打开 Nexus");
                    retry.setOnClickListener(button -> {
                        getIntent().removeExtra("rendererFailures");
                        recreate();
                    });
                    setContentView(retry);
                }
                return true;
            }

            @Override public void onPageFinished(WebView view, String url) {
                view.postDelayed(() -> {
                    if (!isDestroyed() && webView == view) getIntent().removeExtra("rendererFailures");
                }, 30_000);
            }
        });
        bridge = new NativeBridge(this, frontends);
        WebViewCompat.addWebMessageListener(webView, "NexusBridge", Collections.singleton(ORIGIN), bridge);
        setContentView(container);
        applySystemBars(false);
        if (Build.VERSION.SDK_INT >= 35) container.requestApplyInsets();
        agentBound = bindService(new Intent(this, AgentService.class), agentConnection, BIND_AUTO_CREATE);
        if (!agentBound) bridge.agentDisconnected();
        webView.loadUrl(INDEX + (getIntent().getIntExtra("rendererFailures", 0) > 0 ? "?safe=1" : ""));
    }

    void applySystemBars(boolean dark) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            int bg = dark ? 0xFF262333 : 0xFFFFFFFF;
            if (rootContainer != null) rootContainer.setBackgroundColor(bg);
            View decor = getWindow().getDecorView();
            decor.setBackgroundColor(bg);
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsetsController controller = getWindow().getInsetsController();
                if (controller != null) {
                    int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
                }
            }
            if (Build.VERSION.SDK_INT < 35) {
                getWindow().setStatusBarColor(bg);
                getWindow().setNavigationBarColor(bg);
                if (Build.VERSION.SDK_INT < 30) {
                    int flags = decor.getSystemUiVisibility();
                    int lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                    decor.setSystemUiVisibility(dark ? (flags & ~lightFlags) : (flags | lightFlags));
                }
            }
        });
    }

    @Override public void onBackPressed() {
        WebView current = webView;
        if (current == null) {
            super.onBackPressed();
            return;
        }
        current.evaluateJavascript("typeof window.lingNexusBack === 'function' && window.lingNexusBack() === true", handled -> {
            if (webView == current && !isFinishing() && !isDestroyed() && !"true".equals(handled)) {
                super.onBackPressed();
            }
        });
    }

    private static boolean isIndex(Uri url) {
        if (!"https".equals(url.getScheme())
                || !"appassets.androidplatform.net".equalsIgnoreCase(url.getEncodedAuthority())
                || !"/assets/index.html".equals(url.getEncodedPath()) || url.getFragment() != null) return false;
        for (String key : url.getQueryParameterNames()) {
            if (!key.equals("safe")) return false;
        }
        for (String safe : url.getQueryParameters("safe")) {
            if (!safe.equals("1")) return false;
        }
        return true;
    }

    private void completePermission() {
        if (isFinishing() || isDestroyed()) permission.finish("已取消安装。");
        else permission.returned(() -> getPackageManager().canRequestPackageInstalls());
    }

    @Override protected void onResume() {
        super.onResume();
        completePermission();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == INSTALL_PERMISSION) {
            completePermission();
            return;
        }
        if (requestCode == INSTALL_UPDATE && installResult != null) {
            installResult.accept(resultCode == RESULT_OK ? null : "系统未完成安装，已恢复当前版本。");
            return;
        }
        if (requestCode == CREATE_EXPORT && exportChooser != null) {
            Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
            if (uri != null && (!"content".equals(uri.getScheme()) || uri.getAuthority() == null
                    || uri.getAuthority().equals(getPackageName())
                    || checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                            Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED)) uri = null;
            exportChooser.onReceiveValue(uri);
            exportChooser = null;
            return;
        }
        if (requestCode == IMPORT_FRONTEND || requestCode == RESTORE_STATE) {
            ValueCallback<Uri> chooser = requestCode == IMPORT_FRONTEND ? frontendChooser : restoreChooser;
            if (chooser == null) return;
            Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
            if (uri != null && (!"content".equals(uri.getScheme()) || uri.getAuthority() == null
                    || uri.getAuthority().equals(getPackageName())
                    || checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                            Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED)) uri = null;
            if (requestCode == IMPORT_FRONTEND) frontendChooser = null;
            else restoreChooser = null;
            chooser.onReceiveValue(uri);
            return;
        }
        if (requestCode != OPEN_DOCUMENT || fileChooser == null) return;
        Uri[] selected = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
        if (selected != null) {
            for (Uri uri : selected) {
                if (!"content".equals(uri.getScheme()) || uri.getAuthority() == null
                        || uri.getAuthority().equals(getPackageName())
                        || checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
                                Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) {
                    selected = null;
                    break;
                }
            }
        }
        fileChooser.onReceiveValue(selected);
        fileChooser = null;
    }

    void installUpdate(java.io.File apk, AgentService.LocalBinder agent, java.util.function.Consumer<String> reply) {
        if (permission.waiting() || installResult != null) {
            reply.accept("请先完成上一次安装。");
            return;
        }
        boolean granted;
        try {
            granted = getPackageManager().canRequestPackageInstalls();
        } catch (RuntimeException error) {
            reply.accept("无法读取安装权限，请检查系统设置后重试。");
            return;
        }
        if (granted) {
            launchInstaller(apk, agent, reply);
            return;
        }
        permission.request(error -> {
            if (error != null) reply.accept(error);
            else launchInstaller(apk, agent, reply);
        });
        try {
            startActivityForResult(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getPackageName())), INSTALL_PERMISSION);
        } catch (RuntimeException error) {
            permission.finish("无法打开安装权限设置，请在系统设置中允许 Nexus 安装应用。");
        }
    }

    private void launchInstaller(java.io.File apk, AgentService.LocalBinder agent, Consumer<String> reply) {
        agent.prepareUpdate(error -> {
            if (error != null) { reply.accept(error); return; }
            installResult = message -> {
                installResult = null;
                agent.resumeAfterUpdate();
                reply.accept(message);
            };
            if (isFinishing() || isDestroyed()) {
                installResult.accept("已取消安装。");
                return;
            }
            try {
                Uri uri = androidx.core.content.FileProvider.getUriForFile(this, getPackageName() + ".updates", apk);
                Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE, uri)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        .putExtra(Intent.EXTRA_RETURN_RESULT, true);
                startActivityForResult(install, INSTALL_UPDATE);
            } catch (RuntimeException failure) {
                installResult.accept("无法打开系统安装程序，请检查安装权限。");
            }
        });
    }

    void chooseDocument(String name, String mediaType, ValueCallback<Uri> callback) {
        if (exportChooser != null) {
            callback.onReceiveValue(null);
            return;
        }
        exportChooser = callback;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mediaType)
                .putExtra(Intent.EXTRA_TITLE, name);
        try {
            startActivityForResult(intent, CREATE_EXPORT);
        } catch (ActivityNotFoundException error) {
            exportChooser = null;
            callback.onReceiveValue(null);
        }
    }

    void chooseFrontendDocument(ValueCallback<Uri> callback) {
        if (frontendChooser != null) {
            callback.onReceiveValue(null);
            return;
        }
        frontendChooser = callback;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/zip", "application/x-zip-compressed", "application/octet-stream"});
        try {
            startActivityForResult(intent, IMPORT_FRONTEND);
        } catch (ActivityNotFoundException error) {
            frontendChooser = null;
            callback.onReceiveValue(null);
        }
    }

    void chooseRestoreDocument(ValueCallback<Uri> callback) {
        if (restoreChooser != null) {
            callback.onReceiveValue(null);
            return;
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        restoreChooser = callback;
        try {
            startActivityForResult(intent, RESTORE_STATE);
        } catch (ActivityNotFoundException error) {
            restoreChooser = null;
            callback.onReceiveValue(null);
        }
    }

    void markNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33 || checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        getSharedPreferences("android-notifications", MODE_PRIVATE).edit().putBoolean("needed", true).apply();
        // Let the admitted request reach the foreground service before showing
        // the permission dialog, which can take focus away from this Activity.
        getWindow().getDecorView().post(this::offerNotificationPermission);
    }

    private void offerNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33 || isFinishing() || !hasWindowFocus()
                || checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        var preferences = getSharedPreferences("android-notifications", MODE_PRIVATE);
        if (!preferences.getBoolean("needed", false) || preferences.getBoolean("asked", false)) return;
        preferences.edit().putBoolean("asked", true).apply();
        requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, NOTIFY);
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) offerNotificationPermission();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(requestCode, permissions, grants);
        if (requestCode == NOTIFY && grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED && bridge != null) {
            bridge.refreshNotifications();
        }
    }

    void offerRuntimeRecovery(AgentService.LocalBinder agent, String error) {
        if (isFinishing() || isDestroyed() || recoveryOffered) return;
        recoveryOffered = true;
        new AlertDialog.Builder(this).setTitle("后台 Agent 无法启动").setMessage(error)
                .setPositiveButton("选择备份", (dialog, button) -> chooseRestoreDocument(uri -> {
                    recoveryOffered = false;
                    if (uri != null) restoreFromDocument(agent, uri, this::isDestroyed, result -> {
                        if (isFinishing() || isDestroyed()) return;
                        if (result.has("error")) offerRuntimeRecovery(agent, result.optString("error"));
                        else if (!result.optBoolean("cancelled")) recreate();
                    });
                }))
                .setNegativeButton("关闭", (dialog, button) -> recoveryOffered = false)
                .setOnCancelListener(dialog -> recoveryOffered = false).show();
    }

    void restoreFromDocument(AgentService.LocalBinder agent, Uri source, BooleanSupplier cancelled,
                             Consumer<JSONObject> reply) {
        restoreFromDocument(agent, source, "", cancelled, reply);
    }

    void restoreFromDocument(AgentService.LocalBinder agent, Uri source, String id, BooleanSupplier cancelled,
                             Consumer<JSONObject> reply) {
        agent.restore(source, id, cancelled, false, result -> {
            if (!result.has("unverified")) { reply.accept(result); return; }
            if (cancelled.getAsBoolean() || isFinishing() || isDestroyed()) return;
            Runnable decline = () -> {
                try { reply.accept(new JSONObject().put("cancelled", true)); }
                catch (JSONException impossible) { throw new IllegalStateException(impossible); }
            };
            new AlertDialog.Builder(this).setTitle("恢复旧版备份？")
                    .setMessage("旧版格式无法核对备份是否完整。缺失的记录会随当前数据一起被替换。请确认原文件已完整导出。")
                    .setPositiveButton("仍然恢复", (dialog, button) -> {
                        if (!cancelled.getAsBoolean()) agent.restore(source, id, cancelled, true, reply);
                    })
                    .setNegativeButton("取消", (dialog, button) -> decline.run())
                    .setOnCancelListener(dialog -> decline.run()).show();
        });
    }

    @Override protected void onDestroy() {
        if (fileChooser != null) fileChooser.onReceiveValue(null);
        if (exportChooser != null) exportChooser.onReceiveValue(null);
        if (frontendChooser != null) frontendChooser.onReceiveValue(null);
        if (restoreChooser != null) restoreChooser.onReceiveValue(null);
        permission.finish("安装已取消。");
        if (installResult != null) installResult.accept("安装已取消。");
        if (bridge != null) bridge.close();
        if (agentBound) unbindService(agentConnection);
        if (webView != null) webView.destroy();
        super.onDestroy();
    }
}
