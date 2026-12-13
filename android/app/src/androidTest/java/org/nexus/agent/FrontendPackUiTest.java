package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.accessibilityservice.AccessibilityService;
import android.app.Activity;
import android.app.Instrumentation;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.view.View;
import android.view.ViewGroup;
import android.view.accessibility.AccessibilityNodeInfo;
import android.webkit.WebView;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class FrontendPackUiTest {
    private final Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();

    @Test public void importsSelectsRecoversAndRelaunches() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("uiFlow")));
        Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 29);
        Context context = instrumentation.getTargetContext();
        String suffix = Long.toString(System.nanoTime());
        String goodName = "nexus-good-" + suffix + ".zip";
        String badName = "nexus-bad-" + suffix + ".zip";
        String pendingName = "nexus-pending-" + suffix + ".zip";
        String goodId = "android-good-" + suffix;
        String badId = "android-async-" + suffix;
        String pendingId = "android-pending-" + suffix;
        String goodLabel = "Android 正常前端 " + suffix;
        String badLabel = "Android 异步故障前端 " + suffix;
        String pendingLabel = "Android 未完成启动 " + suffix;
        Uri goodFile = createFixture(context, goodName, goodId, goodLabel,
                "export function mount(container, host) {"
                        + "container.innerHTML='<p>Android 前端已挂载</p><button>重新加载前端</button><button>返回默认界面</button>';"
                        + "container.querySelectorAll('button')[0].onclick=()=>host.reloadFrontend();"
                        + "container.querySelectorAll('button')[1].onclick=()=>host.useDefaultFrontend();} ");
        Uri badFile = createFixture(context, badName, badId, badLabel,
                "export function mount(container) { container.innerHTML='<p>保留草稿</p><button>返回默认界面</button>';"
                        + "setTimeout(()=>{ throw new Error('ANDROID_ASYNC_FIXTURE'); }, 1200); } ");
        Uri pendingFile = createFixture(context, pendingName, pendingId, pendingLabel,
                "export function mount() { throw new Error('ANDROID_MOUNT_FIXTURE'); } ");
        Activity activity = null;
        try {
            activity = launch(context);
            WebView web = findWebView(activity.findViewById(android.R.id.content));
            assertNotNull(web);
            waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"]')", 35);
            openSettings(web);
            importFile(web, goodName, goodLabel);
            importFile(web, badName, badLabel);
            importFile(web, pendingName, pendingLabel);
            selectPack(web, goodLabel);
            waitFor(web, "document.body.innerText.includes('Android 前端已挂载')", 20);
            waitForReady(context, goodId);
            evaluate(web, "fetch('/assets/index.html').then(r=>{window.__headers=[r.headers.get('referrer-policy'),"
                    + "r.headers.get('cache-control'),r.headers.get('content-security-policy')];});"
                    + "window.addEventListener('securitypolicyviolation',e=>{if(e.effectiveDirective==='worker-src')window.__workerBlocked=true;});"
                    + "try { new Worker(URL.createObjectURL(new Blob(['postMessage(1)'],{type:'text/javascript'}))); } catch (_) {} ");
            waitFor(web, "!!window.__headers && window.__workerBlocked===true");
            assertEquals("\"no-referrer\"", evaluate(web, "window.__headers[0]"));
            assertEquals("\"no-store\"", evaluate(web, "window.__headers[1]"));
            assertEquals("true", evaluate(web, "window.__headers[2].includes(\"worker-src 'self';\")"));
            long generation = documentGeneration(activity);
            evaluate(web, "history.pushState(null,'','/chat?custom=1#/thread')");
            Thread.sleep(500);
            assertEquals("pushState started a new document", generation, documentGeneration(activity));
            assertEquals("true", evaluate(web, "document.body.innerText.includes('Android 前端已挂载')"));
            click(web, "重新加载前端");
            waitFor(web, "location.pathname==='/assets/index.html' && !location.search && !location.hash"
                    + " && document.body.innerText.includes('Android 前端已挂载')");
            waitForReady(context, goodId);
            evaluate(web, "history.replaceState(null,'','/chat?custom=1#/thread')");
            click(web, "返回默认界面");
            waitFor(web, "location.pathname==='/assets/index.html' && !location.search && !location.hash"
                    + " && !!document.querySelector('.workbench textarea[aria-label=\"消息\"]')");
            openSettings(web);
            selectPack(web, goodLabel);
            waitFor(web, "document.body.innerText.includes('Android 前端已挂载')");
            Activity first = activity;
            instrumentation.runOnMainSync(first::finish);
            activity = launch(context);
            web = findWebView(activity.findViewById(android.R.id.content));
            waitFor(web, "document.body.innerText.includes('Android 前端已挂载')", 20);
            Activity backActivity = activity;
            instrumentation.sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
            instrumentation.waitForIdleSync();
            assertTrue("System Back should finish the activity", backActivity.isFinishing());
            assertEquals(goodId, context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE).getString("selected", ""));

            activity = launch(context);
            web = findWebView(activity.findViewById(android.R.id.content));
            waitFor(web, "document.body.innerText.includes('Android 前端已挂载')", 20);
            click(web, "返回默认界面");
            waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"]')");
            openSettings(web);
            selectPack(web, badLabel);
            waitFor(web, "document.body.innerText.includes('保留草稿') && document.body.innerText.includes('ANDROID_ASYNC_FIXTURE')", 25);
            assertEquals(badId, context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE).getString("selected", ""));
            WebView badWeb = web;
            instrumentation.runOnMainSync(() -> context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE)
                    .edit().putString("selected", "builtin:default").commit());
            instrumentation.runOnMainSync(badWeb::reload);
            waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"]')");
            openSettings(web);
            selectPack(web, pendingLabel);
            waitFor(web, "!!document.querySelector('.workbench textarea[aria-label=\"消息\"]')"
                    + " && document.body.innerText.includes('ANDROID_MOUNT_FIXTURE')", 25);
            assertEquals(pendingId, context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE).getString("selected", ""));
            openSettings(web);
            removePack(web, goodLabel);
            removePack(web, badLabel);
            removePack(web, pendingLabel);
        } finally {
            if (activity != null) {
                Activity current = activity;
                instrumentation.runOnMainSync(current::finish);
            }
            context.getContentResolver().delete(goodFile, null, null);
            context.getContentResolver().delete(badFile, null, null);
            context.getContentResolver().delete(pendingFile, null, null);
        }
    }

    @Test public void activityBridgeRejectsRuntimeCapabilitiesAndInvalidatesOldDocumentReplies() throws Exception {
        Context context = instrumentation.getTargetContext();
        Activity activity = launch(context);
        NativeBridge bridge = null;
        try {
            WebView web = findWebView(activity.findViewById(android.R.id.content));
            assertNotNull(web);
            bridge = new NativeBridge((MainActivity) activity, FrontendPacks.forActivity(context));
            NativeBridge nativeBridge = bridge;
            Reply reply = new Reply();
            dispatch(nativeBridge, web, reply, new JSONObject().put("id", "bad-action").put("value", new JSONObject()));
            assertEquals("error", new JSONObject(reply.take()).getString("type"));
            dispatch(nativeBridge, web, reply, new JSONObject().put("id", "bad-value")
                    .put("action", "storage.get").put("value", "not an object"));
            assertEquals("error", new JSONObject(reply.take()).getString("type"));
            instrumentation.runOnMainSync(() -> {
                String request = "{\"id\":\"foreign\",\"action\":\"frontend.list\",\"value\":{}}";
                nativeBridge.onPostMessage(web, new WebMessageCompat(request), Uri.parse("https://foreign.example"), true, reply);
                nativeBridge.onPostMessage(web, new WebMessageCompat(request), Uri.parse(MainActivity.ORIGIN), false, reply);
            });
            assertNull(reply.messages.poll(300, TimeUnit.MILLISECONDS));

            for (String method : new String[]{"storage.get", "storage.list", "storage.range", "storage.set",
                    "network.fetch", "network.readWeb"}) {
                dispatch(nativeBridge, web, reply, new JSONObject().put("id", method)
                        .put("action", method).put("value", new JSONObject()));
                JSONObject denied = new JSONObject(reply.take());
                assertEquals("error", denied.getString("type"));
                assertEquals("Capability unavailable in this runtime", denied.getString("message"));
            }

            Reply stale = new Reply();
            String request = new JSONObject().put("id", "old-page")
                    .put("action", "frontend.list").put("value", new JSONObject()).toString();
            instrumentation.runOnMainSync(() -> {
                nativeBridge.onPostMessage(web, new WebMessageCompat(request), Uri.parse(MainActivity.ORIGIN), true, stale);
                nativeBridge.pageStarted();
            });
            assertNull("Old document received a response", stale.messages.poll(500, TimeUnit.MILLISECONDS));

            dispatch(nativeBridge, web, reply, new JSONObject().put("id", "network")
                    .put("action", "frontend.list").put("value", new JSONObject()));
            assertEquals("result", new JSONObject(reply.take()).getString("type"));
        } finally {
            if (bridge != null) bridge.close();
            instrumentation.runOnMainSync(activity::finish);
        }
    }

    private void dispatch(NativeBridge bridge, WebView web, Reply reply, JSONObject message) {
        instrumentation.runOnMainSync(() -> bridge.onPostMessage(web, new WebMessageCompat(message.toString()),
                Uri.parse(MainActivity.ORIGIN), true, reply));
    }

    private static final class Reply extends JavaScriptReplyProxy {
        final BlockingQueue<String> messages = new LinkedBlockingQueue<>();
        @Override public void postMessage(String message) { messages.add(message); }
        @Override public void postMessage(byte[] message) { throw new AssertionError("Unexpected binary reply"); }
        String take() throws InterruptedException {
            String message = messages.poll(10, TimeUnit.SECONDS);
            assertNotNull("Native bridge did not reply", message);
            return message;
        }
    }

    private Activity launch(Context context) {
        return instrumentation.startActivitySync(new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
    }

    private static long documentGeneration(Activity activity) throws Exception {
        java.lang.reflect.Field bridgeField = MainActivity.class.getDeclaredField("bridge");
        bridgeField.setAccessible(true);
        java.lang.reflect.Field generationField = NativeBridge.class.getDeclaredField("documentGeneration");
        generationField.setAccessible(true);
        return generationField.getLong(bridgeField.get(activity));
    }

    private void openSettings(WebView web) throws Exception {
        if ("false".equals(evaluate(web, "document.querySelector('.workbench').dataset.sidebar === 'open'"))) {
            evaluate(web, "document.querySelector('button[aria-label=\"打开侧栏\"]').click()");
            waitFor(web, "document.querySelector('.workbench').dataset.sidebar === 'open'");
        }
        click(web, "设置");
        waitFor(web, "!!document.querySelector('.settings-navigation')?.offsetHeight");
        click(web, "界面");
        waitFor(web, "document.querySelector('.settings-page')?.innerText.includes('界面与前端包')");
    }

    private void importFile(WebView web, String fileName, String packName) throws Exception {
        click(web, "导入前端包");
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < deadline) {
            AccessibilityNodeInfo root = instrumentation.getUiAutomation().getRootInActiveWindow();
            if (root != null) {
                for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(fileName)) {
                    if (!fileName.equals(String.valueOf(node.getText()))) continue;
                    AccessibilityNodeInfo target = node;
                    while (target != null && !target.isClickable()) target = target.getParent();
                    if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                        waitFor(web, "Array.from(document.querySelectorAll('.settings-item strong')).some(e=>e.textContent==="
                                + JSONObject.quote(packName) + ")", 20);
                        return;
                    }
                }
            }
            Thread.sleep(100);
        }
        instrumentation.getUiAutomation().performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK);
        fail("System picker did not show " + fileName);
    }

    private void selectPack(WebView web, String name) throws Exception {
        String card = "Array.from(document.querySelectorAll('.settings-item')).find(e=>e.querySelector('strong')?.textContent===" + JSONObject.quote(name) + ")";
        waitFor(web, "!!" + card + " && !!Array.from(" + card + ".querySelectorAll('button')).find(b=>b.textContent.trim()==='使用' && !b.disabled)");
        evaluate(web, "Array.from(" + card + ".querySelectorAll('button')).find(b=>b.textContent.trim()==='使用').click()");
    }

    private void removePack(WebView web, String name) throws Exception {
        evaluate(web, "window.confirm=()=>true; Array.from(document.querySelectorAll('button')).find(b=>b.getAttribute('aria-label')==="
                + JSONObject.quote("移除前端包 " + name) + ").click()");
        waitFor(web, "!Array.from(document.querySelectorAll('.settings-item strong')).some(e=>e.textContent==="
                + JSONObject.quote(name) + ")");
    }

    private void waitForReady(Context context, String id) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
        while (System.nanoTime() < deadline) {
            android.content.SharedPreferences preferences = context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE);
            if (id.equals(preferences.getString("selected", ""))) return;
            Thread.sleep(100);
        }
        fail("Frontend did not finish starting: " + id);
    }

    private static Uri createFixture(Context context, String fileName, String id, String name, String module) throws Exception {
        JSONObject manifest = new JSONObject().put("id", id).put("name", name).put("version", "1")
                .put("description", "Android 测试前端").put("author", "Nexus test").put("entry", "entry.mjs")
                .put("apiVersion", 1).put("platforms", new JSONArray().put("desktop").put("android"));
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            add(zip, "manifest.json", manifest.toString());
            add(zip, "entry.mjs", module);
        }
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
        values.put(MediaStore.Downloads.MIME_TYPE, "application/zip");
        Uri uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        assertNotNull(uri);
        try (OutputStream output = context.getContentResolver().openOutputStream(uri)) {
            assertNotNull(output);
            output.write(bytes.toByteArray());
        }
        return uri;
    }

    private static void add(ZipOutputStream zip, String name, String content) throws Exception {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(content.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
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

    private void click(WebView web, String text) throws Exception {
        String button = "Array.from(document.querySelectorAll('button')).find(b=>b.getClientRects().length && b.textContent.trim()===" + JSONObject.quote(text) + ")";
        waitFor(web, "!!" + button);
        evaluate(web, button + ".click()");
    }

    private String evaluate(WebView web, String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        instrumentation.runOnMainSync(() -> web.evaluateJavascript(script, value -> { result.set(value); done.countDown(); }));
        assertTrue("WebView script timed out", done.await(5, TimeUnit.SECONDS));
        return result.get();
    }

    private void waitFor(WebView web, String condition) throws Exception { waitFor(web, condition, 20); }

    private void waitFor(WebView web, String condition, int seconds) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds);
        while (System.nanoTime() < deadline) {
            if ("true".equals(evaluate(web, "Boolean(" + condition + ")"))) return;
            Thread.sleep(100);
        }
        throw new AssertionError("WebView condition not reached: " + condition + " body=" + evaluate(web, "document.body.innerText"));
    }
}
