package org.nexus.agent;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.ByteArrayInputStream;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

/** Hosts the bundled Agent without depending on an Activity or a selected frontend pack. */
public final class AgentService extends Service {
    static final String ORIGIN = "https://nexus-runtime.androidplatform.net";
    private static final Pattern PLUGIN_ASSET = Pattern.compile(Pattern.quote(ORIGIN + "/assets/plugins/")
            + "(?:_samples|[A-Za-z][A-Za-z0-9_.-]*)[.]json");
    private static final String PAGE = ORIGIN + "/assets/runtime.html";
    private static final String CHANNEL = "nexus-agent";
    private static final String STOP = "org.nexus.agent.STOP_BACKGROUND_RUN";
    private static final int NOTIFICATION = 61;
    private static final long RUNTIME_START_TIMEOUT_MS = 45_000;
    private static final long RUNTIME_CLOSE_TIMEOUT_MS = 20_000;
    private static final long WAKE_LOCK_TIMEOUT_MS = 10 * 60_000;
    private static final String START = "org.nexus.agent.START_BACKGROUND_RUN";
    // Accessed on the main thread. A replacement instance also waits for the
    // previous instance's native writes and backup transaction to finish.
    private static CompletableFuture<Void> runtimeTransition = CompletableFuture.completedFuture(null);
    private final LocalBinder binder = new LocalBinder();
    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Map<String, Consumer<JSONObject>> waiting = new LinkedHashMap<>();
    private final Map<String, JSONObject> queued = new LinkedHashMap<>();
    private final Map<String, ForegroundCall> admissions = new HashMap<>();
    private final Set<Consumer<JSONObject>> listeners = new LinkedHashSet<>();
    private Consumer<JSONObject> dispatch;
    private WebView web;
    private NativeBridge bridge;
    private String startupError;
    private JSONObject currentStatus;
    private JSONObject lastEvent;
    private boolean foreground;
    private boolean ranInForeground;
    private boolean foregroundForActivity;
    private int foregroundStartId;
    private int pendingForegroundCalls;
    private boolean restoring;
    private boolean updating;
    private boolean candidateRestore;
    private boolean confirmingRestore;
    private boolean destroyed;
    private int consecutiveRendererFailures;
    private final Runnable startupTimeout = () -> {
        if (destroyed || dispatch != null) return;
        failed("后台 Agent 启动超时，请重试或从备份恢复。");
        closeRuntime();
    };
    private Consumer<JSONObject> restoreReply;
    private JSONObject restoreOutcome;
    private Uri stopTarget;
    private PendingIntent stopAction;
    private PowerManager.WakeLock wakeLock;
    private final Runnable renewWakeLock = this::holdWakeLock;

    public final class LocalBinder extends Binder {
        Runnable call(String action, JSONObject input, Consumer<JSONObject> reply) {
            return AgentService.this.call(action, input, reply);
        }

        Runnable callFromActivity(String action, JSONObject input, Consumer<JSONObject> reply) {
            boolean startsRun = switch (action) {
                case "input", "history.edit", "history.regenerate", "approval", "question" -> true;
                case "run.control" -> "resume".equals(input.optString("action"));
                default -> false;
            };
            if (!startsRun || restoring || startupError != null) return call(action, input, reply);
            ForegroundCall admission = new ForegroundCall(action, input, reply);
            pendingForegroundCalls++;
            if (foreground) {
                foregroundForActivity = true;
                admission.dispatch();
                return admission::detach;
            }
            String token = UUID.randomUUID().toString();
            admissions.put(token, admission);
            try {
                startForegroundService(new Intent(AgentService.this, AgentService.class).setAction(START).putExtra("admission", token));
            } catch (IllegalStateException | SecurityException error) {
                admissions.remove(token);
                admission.dispatch();
            }
            return admission::detach;
        }

