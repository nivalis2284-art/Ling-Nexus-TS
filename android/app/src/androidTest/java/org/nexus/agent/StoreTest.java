package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import android.content.Context;
import android.database.Cursor;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class StoreTest {
    private Context context;
    private Store store;

    @Before public void open() {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        context.deleteDatabase("android-store-test.sqlite3");
        store = new Store(context, "android-store-test");
    }

    @After public void close() {
        store.close();
        context.deleteDatabase("android-store-test.sqlite3");
    }

    @Test public void newestUsesAscendingResultsAndTreatsPrefixLiterally() throws Exception {
        store.set(new JSONArray()
                .put(new JSONArray().put("item%/01").put("one"))
                .put(new JSONArray().put("item%/03").put("three"))
                .put(new JSONArray().put("item%/02").put("two"))
                .put(new JSONArray().put("empty").put(""))
                .put(new JSONArray().put("nul").put("a\u0000b"))
                .put(new JSONArray().put("itemX/04").put("other")));
        assertEquals("", store.get("empty"));
        assertEquals("a\u0000b", store.get("nul"));
        JSONArray newest = store.list("item%/", 2L);
        assertEquals(2, newest.length());
        assertEquals("item%/02", newest.getJSONArray(0).getString(0));
        assertEquals("two", newest.getJSONArray(0).getString(1));
        assertEquals("item%/03", newest.getJSONArray(1).getString(0));
        assertEquals("three", newest.getJSONArray(1).getString(1));
        assertEquals(3, store.list("item%/", null).length());
        assertEquals(0, store.list("item%/", 0L).length());
    }

    @Test public void commitsLargeChunkedValuesInWalAndRollsBackFailedBatches() throws Exception {
        String chunk = new String(new char[480_000]).replace('\0', 'a');
        JSONArray batch = new JSONArray();
        for (int index = 0; index < 20; index++) batch.put(new JSONArray().put("part/" + index).put(chunk));
        store.set(batch);
        store.close();
        store = new Store(context, "android-store-test");
        assertEquals(chunk, store.get("part/19"));
        assertEquals(20, store.list("part/", null).length());
        try (Cursor cursor = store.getReadableDatabase().rawQuery("PRAGMA journal_mode", null)) {
            cursor.moveToFirst();
            assertEquals("wal", cursor.getString(0));
        }
        assertThrows(Exception.class, () -> store.set(new JSONArray()
                .put(new JSONArray().put("temporary").put("written"))
                .put("invalid")));
        assertNull(store.get("temporary"));
    }

    @Test public void readsOnlyTheRequestedHistoryRange() throws Exception {
        store.set(new JSONArray()
                .put(new JSONArray().put("history:main:00001").put("older"))
                .put(new JSONArray().put("history:main:00002").put("first"))
                .put(new JSONArray().put("history:main:00003").put("second"))
                .put(new JSONArray().put("history:main:00004").put("next page"))
                .put(new JSONArray().put("history:work:00002").put("other run")));
        JSONArray result = store.range("history:main:00002", "history:main:00004");
        assertEquals(2, result.length());
        assertEquals("first", result.getJSONArray(0).getString(1));
        assertEquals("second", result.getJSONArray(1).getString(1));
        assertEquals(0, store.range("history:main:00005", "history:main:00006").length());
    }

    @Test public void exportsReadableJsonLinesWithOriginalKeysAndValues() throws Exception {
        store.set(new JSONArray()
                .put(new JSONArray().put("plugin:identity").put("{\"name\":\"灵\"}"))
                .put(new JSONArray().put("attachment:part:0").put("first\nsecond")));
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        store.exportJsonl(output, () -> false);
        String[] lines = output.toString(StandardCharsets.UTF_8.name()).split("\n");
        assertEquals(4, lines.length);
        assertEquals("nexus-state-jsonl-v1", new JSONObject(lines[0]).getString("format"));
        JSONObject first = new JSONObject(lines[1]);
        assertEquals("attachment:part:0", first.getString("key"));
        assertEquals("first\nsecond", first.getString("value"));
        JSONObject second = new JSONObject(lines[2]);
        assertEquals("plugin:identity", second.getString("key"));
        assertEquals("{\"name\":\"灵\"}", second.getString("value"));
        JSONObject footer = new JSONObject(lines[3]);
        assertEquals("nexus-state-jsonl-v1", footer.getString("end"));
        assertEquals(2, footer.getInt("rows"));
    }

    @Test public void readsAndExportsSingleValueLargerThanCursorWindow() throws Exception {
        String padding = new String(new char[4_300_000]).replace('\0', 'z');
        String value = padding.substring(0, 131071) + "🌌" + padding.substring(131071);
        store.set(new JSONArray().put(new JSONArray().put("plugin:large").put(value)));
        store.close();
        store = new Store(context, "android-store-test");
        assertEquals(value, store.get("plugin:large"));
        assertEquals(value, store.list("plugin:", 1L).getJSONArray(0).getString(1));
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        store.exportJsonl(output, () -> false);
        JSONObject exported = new JSONObject(output.toString(StandardCharsets.UTF_8.name()).split("\n")[1]);
        assertEquals("plugin:large", exported.getString("key"));
        assertEquals(value, exported.getString("value"));
    }
    @Test public void restoresAnExportAtomicallyWithHistorySettingsAndPluginData() throws Exception {
        String main = new JSONObject().put("id", "main").put("scope", "main").put("status", "idle")
                .put("historyCount", 1).put("inbox", new JSONArray()).toString();
        String user = new JSONObject().put("role", "user").put("text", "备份历史").toString();
        String settings = new JSONObject().put("mode", "ask").put("mainModelId", "owner-model").toString();
        String plugin = new JSONObject().put("enabled", false).put("config", new JSONObject().put("title", "插件数据")).toString();
        JSONArray rows = new JSONArray()
                .put(new JSONArray().put("run:main").put(main))
                .put(new JSONArray().put("history:main:000000000000").put(user))
                .put(new JSONArray().put("settings").put(settings))
                .put(new JSONArray().put("plugin:owner-plugin").put(plugin))
                .put(new JSONArray().put("attachment:fixture:000").put("5bey5L+d5a2Y"));
        store.set(rows);
        ByteArrayOutputStream exported = new ByteArrayOutputStream();
        store.exportJsonl(exported, () -> false);
        byte[] valid = exported.toByteArray();
        store.set(new JSONArray().put(new JSONArray().put("later").put("discard")));
        assertThrows(Exception.class, () -> store.restoreJsonl(new ByteArrayInputStream(
                (new String(valid, StandardCharsets.UTF_8) + "{broken\n").getBytes(StandardCharsets.UTF_8)), () -> false));
        assertEquals("discard", store.get("later"));
        String verified = new String(valid, StandardCharsets.UTF_8);
        String truncated = verified.substring(0, verified.lastIndexOf("\n", verified.length() - 2) + 1);
        assertThrows(Exception.class, () -> store.restoreJsonl(new ByteArrayInputStream(
                truncated.getBytes(StandardCharsets.UTF_8)), () -> false));
        assertThrows(Exception.class, () -> store.restoreJsonl(new ByteArrayInputStream(
                verified.replace("插件数据", "插件改动").getBytes(StandardCharsets.UTF_8)), () -> false));
        assertEquals("discard", store.get("later"));
        assertEquals(5, store.restoreJsonl(new ByteArrayInputStream(valid), () -> false));
        assertNull(store.get("later"));
        for (int index = 0; index < rows.length(); index++) {
            JSONArray row = rows.getJSONArray(index);
            assertEquals(row.getString(1), store.get(row.getString(0)));
        }
        String legacy = truncated.substring(truncated.indexOf('\n') + 1);
        assertThrows(Store.UnverifiedBackup.class, () -> store.restoreJsonl(
                new ByteArrayInputStream(legacy.getBytes(StandardCharsets.UTF_8)), () -> false, false));
        assertEquals(settings, store.get("settings"));
        assertEquals(5, store.restoreJsonl(new ByteArrayInputStream(legacy.getBytes(StandardCharsets.UTF_8)), () -> false));
    }

    @Test public void credentialsAreOptInAndRestoredAtomicallyWithState() throws Exception {
        try (Store credentials = new Store(context, "android-store-test", "credentials")) {
            String main = new JSONObject().put("id", "main").put("scope", "main")
                    .put("historyCount", 0).put("inbox", new JSONArray()).toString();
            String provider = new JSONObject().put("secretRef", "provider-key").toString();
            String plugin = new JSONObject().put("secretRefs", new JSONObject().put("token", "plugin-key")).toString();
            String large = "z".repeat(8 * 1024 * 1024 + 1);
            store.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                    .put(new JSONArray().put("provider:p").put(provider))
                    .put(new JSONArray().put("plugin:p").put(plugin))
                    .put(new JSONArray().put("large").put(large)));
            credentials.set(new JSONArray().put(new JSONArray().put("provider-key").put("secret-1"))
                    .put(new JSONArray().put("plugin-key").put("secret-2")));
            ByteArrayOutputStream plain = new ByteArrayOutputStream();
            store.exportJsonl(plain, () -> false);
            assertTrue(!plain.toString(StandardCharsets.UTF_8.name()).contains("secret-1"));
            ByteArrayOutputStream complete = new ByteArrayOutputStream();
            store.exportJsonl(complete, true, () -> false);
            store.set(new JSONArray().put(new JSONArray().put("later").put("keep on failure")));
            credentials.set(new JSONArray().put(new JSONArray().put("provider-key").put("current")));
            byte[] truncated = java.util.Arrays.copyOf(complete.toByteArray(), complete.size() - 10);
            assertThrows(IOException.class, () -> store.restoreJsonl(new ByteArrayInputStream(truncated), () -> false, false));
            assertEquals("keep on failure", store.get("later"));
            assertEquals("current", credentials.get("provider-key"));
            store.restoreJsonl(new ByteArrayInputStream(complete.toByteArray()), () -> false, false);
            assertEquals(large, store.get("large"));
            assertEquals("secret-1", credentials.get("provider-key"));
            assertEquals("secret-2", credentials.get("plugin-key"));
            store.restoreJsonl(new ByteArrayInputStream(plain.toByteArray()), () -> false, false);
            assertNull(credentials.get("provider-key"));
            assertEquals(provider, store.get("provider:p"));
            assertEquals(plugin, store.get("plugin:p"));
        }
    }

    @Test public void credentialFreeBackupStripsKnownUrlSecretsAndKeepsOrdinaryQuery() throws Exception {
        String endpoint = "https://owner:pass@example.com/v1?region=hk&api%5Fkey=secret-value&TOKEN=secret-token&X-Amz-Signature=secret-signature&version=2";
        JSONObject provider = new JSONObject().put("provider", new JSONObject().put("baseUrl", endpoint));
        JSONObject model = new JSONObject().put("profile", new JSONObject().put("baseUrl", endpoint));
        JSONObject embedding = new JSONObject().put("profile", new JSONObject().put("baseUrl", endpoint));
        String main = new JSONObject().put("id", "main").put("scope", "main").put("historyCount", 0)
                .put("inbox", new JSONArray()).toString();
        store.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                .put(new JSONArray().put("provider:p").put(provider.toString()))
                .put(new JSONArray().put("model:m").put(model.toString()))
                .put(new JSONArray().put("embedding:e").put(embedding.toString())));
        ByteArrayOutputStream plain = new ByteArrayOutputStream();
        store.exportJsonl(plain, false, () -> false);
        ByteArrayOutputStream complete = new ByteArrayOutputStream();
        store.exportJsonl(complete, true, () -> false);
        assertTrue(complete.toString(StandardCharsets.UTF_8.name()).contains("secret-value"));
        assertTrue(!plain.toString(StandardCharsets.UTF_8.name()).contains("secret-value"));
        assertTrue(!plain.toString(StandardCharsets.UTF_8.name()).contains("secret-token"));
        assertTrue(!plain.toString(StandardCharsets.UTF_8.name()).contains("secret-signature"));
        store.restoreJsonl(new ByteArrayInputStream(plain.toByteArray()), () -> false);
        for (String[] entry : new String[][]{{"provider:p", "provider"}, {"model:m", "profile"}, {"embedding:e", "profile"}}) {
            String restored = new JSONObject(store.get(entry[0])).getJSONObject(entry[1]).getString("baseUrl");
            assertEquals("https://example.com/v1?region=hk&version=2", restored);
        }
        store.restoreJsonl(new ByteArrayInputStream(complete.toByteArray()), () -> false);
        assertEquals(endpoint, new JSONObject(store.get("provider:p")).getJSONObject("provider").getString("baseUrl"));
    }

    @Test public void stateAndCredentialsShareOneDatabaseConnectionPool() {
        Store state = Store.shared(context, "state");
        Store credentials = Store.shared(context, "secrets");
        assertSame(state.getReadableDatabase(), credentials.getReadableDatabase());
    }

    @Test public void migratesExistingCredentialsOnlyOnce() throws Exception {
        java.io.File legacyFile = new java.io.File(context.getCacheDir(), "store-migration-" + java.util.UUID.randomUUID());
        Context isolated = new android.content.ContextWrapper(context) {
            @Override public java.io.File getDatabasePath(String ignored) { return legacyFile; }
        };
        try (android.database.sqlite.SQLiteDatabase legacy = android.database.sqlite.SQLiteDatabase.openOrCreateDatabase(
                legacyFile, null)) {
            legacy.execSQL("CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
            legacy.execSQL("INSERT OR REPLACE INTO entries VALUES ('legacy', 'migrated')");
        }
        try (Store credentials = new Store(context, "android-store-test", "credentials")) {
            credentials.migrateSecrets(isolated);
            assertEquals("migrated", credentials.get("legacy"));
            assertFalse(legacyFile.exists());
            java.io.File wal = new java.io.File(legacyFile.getPath() + "-wal");
            java.io.File shm = new java.io.File(legacyFile.getPath() + "-shm");
            assertTrue(wal.createNewFile());
            assertTrue(shm.createNewFile());
            credentials.set(new JSONArray().put(new JSONArray().put("legacy").put(JSONObject.NULL)));
            credentials.migrateSecrets(isolated);
            assertFalse(wal.exists());
            assertFalse(shm.exists());
            assertNull(credentials.get("legacy"));
        } finally { legacyFile.delete(); }
    }

    @Test public void closeFailureLeavesOriginalDataAndAllowsAnotherRestore() throws Exception {
        String main = new JSONObject().put("id", "main").put("scope", "main").put("status", "idle")
                .put("historyCount", 0).put("inbox", new JSONArray()).toString();
        store.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                .put(new JSONArray().put("fixture").put("backup value")));
        ByteArrayOutputStream backup = new ByteArrayOutputStream();
        store.exportJsonl(backup, () -> false);
        store.set(new JSONArray().put(new JSONArray().put("fixture").put("original data")));
        byte[] data = backup.toByteArray();
        IOException failure = assertThrows(IOException.class, () -> store.restoreJsonl(new ByteArrayInputStream(data) {
            @Override public void close() throws IOException { throw new IOException("input close failed"); }
        }, () -> false));
        assertEquals("input close failed", failure.getMessage());
        assertEquals("original data", store.get("fixture"));
        assertEquals(2, store.restoreJsonl(new ByteArrayInputStream(data), () -> false));
        assertEquals("backup value", store.get("fixture"));
    }

    @Test public void entityDatabasesArePooledDeletedAndRestoredIndependently() throws Exception {
        String suffix = Long.toString(System.nanoTime());
        String alice = Store.entityDatabase("store-a-" + suffix);
        String bona = Store.entityDatabase("store-b-" + suffix);
        Store global = Store.shared(context, "shared");
        Store credentials = Store.shared(context, "shared-secrets");
        assertSame(global.getReadableDatabase(), credentials.getReadableDatabase());
        Store a = Store.shared(context, alice);
        Store b = Store.shared(context, bona);
        assertSame(a, Store.shared(context, alice));
        String modelKey = "model:entity-test-" + suffix;
        String secretKey = "provider:entity-test-" + suffix;
        String main = new JSONObject().put("id", "main").put("scope", "main")
                .put("historyCount", 0).put("inbox", new JSONArray()).toString();
        try {
            a.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                    .put(new JSONArray().put("settings").put("alice"))
                    .put(new JSONArray().put("plugindata:fixture:doc").put("42"))
                    .put(new JSONArray().put("extensions:vector:fixture:doc").put("[1,0]"))
                    .put(new JSONArray().put("extensions:slot:test").put("\"fixture\""))
                    .put(new JSONArray().put("plugin:fixture").put("{\"secretRefs\":{\"token\":\"plugin:fixture\"}}"))
                    .put(new JSONArray().put("plugin-secret:plugin:fixture").put("private-alice")));
            b.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                    .put(new JSONArray().put("plugin:fixture").put("{\"secretRefs\":{\"token\":\"plugin:b-key\"}}"))
                    .put(new JSONArray().put("plugin-secret:plugin:b-key").put("fake-current-token"))
                    .put(new JSONArray().put("settings").put("bona")));
            global.set(new JSONArray().put(new JSONArray().put(modelKey).put("{\"profile\":{}}")));
            credentials.set(new JSONArray().put(new JSONArray().put(secretKey).put("private-shared")));
            assertNull(b.get("plugin-secret:plugin:fixture"));
            assertNull(a.get(modelKey));
            assertNull(b.get(modelKey));
            ByteArrayOutputStream plain = new ByteArrayOutputStream();
            a.exportJsonl(plain, false, () -> false, global);
            assertFalse(plain.toString("UTF-8").contains("private-"));
            assertFalse(plain.toString("UTF-8").contains(modelKey));
            ByteArrayOutputStream complete = new ByteArrayOutputStream();
            a.exportJsonl(complete, true, () -> false, global);
            assertTrue(complete.toString("UTF-8").contains("private-alice"));
            assertTrue(complete.toString("UTF-8").contains("private-shared"));
            b.restoreJsonl(new ByteArrayInputStream(plain.toByteArray()), () -> false, false, global);
            String currentRef = new JSONObject(b.get("plugin:fixture")).getJSONObject("secretRefs").getString("token");
            assertEquals("fake-current-token", b.get("plugin-secret:" + currentRef));
            assertEquals("\"fixture\"", b.get("extensions:slot:test"));
            assertEquals("42", b.get("plugindata:fixture:doc"));
            assertEquals("[1,0]", b.get("extensions:vector:fixture:doc"));
            assertEquals("alice", b.get("settings"));
            assertEquals("private-alice", a.get("plugin-secret:plugin:fixture"));
            assertNull(b.get("plugin-secret:plugin:fixture"));
            assertEquals("private-shared", credentials.get(secretKey));
            Store.deletePooled(context, alice);
            for (String offset : new String[]{"", "-wal", "-shm", "-journal"}) {
                assertFalse(context.getDatabasePath(alice + ".sqlite3" + offset).exists());
            }
            assertEquals("alice", b.get("settings"));
            b.restoreJsonl(new ByteArrayInputStream(complete.toByteArray()), () -> false, false, global);
            assertEquals("private-alice", b.get("plugin-secret:plugin:fixture"));
        } finally {
            Store.deletePooled(context, alice);
            Store.deletePooled(context, bona);
            global.set(new JSONArray().put(new JSONArray().put(modelKey).put(JSONObject.NULL)));
            credentials.set(new JSONArray().put(new JSONArray().put(secretKey).put(JSONObject.NULL)));
        }
    }

    @Test public void entityRestoreWriteErrorsLeaveBothFilesUnchangedAfterReopen() throws Exception {
        String entity = "fixture-entity-" + System.nanoTime();
        String shared = "fixture-shared-" + System.nanoTime();
        String history = "history:main:000000000000";
        String main = "{\"id\":\"main\",\"scope\":\"main\",\"inbox\":[],\"historyCount\":1}";
        try {
            ByteArrayOutputStream backup = new ByteArrayOutputStream();
            try (Store local = new Store(context, entity); Store global = new Store(context, shared);
                 Store keys = new Store(context, shared, "credentials")) {
                local.set(new JSONArray().put(new JSONArray().put("run:main").put(main))
                        .put(new JSONArray().put(history).put("backup history")));
                global.set(new JSONArray().put(new JSONArray().put("model:test").put("backup model")));
                keys.set(new JSONArray().put(new JSONArray().put("provider:test").put("fake-backup-key")));
                local.exportJsonl(backup, true, () -> false, global);
                local.set(new JSONArray().put(new JSONArray().put(history).put("original history")));
                global.set(new JSONArray().put(new JSONArray().put("model:test").put("original model")));
                keys.set(new JSONArray().put(new JSONArray().put("provider:test").put("fake-original-key")));
                String forged = backup.toString("UTF-8").replace("\"includeCredentials\":true", "\"includeCredentials\":false");
                assertThrows(java.io.IOException.class, () -> local.restoreJsonl(
                        new ByteArrayInputStream(forged.getBytes(StandardCharsets.UTF_8)), () -> false, false, global));
                assertEquals("fake-original-key", keys.get("provider:test"));
                assertEquals("original history", local.get(history));
            }
            for (String[] stage : new String[][]{{entity, "entries", history}, {shared, "entries", "model:test"},
                    {shared, "credentials", "provider:test"}}) {
                try (Store local = new Store(context, entity); Store global = new Store(context, shared);
                     Store failing = new Store(context, stage[0])) {
                    var db = failing.getReadableDatabase();
                    db.execSQL("CREATE TRIGGER refuse_write BEFORE INSERT ON " + stage[1] + " WHEN NEW.key = '" + stage[2]
                            + "' BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END");
                    Throwable error = assertThrows(Exception.class, () -> local.restoreJsonl(
                            new ByteArrayInputStream(backup.toByteArray()), () -> false, false, global));
                    while (error.getCause() != null) error = error.getCause();
                    assertTrue(error.toString(), error.toString().contains("fixture write refused"));
                    db.execSQL("DROP TRIGGER refuse_write");
                }
                try (Store local = new Store(context, entity); Store global = new Store(context, shared);
                     Store keys = new Store(context, shared, "credentials")) {
                    assertEquals("original history", local.get(history));
                    assertEquals("original model", global.get("model:test"));
                    assertEquals("fake-original-key", keys.get("provider:test"));
                }
            }
            try (Store local = new Store(context, entity); Store global = new Store(context, shared)) {
                assertEquals(4, local.restoreJsonl(new ByteArrayInputStream(backup.toByteArray()), () -> false, false, global));
            }
            try (Store local = new Store(context, entity); Store global = new Store(context, shared);
                 Store keys = new Store(context, shared, "credentials")) {
                assertEquals("backup history", local.get(history));
                assertEquals("backup model", global.get("model:test"));
                assertEquals("fake-backup-key", keys.get("provider:test"));
            }
        } finally {
            context.deleteDatabase(entity + ".sqlite3");
            context.deleteDatabase(shared + ".sqlite3");
        }
    }

}
