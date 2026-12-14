package org.nexus.agent;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;
import org.json.JSONException;
import org.json.JSONObject;

/** Only the bundled host's private bridge may invoke native capabilities. */
final class NativeBridge implements WebViewCompat.WebMessageListener, AutoCloseable {
    private final MainActivity activity;
    private final Context context;
    private final AgentService service;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final FrontendPacks frontends;
    private final NativeNetwork network;
    private final ExecutorService workers = Executors.newFixedThreadPool(8);
    private final ConcurrentHashMap<String, NativeNetwork.Operation> requests = new ConcurrentHashMap<>();
    private volatile boolean closed;
    private volatile long documentGeneration;
    private Uri restoreSource;
    private AgentService.LocalBinder agent;
    private boolean agentUnavailable;
    private final Map<String, AgentRequest> agentRequests = new LinkedHashMap<>();

    private static final class AgentRequest {
        final Function<AgentService.LocalBinder, Runnable> start;
        final boolean subscription;
        Runnable cancel;
        AgentRequest(Function<AgentService.LocalBinder, Runnable> start, boolean subscription) {
            this.start = start;
            this.subscription = subscription;
        }
    }

    NativeBridge(MainActivity activity, FrontendPacks frontends) {
        this(activity, activity, frontends, null);
    }

    NativeBridge(AgentService service) {
        this(service, null, null, service);
    }

    private NativeBridge(Context context, MainActivity activity, FrontendPacks frontends, AgentService service) {
        this.activity = activity;
        this.frontends = frontends;
        this.service = service;
        this.context = context == null ? null : context.getApplicationContext();
        network = service == null ? null : new NativeNetwork();
    }

