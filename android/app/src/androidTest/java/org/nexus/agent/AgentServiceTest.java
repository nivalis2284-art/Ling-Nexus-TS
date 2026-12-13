package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.os.Build;
import android.os.PowerManager;
import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Assume;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AgentServiceTest {
    @Test public void namingSwitchingAndDeletingUseSeparateRuntimeDatabases() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        try (var agent = new BoundAgent(context)) {
            AgentService.LocalBinder service = agent.binder();
            JSONObject initial = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            JSONObject a = (JSONObject) call(instrumentation, service, "entity.create",
                    new JSONObject().put("name", "小墨").put("persona", "只属于小墨的约定"));
            String aId = a.getString("id");
            JSONObject named = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertNotEquals(initial.getString("epoch"), named.getString("epoch"));
            assertEquals("小墨", named.getJSONArray("runs").getJSONObject(0).getString("title"));
            assertTrue(named.getJSONObject("settings").getString("principles").contains("只属于小墨的约定"));
            JSONObject b = (JSONObject) call(instrumentation, service, "entity.create", new JSONObject().put("name", "青禾"));
            String bId = b.getString("id");
            JSONObject switched = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertNotEquals(named.getString("epoch"), switched.getString("epoch"));
            assertEquals("青禾", switched.getJSONArray("runs").getJSONObject(0).getString("title"));
            assertTrue(!switched.getJSONObject("settings").getString("principles").contains("只属于小墨的约定"));
            call(instrumentation, service, "entity.switch", new JSONObject().put("id", aId));
            call(instrumentation, service, "entity.rename", new JSONObject().put("id", aId).put("name", "墨"));
            JSONObject renamed = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertEquals("墨", renamed.getJSONArray("runs").getJSONObject(0).getString("title"));
            assertTrue(renamed.getJSONObject("settings").getString("principles").contains("只属于小墨的约定"));
            call(instrumentation, service, "entity.remove", new JSONObject().put("id", aId).put("confirmed", true));
            assertTrue(!context.getDatabasePath(Store.entityDatabase(aId) + ".sqlite3").exists());
            call(instrumentation, service, "entity.remove", new JSONObject().put("id", bId).put("confirmed", true));
            JSONObject after = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            if (initial.optBoolean("needsOnboarding")) assertTrue(after.getBoolean("needsOnboarding"));
            assertEquals(initial.getJSONArray("entities").length(), after.getJSONArray("entities").length());
        }
    }

    @Test public void migratesLegacyMessagesMemoryAndCredentialsOnFirstStartup() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        Assume.assumeTrue("Requires a clean installation of the isolated test app",
                !context.getDatabasePath("shared.sqlite3").exists() && !context.getDatabasePath("state.sqlite3").exists());
        String credential = "provider:legacy:fixture";
        JSONObject main = new JSONObject().put("id", "main").put("scope", "main").put("title", "旧日")
                .put("workspace", "Android").put("status", "idle").put("historyCount", 1)
                .put("inbox", new JSONArray()).put("created", System.currentTimeMillis());
        JSONObject message = new JSONObject().put("role", "user").put("text", "升级前的对话");
        JSONObject provider = new JSONObject().put("id", "legacy").put("name", "旧提供商")
                .put("baseUrl", "https://example.com/v1").put("protocol", "openai_chat_completions");
        try (Store state = new Store(context, "state"); Store keys = new Store(context, "secrets")) {
            state.set(new JSONArray().put(new JSONArray().put("run:main").put(main.toString()))
                    .put(new JSONArray().put("history:main:000000000000").put(message.toString()))
                    .put(new JSONArray().put("plugindata:memory:migrated").put("升级前的记忆"))
                    .put(new JSONArray().put("provider:legacy").put(new JSONObject()
                            .put("provider", provider).put("secretRef", credential).toString())));
            keys.set(new JSONArray().put(new JSONArray().put(credential).put("legacy-key")));
        }
        try (var agent = new BoundAgent(context)) {
            AgentService.LocalBinder service = agent.binder();
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertTrue(!snapshot.getBoolean("needsOnboarding"));
            String id = snapshot.getJSONObject("entity").getString("id");
            JSONObject run = snapshot.getJSONArray("runs").getJSONObject(0);
            assertEquals("旧日", run.getString("title"));
            assertEquals("升级前的对话", run.getJSONArray("history").getJSONObject(0).getString("text"));
            Store local = Store.shared(context, Store.entityDatabase(id));
            assertEquals("升级前的记忆", local.get("plugindata:memory:migrated"));
            assertTrue(local.get("provider:legacy") == null);
            assertEquals("legacy-key", call(instrumentation, service, "provider.secret", new JSONObject().put("id", "legacy")));
            assertTrue(!context.getDatabasePath("state.sqlite3").exists());
            assertTrue(!context.getDatabasePath("secrets.sqlite3").exists());
        }
    }

    @Test public void restoredSnapshotsReflectWhetherCredentialsWereIncluded() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        var plain = java.io.File.createTempFile("nexus-plain", ".jsonl", context.getCacheDir());
        var complete = java.io.File.createTempFile("nexus-credentials", ".jsonl", context.getCacheDir());
        String pluginId = "backup-" + UUID.randomUUID();
        try (var agent = new BoundAgent(context)) {
            AgentService.LocalBinder service = agent.binder();
            ensureEntity(instrumentation, service);
            JSONObject provider = new JSONObject().put("name", "Backup provider").put("protocol", "openai_chat_completions")
                    .put("baseUrl", "https://example.com/v1").put("apiKey", "provider-secret")
                    .put("firstModel", new JSONObject().put("model", "backup-model"));
            String providerId = ((JSONObject) call(instrumentation, service, "provider.save", provider)).getString("id");
            JSONObject manifest = new JSONObject().put("id", pluginId).put("name", "Backup plugin").put("version", "1")
                    .put("capabilities", new JSONArray()).put("fields", new JSONArray().put(new JSONObject()
                            .put("key", "token").put("type", "password").put("label", "Token")))
                    .put("hooks", new JSONObject().put("before_turn", "turn"));
            JSONObject pack = new JSONObject().put("manifest", manifest)
                    .put("source", "globalThis.nexusPlugin={turn:async()=>null}");
            call(instrumentation, service, "plugin.install", new JSONObject().put("package", pack));
            call(instrumentation, service, "plugin.configure", new JSONObject().put("id", pluginId)
                    .put("config", new JSONObject()).put("secrets", new JSONObject().put("token", "plugin-secret")));
            Store state = Store.shared(context, Store.entityDatabase(Store.activeEntityId(context)));
            Store global = Store.shared(context, "shared");
            try (var output = new java.io.FileOutputStream(plain)) {
                state.exportJsonl(output, false, () -> false, global);
            }
            try (var output = new java.io.FileOutputStream(complete)) {
                state.exportJsonl(output, true, () -> false, global);
            }
            assertTrue(restore(instrumentation, service, plain).has("restored"));
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertEquals(true, item(snapshot.getJSONArray("providers"), "id", providerId).getBoolean("hasKey"));
            assertEquals("token", item(snapshot.getJSONArray("plugins"), "manifest", pluginId).getJSONArray("secretKeys").getString(0));
            String original = global.get("entities:registry");
            String originalId = Store.activeEntityId(context);
            try {
                global.set(new JSONArray().put(new JSONArray().put("entities:registry").put("{")));
                assertEquals("", Store.activeEntityId(context));
                JSONObject inactive = new JSONObject(original).put("activeId", JSONObject.NULL);
                global.set(new JSONArray().put(new JSONArray().put("entities:registry").put(inactive.toString())));
                assertEquals("", Store.activeEntityId(context));
                JSONObject recovered = restore(instrumentation, service, complete);
                assertTrue(recovered.toString(), recovered.has("restored"));
            } finally {
                if (Store.activeEntityId(context).isEmpty()) {
                    global.set(new JSONArray().put(new JSONArray().put("entities:registry").put(original)));
                }
            }
            String recoveredId = Store.activeEntityId(context);
            assertNotEquals(originalId, recoveredId);
            assertEquals("provider-secret", call(instrumentation, service, "provider.secret", new JSONObject().put("id", providerId)));
            assertEquals("plugin-secret", call(instrumentation, service, "plugin.secret",
                    new JSONObject().put("id", pluginId).put("key", "token")));
            snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertEquals(true, item(snapshot.getJSONArray("providers"), "id", providerId).getBoolean("hasKey"));
            assertEquals("token", item(snapshot.getJSONArray("plugins"), "manifest", pluginId).getJSONArray("secretKeys").getString(0));
            assertEquals(recoveredId, snapshot.getJSONObject("entity").getString("id"));
            call(instrumentation, service, "entity.switch", new JSONObject().put("id", originalId));
            call(instrumentation, service, "entity.remove", new JSONObject().put("id", recoveredId).put("confirmed", true));
        } finally {
            plain.delete();
            complete.delete();
        }
    }

    private static JSONObject item(JSONArray items, String field, String id) throws Exception {
        for (int index = 0; index < items.length(); index++) {
            JSONObject item = items.getJSONObject(index);
            JSONObject identity = "manifest".equals(field) ? item.getJSONObject("manifest") : item;
            if (id.equals(identity.optString("manifest".equals(field) ? "id" : field))) return item;
        }
        throw new AssertionError("Missing fixture " + id);
    }

    @Test public void restoreReportsRuntimeFailureAndAcceptsAnotherBackup() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        var valid = java.io.File.createTempFile("nexus-backup", ".jsonl", context.getCacheDir());
        var broken = java.io.File.createTempFile("nexus-invalid-backup", ".jsonl", context.getCacheDir());
        try (var agent = new BoundAgent(context)) {
            AgentService.LocalBinder service = agent.binder();
            ensureEntity(instrumentation, service);
            JSONObject initial = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            String preserved = "restore-fixture:" + UUID.randomUUID();
            try (var state = new Store(context, Store.entityDatabase(Store.activeEntityId(context))); var file = new java.io.FileOutputStream(valid)) {
                state.set(new JSONArray().put(new JSONArray().put(preserved).put("retained")));
                state.exportJsonl(file, false, () -> false, Store.shared(context, "shared"));
            }
            JSONObject main = new JSONObject().put("id", "main").put("scope", "main").put("status", "idle")
                    .put("steps", 0).put("historyCount", 0).put("inbox", new JSONArray());
            String rows = new JSONObject().put("key", "run:main").put("value", main.toString()) + "\n"
                    + new JSONObject().put("key", "settings").put("value", "{") + "\n";
            try (var file = new java.io.FileOutputStream(broken)) { file.write(rows.getBytes(StandardCharsets.UTF_8)); }
            JSONObject unverified = restore(instrumentation, service, broken, false);
            assertTrue("An older backup must be confirmed first", unverified.has("unverified"));
            try (var state = new Store(context, Store.entityDatabase(Store.activeEntityId(context)))) { assertEquals("retained", state.get(preserved)); }
            JSONObject failed = restore(instrumentation, service, broken);
            assertTrue(failed.toString(), failed.optString("error").contains("备份无法启动，已恢复原有数据"));
            try (var state = new Store(context, Store.entityDatabase(Store.activeEntityId(context)))) { assertEquals("retained", state.get(preserved)); }
            JSONObject rolledBack = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertNotEquals(initial.getString("epoch"), rolledBack.getString("epoch"));
            JSONObject restored = restore(instrumentation, service, valid);
            assertTrue("A valid backup should recover the failed service", !restored.has("error"));
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertNotEquals(rolledBack.getString("epoch"), snapshot.getString("epoch"));
        } finally {
            valid.delete();
            broken.delete();
        }
    }

    @Test public void unreadableSettingsRestoreRollsBackEntityAndSharedData() throws Exception {
        assertUnreadableSettingsRollback(false);
    }

    @Test public void unreadableSettingsRestoreRollsBackAnEmptyRegistry() throws Exception {
        assertUnreadableSettingsRollback(true);
    }

    private static void assertUnreadableSettingsRollback(boolean emptyRegistry) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String suffix = UUID.randomUUID().toString();
        String candidateName = "android-restore-candidate-" + suffix;
        String candidateSharedName = "android-restore-shared-" + suffix;
        String marker = "restore-fixture:" + suffix;
        String pluginSecret = "plugin-secret:plugin:restore-" + suffix;
        String providerId = "restore-" + suffix;
        String providerKey = "provider:" + providerId;
        String extraKey = "provider:extra-" + suffix;
        var backup = java.io.File.createTempFile("nexus-unreadable-settings", ".jsonl", context.getCacheDir());
        String originalRegistry = null;
        String originalId = null;
        try {
            try (var agent = new BoundAgent(context)) {
                var service = agent.binder();
                ensureEntity(instrumentation, service);
                Store global = Store.shared(context, "shared");
                Store keys = Store.shared(context, "shared-secrets");
                originalRegistry = global.get("entities:registry");
                originalId = Store.activeEntityId(context);
                Store state = Store.shared(context, Store.entityDatabase(originalId));
                String originalSettings = state.get("settings");
                String originalProvider = providerRecord(providerId, "Original", providerKey);
                state.set(new JSONArray().put(new JSONArray().put(marker).put("original entity"))
                        .put(new JSONArray().put(pluginSecret).put("original plugin credential")));
                global.set(new JSONArray().put(new JSONArray().put(providerKey).put(originalProvider)));
                keys.set(new JSONArray().put(new JSONArray().put(providerKey).put("original provider credential")));

                JSONObject main = new JSONObject().put("id", "main").put("scope", "main").put("title", "Candidate")
                        .put("status", "idle").put("historyCount", 0).put("inbox", new JSONArray());
                try (var candidate = new Store(context, candidateName);
                     var candidateShared = new Store(context, candidateSharedName);
                     var candidateKeys = new Store(context, candidateSharedName, "credentials");
                     var output = new java.io.FileOutputStream(backup)) {
                    candidate.set(new JSONArray().put(new JSONArray().put("run:main").put(main.toString()))
                            .put(new JSONArray().put("settings").put("{"))
                            .put(new JSONArray().put(marker).put("candidate entity"))
                            .put(new JSONArray().put(pluginSecret).put("candidate plugin credential")));
                    candidateShared.set(new JSONArray()
                            .put(new JSONArray().put(providerKey).put(providerRecord(providerId, "Candidate", providerKey)))
                            .put(new JSONArray().put(extraKey).put(providerRecord("extra-" + suffix, "Extra", extraKey))));
                    candidateKeys.set(new JSONArray().put(new JSONArray().put(providerKey).put("candidate provider credential"))
                            .put(new JSONArray().put(extraKey).put("candidate-only credential")));
                    candidate.exportJsonl(output, true, () -> false, candidateShared);
                }

                String registryBefore = emptyRegistry ? new JSONObject().put("entities", new JSONArray()).toString() : originalRegistry;
                if (emptyRegistry) global.set(new JSONArray().put(new JSONArray().put("entities:registry").put(registryBefore)));
                var databasesBefore = new java.util.HashSet<String>();
                for (String name : context.databaseList()) if (name.startsWith("entity_") && name.endsWith(".sqlite3")) databasesBefore.add(name);

                JSONObject result = restore(instrumentation, service, backup, false);
                assertTrue(result.toString(), result.optString("error").contains("备份无法启动，已恢复原有数据"));
                assertTrue(result.toString(), !result.has("restored"));
                assertEquals(registryBefore, global.get("entities:registry"));
                assertEquals(emptyRegistry ? "" : originalId, Store.activeEntityId(context));
                state = Store.shared(context, Store.entityDatabase(originalId));
                assertEquals(originalSettings, state.get("settings"));
                assertEquals("original entity", state.get(marker));
                assertEquals("original plugin credential", state.get(pluginSecret));
                assertEquals(originalProvider, global.get(providerKey));
                assertEquals("original provider credential", keys.get(providerKey));
                assertNull(global.get(extraKey));
                assertNull(keys.get(extraKey));
                var databasesAfter = new java.util.HashSet<String>();
                for (String name : context.databaseList()) if (name.startsWith("entity_") && name.endsWith(".sqlite3")) databasesAfter.add(name);
                assertEquals(databasesBefore, databasesAfter);
                JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
                if (emptyRegistry) assertTrue(snapshot.getBoolean("needsOnboarding"));
                else assertEquals(originalId, snapshot.getJSONObject("entity").getString("id"));
            }
        } finally {
            if (originalId != null) {
                Store.shared(context, Store.entityDatabase(originalId)).set(new JSONArray()
                        .put(new JSONArray().put(marker).put(JSONObject.NULL))
                        .put(new JSONArray().put(pluginSecret).put(JSONObject.NULL)));
            }
            if (originalRegistry != null) Store.shared(context, "shared").set(new JSONArray()
                    .put(new JSONArray().put("entities:registry").put(originalRegistry))
                    .put(new JSONArray().put(providerKey).put(JSONObject.NULL))
                    .put(new JSONArray().put(extraKey).put(JSONObject.NULL)));
            Store.shared(context, "shared-secrets").set(new JSONArray()
                    .put(new JSONArray().put(providerKey).put(JSONObject.NULL))
                    .put(new JSONArray().put(extraKey).put(JSONObject.NULL)));
            context.deleteDatabase(candidateName + ".sqlite3");
            context.deleteDatabase(candidateSharedName + ".sqlite3");
            backup.delete();
        }
    }

    private static String providerRecord(String id, String name, String secretRef) throws Exception {
        JSONObject provider = new JSONObject().put("id", id).put("name", name)
                .put("baseUrl", "https://example.com/v1").put("protocol", "openai_chat_completions");
        return new JSONObject().put("provider", provider).put("secretRef", secretRef).toString();
    }

    @Test public void interruptedRestoreIsRolledBackBeforeRuntimeStarts() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String suffix = UUID.randomUUID().toString();
        String fixture = "android-interrupted-restore-" + suffix;
        String fixtureShared = "android-interrupted-shared-" + suffix;
        String marker = "restore-fixture:" + suffix;
        String providerId = "restore-" + suffix;
        String providerKey = "provider:" + providerId;
        String originalId = null;
        try {
            try (var agent = new BoundAgent(context)) {
                ensureEntity(instrumentation, agent.binder());
                originalId = Store.activeEntityId(context);
                Store.shared(context, Store.entityDatabase(originalId)).set(new JSONArray()
                        .put(new JSONArray().put(marker).put("original entity")));
                Store.shared(context, "shared").set(new JSONArray().put(new JSONArray().put(providerKey)
                        .put(providerRecord(providerId, "Original", providerKey))));
                Store.shared(context, "shared-secrets").set(new JSONArray()
                        .put(new JSONArray().put(providerKey).put("original credential")));
            }
            instrumentation.waitForIdleSync();

            JSONObject main = new JSONObject().put("id", "main").put("scope", "main")
                    .put("status", "idle").put("historyCount", 0).put("inbox", new JSONArray());
            var backup = new java.io.ByteArrayOutputStream();
            try (var candidate = new Store(context, fixture); var global = new Store(context, fixtureShared);
                 var keys = new Store(context, fixtureShared, "credentials")) {
                candidate.set(new JSONArray().put(new JSONArray().put("run:main").put(main.toString()))
                        .put(new JSONArray().put("settings").put("{"))
                        .put(new JSONArray().put(marker).put("candidate entity")));
                global.set(new JSONArray().put(new JSONArray().put(providerKey)
                        .put(providerRecord(providerId, "Candidate", providerKey))));
                keys.set(new JSONArray().put(new JSONArray().put(providerKey).put("candidate credential")));
                candidate.exportJsonl(backup, true, () -> false, global);
            }
            assertTrue(Store.restoreActive(context, originalId, new java.io.ByteArrayInputStream(backup.toByteArray()),
                    () -> false, false) > 0);
            assertEquals("candidate entity", Store.shared(context, Store.entityDatabase(originalId)).get(marker));
            assertEquals("candidate credential", Store.shared(context, "shared-secrets").get(providerKey));

            try (var agent = new BoundAgent(context)) {
                JSONObject snapshot = (JSONObject) call(instrumentation, agent.binder(), "snapshot", new JSONObject());
                assertEquals(originalId, snapshot.getJSONObject("entity").getString("id"));
                assertEquals("original entity", Store.shared(context, Store.entityDatabase(originalId)).get(marker));
                assertEquals(providerRecord(providerId, "Original", providerKey), Store.shared(context, "shared").get(providerKey));
                assertEquals("original credential", Store.shared(context, "shared-secrets").get(providerKey));
            }
        } finally {
            instrumentation.waitForIdleSync();
            Store.finishRestore(context, true);
            if (originalId != null) Store.shared(context, Store.entityDatabase(originalId)).set(new JSONArray()
                    .put(new JSONArray().put(marker).put(JSONObject.NULL)));
            Store.shared(context, "shared").set(new JSONArray().put(new JSONArray().put(providerKey).put(JSONObject.NULL)));
            Store.shared(context, "shared-secrets").set(new JSONArray().put(new JSONArray().put(providerKey).put(JSONObject.NULL)));
            context.deleteDatabase(fixture + ".sqlite3");
            context.deleteDatabase(fixtureShared + ".sqlite3");
        }
    }

    private static JSONObject restore(Instrumentation instrumentation, AgentService.LocalBinder service, java.io.File source) throws Exception {
        return restore(instrumentation, service, source, true);
    }

    @Test public void anUnavailableRuntimeStillReturnsTheLegacyBackupConfirmation() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        var legacy = java.io.File.createTempFile("nexus-recover-legacy", ".jsonl", context.getCacheDir());
        String originalSettings = null;
        boolean changed = false;
        try {
            try (var agent = new BoundAgent(context)) {
                ensureEntity(instrumentation, agent.binder());
            }
            instrumentation.waitForIdleSync();
            try (var state = new Store(context, Store.entityDatabase(Store.activeEntityId(context)))) {
                var output = new java.io.ByteArrayOutputStream();
                state.exportJsonl(output, () -> false);
                String data = new String(output.toByteArray(), StandardCharsets.UTF_8);
                String rows = data.substring(data.indexOf('\n') + 1, data.lastIndexOf('\n', data.length() - 2) + 1);
                try (var file = new java.io.FileOutputStream(legacy)) { file.write(rows.getBytes(StandardCharsets.UTF_8)); }
                originalSettings = state.get("settings");
                changed = true;
                state.set(new JSONArray().put(new JSONArray().put("settings").put("{")));
            }
            try (var agent = new BoundAgent(context)) {
                var service = agent.binder();
                var unavailable = new CompletableFuture<JSONObject>();
                instrumentation.runOnMainSync(() -> service.call("snapshot", new JSONObject(), unavailable::complete));
                assertTrue(unavailable.get(15, TimeUnit.SECONDS).optBoolean("runtimeUnavailable"));
                assertTrue(restore(instrumentation, service, legacy, false).has("unverified"));
                JSONObject restored = restore(instrumentation, service, legacy, true);
                assertTrue(restored.toString(), restored.has("restored"));
                assertTrue(call(instrumentation, service, "snapshot", new JSONObject()) instanceof JSONObject);
            }
        } finally {
            if (changed) {
                try (var state = new Store(context, Store.entityDatabase(Store.activeEntityId(context)))) {
                    state.set(new JSONArray().put(new JSONArray().put("settings")
                            .put(originalSettings == null ? JSONObject.NULL : originalSettings)));
                }
            }
            legacy.delete();
        }
    }

    private static JSONObject restore(Instrumentation instrumentation, AgentService.LocalBinder service, java.io.File source,
                                      boolean allowUnverified) throws Exception {
        var result = new CompletableFuture<JSONObject>();
        instrumentation.runOnMainSync(() -> service.restore(android.net.Uri.fromFile(source), () -> false, allowUnverified, result::complete));
        return result.get(15, TimeUnit.SECONDS);
    }

    @Test public void bundledRuntimeExecutesTwoToolRoundsWithNoActivity() throws Exception {
        runToolRounds(false, false);
    }

    @Test public void bundledRuntimeReadsBothPagesOfTheInputAttachment() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String profileId = "attachment-fixture-" + UUID.randomUUID();
        String selectedText = "选中的原文「表格备注：请计算合计。」";
        String firstPageHeading = "首页合计规则：";
        String firstPage = firstPageHeading + "·".repeat(24_000 - firstPageHeading.length());
        String secondPage = "续页数值：20 + 22";
        String finalReply = "合计 42 · " + profileId;
        try (var server = modelServer(0); var agent = new BoundAgent(context)) {
            var completed = new CompletableFuture<Void>();
            Thread peer = new Thread(() -> {
                try {
                    var attachmentId = new AtomicReference<String>();
                    reply(server, request -> {
                        JSONObject user = lastMessage(request);
                        assertEquals("user", user.getString("role"));
                        String content = user.getString("content");
                        assertTrue(content.startsWith(selectedText + "\n"));
                        assertTrue(content.contains("ledger.txt"));
                        var id = Pattern.compile("ID ([a-f0-9-]{36})").matcher(content);
                        assertTrue("The model must receive the attachment ID", id.find());
                        attachmentId.set(id.group(1));
                        return tool("ledger-page-one", "attachment_read", new JSONObject().put("id", id.group(1)).put("page", 1));
                    });
                    reply(server, request -> {
                        JSONObject result = lastMessage(request);
                        assertEquals("ledger-page-one", result.getString("tool_call_id"));
                        assertTrue(result.getString("content").contains(firstPageHeading));
                        return tool("ledger-page-two", "attachment_read", new JSONObject().put("id", attachmentId.get()).put("page", 2));
                    });
                    reply(server, request -> {
                        JSONObject result = lastMessage(request);
                        assertEquals("ledger-page-two", result.getString("tool_call_id"));
                        JSONObject page = new JSONObject(result.getString("content"));
                        assertEquals(2, page.getInt("page"));
                        assertEquals(2, page.getInt("pages"));
                        assertEquals(secondPage, page.getString("text"));
                        return tool("ledger-calculate", "20 + 22");
                    });
                    reply(server, new JSONObject().put("content", finalReply), "42");
                    completed.complete(null);
                } catch (Exception | AssertionError error) { completed.completeExceptionally(error); }
            }, "fixture-attachment-model");
            peer.setDaemon(true);
            peer.start();
            AgentService.LocalBinder service = agent.binder();
            saveModel(instrumentation, service, server.getLocalPort(), profileId);
            String data = Base64.encodeToString((firstPage + secondPage).getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
            JSONObject attachment = new JSONObject().put("name", "ledger.txt").put("mediaType", "text/plain").put("data", data);
            call(instrumentation, service, "input", new JSONObject().put("text", selectedText)
                    .put("attachments", new JSONArray().put(attachment)));
            completed.get(15, TimeUnit.SECONDS);
            awaitRun(instrumentation, service, run -> "idle".equals(run.optString("status")));
            JSONArray history = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
            assertConfirmedTool(history, selectedText, "ledger-calculate");
            assertEquals(finalReply, history.getJSONObject(history.length() - 1).getString("text"));
        }
    }

    @Test public void foregroundRunContinuesWithTheScreenOffAndReleasesItsNotification() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("foregroundRun")));
        runToolRounds(true, false);
    }

    @Test public void foregroundRunReleasesTheServiceWhileWaitingForTheOwner() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("foregroundRun")));
        runToolRounds(true, true);
    }

    @Test public void notificationStopCancelsTheModelAndKeepsItsConfirmedToolResult() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("foregroundRun")));
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String marker = "Stop fixture " + UUID.randomUUID();
        try (var server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
             var agent = new BoundAgent(context)) {
            server.setSoTimeout(15_000);
            var closed = new CompletableFuture<Integer>();
            Thread peer = new Thread(() -> {
                try {
                    reply(server, tool("confirmed-stop", "21 * 2"), null);
                    try (Socket socket = server.accept()) {
                        socket.setSoTimeout(12_000);
                        BufferedInputStream input = new BufferedInputStream(socket.getInputStream());
                        JSONArray messages = readRequest(input).getJSONArray("messages");
                        assertEquals("42", messages.getJSONObject(messages.length() - 1).getString("content"));
                        OutputStream output = socket.getOutputStream();
                        output.write(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                                + "Connection: close\r\n\r\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Visible fixture draft\"}}]}\n\n")
                                .getBytes(StandardCharsets.UTF_8));
                        output.flush();
                        closed.complete(input.read());
                    }
                } catch (Exception | AssertionError error) { closed.completeExceptionally(error); }
            }, "fixture-stopped-model");
            peer.setDaemon(true);
            peer.start();
            AgentService.LocalBinder service = agent.binder();
            saveModel(instrumentation, service, server.getLocalPort(), "stop-fixture-" + UUID.randomUUID());
            Activity activity = startForegroundFixture(instrumentation, context);
            try {
                awaitNotification(context, true);
                PendingIntent stop = stopAction(context);
                call(instrumentation, service, "input", new JSONObject().put("text", marker));
                closeActivity(instrumentation, activity);
                awaitRun(instrumentation, service, run -> run.optString("stream").contains("Visible fixture draft"));
                String followup = marker + " queued";
                call(instrumentation, service, "input", new JSONObject().put("text", followup));
                stop.send();
                JSONObject run = awaitRun(instrumentation, service, item -> "cancelled".equals(item.optString("status")));
                assertNull(run.optJSONObject("interruptedOutput"));
                assertTrue(run.getBoolean("canResume"));
                JSONObject queued = run.getJSONArray("inbox").getJSONObject(0);
                assertEquals(followup, queued.getString("text"));
                assertEquals(Integer.valueOf(-1), closed.get(12, TimeUnit.SECONDS));
                awaitNotification(context, false);
                JSONArray history = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
                assertConfirmedTool(history, marker, "confirmed-stop");
                int partials = 0;
                for (int i = 0; i < history.length(); ++i) {
                    JSONObject entry = history.getJSONObject(i);
                    if ("assistant".equals(entry.optString("role")) && "Visible fixture draft".equals(entry.optString("text"))) {
                        assertTrue(entry.getBoolean("incomplete"));
                        ++partials;
                    }
                }
                assertEquals(1, partials);
                call(instrumentation, service, "run.queue.remove", new JSONObject().put("id", queued.getString("id")));
                assertThrows(PendingIntent.CanceledException.class, stop::send);
            } finally {
                closeActivity(instrumentation, activity);
                context.stopService(new Intent(context, AgentService.class));
            }
        }
    }

    @Test public void activeSubagentsKeepTheNotificationAndStopTogether() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("foregroundRun")));
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String first = "fixture-child-" + UUID.randomUUID();
        String second = "fixture-child-" + UUID.randomUUID();
        String entityId;
        try (var agent = new BoundAgent(context)) {
            JSONObject entity = (JSONObject) call(instrumentation, agent.binder(), "entity.create", new JSONObject().put("name", "后台测试"));
            entityId = entity.getString("id");
        }
        instrumentation.waitForIdleSync();
        Store state = Store.shared(context, Store.entityDatabase(entityId));
        JSONArray rows = new JSONArray();
        for (String id : new String[]{first, second}) {
            JSONObject run = new JSONObject().put("id", id).put("scope", "child").put("parentId", "main")
                    .put("title", id).put("workspace", "Android").put("created", System.currentTimeMillis())
                    .put("status", "paused").put("steps", 0).put("historyCount", 0)
                    .put("inbox", new JSONArray().put(new JSONObject().put("role", "user").put("text", id)));
            rows.put(new JSONArray().put("run:" + id).put(run.toString()));
        }
        state.set(rows);
        try (var server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
             var agent = new BoundAgent(context)) {
            server.setSoTimeout(15_000);
            var peers = new CompletableFuture<Void>();
            var started = new CountDownLatch(2);
            Thread model = new Thread(() -> {
                try (Socket left = server.accept(); Socket right = server.accept()) {
                    for (Socket socket : new Socket[]{left, right}) {
                        socket.setSoTimeout(12_000);
                        readRequest(new BufferedInputStream(socket.getInputStream()));
                        socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                                + "Connection: close\r\n\r\n: waiting\n\n").getBytes(StandardCharsets.US_ASCII));
                        socket.getOutputStream().flush();
                        started.countDown();
                    }
                    for (Socket socket : new Socket[]{left, right}) assertEquals(-1, socket.getInputStream().read());
                    peers.complete(null);
                } catch (Exception | AssertionError error) { peers.completeExceptionally(error); }
            }, "fixture-subagent-model");
            model.setDaemon(true);
            model.start();
            AgentService.LocalBinder service = agent.binder();
            saveModel(instrumentation, service, server.getLocalPort(), "subagents-fixture-" + UUID.randomUUID());
            Activity activity = startForegroundFixture(instrumentation, context);
            try {
                awaitNotification(context, true);
                for (String id : new String[]{first, second}) {
                    call(instrumentation, service, "run.control", new JSONObject().put("runId", id).put("action", "resume"));
                    awaitRun(instrumentation, service, id, run -> "running".equals(run.optString("status")));
                }
                assertTrue("Both child model requests must be active", started.await(12, TimeUnit.SECONDS));
                closeActivity(instrumentation, activity);
                awaitNotification(context, true);
                JSONObject main = awaitRun(instrumentation, service, run -> true);
                assertEquals("idle", main.getString("status"));
                stopAction(context).send();
                for (String id : new String[]{first, second}) {
                    awaitRun(instrumentation, service, id, run -> "cancelled".equals(run.optString("status")));
                }
                peers.get(12, TimeUnit.SECONDS);
                awaitNotification(context, false);
                JSONObject after = awaitRun(instrumentation, service, run -> true);
                assertEquals("idle", after.getString("status"));
                assertEquals(main.getInt("historyCount"), after.getInt("historyCount"));
                assertEquals(0, after.getJSONArray("inbox").length());
            } finally {
                closeActivity(instrumentation, activity);
                context.stopService(new Intent(context, AgentService.class));
            }
        } finally {
            try (var agent = new BoundAgent(context)) {
                call(instrumentation, agent.binder(), "entity.remove", new JSONObject().put("id", entityId).put("confirmed", true));
            }
        }
    }

    @Test public void destroyedHostResumesAndReadsTheConfirmedToolResult() throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String marker = "Restart fixture " + UUID.randomUUID();
        String finalReply = "Recovered " + marker;
        try (var server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(15_000);
            var interrupted = new CompletableFuture<Void>();
            var disconnected = new CompletableFuture<Integer>();
            var completed = new CompletableFuture<Void>();
            Thread peer = new Thread(() -> {
                try {
                    reply(server, tool("confirmed-restart", "21 * 2"), null);
                    try (Socket socket = server.accept()) {
                        socket.setSoTimeout(12_000);
                        BufferedInputStream input = new BufferedInputStream(socket.getInputStream());
                        JSONArray messages = readRequest(input).getJSONArray("messages");
                        assertEquals("42", messages.getJSONObject(messages.length() - 1).getString("content"));
                        interrupted.complete(null);
                        disconnected.complete(input.read());
                    }
                    replyAfterRestart(server, finalReply, "confirmed-restart");
                    completed.complete(null);
                } catch (Exception | AssertionError error) {
                    interrupted.completeExceptionally(error);
                    disconnected.completeExceptionally(error);
                    completed.completeExceptionally(error);
                }
            }, "fixture-restarted-model");
            peer.setDaemon(true);
            peer.start();
            String firstEpoch;
            try (var agent = new BoundAgent(context)) {
                AgentService.LocalBinder service = agent.binder();
                saveModel(instrumentation, service, server.getLocalPort(), "restart-fixture-" + UUID.randomUUID());
                JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
                firstEpoch = snapshot.getString("epoch");
                call(instrumentation, service, "input", new JSONObject().put("text", marker));
                interrupted.get(12, TimeUnit.SECONDS);
            }
            assertEquals(Integer.valueOf(-1), disconnected.get(12, TimeUnit.SECONDS));

            try (var agent = new BoundAgent(context)) {
                AgentService.LocalBinder service = agent.binder();
                JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
                assertNotEquals(firstEpoch, snapshot.getString("epoch"));
                completed.get(12, TimeUnit.SECONDS);
                awaitRun(instrumentation, service, run -> "idle".equals(run.optString("status")));
                JSONArray history = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
                assertConfirmedTool(history, marker, "confirmed-restart");
                assertEquals(finalReply, history.getJSONObject(history.length() - 1).getString("text"));
            }
        }
    }

    @Test public void forceStopFixtureStart() throws Exception {
        String fixture = processFixture();
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String marker = "Force-stop fixture " + fixture;
        try (var server = modelServer(0); var agent = new BoundAgent(context)) {
            var confirmed = new CompletableFuture<Void>();
            var disconnected = new CompletableFuture<Integer>();
            Thread peer = new Thread(() -> {
                try {
                    reply(server, tool("confirmed-force-stop", "21 * 2"), null);
                    try (Socket socket = server.accept()) {
                        BufferedInputStream input = new BufferedInputStream(socket.getInputStream());
                        JSONArray messages = readRequest(input).getJSONArray("messages");
                        JSONObject result = messages.getJSONObject(messages.length() - 1);
                        assertEquals("tool", result.getString("role"));
                        assertEquals("confirmed-force-stop", result.getString("tool_call_id"));
                        assertEquals("42", result.getString("content"));
                        confirmed.complete(null);
                        disconnected.complete(input.read());
                    }
                } catch (Exception | AssertionError error) {
                    confirmed.completeExceptionally(error);
                    disconnected.completeExceptionally(error);
                }
            }, "fixture-force-stopped-model");
            peer.setDaemon(true);
            peer.start();
            AgentService.LocalBinder service = agent.binder();
            saveModel(instrumentation, service, server.getLocalPort(), "force-stop-fixture-" + fixture);
            call(instrumentation, service, "input", new JSONObject().put("text", marker).put("requestId", fixture));
            confirmed.get(12, TimeUnit.SECONDS);
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertEquals("running", snapshot.getJSONArray("runs").getJSONObject(0).getString("status"));
            JSONArray history = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
            assertConfirmedTool(history, marker, "confirmed-force-stop");
            JSONObject checkpoint = new JSONObject().put("port", server.getLocalPort())
                    .put("epoch", snapshot.getString("epoch")).put("pid", android.os.Process.myPid());
            try (var output = context.openFileOutput("force-stop-" + fixture + ".json", Context.MODE_PRIVATE)) {
                output.write(checkpoint.toString().getBytes(StandardCharsets.UTF_8));
            }
            disconnected.get(30, TimeUnit.SECONDS);
            throw new AssertionError("Expected adb to force-stop the app while generation was still running");
        }
    }

    @Test public void forceStopFixtureResume() throws Exception {
        String fixture = processFixture();
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        String marker = "Force-stop fixture " + fixture;
        String finalReply = "Recovered " + marker;
        JSONObject checkpoint;
        String checkpointName = "force-stop-" + fixture + ".json";
        try (var input = context.openFileInput(checkpointName)) {
            checkpoint = new JSONObject(new String(input.readAllBytes(), StandardCharsets.UTF_8));
        }
        assertNotEquals(checkpoint.getInt("pid"), android.os.Process.myPid());
        try (var server = modelServer(checkpoint.getInt("port")); var agent = new BoundAgent(context)) {
            AgentService.LocalBinder service = agent.binder();
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            assertNotEquals(checkpoint.getString("epoch"), snapshot.getString("epoch"));
            JSONArray restoredHistory = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
            assertConfirmedTool(restoredHistory, marker, "confirmed-force-stop");
            var completed = new CompletableFuture<Void>();
            Thread peer = new Thread(() -> {
                try {
                    replyAfterRestart(server, finalReply, "confirmed-force-stop");
                    completed.complete(null);
                } catch (Exception | AssertionError error) { completed.completeExceptionally(error); }
            }, "fixture-force-stop-resumed-model");
            peer.setDaemon(true);
            peer.start();
            completed.get(12, TimeUnit.SECONDS);
            awaitRun(instrumentation, service, run -> "idle".equals(run.optString("status")));
            JSONArray history = ((JSONObject) call(instrumentation, service, "history.list", new JSONObject())).getJSONArray("messages");
            assertConfirmedTool(history, marker, "confirmed-force-stop");
            assertEquals(finalReply, history.getJSONObject(history.length() - 1).getString("text"));
        }
        context.deleteFile(checkpointName);
    }

    private static String processFixture() {
        String fixture = InstrumentationRegistry.getArguments().getString("processFixture");
        Assume.assumeNotNull(fixture);
        return UUID.fromString(fixture).toString();
    }

    private static ServerSocket modelServer(int port) throws IOException {
        ServerSocket server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port));
        server.setSoTimeout(15_000);
        return server;
    }

    private void runToolRounds(boolean foreground, boolean question) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        Context context = instrumentation.getTargetContext();
        var bound = new CompletableFuture<AgentService.LocalBinder>();
        var model = new CompletableFuture<Void>();
        var begin = new CountDownLatch(foreground ? 1 : 0);
        Activity activity = null;
        boolean screenOff = false;
        String profileId = "service-fixture-" + UUID.randomUUID();
        String finalReply = "NEXUS_SERVICE_OK_" + profileId;
        try (var server = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(25_000);
            Thread peer = new Thread(() -> {
                try {
                    assertTrue("Foreground fixture never released the first request", begin.await(20, TimeUnit.SECONDS));
                    reply(server, tool("one", "21 * 2"), null);
                    reply(server, tool("two", "42 * 2"), "42");
                    if (question) {
                        reply(server, tool("owner", "ask_owner", new JSONObject().put("question", "继续？")), "84");
                    }
                    reply(server, new JSONObject().put("content", finalReply), question ? "owner-approved" : "84");
                    model.complete(null);
                } catch (Exception | AssertionError error) { model.completeExceptionally(error); }
            }, "fixture-model");
            peer.setDaemon(true);
            peer.start();
            ServiceConnection connection = new ServiceConnection() {
                @Override public void onServiceConnected(ComponentName name, IBinder service) {
                    bound.complete((AgentService.LocalBinder) service);
                }

                @Override public void onServiceDisconnected(ComponentName name) {
                    bound.completeExceptionally(new IllegalStateException("Agent service disconnected"));
                }
            };
            assertTrue(context.bindService(new Intent(context, AgentService.class), connection, Context.BIND_AUTO_CREATE));
            try {
                AgentService.LocalBinder service = bound.get(15, TimeUnit.SECONDS);
                var changes = new ArrayList<JSONObject>();
                var detach = new AtomicReference<Runnable>();
                var initialEvent = new CompletableFuture<JSONObject>();
                instrumentation.runOnMainSync(() -> detach.set(service.subscribe(event -> {
                    changes.add(event);
                    initialEvent.complete(event);
                })));
                JSONObject event = initialEvent.get(15, TimeUnit.SECONDS);
                assertEquals("state", event.getString("type"));
                assertNotNull(event.optString("epoch", null));
                saveModel(instrumentation, service, server.getLocalPort(), profileId);
                if (foreground) {
                    activity = startForegroundFixture(instrumentation, context);
                    awaitNotification(context, true);
                }
                call(instrumentation, service, "input", new JSONObject().put("text", "Fixture for two tool rounds"));
                if (activity != null) {
                    Activity visible = activity;
                    instrumentation.runOnMainSync(visible::finish);
                    instrumentation.waitForIdleSync();
                    shell(instrumentation, "input keyevent KEYCODE_SLEEP");
                    screenOff = true;
                    PowerManager power = context.getSystemService(PowerManager.class);
                    long lockDeadline = android.os.SystemClock.elapsedRealtime() + 5_000;
                    while (power.isInteractive() && android.os.SystemClock.elapsedRealtime() < lockDeadline) Thread.sleep(50);
                    assertTrue("Screen did not turn off for the foreground fixture", !power.isInteractive());
                    awaitNotification(context, true);
                    begin.countDown();
                }
                if (question) {
                    String pending = awaitQuestion(instrumentation, service);
                    awaitNotification(context, false);
                    awaitDecisionNotice(context, true);
                    call(instrumentation, service, "question", new JSONObject().put("id", pending).put("answer", "owner-approved"));
                    awaitDecisionNotice(context, false);
                }
                try {
                    model.get(25, TimeUnit.SECONDS);
                } catch (Exception error) {
                    JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
                    JSONObject run = snapshot.getJSONArray("runs").getJSONObject(0);
                    throw new AssertionError("Fixture did not finish. Run status: " + run.optString("status")
                            + " · " + run.optString("error"), error);
                }
                boolean completed = false;
                long end = android.os.SystemClock.elapsedRealtime() + 10_000;
                while (android.os.SystemClock.elapsedRealtime() < end && !completed) {
                    JSONObject history = (JSONObject) call(instrumentation, service, "history.list", new JSONObject());
                    JSONArray messages = history.getJSONArray("messages");
                    for (int i = 0; i < messages.length(); i++) {
                        if (finalReply.equals(messages.getJSONObject(i).optString("text"))) completed = true;
                    }
                    if (!completed) Thread.sleep(50);
                }
                assertTrue("Final reply must persist after both tool results", completed);
                instrumentation.runOnMainSync(() -> detach.get().run());
                assertTrue("Service must forward the runtime changes while subscribed", changes.size() > 3);
                for (int index = 1; index < changes.size(); index++) {
                    assertEquals(changes.get(index - 1).getInt("seq") + 1, changes.get(index).getInt("seq"));
                }
                var reconnected = new CompletableFuture<JSONObject>();
                instrumentation.runOnMainSync(() -> detach.set(service.subscribe(reconnected::complete)));
                JSONObject next = reconnected.get(15, TimeUnit.SECONDS);
                assertEquals(event.getString("epoch"), next.getString("epoch"));
                assertTrue(next.getInt("seq") >= changes.get(changes.size() - 1).getInt("seq"));
                instrumentation.runOnMainSync(() -> detach.get().run());
                if (foreground) awaitNotification(context, false);
            } finally {
                begin.countDown();
                if (activity != null && !activity.isFinishing()) {
                    Activity current = activity;
                    instrumentation.runOnMainSync(current::finish);
                }
                if (screenOff) {
                    shell(instrumentation, "input keyevent KEYCODE_WAKEUP");
                    shell(instrumentation, "wm dismiss-keyguard");
                }
                context.unbindService(connection);
            }
        }
    }

    private static Activity startForegroundFixture(Instrumentation instrumentation, Context context) {
        if (Build.VERSION.SDK_INT >= 33) instrumentation.getUiAutomation().grantRuntimePermission(
                context.getPackageName(), android.Manifest.permission.POST_NOTIFICATIONS);
        Activity activity = instrumentation.startActivitySync(new Intent().setClassName(context, "org.nexus.agent.AgentFixtureActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        instrumentation.runOnMainSync(() -> activity.startForegroundService(new Intent(context, AgentService.class)));
        return activity;
    }

    private static void closeActivity(Instrumentation instrumentation, Activity activity) {
        instrumentation.runOnMainSync(() -> {
            if (!activity.isFinishing()) activity.finish();
        });
        instrumentation.waitForIdleSync();
    }

    private static PendingIntent stopAction(Context context) {
        Notification notice = runningNotice(context);
        assertNotNull("Running notification missing", notice);
        for (Notification.Action action : notice.actions) {
            if ("停止".contentEquals(action.title)) return action.actionIntent;
        }
        throw new AssertionError("Foreground notification is missing the Stop action");
    }

    private static Notification runningNotice(Context context) {
        NotificationManager notifications = context.getSystemService(NotificationManager.class);
        for (var entry : notifications.getActiveNotifications()) {
            Notification notice = entry.getNotification();
            if ((notice.flags & Notification.FLAG_FOREGROUND_SERVICE) != 0) return notice;
        }
        return null;
    }

    private static JSONObject awaitRun(Instrumentation instrumentation, AgentService.LocalBinder service,
                                       Predicate<JSONObject> ready) throws Exception {
        return awaitRun(instrumentation, service, "main", ready);
    }

    private static JSONObject awaitRun(Instrumentation instrumentation, AgentService.LocalBinder service,
                                       String runId, Predicate<JSONObject> ready) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 12_000;
        JSONObject run = new JSONObject();
        do {
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            JSONArray runs = snapshot.getJSONArray("runs");
            for (int index = 0; index < runs.length(); index++) {
                JSONObject item = runs.getJSONObject(index);
                if (!runId.equals(item.optString("id"))) continue;
                run = item;
                if (ready.test(run)) return run;
                break;
            }
            Thread.sleep(50);
        } while (android.os.SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Unexpected run status: " + run.optString("status") + " · " + run.optString("error"));
    }

    private static void assertConfirmedTool(JSONArray history, String marker, String toolId) throws Exception {
        boolean turn = false;
        int results = 0;
        for (int index = 0; index < history.length(); index++) {
            JSONObject message = history.getJSONObject(index);
            if ("user".equals(message.optString("role"))) turn = marker.equals(message.optString("text"));
            if (!turn || !"tool".equals(message.optString("role"))) continue;
            JSONArray items = message.getJSONArray("results");
            for (int item = 0; item < items.length(); item++) {
                JSONObject result = items.getJSONObject(item);
                if (!toolId.equals(result.optString("id"))) continue;
                assertEquals("42", result.getString("content"));
                results++;
            }
        }
        assertEquals(1, results);
    }

    private static void ensureEntity(Instrumentation instrumentation, AgentService.LocalBinder service) throws Exception {
        JSONObject initial = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
        if (initial.optBoolean("needsOnboarding")) {
            call(instrumentation, service, "entity.create", new JSONObject().put("name", "灵"));
        }
    }

    private static void saveModel(Instrumentation instrumentation, AgentService.LocalBinder service, int port, String id) throws Exception {
        ensureEntity(instrumentation, service);
        JSONObject profile = new JSONObject().put("id", id).put("model", "fixture")
                .put("protocol", "openai_chat_completions").put("baseUrl", "http://127.0.0.1:" + port + "/v1")
                .put("contextWindow", 32000).put("maxOutputTokens", 1024).put("capabilities", new JSONObject().put("tools", true));
        JSONObject initial = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
        String status = initial.getJSONArray("runs").getJSONObject(0).getString("status");
        if ("paused".equals(status)) call(instrumentation, service, "run.control", new JSONObject().put("action", "stop"));
        call(instrumentation, service, "model.save", new JSONObject().put("profile", profile));
        call(instrumentation, service, "conversation.model", new JSONObject().put("modelId", id));
    }

    private static final class BoundAgent implements ServiceConnection, AutoCloseable {
        private final Context context;
        private final CompletableFuture<AgentService.LocalBinder> ready = new CompletableFuture<>();

        BoundAgent(Context context) {
            this.context = context;
            assertTrue(context.bindService(new Intent(context, AgentService.class), this, Context.BIND_AUTO_CREATE));
        }

        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            ready.complete((AgentService.LocalBinder) binder);
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            ready.completeExceptionally(new IllegalStateException("Agent service disconnected"));
        }

        AgentService.LocalBinder binder() throws Exception { return ready.get(15, TimeUnit.SECONDS); }
        @Override public void close() { context.unbindService(this); }
    }

    private static void shell(Instrumentation instrumentation, String command) throws IOException {
        try (var output = new android.os.ParcelFileDescriptor.AutoCloseInputStream(
                instrumentation.getUiAutomation().executeShellCommand(command))) {
            byte[] discard = new byte[512];
            while (output.read(discard) != -1) { }
        }
    }

    private static String awaitQuestion(Instrumentation instrumentation, AgentService.LocalBinder service) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 15_000;
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            JSONObject snapshot = (JSONObject) call(instrumentation, service, "snapshot", new JSONObject());
            JSONObject run = snapshot.getJSONArray("runs").getJSONObject(0);
            if ("question".equals(run.optString("status"))) return run.getJSONObject("pending").getString("id");
            Thread.sleep(50);
        }
        throw new AssertionError("The owner question was not durably queued");
    }

    private static void awaitDecisionNotice(Context context, boolean expected) throws InterruptedException {
        NotificationManager notifications = context.getSystemService(NotificationManager.class);
        long deadline = android.os.SystemClock.elapsedRealtime() + 7_000;
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            boolean visible = false;
            for (var entry : notifications.getActiveNotifications()) {
                Notification notice = entry.getNotification();
                if (notice.extras.getCharSequence(Notification.EXTRA_TITLE, "").toString().endsWith(" 等待决定")) visible = true;
            }
            if (visible == expected) return;
            Thread.sleep(75);
        }
        throw new AssertionError(expected ? "Owner decision notification was not posted" : "Resolved decision retained its notification");
    }

    private static void awaitNotification(Context context, boolean expected) throws InterruptedException {
        long deadline = android.os.SystemClock.elapsedRealtime() + 8_000;
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            if ((runningNotice(context) != null) == expected) return;
            Thread.sleep(75);
        }
        throw new AssertionError(expected ? "Foreground notification was not visible" : "Foreground notification was not released");
    }

    private static Object call(Instrumentation instrumentation, AgentService.LocalBinder service,
                               String action, JSONObject input) throws Exception {
        var reply = new CompletableFuture<JSONObject>();
        instrumentation.runOnMainSync(() -> service.call(action, input, reply::complete));
        JSONObject result = reply.get(15, TimeUnit.SECONDS);
        assertEquals("", result.optString("error"));
        return result.opt("value");
    }

    private static JSONObject tool(String id, String code) throws Exception {
        return tool(id, "sandbox_code", new JSONObject().put("code", code));
    }

    private static JSONObject tool(String id, String name, JSONObject args) throws Exception {
        return new JSONObject().put("tool_calls", new JSONArray().put(new JSONObject()
                .put("id", id).put("type", "function").put("function", new JSONObject()
                        .put("name", name).put("arguments", args.toString()))));
    }

    private static void replyAfterRestart(ServerSocket server, String text, String toolId) throws Exception {
        reply(server, request -> {
            JSONArray messages = request.getJSONArray("messages");
            int results = 0;
            for (int i = 0; i < messages.length(); i++) {
                JSONObject message = messages.getJSONObject(i);
                if (!toolId.equals(message.optString("tool_call_id"))) continue;
                assertEquals("42", message.getString("content"));
                results++;
            }
            assertEquals(1, results);
            return new JSONObject().put("content", text);
        });
    }

    private static void reply(ServerSocket server, JSONObject message, String previous) throws Exception {
        reply(server, request -> {
            if (previous != null) assertEquals(previous, lastMessage(request).getString("content"));
            return message;
        });
    }

    private interface FixtureReply {
        JSONObject build(JSONObject request) throws Exception;
    }

    private static JSONObject lastMessage(JSONObject request) throws Exception {
        JSONArray history = request.getJSONArray("messages");
        return history.getJSONObject(history.length() - 1);
    }

    private static void reply(ServerSocket server, FixtureReply response) throws Exception {
        try (Socket socket = server.accept()) {
            socket.setSoTimeout(10_000);
            BufferedInputStream input = new BufferedInputStream(socket.getInputStream());
            JSONObject message = response.build(readRequest(input));
            byte[] body = new JSONObject().put("choices", new JSONArray().put(new JSONObject().put("message", message)
                    .put("finish_reason", message.has("tool_calls") ? "tool_calls" : "stop")))
                    .toString().getBytes(StandardCharsets.UTF_8);
            OutputStream output = socket.getOutputStream();
            output.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                    + body.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            output.write(body);
            output.flush();
        }
    }

    private static JSONObject readRequest(BufferedInputStream input) throws Exception {
        String line;
        int length = 0;
        while (!(line = line(input)).isEmpty()) {
            if (line.toLowerCase(java.util.Locale.ROOT).startsWith("content-length:")) {
                length = Integer.parseInt(line.substring(15).trim());
            }
        }
        byte[] bytes = new byte[length];
        new java.io.DataInputStream(input).readFully(bytes);
        return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
    }

    private static String line(BufferedInputStream input) throws IOException {
        var result = new StringBuilder();
        int next;
        while ((next = input.read()) != '\n') {
            if (next < 0) throw new IOException("Incomplete HTTP header");
            if (next != '\r') result.append((char) next);
        }
        return result.toString();
    }
}