        void prepareUpdate(Consumer<String> ready) {
            if (updating || restoring || pendingForegroundCalls > 0 || dispatch == null) {
                ready.accept("后台服务正忙，请先暂停任务或稍后再试。");
                return;
            }
            updating = true;
            call("agent.shutdown", packet("purpose", "update"), result -> {
                if (result.has("error")) {
                    updating = false;
                    ready.accept(result.optString("error"));
                    return;
                }
                failWaiting(packet("error", "正在更新应用"));
                closeRuntime(true);
                runtimeTransition.whenComplete((unused, error) -> main.post(() -> {
                    if (destroyed || error != null) {
                        resumeAfterUpdate();
                        ready.accept("无法正常关闭后台服务，已取消更新。");
                    } else ready.accept(null);
                }));
            });
        }

        void resumeAfterUpdate() {
            if (!updating) return;
            updating = false;
            if (!destroyed) openWhenReady();
        }

        void restore(Uri source, BooleanSupplier cancelled, boolean allowUnverified, Consumer<JSONObject> reply) {
            restore(source, "", cancelled, allowUnverified, reply);
        }

        void restore(Uri source, String id, BooleanSupplier cancelled, boolean allowUnverified, Consumer<JSONObject> reply) {
            AgentService.this.restore(source, id, cancelled, allowUnverified, reply);
        }

        void exportState(Uri target, boolean includeCredentials, BooleanSupplier cancelled, Consumer<JSONObject> reply) {
            exportState(target, "", includeCredentials, cancelled, reply);
        }

        void exportState(Uri target, String id, boolean includeCredentials, BooleanSupplier cancelled, Consumer<JSONObject> reply) {
            if (restoring) {
                reply.accept(packet("error", "正在恢复本地备份，请稍候"));
                return;
            }
            CompletableFuture.runAsync(() -> {
                JSONObject outcome;
                java.io.File snapshot = null;
                try {
                    if (cancelled.getAsBoolean()) return;
                    snapshot = java.io.File.createTempFile("nexus-backup-", ".jsonl", getCacheDir());
                    try (var output = new java.io.FileOutputStream(snapshot)) {
                        synchronized (Store.class) {
                            String active = Store.activeEntityId(AgentService.this);
                            if (active.isEmpty()) throw new java.io.IOException("请先创建个体");
                            if (!id.isEmpty() && !active.equals(id)) throw new java.io.IOException("个体已切换，请重新导出");
                            Store.shared(AgentService.this, Store.entityDatabase(active)).exportJsonl(output, includeCredentials,
                                    cancelled, Store.shared(AgentService.this, "shared"));
                        }
                    }
                    try (var input = new java.io.FileInputStream(snapshot);
                         var output = getContentResolver().openOutputStream(target, "wt")) {
                        if (output == null) throw new java.io.IOException("无法打开导出文件");
                        byte[] buffer = new byte[8192];
                        int count;
                        while ((count = input.read(buffer)) != -1) {
                            if (cancelled.getAsBoolean()) throw new java.io.IOException("导出已取消");
                            output.write(buffer, 0, count);
                        }
                    }
                    outcome = new JSONObject().put("cancelled", false);
                } catch (Exception error) {
                    outcome = packet("error", error.getMessage() == null ? "导出失败" : error.getMessage());
                } finally {
                    if (snapshot != null) snapshot.delete();
                }
                JSONObject result = outcome;
                main.post(() -> reply.accept(result));
            });
        }

        void refreshNotifications() {
            if (currentStatus == null) return;
            if (foreground) status(currentStatus);
            else if (currentStatus.optBoolean("decision")) publishDecisionNotice();
        }

        Runnable subscribe(Consumer<JSONObject> listener) {
            if (listeners.add(listener) && dispatch != null && !restoring) {
                if (listeners.size() == 1) dispatch.accept(events(true));
                else if (lastEvent != null) listener.accept(lastEvent);
            }
            return () -> {
                if (listeners.remove(listener) && listeners.isEmpty() && dispatch != null) dispatch.accept(events(false));
            };
        }
    }

    private final class ForegroundCall {
        final String action;
        final JSONObject input;
        private Consumer<JSONObject> reply;
        private Runnable cancel;
        private boolean finished;

        ForegroundCall(String action, JSONObject input, Consumer<JSONObject> reply) {
            this.action = action;
            this.input = input;
            this.reply = reply;
        }