    @Override public void onPostMessage(WebView view, WebMessageCompat message, Uri sourceOrigin,
                                        boolean isMainFrame, JavaScriptReplyProxy reply) {
        String origin = service == null ? MainActivity.ORIGIN : AgentService.ORIGIN;
        if (closed || !isMainFrame || !origin.equals(sourceOrigin.toString())) return;
        JSONObject request;
        try {
            if (message.getData() == null) return;
            request = new JSONObject(message.getData());
        } catch (JSONException error) {
            return;
        }
        Object rawId = request.opt("id");
        if (!(rawId instanceof String) || ((String) rawId).isEmpty()) return;
        String id = (String) rawId;
        Object rawAction = request.opt("action");
        String action = rawAction instanceof String ? (String) rawAction : "";
        long generation = documentGeneration;
        try {
            if (action.isEmpty()) throw new JSONException("Missing request action");
            if (action.equals("cancel")) {
                NativeNetwork.Operation operation = requests.remove(id);
                if (operation != null) operation.cancel();
                AgentRequest agentRequest = agentRequests.remove(id);
                if (agentRequest != null && agentRequest.cancel != null) agentRequest.cancel.run();
                return;
            }
            JSONObject value = request.optJSONObject("value");
            if (value == null) throw new JSONException("Missing request value");
            if (action.startsWith("agent.") && service != null) {
                if (action.equals("agent.attach")) {
                    service.attach(command -> {
                        try { send(reply, id, "chunk", command, generation, null); }
                        catch (JSONException error) { service.failed(error.getMessage()); }
                    });
                } else {
                    switch (action) {
                        case "agent.result": service.result(value); break;
                        case "agent.event": service.event(value); break;
                        case "agent.failed": service.failed(value.optString("message")); break;
                        case "agent.status": service.status(value); break;
                        default: throw new JSONException("Unknown runtime operation");
                    }
                    send(reply, id, "result", null, generation, null);
                }
                return;
            }
            if (!(service == null ? activityCapability(action) : runtimeCapability(action))) {
                throw new JSONException("Capability unavailable in this runtime");
            }
            if (action.equals("activity.systemBars")) {
                if (activity == null) throw new JSONException("Capability unavailable in this runtime");
                activity.applySystemBars(value.optBoolean("dark", false));
                send(reply, id, "result", true, generation, null);
                return;
            }
            if (action.equals("activity.agent.call") || action.equals("activity.agent.events")) {
                if (activity == null) throw new JSONException("Capability unavailable in this runtime");
                if (action.equals("activity.agent.call")) {
                    String method = value.getString("action");
                    if (method.startsWith("agent.")) throw new JSONException("Unknown Agent action");
                    JSONObject input = value.optJSONObject("input");
                    if (input == null && !value.isNull("input")) throw new JSONException("Agent input must be an object");
                    withAgent(id, bound -> {
                        var result = (java.util.function.Consumer<JSONObject>) outcome -> {
                            agentRequests.remove(id);
                            if ("snapshot".equals(method) && outcome.optBoolean("runtimeUnavailable") && bound != null) {
                                activity.offerRuntimeRecovery(bound, outcome.optString("error"));
                            }
                            sendAgent(reply, id, "result", outcome, generation);
                        };
                        if (bound != null) {
                            Runnable cancel = bound.callFromActivity(method, input == null ? new JSONObject() : input, result);
                            if ("input".equals(method)) activity.markNotificationPermission();
                            return cancel;
                        }
                        result.accept(agentError());
                        return () -> {};
                    });
                } else {
                    withAgent(id, bound -> bound.subscribe(
                            event -> sendAgent(reply, id, "chunk", event, generation)), true);
                }
                return;
            }
            NativeNetwork.Operation operation = new NativeNetwork.Operation();
            requests.put(id, operation);
            if (action.equals("storage.restore.select")) {
                restoreSource = null;
                activity.chooseRestoreDocument(uri -> {
                    try {
                        if (!closed && !operation.isCancelled() && generation == documentGeneration) {
                            restoreSource = uri;
                            send(reply, id, "result", uri != null, generation, operation);
                        }
                    } catch (JSONException ignored) {
                    } finally {
                        requests.remove(id, operation);
                    }
                });
                return;
            }
            if (action.equals("storage.restore.commit")) {
                Uri source = restoreSource;
                restoreSource = null;
                if (source == null) {
                    requests.remove(id, operation);
                    throw new JSONException("请重新选择要恢复的 Nexus 备份");
                }
                withAgent(id, bound -> {
                    var result = (java.util.function.Consumer<JSONObject>) outcome -> {
                        agentRequests.remove(id);
                        requests.remove(id, operation);
                        if (!operation.isCancelled()) {
                            if (outcome.has("error")) sendAgent(reply, id, "error", outcome.optString("error"), generation);
                            else sendAgent(reply, id, "result", outcome, generation);
                        }
                    };
                    if (bound == null) result.accept(agentError());
                    else activity.restoreFromDocument(bound, source, value.isNull("id") ? "" : value.optString("id"), operation::isCancelled, result);
                    return operation::cancel;
                });
                return;
            }
            if (action.equals("frontend.import")) {
                activity.chooseFrontendDocument(uri -> {
                    if (closed || operation.isCancelled()) {
                        requests.remove(id, operation);
                        return;
                    }
                    if (uri == null) {
                        try { send(reply, id, "result", null, generation, operation); }
                        catch (JSONException ignored) { }
                        requests.remove(id, operation);
                        return;
                    }
                    workers.execute(() -> {
                        try (InputStream input = activity.getContentResolver().openInputStream(uri)) {
                            if (input == null) throw new IOException("无法打开前端包文件");
                            JSONObject pack = frontends.importArchive(input, operation::isCancelled);
                            if (!operation.isCancelled()) send(reply, id, "result", pack, generation, operation);
                        } catch (Exception error) {
                            if (!operation.isCancelled()) {
                                try { send(reply, id, "error", error.getMessage() == null ? "导入前端包失败" : error.getMessage(), generation, operation); }
                                catch (JSONException ignored) { }
                            }
                        } finally {
                            requests.remove(id, operation);
                        }
                    });
                });
                return;
            }
            if (action.equals("storage.export") || action.equals("attachment.export")) {
                boolean attachment = action.equals("attachment.export");
                String name;
                String mediaType;
                String original;
                try {
                    name = attachment ? value.getString("name") : backupName(value);
                    mediaType = attachment ? value.getString("mediaType") : "application/x-ndjson";
                    original = attachment ? value.getString("data") : null;
                } catch (JSONException error) {
                    requests.remove(id, operation);
                    throw error;
                }
                activity.chooseDocument(name, mediaType, uri -> {
                    if (closed || operation.isCancelled()) {
                        requests.remove(id, operation);
                        return;
                    }
                    if (uri == null) {
                        try { send(reply, id, "result", new JSONObject().put("cancelled", true), generation, operation); }
                        catch (JSONException ignored) { }
                        requests.remove(id, operation);
                        return;
                    }
                    if (!attachment) {
                        withAgent(id, bound -> {
                            java.util.function.Consumer<JSONObject> complete = result -> {
                                agentRequests.remove(id);
                                requests.remove(id, operation);
                                if (operation.isCancelled()) return;
                                if (result.has("error")) sendAgent(reply, id, "error", result.optString("error"), generation);
                                else sendAgent(reply, id, "result", result, generation);
                            };
                            if (bound == null) complete.accept(agentError());
                            else bound.exportState(uri, value.isNull("id") ? "" : value.optString("id"), value.optBoolean("includeCredentials", false),
                                    operation::isCancelled, complete);
                            return operation::cancel;
                        });
                        return;
                    }
                    workers.execute(() -> {
                        try {
                            try (OutputStream output = activity.getContentResolver().openOutputStream(uri, "wt")) {
                                if (output == null) throw new IOException("Unable to open export document");
                                output.write(Base64.decode(original, Base64.NO_WRAP));
                            }
                            send(reply, id, "result", new JSONObject().put("cancelled", false), generation, operation);
                        } catch (Exception error) {
                            if (!operation.isCancelled()) {
                                try { send(reply, id, "error", error.getMessage() == null ? "Export failed" : error.getMessage(), generation, operation); }
                                catch (JSONException ignored) { }
                            }
                        } finally {
                            requests.remove(id, operation);
                        }
                    });
                });
                return;
            }
            workers.execute(() -> {
                try {
                    if (operation.isCancelled()) return;
                    switch (action) {
                        case "update.download":
                            send(reply, id, "result", ApkUpdate.download(context, value, operation), generation, operation);
                            break;
                        case "update.install":
                            var apk = ApkUpdate.verified(context, value);
                            main.post(() -> {
                                if (closed || generation != documentGeneration || operation.isCancelled()) {
                                    ApkUpdate.cache.finish(apk);
                                    return;
                                }
                                Consumer<String> complete = error -> {
                                    ApkUpdate.cache.finish(apk);
                                    sendAgent(reply, id, error == null ? "result" : "error", error, generation);
                                };
                                if (agent == null) complete.accept("后台 Agent 连接不可用");
                                else activity.installUpdate(apk, agent, complete);
                            });
                            break;
                        case "frontend.list":
                            send(reply, id, "result", frontends.list(), generation, operation);
                            break;
                        case "frontend.select":
                            frontends.select(value.getString("id"));
                            send(reply, id, "result", null, generation, operation);
                            break;
                        case "frontend.remove":
                            frontends.remove(value.getString("id"));
                            send(reply, id, "result", null, generation, operation);
                            break;
                        case "storage.legacy.exists":
                            send(reply, id, "result", context.getDatabasePath("state.sqlite3").isFile()
                                    || context.getDatabasePath("secrets.sqlite3").isFile(), generation, operation);
                            break;
                        case "storage.close":
                            Store.closePooled(entityDatabase(value));
                            send(reply, id, "result", null, generation, operation);
                            break;
                        case "storage.remove":
                            String database = value.getString("database");
                            Store.deletePooled(context, database.equals("state") ? database : entityDatabase(value));
                            send(reply, id, "result", null, generation, operation);
                            break;
                        case "storage.get":
                            send(reply, id, "result", store(value).get(value.getString("key")), generation, operation);
                            break;
                        case "storage.list":
                            Long newest = value.isNull("newest") ? null : value.getLong("newest");
                            send(reply, id, "result", store(value).list(value.getString("prefix"), newest,
                                    value.isNull("before") ? null : value.getString("before")), generation, operation);
                            break;
                        case "storage.range":
                            send(reply, id, "result", store(value).range(value.getString("start"), value.getString("end")), generation, operation);
                            break;
                        case "storage.set":
                            store(value).set(value.getJSONArray("entries"));
                            send(reply, id, "result", null, generation, operation);
                            break;
                        case "network.fetch":
                            network.fetch(value, operation, (type, result) -> send(reply, id, type, result, generation, operation));
                            break;
                        case "network.readWeb":
                            send(reply, id, "result", network.readWeb(value, operation), generation, operation);
                            break;
                        default:
                            throw new IllegalArgumentException("Unknown Android host operation");
                    }
                } catch (Exception error) {
                    if (!operation.isCancelled()) {
                        try { send(reply, id, "error", error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage(), generation, operation); }
                        catch (JSONException ignored) { }
                    }
                } finally {
                    requests.remove(id, operation);
                }
            });
        } catch (JSONException error) {
            try { send(reply, id, "error", error.getMessage(), generation, null); }
            catch (JSONException ignored) { }
        }
    }

