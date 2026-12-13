package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.view.View;
import android.view.ViewGroup;
import android.view.accessibility.AccessibilityNodeInfo;
import android.webkit.WebView;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AppFlowTest {
    @Test public void exportsAndRestoresJsonlThroughSystemPicker() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("uiFlow")));
        Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 29);
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String suffix = Long.toString(System.nanoTime());
        String key = "android-export-test:" + suffix;
        String value = "导出测试\n" + suffix;
        String fileName = "nexus-export-" + suffix + ".jsonl";
        try (Store state = activeStore(context)) {
            state.set(new JSONArray().put(new JSONArray().put(key).put(value)));
        }
        Activity activity = null;
        String exportedPath = "/sdcard/Download/" + fileName;
        try {
            activity = instrumentation.startActivitySync(new Intent(context, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
            WebView web = findWebView(activity.findViewById(android.R.id.content));
            assertTrue(web != null);
            openConversation(web);
            navigate(web, "设置");
            evaluate(web, click("本地数据"));
            waitFor(web, "Array.from(document.querySelectorAll('button')).some(b=>b.getClientRects().length&&b.textContent.trim()==='导出 JSONL')");
            evaluate(web, click("导出 JSONL"));
            saveDocument(instrumentation, fileName);
            waitFor(web, "document.body.innerText.includes('个体备份已导出。')", 20);
            boolean found = false;
            try (ParcelFileDescriptor descriptor = instrumentation.getUiAutomation().executeShellCommand("cat " + exportedPath);
                 InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(descriptor);
                 BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    JSONObject row = new JSONObject(line);
                    if (key.equals(row.optString("key"))) {
                        assertEquals(value, row.getString("value"));
                        found = true;
                    }
                }
            }
            assertTrue("Exported JSONL did not include the test record", found);
            try (Store state = activeStore(context)) {
                state.set(new JSONArray().put(new JSONArray().put(key).put("changed after export")));
            }
            evaluate(web, click("恢复 JSONL"));
            waitFor(web, "!!document.querySelector('dialog[open][aria-label=请确认]')");
            evaluate(web, click("确认"));
            chooseBackup(instrumentation, fileName);
            waitFor(web, "document.body.innerText.includes('个体备份已恢复。')", 25);
            try (Store state = activeStore(context)) {
                assertEquals(value, state.get(key));
            }

        } finally {
            if (activity != null) {
                Activity current = activity;
                instrumentation.runOnMainSync(current::finish);
            }
            try (ParcelFileDescriptor ignored = instrumentation.getUiAutomation().executeShellCommand("rm -f " + exportedPath)) { }
            try (Store state = activeStore(context)) {
                state.set(new JSONArray().put(new JSONArray().put(key).put(JSONObject.NULL)));
            }
        }
    }

    @Test public void installsMemoryAndApprovesItsToolWhenExplicitlyRequested() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("uiFlow")));
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        String key = System.getenv("NEXUS_ANDROID_LIVE_KEY");
        if (key == null || key.isBlank()) key = InstrumentationRegistry.getArguments().getString("liveKey");
        boolean live = key != null && !key.isBlank();
        String fixtureMarker = "NEXUS_FIXTURE_OK-" + System.nanoTime();
        AtomicInteger requests = new AtomicInteger();
        AtomicReference<Throwable> serverError = new AtomicReference<>();
        CountDownLatch accepted = new CountDownLatch(1);
        CountDownLatch respond = new CountDownLatch(1);
        try (ServerSocket server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(20000);
            Thread mock = live ? null : startFixture(server, requests, serverError, fixtureMarker, accepted, respond);
            Context context = instrumentation.getTargetContext();
            if (android.os.Build.VERSION.SDK_INT >= 33) instrumentation.getUiAutomation().grantRuntimePermission(
                    context.getPackageName(), android.Manifest.permission.POST_NOTIFICATIONS);
            Intent intent = new Intent(instrumentation.getTargetContext(), MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            Activity activity = instrumentation.startActivitySync(intent);
            WebView web = findWebView(activity.findViewById(android.R.id.content));
            assertTrue(web != null);
            openConversation(web);
            String modelName = "emulator-" + System.nanoTime();
            AtomicReference<String> providerId = new AtomicReference<>();
            try {
                navigate(web, "设置");
                evaluate(web, click("服务商与模型"));
                waitFor(web, "!!Array.from(document.querySelectorAll('label.field')).find(e=>e.querySelector('span')?.textContent==='提供商名称') || Array.from(document.querySelectorAll('.settings-page button')).some(b=>b.textContent.trim()==='添加提供商')");
                if (!"true".equals(evaluate(web, "!!Array.from(document.querySelectorAll('label.field')).find(e=>e.querySelector('span')?.textContent==='提供商名称')"))) {
                    evaluate(web, click("添加提供商"));
                    waitFor(web, "!!Array.from(document.querySelectorAll('label.field')).find(e=>e.querySelector('span')?.textContent==='提供商名称')");
                }
                evaluate(web, setInput("提供商名称", modelName));
                evaluate(web, setInput("接口地址", live ? "https://ark.cn-beijing.volces.com/api/plan/v3"
                        : "http://127.0.0.1:" + server.getLocalPort() + "/v1"));
                evaluate(web, setInput("模型 ID", live ? "glm-5.3-flash" : "mock"));
                evaluate(web, setInput("模型显示名称", modelName));
                if (live) evaluate(web, setInput("API Key", key));
                evaluate(web, click("保存提供商"));
                waitFor(web, "Array.from(document.querySelectorAll('.settings-page h3')).some(item => item.textContent.trim()===" + JSONObject.quote(modelName) + ")");
                navigate(web, "主交流");
                waitFor(web, "!!document.querySelector('.conversation-composer-bar button[aria-label=\"选择模型和思考强度\"]')");
                evaluate(web, "document.querySelector('.conversation-composer-bar button[aria-label=\"选择模型和思考强度\"]').click()");
                waitFor(web, "Array.from(document.querySelectorAll('[aria-label=\"模型和思考强度\"] button')).some(b=>b.textContent.includes(" + JSONObject.quote(modelName) + "))");
                evaluate(web, "Array.from(document.querySelectorAll('[aria-label=\"模型和思考强度\"] button')).find(b=>b.textContent.includes(" + JSONObject.quote(modelName) + ")).click()");
                String modelId = configuredModelId(context, modelName, providerId);
                waitForSetting(context, modelId);
                navigate(web, "插件");
                installSample(context, web, "web");
                installSample(context, web, "memory");
                navigate(web, "主交流");
                waitFor(web, "!!document.querySelector('textarea[aria-label=\"消息\"]')");
                if (live) {
                    String webMarker = "NEXUS_WEB_OK-" + modelId;
                    submit(web, "Use web_read to fetch https://example.com/ and tell me its title. You must use the tool. "
                            + "Finish with " + webMarker + ".");
                    waitFor(web, "Array.from(document.querySelectorAll('.conversation-message.assistant .conversation-message-text'))"
                            + ".some(e => e.innerText.includes(" + JSONObject.quote(webMarker) + "))", 90);
                    waitForIdle(context);
                }
                String cue = live ? "emulator verification note " + modelId : "emulator verification note";
                String prompt = live
                        ? "Calculate 6 * 7 with sandbox_code and use the page title you just read. "
                            + "Then I explicitly request remember_note once, with note containing '" + cue + "' plus the title and result. "
                            + "Call remember_note directly. It opens the approval prompt automatically. Do not use ask_owner for approval. "
                            + "After the tool returns, respond with the title, numerical result and NEXUS_ANDROID_OK-" + modelId + "."
                        : "Please remember this test note";
                long oldCount = countNotes(context);
                submit(web, prompt);
                if (!live) {
                    assertTrue("The UI request did not reach the model", accepted.await(12, TimeUnit.SECONDS));
                    Activity previousActivity = activity;
                    instrumentation.runOnMainSync(previousActivity::finish);
                    long closingDeadline = android.os.SystemClock.elapsedRealtime() + 5_000;
                    while (!previousActivity.isDestroyed() && android.os.SystemClock.elapsedRealtime() < closingDeadline) {
                        instrumentation.waitForIdleSync();
                        Thread.sleep(25);
                    }
                    assertTrue("The original Activity did not detach", previousActivity.isDestroyed());
                    respond.countDown();
                    waitForRunStatus(context, "approval");
                    activity = instrumentation.startActivitySync(intent);
                    web = findWebView(activity.findViewById(android.R.id.content));
                }
                if (live) handleQuestion(web);
                waitFor(web, "!!document.querySelector('[aria-label=\"需要你的批准\"]')", live ? 60 : 20);
                evaluate(web, click("查看技术参数"));
                waitFor(web, "document.querySelector('[aria-label=\"需要你的批准\"]')?.innerText.includes('emulator verification note')");
                assertEquals(oldCount, countNotes(context));
                evaluate(web, click("批准"));
                if (!live) waitFor(web, "Array.from(document.querySelectorAll('.conversation-thinking')).some(e => e.innerText.includes('Fixture thinking'))");
                String marker = live ? "NEXUS_ANDROID_OK-" + modelId : fixtureMarker;
                waitFor(web, "Array.from(document.querySelectorAll('.conversation-message.assistant .conversation-message-text'))"
                        + ".some(e => e.innerText.includes(" + JSONObject.quote(marker) + "))", live ? 90 : 20);
                if (!live) {
                    waitFor(web, "Array.from(document.querySelectorAll('.conversation-thinking button')).some(e => e.innerText.includes('已思考'))");
                    waitFor(web, "Array.from(document.querySelectorAll('.conversation-message.assistant')).some(e => e.innerText.includes('缓存读取') && e.innerText.includes('28'))");
                    waitFor(web, "Array.from(document.querySelectorAll('.conversation-message.assistant h1')).some(e => e.innerText.includes('模拟器回复'))");
                    evaluate(web, "document.querySelector('button[aria-label=\"打开上下文\"]').click()");
                    waitFor(web, "document.querySelector('.context-panel')?.innerText.includes('系统提示词')");
                    evaluate(web, click("模型请求记录"));
                    waitFor(web, "Array.from(document.querySelectorAll('button')).some(e => e.innerText === '查看请求')");
                    evaluate(web, click("查看请求"));
                    waitFor(web, "document.querySelector('.context-panel')?.innerText.includes('请求地址 ')");
                }
                try (Store after = activeStore(context)) {
                    assertEquals(oldCount + 1, countNotes(context));
                    if (live) {
                        String history = after.list("history:main:", null).toString();
                        assertTrue(history.contains("web_read"));
                        assertTrue(history.contains("Example Domain"));
                        assertTrue(history.contains("sandbox_code"));
                        assertTrue(history.contains("42"));
                        assertTrue(history.contains("remember_note"));
                    }
                }
                if (mock != null) {
                    mock.join(5000);
                    assertEquals(2, requests.get());
                    if (serverError.get() != null) throw new AssertionError(serverError.get());
                }
            } finally {
                respond.countDown();
                Activity current = activity;
                instrumentation.runOnMainSync(current::finish);
                if (!live) clearFixtureRun(context);
                if (live && providerId.get() != null) {
                    {
                        Store secretStore = Store.shared(context, "shared-secrets");
                        JSONArray erase = new JSONArray();
                        JSONArray rows = secretStore.list("provider:" + providerId.get() + ":", null);
                        for (int index = 0; index < rows.length(); index++) {
                            erase.put(new JSONArray().put(rows.getJSONArray(index).getString(0)).put(JSONObject.NULL));
                        }
                        secretStore.set(erase);
                    }
                }
            }
        }
    }

    private static Store activeStore(Context context) throws Exception {
        String id = Store.activeEntityId(context);
        return new Store(context, id.isEmpty() ? "state" : Store.entityDatabase(id));
    }

    private static void openConversation(WebView web) throws Exception {
        waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"], .entity-onboarding')", 35);
        if ("true".equals(evaluate(web, "!!document.querySelector('.entity-onboarding')"))) {
            evaluate(web, setInput("个体名称", "灵"));
            evaluate(web, click("开始相处"));
        }
        waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"]')", 35);
    }

    private static void submit(WebView web, String text) throws Exception {
        evaluate(web, "(() => {const e=document.querySelector('textarea[aria-label=\"消息\"]');"
                + "Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e," + JSONObject.quote(text) + ");"
                + "e.dispatchEvent(new Event('input',{bubbles:true}));})()");
        waitFor(web, "!!document.querySelector('button[aria-label=\"发送\"]:not(:disabled)')");
        evaluate(web, "document.querySelector('button[aria-label=\"发送\"]').click()");
    }

    private static void installSample(Context context, WebView web, String id) throws Exception {
        StringBuilder json = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                context.getAssets().open("plugins/" + id + ".json"), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) json.append(line);
        }
        String name = new JSONObject(json.toString()).getJSONObject("manifest").getString("name");
        waitFor(web, "!!document.querySelector('.p2-intro button')");
        evaluate(web, click("导入插件"));
        waitFor(web, "!!document.querySelector('dialog[open] textarea')");
        evaluate(web, setInput("插件 JSON", json.toString()));
        waitFor(web, "!!document.querySelector('dialog[open] button[type=submit]:not(:disabled)')");
        waitFor(web, "!!document.querySelector('dialog[open] [aria-label=安装权限审核]')");
        evaluate(web, click("确认安装或更新"));
        waitFor(web, "!document.querySelector('dialog[open]')");
        waitFor(web, "!!document.querySelector('.plugin-detail')");
        evaluate(web, "window.lingNexusBack()");
        waitFor(web, "Array.from(document.querySelectorAll('.p2-menu-list article')).some(item => item.innerText.includes("
                + JSONObject.quote(name) + ") && item.innerText.includes('已启用'))");
    }

    private static void handleQuestion(WebView web) throws Exception {
        String question = "document.querySelector('[aria-label=\"需要你的回答\"] textarea')";
        waitFor(web, "!!document.querySelector('[aria-label=\"需要你的批准\"]') || !!" + question, 55);
        if ("true".equals(evaluate(web, "!!" + question))) {
            evaluate(web, "(() => {const e=" + question + ";Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,"
                    + "'Yes. Call remember_note directly with the note requested. The tool itself will ask for permission.');"
                    + "e.dispatchEvent(new Event('input',{bubbles:true}));})()");
            waitFor(web, "!!document.querySelector('[aria-label=\"需要你的回答\"] button[type=submit]:not(:disabled)')");
            evaluate(web, "document.querySelector('[aria-label=\"需要你的回答\"] form').requestSubmit()");
        }
    }

    private static void waitForIdle(Context context) throws Exception {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        try (Store store = activeStore(context)) {
            while (System.nanoTime() < until) {
                String state = store.get("run:main");
                if (state != null && "idle".equals(new JSONObject(state).optString("status"))) return;
                Thread.sleep(50);
            }
        }
        throw new AssertionError("The run did not return to idle");
    }

    private static void waitForRunStatus(Context context, String status) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 12_000;
        try (Store state = activeStore(context)) {
            while (android.os.SystemClock.elapsedRealtime() < deadline) {
                String main = state.get("run:main");
                if (main != null && status.equals(new JSONObject(main).optString("status"))) return;
                Thread.sleep(50);
            }
        }
        throw new AssertionError("Background Agent did not reach the state " + status);
    }

    private static void clearFixtureRun(Context context) throws Exception {
        // Each app-flow case uses the same installed test package. End any
        // remaining interactive state before the following service fixture.
        Context application = context.getApplicationContext();
        var bound = new java.util.concurrent.CompletableFuture<AgentService.LocalBinder>();
        var connection = new android.content.ServiceConnection() {
            @Override public void onServiceConnected(android.content.ComponentName name, android.os.IBinder binder) {
                bound.complete((AgentService.LocalBinder) binder);
            }
            @Override public void onServiceDisconnected(android.content.ComponentName name) {}
        };
        if (!application.bindService(new Intent(application, AgentService.class), connection, Context.BIND_AUTO_CREATE)) return;
        try {
            var agent = bound.get(5, TimeUnit.SECONDS);
            var stopped = new java.util.concurrent.CompletableFuture<JSONObject>();
            InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
                try { agent.call("run.control", new JSONObject().put("action", "stop"), stopped::complete); }
                catch (org.json.JSONException error) { stopped.completeExceptionally(error); }
            });
            stopped.get(5, TimeUnit.SECONDS);
        } finally {
            application.unbindService(connection);
        }
    }

    private static long countNotes(Context context) throws Exception {
        try (Store store = activeStore(context)) {
            JSONArray rows = store.list("plugindata:memory:note:", null);
            long result = 0;
            for (int index = 0; index < rows.length(); index++) {
                if ("note".equals(new JSONObject(rows.getJSONArray(index).getString(1)).optString("kind"))) result++;
            }
            return result;
        }
    }

    private static String configuredModelId(Context context, String label, AtomicReference<String> provider) throws Exception {
        {
            JSONArray rows = Store.shared(context, "shared").list("model:", null);
            for (int index = 0; index < rows.length(); index++) {
                JSONObject profile = new JSONObject(rows.getJSONArray(index).getString(1)).getJSONObject("profile");
                if (label.equals(profile.optString("label"))) {
                    provider.set(profile.getString("providerId"));
                    return profile.getString("id");
                }
            }
        }
        throw new AssertionError("The grouped model was not saved");
    }

    private static void waitForSetting(Context context, String modelId) throws Exception {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        try (Store store = activeStore(context)) {
            while (System.nanoTime() < until) {
                String state = store.get("settings");
                if (state != null && modelId.equals(new JSONObject(state).optString("mainModelId"))) return;
                Thread.sleep(50);
            }
        }
        throw new AssertionError("The model selection was not saved");
    }

    private static Thread startFixture(ServerSocket server, AtomicInteger requests, AtomicReference<Throwable> failure, String marker,
                                       CountDownLatch accepted, CountDownLatch respond) {
        Thread mock = new Thread(() -> {
            try {
                for (int index = 0; index < 2; index++) {
                    try (Socket socket = server.accept()) {
                        JSONObject request = readRequest(socket.getInputStream());
                        requests.incrementAndGet();
                        if (index == 0) {
                            accepted.countDown();
                            assertTrue("The Activity did not release the model response", respond.await(15, TimeUnit.SECONDS));
                        }
                            assertTrue(request.getJSONObject("stream_options").getBoolean("include_usage"));
                        JSONArray messages = request.getJSONArray("messages");
                        boolean hasToolResult = false;
                            for (int message = messages.length() - 1; message >= 0; message--) {
                                if ("user".equals(messages.getJSONObject(message).optString("role"))) break;
                            if ("tool".equals(messages.getJSONObject(message).optString("role"))) hasToolResult = true;
                        }
                        JSONObject delta = new JSONObject();
                        if (hasToolResult) delta.put("content", "# 模拟器回复\n\n" + marker);
                        else delta.put("tool_calls", new JSONArray().put(new JSONObject()
                                .put("index", 0).put("id", "call-memory").put("type", "function")
                                .put("function", new JSONObject().put("name", "remember_note")
                                        .put("arguments", "{\"note\":\"emulator verification note\"}"))));
                        JSONObject choice = new JSONObject().put("index", 0).put("delta", delta);
                            JSONObject usage = new JSONObject().put("prompt_tokens", 28).put("completion_tokens", 6)
                                    .put("prompt_tokens_details", new JSONObject().put("cached_tokens", 12));
                            String thinking = hasToolResult ? "data: " + new JSONObject().put("choices", new JSONArray().put(new JSONObject()
                                    .put("index", 0).put("delta", new JSONObject().put("reasoning_content", "Fixture thinking")))) + "\n\n" : "";
                            String event = "data: " + new JSONObject().put("choices", new JSONArray().put(choice))
                                    + "\n\ndata: " + new JSONObject().put("choices", new JSONArray()).put("usage", usage)
                                    + "\n\ndata: [DONE]\n\n";
                        byte[] body = event.getBytes(StandardCharsets.UTF_8);
                        byte[] reasoning = thinking.getBytes(StandardCharsets.UTF_8);
                        OutputStream output = socket.getOutputStream();
                        output.write(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: "
                                + (body.length + reasoning.length) + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                        if (reasoning.length > 0) {
                            output.write(reasoning);
                            output.flush();
                            Thread.sleep(1500);
                        }
                        int half = body.length / 2;
                        output.write(body, 0, half);
                        output.flush();
                        Thread.sleep(40);
                        output.write(body, half, body.length - half);
                        output.flush();
                    }
                }
            } catch (Throwable error) {
                failure.set(error);
            }
        }, "nexus-mock-model");
        mock.start();
        return mock;
    }

    private static JSONObject readRequest(InputStream input) throws Exception {
        ByteArrayOutputStream headers = new ByteArrayOutputStream();
        int current;
        while ((current = input.read()) != -1) {
            headers.write(current);
            byte[] bytes = headers.toByteArray();
            int size = bytes.length;
            if (size >= 4 && bytes[size - 4] == '\r' && bytes[size - 3] == '\n'
                    && bytes[size - 2] == '\r' && bytes[size - 1] == '\n') break;
        }
        String headerText = headers.toString(StandardCharsets.US_ASCII.name());
        java.util.regex.Matcher length = java.util.regex.Pattern.compile("(?im)^content-length:\\s*(\\d+)").matcher(headerText);
        if (!length.find()) throw new IllegalStateException("Model request has no content length");
        int remaining = Integer.parseInt(length.group(1));
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        while (remaining > 0) {
            int count = input.read(buffer, 0, Math.min(remaining, buffer.length));
            if (count < 0) throw new IllegalStateException("Incomplete model request");
            body.write(buffer, 0, count);
            remaining -= count;
        }
        return new JSONObject(body.toString(StandardCharsets.UTF_8.name()));
    }

    private static WebView findWebView(View view) {
        if (view instanceof WebView) return (WebView) view;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int index = 0; index < group.getChildCount(); index++) {
                WebView child = findWebView(group.getChildAt(index));
                if (child != null) return child;
            }
        }
        return null;
    }

    private static String click(String text) {
        return "Array.from(document.querySelectorAll('button')).find(b => b.getClientRects().length && b.textContent.trim() === "
                + JSONObject.quote(text) + ").click();";
    }

    private static String setInput(String key, String value) {
        return "(() => {const label=Array.from(document.querySelectorAll('label.field')).find(e=>e.getClientRects().length && e.querySelector('span')?.textContent==="
                + JSONObject.quote(key) + ");const e=label.querySelector('input,textarea');"
                + "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e," + JSONObject.quote(value) + ");"
                + "e.dispatchEvent(new Event('input',{bubbles:true}));})()";
    }

    private static void navigate(WebView web, String target) throws Exception {
        if ("主交流".equals(target) && "true".equals(evaluate(web, "!!document.querySelector('.settings-page')?.offsetHeight"))) {
            evaluate(web, "window.lingNexusBack()");
            waitFor(web, "!!document.querySelector('.settings-navigation')?.offsetHeight");
            evaluate(web, "window.lingNexusBack()");
            waitFor(web, "!!document.querySelector('.conversation-composer')?.offsetHeight");
            return;
        }
        if ("false".equals(evaluate(web, "document.querySelector('.workbench').dataset.sidebar === 'open'"))) {
            evaluate(web, "document.querySelector('button[aria-label=\"打开侧栏\"]').click()");
            waitFor(web, "document.querySelector('.workbench').dataset.sidebar === 'open'");
        }
        evaluate(web, click(target));
        if ("设置".equals(target)) waitFor(web, "!!document.querySelector('.settings-navigation')?.offsetHeight");
        if ("主交流".equals(target)) waitFor(web, "!!document.querySelector('.conversation-composer')?.offsetHeight");
    }

    private static void chooseBackup(Instrumentation instrumentation, String fileName) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            AccessibilityNodeInfo root = instrumentation.getUiAutomation().getRootInActiveWindow();
            if (root != null && "com.google.android.documentsui".contentEquals(root.getPackageName())) {
                for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(fileName)) {
                    if (!fileName.equals(String.valueOf(node.getText()))) continue;
                    AccessibilityNodeInfo target = node;
                    while (target != null && !target.isClickable()) target = target.getParent();
                    if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return;
                }
                for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText("Show roots")) {
                    if ("Show roots".equals(String.valueOf(node.getContentDescription()))) {
                        node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                        Thread.sleep(250);
                        break;
                    }
                }
                root = instrumentation.getUiAutomation().getRootInActiveWindow();
                if (root != null) for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText("Downloads")) {
                    if (!"Downloads".equals(String.valueOf(node.getText()))) continue;
                    AccessibilityNodeInfo target = node;
                    while (target != null && !target.isClickable()) target = target.getParent();
                    if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) break;
                }
                Thread.sleep(300);
            }
            Thread.sleep(100);
        }
        throw new AssertionError("The system open picker did not list the exported backup");
    }

    private static void saveDocument(Instrumentation instrumentation, String fileName) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            AccessibilityNodeInfo root = instrumentation.getUiAutomation().getRootInActiveWindow();
            if (root != null && "com.google.android.documentsui".contentEquals(root.getPackageName())) {
                boolean inDownloads = root.findAccessibilityNodeInfosByText("Downloads").stream()
                        .anyMatch(node -> "com.google.android.documentsui:id/breadcrumb_text".equals(node.getViewIdResourceName()));
                if (!inDownloads) {
                    for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText("Show roots")) {
                        if ("Show roots".equals(String.valueOf(node.getContentDescription()))) {
                            node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                            Thread.sleep(250);
                            break;
                        }
                    }
                    root = instrumentation.getUiAutomation().getRootInActiveWindow();
                    if (root != null) for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText("Downloads")) {
                        if (!"Downloads".equals(String.valueOf(node.getText()))) continue;
                        AccessibilityNodeInfo target = node;
                        while (target != null && !target.isClickable()) target = target.getParent();
                        if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) break;
                    }
                    Thread.sleep(300);
                    continue;
                }
                AccessibilityNodeInfo field = findEditor(root);
                if (field != null) {
                    Bundle arguments = new Bundle();
                    arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, fileName);
                    assertTrue("Could not set the export filename", field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments));
                    for (String label : new String[]{"SAVE", "Save", "保存"}) {
                        for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(label)) {
                            if (!label.equalsIgnoreCase(String.valueOf(node.getText()))) continue;
                            AccessibilityNodeInfo target = node;
                            while (target != null && !target.isClickable()) target = target.getParent();
                            if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return;
                        }
                    }
                }
            }
            Thread.sleep(100);
        }
        throw new AssertionError("The system save picker did not offer a filename and save button");
    }

    private static AccessibilityNodeInfo findEditor(AccessibilityNodeInfo node) {
        if ("android.widget.EditText".contentEquals(node.getClassName())) return node;
        for (int index = 0; index < node.getChildCount(); index++) {
            AccessibilityNodeInfo child = node.getChild(index);
            if (child == null) continue;
            AccessibilityNodeInfo found = findEditor(child);
            if (found != null) return found;
        }
        return null;
    }

    private static String evaluate(WebView web, String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> web.evaluateJavascript(script, value -> {
            result.set(value);
            done.countDown();
        }));
        if (!done.await(5, TimeUnit.SECONDS)) throw new AssertionError("WebView script timed out");
        return result.get();
    }

    private static void waitFor(WebView web, String condition) throws Exception {
        waitFor(web, condition, 20);
    }

    private static void waitFor(WebView web, String condition, int seconds) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (System.nanoTime() < deadline) {
            if ("true".equals(evaluate(web, condition))) return;
            Thread.sleep(100);
        }
        throw new AssertionError("WebView condition not reached: " + condition + " body=" + evaluate(web, "document.body.innerText"));
    }
}