        void dispatch() {
            if (!finished) cancel = call(action, input, this::finish);
        }

        void detach() {
            reply = null;
            if (cancel != null) cancel.run();
            else admissions.values().remove(this);
            finish(null);
        }

        void finish(JSONObject result) {
            if (finished) return;
            finished = true;
            finishForegroundCall();
            if (reply != null) reply.accept(result);
            reply = null;
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        afterRuntimeTransition(() -> Store.finishRestore(this, true)).whenComplete((unused, error) -> main.post(() -> {
            if (destroyed) return;
            if (error != null) failed("无法还原上次恢复前的数据，请重试。");
            else openWhenReady();
        }));
    }

    private void openWhenReady() {
        runtimeTransition.whenComplete((unused, error) -> main.post(() -> {
            if (destroyed || web != null) return;
            if (error != null) {
                failed("无法结束旧的后台 Agent 数据操作");
                return;
            }
            startupError = null;
            currentStatus = null;
            try { openRuntime(); }
            catch (RuntimeException failure) {
                failed("后台 Agent 无法启动：" + (failure.getMessage() == null ? "未知错误" : failure.getMessage()));
                closeRuntime();
            }
        }));
    }

    private void openRuntime() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            failed("Android System WebView 无法启动后台 Agent");
            return;
        }
        web = new WebView(this);
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        WebViewAssetLoader assets = new WebViewAssetLoader.Builder()
                .setDomain("nexus-runtime.androidplatform.net")
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !PAGE.equals(request.getUrl().toString());
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                boolean allowed = "GET".equals(request.getMethod()) && (url.equals(PAGE)
                        || url.equals(ORIGIN + "/assets/service.js")
                        || PLUGIN_ASSET.matcher(url).matches());
                WebResourceResponse response = allowed ? assets.shouldInterceptRequest(request.getUrl()) : null;
                if (response == null) return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                        Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
                Map<String, String> headers = new HashMap<>();
                headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
                headers.put("Cache-Control", "no-store");
                response.setResponseHeaders(headers);
                return response;
            }

            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                failWaiting(packet("error", "后台 Agent 正在重新加载，请重试"));
                closeRuntime(candidateRestore || confirmingRestore);
                if (++consecutiveRendererFailures <= 2 && !destroyed) openWhenReady();
                else failed("后台 Agent 的渲染进程连续退出，请重新打开 Nexus。");
                return true;
            }
        });
        bridge = new NativeBridge(this);
        WebViewCompat.addWebMessageListener(web, "NexusBridge", java.util.Collections.singleton(ORIGIN), bridge);
        main.postDelayed(startupTimeout, RUNTIME_START_TIMEOUT_MS);
        web.loadUrl(PAGE);
    }

    @Override public IBinder onBind(Intent intent) { return binder; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            if (foreground && stopTarget.equals(intent.getData())) {
                foregroundStartId = startId;
                Uri target = stopTarget;
                call("agent.stopActive", new JSONObject(), result -> {
                    if (!foreground || !target.equals(stopTarget)) return;
                    if (result.has("error")) {
                        getSystemService(NotificationManager.class).notify(NOTIFICATION, notification("停止失败。请返回 Nexus 检查。"));
                    } else if (currentStatus != null) status(currentStatus);
                });
            } else if (!foreground) stopSelfResult(startId);
            else foregroundStartId = startId;
        } else {
            foregroundStartId = startId;
            if (!foreground) {
                try { promote(); }
                catch (IllegalStateException | SecurityException error) {
                    // The bound service can still process the request while the Activity is present.
                    finishForeground();
                }
            }
            if (intent != null && START.equals(intent.getAction())) {
                foregroundForActivity = true;
                ForegroundCall admission = admissions.remove(intent.getStringExtra("admission"));
                if (admission != null) admission.dispatch();
                else if (pendingForegroundCalls == 0 && currentStatus == null) finishForeground();
            }
            if (startupError != null) finishForeground();
            else if (currentStatus != null) status(currentStatus);
        }
        return START_NOT_STICKY;
    }

    private void promote() {
        stopTarget = Uri.fromParts("nexus-agent", UUID.randomUUID().toString(), null);
        stopAction = PendingIntent.getService(this, 1,
                new Intent(this, AgentService.class).setAction(STOP).setData(stopTarget), PendingIntent.FLAG_IMMUTABLE);
        Notification notice = notification("正在准备");
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIFICATION, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(NOTIFICATION, notice);
        foreground = true;
        ranInForeground = false;
        holdWakeLock();
    }

    private void holdWakeLock() {
        if (!foreground) return;
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nexus:Agent");
            wakeLock.setReferenceCounted(false);
        }
        wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
        main.postDelayed(renewWakeLock, WAKE_LOCK_TIMEOUT_MS / 2);
    }

    private NotificationManager notificationManager() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Agent 运行", NotificationManager.IMPORTANCE_LOW));
        return manager;
    }

    private PendingIntent openActivity() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP), flags);
    }

    private Notification notification(String text) {
        notificationManager();
        return new Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(entityName(currentStatus)).setContentText(text).setContentIntent(openActivity())
                .setOngoing(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE)
                .addAction(new Notification.Action.Builder(null, "停止", stopAction).build()).build();
    }

    private void finishForeground() {
        if (foreground) stopForeground(STOP_FOREGROUND_REMOVE);
        foreground = false;
        main.removeCallbacks(renewWakeLock);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        ranInForeground = false;
        foregroundForActivity = false;
        if (stopAction != null) stopAction.cancel();
        stopAction = null;
        stopTarget = null;
        stopSelfResult(foregroundStartId);
    }

    private void finishForegroundCall() {
        if (--pendingForegroundCalls != 0 || currentStatus == null) return;
        status(currentStatus);
    }

    void attach(Consumer<JSONObject> receiver) {
        main.removeCallbacks(startupTimeout);
        dispatch = receiver;
        WebView attachedView = web;
        main.postDelayed(() -> {
            if (!destroyed && web == attachedView && dispatch != null) consecutiveRendererFailures = 0;
        }, 30_000);
        if (candidateRestore) {
            candidateRestore = false;
            confirmingRestore = true;
            afterRuntimeTransition(() -> Store.finishRestore(this, false)).whenComplete((unused, error) -> main.post(() -> {
                confirmingRestore = false;
                if (destroyed) return;
                if (error != null) {
                    candidateRestore = true;
                    failed("无法确认恢复的数据");
                } else if (web == attachedView && dispatch == receiver) {
                    finishAttach();
                }
            }));
            return;
        }
        finishAttach();
    }

    private void finishAttach() {
        if (!restoring && !listeners.isEmpty()) dispatch.accept(events(true));
        for (JSONObject command : queued.values()) dispatch.accept(command);
        queued.clear();
        if (restoreOutcome != null) completeRestore(restoreOutcome);
    }

    private void publishDecisionNotice() {
        notificationManager().notify(NOTIFICATION + 1,
                new Notification.Builder(this, CHANNEL).setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle(entityName(currentStatus) + " 等待决定").setContentText("打开 Nexus 查看")
                        .setContentIntent(openActivity())
                        .setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE).setAutoCancel(true).build());
    }

    private static String entityName(JSONObject status) {
        return status == null || status.isNull("entityName") ? "Nexus Agent" : status.optString("entityName", "Nexus Agent");
    }

    void status(JSONObject event) {
        boolean changed = currentStatus == null || currentStatus.optBoolean("decision") != event.optBoolean("decision")
                || !entityName(currentStatus).equals(entityName(event));
        currentStatus = event;
        if (changed) {
            if (event.optBoolean("decision")) publishDecisionNotice();
            else getSystemService(NotificationManager.class).cancel(NOTIFICATION + 1);
        }
        if (!foreground) return;
        if (event.optBoolean("active")) {
            ranInForeground = true;
            String tool = event.isNull("activeTool") ? "" : event.optString("activeTool", "");
            getSystemService(NotificationManager.class).notify(NOTIFICATION, notification(tool.isEmpty() ? "正在运行" : "正在执行 " + tool));
        } else if (pendingForegroundCalls == 0 && (ranInForeground || foregroundForActivity)) {
            finishForeground();
        }
    }

    void event(JSONObject event) {
        lastEvent = event;
        for (var listener : new LinkedHashSet<>(listeners)) listener.accept(event);
    }

    private static JSONObject events(boolean enabled) {
        try { return new JSONObject().put("events", enabled); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    void result(JSONObject result) {
        Consumer<JSONObject> callback = waiting.remove(result.optString("id"));
        if (callback != null) callback.accept(result);
    }

    void failed(String message) {
        notificationManager().cancel(NOTIFICATION + 1);
        startupError = message;
        currentStatus = null;
        failWaiting(runtimeFailure(message));
        if (candidateRestore) {
            candidateRestore = false;
            restoreOutcome = packet("error", "备份无法启动：" + message);
            closeRuntime(true);
            afterRuntimeTransition(() -> Store.finishRestore(this, true)).whenComplete((unused, error) -> main.post(() -> {
                if (error != null) {
                    startupError = "无法还原恢复前的数据，请重新打开 Nexus 重试。";
                    completeRestore(packet("error", startupError));
                } else if (destroyed) {
                    completeRestore(packet("error", "后台 Agent 已停止，已恢复原有数据。"));
                } else {
                    restoreOutcome = packet("error", "备份无法启动，已恢复原有数据：" + message);
                    openWhenReady();
                }
            }));
            if (foreground) finishForeground();
            return;
        }
        JSONObject outcome = !destroyed && restoreOutcome != null && !restoreOutcome.has("restored")
                ? restoreOutcome : packet("error", restoreOutcome != null && restoreOutcome.has("restored")
                ? "备份已恢复，但后台 Agent 无法启动：" + message : message);
        completeRestore(outcome);
        if (foreground) finishForeground();
    }

    private static CompletableFuture<Void> afterRuntimeTransition(Runnable operation) {
        CompletableFuture<Void> result = runtimeTransition.thenRunAsync(operation);
        // A failed operation belongs to its caller. Later transitions still run.
        runtimeTransition = result.handle((unused, error) -> null);
        return result;
    }

    private void failWaiting(JSONObject failure) {
        dispatch = null;
        lastEvent = null;
        queued.clear();
        var replies = new LinkedHashMap<>(waiting);
        waiting.clear();
        for (var reply : replies.values()) reply.accept(failure);
        var starts = new java.util.ArrayList<>(admissions.values());
        admissions.clear();
        for (var admission : starts) admission.finish(failure);
    }

    private Runnable call(String action, JSONObject input, Consumer<JSONObject> callback) {
        if (updating && !"agent.shutdown".equals(action)) {
            callback.accept(packet("error", "正在更新应用"));
            return () -> {};
        }
        if (restoring && !"agent.shutdown".equals(action)) {
            callback.accept(packet("error", "正在恢复本地备份，请稍候"));
            return () -> {};
        }
        if (startupError != null) {
            callback.accept(runtimeFailure(startupError));
            return () -> {};
        }
        String id = UUID.randomUUID().toString();
        try {
            JSONObject command = new JSONObject().put("id", id).put("action", action).put("input", input);
            waiting.put(id, Objects.requireNonNull(callback));
            if (dispatch == null) queued.put(id, command);
            else dispatch.accept(command);
        } catch (JSONException error) {
            callback.accept(packet("error", error.getMessage()));
        }
        return () -> {
            if (waiting.remove(id) != null && queued.remove(id) == null && dispatch != null) {
                dispatch.accept(packet("cancel", id));
            }
        };
    }

    private static JSONObject packet(String key, String value) {
        try { return new JSONObject().put(key, value); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private static JSONObject runtimeFailure(String message) {
        try { return packet("error", message).put("runtimeUnavailable", true); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private void restore(Uri source, String id, BooleanSupplier cancelled, boolean allowUnverified, Consumer<JSONObject> reply) {
        if (updating || restoring) {
            reply.accept(packet("error", "正在更新或恢复本地备份，请稍候"));
            return;
        }
        if (startupError == null && (pendingForegroundCalls > 0 || (currentStatus != null && currentStatus.optBoolean("active")))) {
            reply.accept(packet("error", "请先暂停或结束当前运行，再恢复本地备份。"));
            return;
        }
        restoring = true;
        restoreReply = reply;
        Consumer<JSONObject> replace = closed -> {
            if (closed.has("error")) {
                completeRestore(closed);
                return;
            }
            failWaiting(packet("error", "后台 Agent 正在重新加载，请重试"));
            currentStatus = null;
            closeRuntime(true);
            afterRuntimeTransition(() -> {
                JSONObject result;
                try {
                    if (cancelled.getAsBoolean()) {
                        result = new JSONObject().put("cancelled", true);
                    } else {
                        try (var input = getContentResolver().openInputStream(source)) {
                            if (input == null) throw new java.io.IOException("无法打开备份文件");
                            int restored = Store.restoreActive(this, id, input, cancelled, allowUnverified);
                            result = new JSONObject().put("cancelled", false).put("restored", restored);
                        }
                    }
                } catch (Store.UnverifiedBackup error) {
                    Store.finishRestore(this, true);
                    result = packet("unverified", "此旧版备份没有结束记录或完整性校验。");
                } catch (Exception error) {
                    Store.finishRestore(this, true);
                    result = packet("error", error.getMessage() == null ? "恢复备份失败" : error.getMessage());
                }
                JSONObject outcome = result;
                main.post(() -> {
                    if (destroyed) return;
                    restoreOutcome = outcome;
                    candidateRestore = outcome.has("restored");
                    openWhenReady();
                });
            }).whenComplete((unused, error) -> {
                if (error != null) main.post(() -> {
                    if (!destroyed) failed("恢复本地数据失败，请重试。");
                });
            });
        };
        if (startupError != null) replace.accept(new JSONObject());
        else {
            boolean[] settled = {false};
            Runnable timeout = () -> {
                if (settled[0] || destroyed) return;
                settled[0] = true;
                failWaiting(packet("error", "后台 Agent 关闭超时，请重试恢复。"));
                currentStatus = null;
                closeRuntime();
                restoreOutcome = packet("error", "后台 Agent 关闭超时，请重试恢复。");
                openWhenReady();
            };
            main.postDelayed(timeout, RUNTIME_CLOSE_TIMEOUT_MS);
            call("agent.shutdown", packet("id", id), closed -> {
                if (settled[0]) return;
                settled[0] = true;
                main.removeCallbacks(timeout);
                replace.accept(closed);
            });
        }
    }

    private void completeRestore(JSONObject outcome) {
        Consumer<JSONObject> callback = restoreReply;
        if (callback == null) return;
        restoreReply = null;
        restoreOutcome = null;
        restoring = false;
        callback.accept(outcome);
        if (dispatch != null && !listeners.isEmpty()) {
            dispatch.accept(events(true));
        }
    }

    private void closeRuntime() {
        closeRuntime(false);
    }

    private void closeRuntime(boolean protectRestore) {
        main.removeCallbacks(startupTimeout);
        NativeBridge previous = bridge;
        bridge = null;
        WebView previousView = web;
        web = null;
        if (previous != null) {
            previous.close();
            afterRuntimeTransition(() -> {
                if (protectRestore) {
                    boolean interrupted = false;
                    for (;;) {
                        try { previous.awaitClosed(); break; }
                        catch (InterruptedException error) { interrupted = true; }
                        catch (java.io.IOException error) {
                            android.util.Log.w("Nexus", "Waiting for native operations before restoring data", error);
                        }
                    }
                    if (interrupted) Thread.currentThread().interrupt();
                    return;
                }
                try { previous.awaitClosed(); }
                catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    android.util.Log.w("Nexus", "Interrupted while closing native bridge", error);
                } catch (java.io.IOException error) {
                    android.util.Log.w("Nexus", "Timed out closing native bridge", error);
                }
            });
        }
        if (previousView != null) previousView.destroy();
    }

    @Override public void onDestroy() {
        destroyed = true;
        listeners.clear();
        failed("后台 Agent 已停止");
        closeRuntime(confirmingRestore);
        super.onDestroy();
    }
}