    void pageStarted() {
        documentGeneration++;
        restoreSource = null;
        requests.forEach((id, operation) -> {
            if (requests.remove(id, operation)) operation.cancel();
        });
        cancelAgentRequests();
    }

    void agentConnected(AgentService.LocalBinder bound) {
        if (closed) return;
        agent = bound;
        agentUnavailable = false;
        for (AgentRequest request : new ArrayList<>(agentRequests.values())) {
            if (request.cancel == null) request.cancel = request.start.apply(bound);
        }
    }

    void refreshNotifications() {
        if (agent != null) agent.refreshNotifications();
    }

    void agentDisconnected() {
        agent = null;
        agentUnavailable = true;
        for (AgentRequest request : new ArrayList<>(agentRequests.values())) {
            if (request.subscription) {
                if (request.cancel != null) request.cancel.run();
                request.cancel = null;
            } else {
                Runnable cancel = request.cancel;
                request.start.apply(null);
                if (cancel != null) cancel.run();
            }
        }
    }

    private void withAgent(String id, Function<AgentService.LocalBinder, Runnable> start) {
        withAgent(id, start, false);
    }

    private void withAgent(String id, Function<AgentService.LocalBinder, Runnable> start, boolean subscription) {
        AgentRequest request = new AgentRequest(start, subscription);
        agentRequests.put(id, request);
        if (agent != null || (agentUnavailable && !subscription)) request.cancel = start.apply(agent);
    }

    static boolean runtimeCapability(String action) {
        return switch (action) {
            case "storage.get", "storage.list", "storage.range", "storage.set",
                    "storage.legacy.exists", "storage.close", "storage.remove",
                    "network.fetch", "network.readWeb", "update.download" -> true;
            default -> false;
        };
    }

    static String backupName(JSONObject value) {
        String name = value.isNull("name") ? "" : value.optString("name").replaceAll("[<>:\"/\\\\|?*\\p{Cntrl}]", "_").trim();
        return "nexus-" + (name.isEmpty() ? "state" : name) + ".jsonl";
    }

    static boolean activityCapability(String action) {
        return switch (action) {
            case "activity.agent.call", "activity.agent.events", "activity.systemBars", "storage.export",
                    "storage.restore.select", "storage.restore.commit", "attachment.export", "frontend.list",
                    "frontend.import", "frontend.select", "frontend.remove", "update.install" -> true;
            default -> false;
        };
    }

    private void cancelAgentRequests() {
        var pending = new ArrayList<>(agentRequests.values());
        agentRequests.clear();
        for (AgentRequest request : pending) if (request.cancel != null) request.cancel.run();
    }

    private static JSONObject agentError() {
        try { return new JSONObject().put("error", "后台 Agent 连接不可用，请重新打开 Nexus。"); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private void sendAgent(JavaScriptReplyProxy reply, String id, String type, Object value, long generation) {
        try { send(reply, id, type, value, generation, null); }
        catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    }

    private Store store(JSONObject value) throws JSONException {
        String name = value.getString("database");
        return Store.shared(context, switch (name) {
            case "state", "secrets", "shared", "shared-secrets" -> name;
            default -> entityDatabase(value);
        });
    }

    private static String entityDatabase(JSONObject value) throws JSONException {
        String database = value.getString("database");
        if (!database.startsWith("entity_")) throw new IllegalArgumentException("Unknown database");
        return Store.entityDatabase(database.substring("entity_".length()));
    }

    private void send(JavaScriptReplyProxy reply, String id, String type, Object value,
                      long generation, NativeNetwork.Operation operation) throws JSONException {
        JSONObject message = new JSONObject().put("id", id).put("type", type);
        message.put(type.equals("error") ? "message" : "value", value == null ? JSONObject.NULL : value);
        String json = message.toString();
        main.post(() -> {
            if (!closed && generation == documentGeneration
                    && (operation == null || !operation.isCancelled())) reply.postMessage(json);
        });
    }

    @Override public void close() {
        if (closed) return;
        closed = true;
        cancelAgentRequests();
        for (NativeNetwork.Operation request : requests.values()) request.cancel();
        if (network != null) network.close();
        workers.shutdownNow();
    }

    void awaitClosed() throws InterruptedException, IOException {
        if (!workers.awaitTermination(5, TimeUnit.SECONDS)) {
            throw new IOException("后台 Agent 的原生操作未能及时停止");
        }
    }
}
