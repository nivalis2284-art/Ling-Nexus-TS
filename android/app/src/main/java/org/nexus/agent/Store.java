package org.nexus.agent;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.os.Build;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.BooleanSupplier;
import okhttp3.HttpUrl;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/** Pooled connections for shared infrastructure and individually stored entity state. */
final class Store implements AutoCloseable {
    private static final String BACKUP_FORMAT = "nexus-state-jsonl-v1";
    private static final int VALUE_CHUNK = 128 * 1024;
    private static final String VALUE_COLUMNS = "length(CAST(value AS BLOB)), substr(CAST(value AS BLOB), 1, "
            + VALUE_CHUNK + ")";

    private static final java.util.Map<String, Store> SHARED = new java.util.HashMap<>();

    private final SQLiteOpenHelper helper;
    private final String table;

    static synchronized Store shared(Context context, String name) {
        Store store = SHARED.get(name);
        if (store != null) return store;
        Context app = context.getApplicationContext();
        if (name.equals("secrets")) {
            store = new Store(shared(app, "state").helper, "credentials");
            store.migrateSecrets(app);
        } else if (name.equals("shared-secrets")) {
            store = new Store(shared(app, "shared").helper, "credentials");
        } else {
            store = new Store(app, name);
        }
        SHARED.put(name, store);
        return store;
    }

    static String entityDatabase(String id) {
        if (!id.matches("[a-z0-9-]+")) throw new IllegalArgumentException("无效的个体 ID");
        return "entity_" + id;
    }

    static synchronized void closePooled(String name) {
        Store store = SHARED.remove(name);
        if (name.equals("state")) SHARED.remove("secrets");
        if (store != null) store.close();
    }

    static synchronized void deletePooled(Context context, String name) {
        closePooled(name);
        File file = context.getDatabasePath(name + ".sqlite3");
        boolean existed = file.exists();
        if (!SQLiteDatabase.deleteDatabase(file) && existed) {
            throw new IllegalStateException("无法删除数据库");
        }
    }

    private JSONObject registry() {
        String value = get("entities:registry");
        if (value == null) return new JSONObject();
        try { return new JSONObject(value); }
        catch (JSONException damaged) { return new JSONObject(); }
    }

    static String activeEntityId(Context context) {
        JSONObject registry = shared(context, "shared").registry();
        return registry.isNull("activeId") ? "" : registry.optString("activeId", "");
    }

    static synchronized int restoreActive(Context context, String expectedId, InputStream input,
                                          BooleanSupplier cancelled, boolean allowUnverified) throws IOException, JSONException {
        Store infrastructure = shared(context, "shared");
        String active = activeEntityId(context);
        if (!expectedId.isEmpty() && !expectedId.equals(active)) throw new IOException("个体已切换，请重新选择备份");
        JSONObject recovery = null;
        if (active.isEmpty()) {
            active = java.util.UUID.randomUUID().toString();
            recovery = infrastructure.registry().put("activeId", active);
        }
        String database = entityDatabase(active);
        try {
            return shared(context, database).restoreJsonl(input, cancelled, allowUnverified, infrastructure, recovery, database);
        } catch (IOException | JSONException | RuntimeException error) {
            if (recovery != null) deletePooled(context, database);
            throw error;
        } finally { closePooled(database); }
    }

    static synchronized void finishRestore(Context context, boolean rollback) {
        SQLiteDatabase shared = shared(context, "shared").getReadableDatabase();
        try (Cursor cursor = shared.rawQuery(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'restore_pending'", null)) {
            if (!cursor.moveToFirst()) return;
        }
        String name;
        boolean created;
        try (Cursor cursor = shared.rawQuery("SELECT database_name, created FROM restore_pending", null)) {
            if (!cursor.moveToFirst()) throw new IllegalStateException("恢复记录不完整");
            name = cursor.getString(0);
            created = cursor.getInt(1) != 0;
        }
        if (!name.startsWith("entity_") || !entityDatabase(name.substring(7)).equals(name)) {
            throw new IllegalStateException("恢复记录中的个体无效");
        }
        if (!rollback) {
            shared.beginTransaction();
            try {
                dropRestoreTables(shared, "main.");
                shared.setTransactionSuccessful();
            } finally { shared.endTransaction(); }
            return;
        }
        // Keep the recovery tables until the original entity has been committed back.
        try {
            SQLiteDatabase entity = shared(context, name).getReadableDatabase();
            try (SQLiteDatabase database = SQLiteDatabase.create(null)) {
                database.execSQL("ATTACH DATABASE ? AS entity", new Object[]{entity.getPath()});
                database.execSQL("ATTACH DATABASE ? AS shared", new Object[]{shared.getPath()});
                database.beginTransaction();
                try {
                    for (String table : new String[]{"entries", "credentials"}) {
                        database.execSQL("DELETE FROM entity." + table);
                        database.execSQL("INSERT INTO entity." + table + " SELECT key, value FROM shared.restore_entity_" + table);
                    }
                    database.setTransactionSuccessful();
                } finally { database.endTransaction(); }
            }
        } finally { closePooled(name); }
        if (created) deletePooled(context, name);
        shared.beginTransaction();
        try {
            for (String table : new String[]{"entries", "credentials"}) {
                shared.execSQL("DELETE FROM " + table);
                shared.execSQL("INSERT INTO " + table + " SELECT key, value FROM restore_shared_" + table);
            }
            dropRestoreTables(shared, "main.");
            shared.setTransactionSuccessful();
        } finally { shared.endTransaction(); }
    }

    private static void rememberRestore(SQLiteDatabase database, String name, boolean created) {
        database.execSQL("CREATE TABLE shared.restore_pending (database_name TEXT NOT NULL, created INTEGER NOT NULL)");
        database.execSQL("INSERT INTO shared.restore_pending VALUES (?, ?)", new Object[]{name, created ? 1 : 0});
        for (String table : new String[]{"entries", "credentials"}) {
            database.execSQL("CREATE TABLE shared.restore_entity_" + table + " AS SELECT key, value FROM entity." + table);
            database.execSQL("CREATE TABLE shared.restore_shared_" + table + " AS SELECT key, value FROM shared." + table);
        }
    }

    private static void dropRestoreTables(SQLiteDatabase database, String schema) {
        for (String table : new String[]{"restore_entity_entries", "restore_entity_credentials",
                "restore_shared_entries", "restore_shared_credentials", "restore_pending"}) {
            database.execSQL("DROP TABLE " + schema + table);
        }
    }

    Store(Context context, String name) { this(context, name, "entries"); }

    Store(Context context, String name, String table) {
        this(new Helper(context, name), table);
    }

    private Store(SQLiteOpenHelper helper, String table) {
        this.helper = helper;
        this.table = table;
    }

    @Override public void close() { helper.close(); }

    SQLiteDatabase getReadableDatabase() { return helper.getReadableDatabase(); }

    private static final class Helper extends SQLiteOpenHelper {
        Helper(Context context, String name) {
            super(context, name + ".sqlite3", null, 1);
            setWriteAheadLoggingEnabled(true);
        }

        @Override public void onCreate(SQLiteDatabase database) { createTables(database); }

        @Override public void onOpen(SQLiteDatabase database) {
            super.onOpen(database);
            createTables(database);
        }

        @Override public void onUpgrade(SQLiteDatabase database, int oldVersion, int newVersion) {
            throw new IllegalStateException("Unexpected database version");
        }
    }

    private static void createTables(SQLiteDatabase database) {
        database.execSQL("CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
        database.execSQL("CREATE TABLE IF NOT EXISTS credentials (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
        database.execSQL("CREATE TABLE IF NOT EXISTS native_metadata (key TEXT PRIMARY KEY NOT NULL)");
    }

    void migrateSecrets(Context context) {
        File oldFile = context.getDatabasePath("secrets.sqlite3");
        SQLiteDatabase database = helper.getWritableDatabase();
        database.beginTransaction();
        try {
            boolean migrated;
            try (Cursor cursor = database.rawQuery("SELECT 1 FROM native_metadata WHERE key = 'credentials-migrated'", null)) {
                migrated = cursor.moveToFirst();
            }
            if (!migrated) {
                if (oldFile.isFile()) {
                    try (SQLiteDatabase old = SQLiteDatabase.openDatabase(oldFile.getPath(), null, SQLiteDatabase.OPEN_READONLY);
                         Cursor cursor = old.rawQuery("SELECT key, " + VALUE_COLUMNS + " FROM entries", null)) {
                        while (cursor.moveToNext()) {
                            String key = cursor.getString(0);
                            database.execSQL("INSERT OR IGNORE INTO credentials(key, value) VALUES (?, ?)",
                                    new Object[]{key, readValue(old, "entries", key, cursor, 1)});
                        }
                    }
                }
                database.execSQL("INSERT INTO native_metadata(key) VALUES ('credentials-migrated')");
            }
            database.setTransactionSuccessful();
        } finally {
            database.endTransaction();
        }
        SQLiteDatabase.deleteDatabase(oldFile);
    }

    String get(String key) {
        JSONArray result = rows("SELECT key, " + VALUE_COLUMNS + " FROM " + table + " WHERE key = ?",
                new String[]{key}, false);
        return result.length() == 0 ? null : result.optJSONArray(0).optString(1);
    }

    JSONArray list(String prefix, Long newest) {
        return list(prefix, newest, null);
    }

    JSONArray list(String prefix, Long newest, String before) {
        String upper = before == null ? prefix + new String(Character.toChars(0x10ffff)) : before;
        String sql = "SELECT key, " + VALUE_COLUMNS + " FROM " + table + " WHERE key >= ? AND key < ? "
                + "AND substr(key, 1, length(?)) = ? ORDER BY key "
                + (newest == null ? "ASC" : "DESC LIMIT ?");
        String[] arguments = newest == null
                ? new String[]{prefix, upper, prefix, prefix}
                : new String[]{prefix, upper, prefix, prefix, newest.toString()};
        return rows(sql, arguments, newest != null);
    }

    JSONArray range(String start, String end) {
        return rows("SELECT key, " + VALUE_COLUMNS + " FROM " + table + " WHERE key >= ? AND key < ? ORDER BY key",
                new String[]{start, end}, false);
    }

    private JSONArray rows(String sql, String[] arguments, boolean reverse) {
        List<JSONArray> rows = new ArrayList<>();
        SQLiteDatabase database = getReadableDatabase();
        beginRead(database);
        try (Cursor cursor = database.rawQuery(sql, arguments)) {
            while (cursor.moveToNext()) {
                String key = cursor.getString(0);
                rows.add(new JSONArray().put(key).put(readValue(database, table, key, cursor, 1)));
            }
            database.setTransactionSuccessful();
        } finally {
            database.endTransaction();
        }
        if (reverse) Collections.reverse(rows);
        JSONArray result = new JSONArray();
        for (JSONArray row : rows) result.put(row);
        return result;
    }

    void set(JSONArray entries) throws JSONException {
        SQLiteDatabase database = helper.getWritableDatabase();
        database.beginTransaction();
        try {
            for (int index = 0; index < entries.length(); index++) {
                JSONArray entry = entries.getJSONArray(index);
                String key = entry.getString(0);
                if (entry.isNull(1)) {
                    database.execSQL("DELETE FROM " + table + " WHERE key = ?", new Object[]{key});
                } else {
                    database.execSQL("INSERT OR REPLACE INTO " + table + "(key, value) VALUES (?, ?)",
                            new Object[]{key, entry.getString(1)});
                }
            }
            database.setTransactionSuccessful();
        } finally {
            database.endTransaction();
        }
    }

    void exportJsonl(OutputStream output, BooleanSupplier cancelled) throws IOException, JSONException {
        exportJsonl(output, false, cancelled);
    }

    void exportJsonl(OutputStream output, boolean includeCredentials, BooleanSupplier cancelled) throws IOException, JSONException {
        exportJsonl(output, includeCredentials, cancelled, null);
    }

    void exportJsonl(OutputStream output, boolean includeCredentials, BooleanSupplier cancelled, Store infrastructure)
            throws IOException, JSONException {
        SQLiteDatabase database = helper.getWritableDatabase();
        beginRead(database);
        try {
            BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(output, StandardCharsets.UTF_8));
            JSONObject header = new JSONObject().put("format", BACKUP_FORMAT);
            if (includeCredentials) header.put("includeCredentials", true);
            writer.write(header.toString());
            writer.write('\n');
            MessageDigest digest = backupDigest();
            int rows = writeRows(database, "entries", writer, digest, cancelled, includeCredentials, null, false, infrastructure != null);
            if (includeCredentials) {
                if (infrastructure == null) {
                    rows += writeRows(database, "credentials", writer, digest, cancelled, true, "secrets", false, false);
                } else {
                    SQLiteDatabase global = infrastructure.getReadableDatabase();
                    beginRead(global);
                    try {
                        rows += writeRows(global, "entries", writer, digest, cancelled, true, "shared", true, true);
                        rows += writeRows(global, "credentials", writer, digest, cancelled, true, "secrets", true, true);
                        global.setTransactionSuccessful();
                    } finally {
                        global.endTransaction();
                    }
                }
            }
            if (cancelled.getAsBoolean()) throw new IOException("Export cancelled");
            writer.write(new JSONObject().put("end", BACKUP_FORMAT).put("rows", rows).put("sha256", hex(digest.digest())).toString());
            writer.write('\n');
            writer.flush();
            database.setTransactionSuccessful();
        } finally {
            database.endTransaction();
        }
    }

    private int writeRows(SQLiteDatabase database, String table, BufferedWriter writer, MessageDigest digest,
                          BooleanSupplier cancelled, boolean includeCredentials, String target, boolean modelsOnly, boolean entityBackup) throws IOException, JSONException {
        int rows = 0;
        try (Cursor cursor = database.rawQuery("SELECT key, " + VALUE_COLUMNS + " FROM " + table + " ORDER BY key", null)) {
            while (cursor.moveToNext()) {
                if (cancelled.getAsBoolean()) throw new IOException("Export cancelled");
                String key = cursor.getString(0);
                if (modelsOnly && !isModelKey(key)) continue;
                if (entityBackup && !includeCredentials && key.startsWith("plugin-secret:")) continue;
                String value = readValue(database, table, key, cursor, 1);
                if (!includeCredentials) value = withoutUrlCredentials(key, value);
                JSONObject row = new JSONObject().put("key", key).put("value", value);
                if (target != null) row.put("database", target);
                String line = row.toString();
                writer.write(line);
                writer.write('\n');
                hashLine(digest, line);
                rows++;
            }
        }
        return rows;
    }

    private static boolean isModelKey(String key) {
        return key.startsWith("provider:") || key.startsWith("model:") || key.startsWith("embedding:");
    }

    private static boolean isSharedKey(String key) {
        return isModelKey(key) || key.startsWith("entities:") || key.startsWith("project:") || key.startsWith("frontend:")
                || key.equals("projects.initialized") || key.equals("desktop:mcp") || key.equals("desktop:frontend");
    }

    private static String withoutUrlCredentials(String key, String value) throws IOException, JSONException {
        if (!(key.startsWith("provider:") || key.startsWith("model:") || key.startsWith("embedding:"))) return value;
        JSONObject record = new JSONObject(value);
        JSONObject connection = record.optJSONObject(key.startsWith("provider:") ? "provider" : "profile");
        if (connection == null) connection = record;
        if (!(connection.opt("baseUrl") instanceof String)) return value;
        HttpUrl url = HttpUrl.parse(connection.getString("baseUrl"));
        if (url == null) throw new IOException("无法从无效的服务地址中移除凭据");
        HttpUrl.Builder sanitized = url.newBuilder().username("").password("").query(null);
        boolean changed = !url.username().isEmpty() || !url.password().isEmpty();
        String[] encoded = url.encodedQuery() == null ? new String[0] : url.encodedQuery().split("&", -1);
        for (int index = 0; index < encoded.length; index++) {
            String name = url.queryParameterName(index);
            if (name.matches("(?i)^(api[_-]?key|key|token|access[_-]?token|secret|client[_-]?secret|password|sig(?:nature)?|x-amz-signature)$")) {
                changed = true;
            } else {
                int equals = encoded[index].indexOf('=');
                sanitized.addEncodedQueryParameter(equals < 0 ? encoded[index] : encoded[index].substring(0, equals),
                        equals < 0 ? null : encoded[index].substring(equals + 1));
            }
        }
        if (!changed) return value;
        connection.put("baseUrl", sanitized.build().toString());
        return record.toString();
    }

    int restoreJsonl(InputStream input, BooleanSupplier cancelled) throws IOException, JSONException {
        return restoreJsonl(input, cancelled, true);
    }

    static final class UnverifiedBackup extends IOException {}

    int restoreJsonl(InputStream input, BooleanSupplier cancelled, boolean allowUnverified)
            throws IOException, JSONException {
        return restoreJsonl(input, cancelled, allowUnverified, null);
    }

    int restoreJsonl(InputStream input, BooleanSupplier cancelled, boolean allowUnverified, Store infrastructure)
            throws IOException, JSONException {
        return restoreJsonl(input, cancelled, allowUnverified, infrastructure, null, null);
    }

    private int restoreJsonl(InputStream input, BooleanSupplier cancelled, boolean allowUnverified,
                             Store infrastructure, JSONObject recovery, String pendingDatabase) throws IOException, JSONException {
        SQLiteDatabase entity = helper.getWritableDatabase();
        if (infrastructure == null) return restoreTransaction(entity, input, cancelled, allowUnverified, false, null);
        // The dedicated connection attaches both files without changing the pooled WAL connections.
        try (SQLiteDatabase database = SQLiteDatabase.create(null)) {
            database.execSQL("ATTACH DATABASE ? AS entity", new Object[]{entity.getPath()});
            database.execSQL("ATTACH DATABASE ? AS shared", new Object[]{infrastructure.getReadableDatabase().getPath()});
            if (pendingDatabase != null) {
                // Commit recovery first: attached WAL databases are not crash-atomic together.
                database.beginTransaction();
                try {
                    rememberRestore(database, pendingDatabase, recovery != null);
                    database.setTransactionSuccessful();
                } finally { database.endTransaction(); }
            }
            return restoreTransaction(database, input, cancelled, allowUnverified, true, recovery);
        }
    }

    private static int restoreTransaction(SQLiteDatabase database, InputStream input, BooleanSupplier cancelled,
                                          boolean allowUnverified, boolean entityBackup, JSONObject recovery) throws IOException, JSONException {
        database.beginTransaction();
        try {
            int rows;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8.newDecoder()))) {
                rows = readBackup(database, reader, cancelled, allowUnverified, entityBackup, recovery);
            }
            if (cancelled.getAsBoolean()) throw new IOException("恢复已取消");
            database.setTransactionSuccessful();
            return rows;
        } finally {
            database.endTransaction();
        }
    }

    private static int readBackup(SQLiteDatabase database, BufferedReader reader, BooleanSupplier cancelled,
                                  boolean allowUnverified, boolean entityBackup, JSONObject recovery) throws IOException, JSONException {
        String schema = entityBackup ? "entity." : "main.";
        String entries = schema + "entries";
        Map<String, String> config = new LinkedHashMap<>();
        Map<String, String> credentials = new LinkedHashMap<>();
        int rows = 0;
        int lineNumber = 0;
        boolean firstRecord = true;
        boolean verifiedFormat = false;
        boolean ended = false;
        boolean includeCredentials = false;
        MessageDigest digest = backupDigest();
        JSONObject mainRun = null;
        for (String line; (line = reader.readLine()) != null;) {
            if (cancelled.getAsBoolean()) throw new IOException("恢复已取消");
            if (++lineNumber == 1 && line.startsWith("\uFEFF")) line = line.substring(1);
            if (line.trim().isEmpty() && !verifiedFormat) continue;
            try {
                JSONTokener json = new JSONTokener(line);
                Object parsed = json.nextValue();
                if (!(parsed instanceof JSONObject) || json.nextClean() != 0) throw new JSONException("需要 JSON 对象");
                JSONObject record = (JSONObject) parsed;
                if (firstRecord) {
                    firstRecord = false;
                    verifiedFormat = lineNumber == 1 && record.has("format");
                    if (verifiedFormat && !BACKUP_FORMAT.equals(record.getString("format"))) throw new JSONException("备份格式版本不支持");
                    includeCredentials = verifiedFormat && Boolean.TRUE.equals(record.opt("includeCredentials"));
                    if (entityBackup && verifiedFormat && !includeCredentials) {
                        database.execSQL("CREATE TEMP TABLE prior_plugins AS SELECT key, value FROM entity.entries WHERE key GLOB 'plugin:*'");
                        database.delete(entries, "key NOT GLOB 'plugin-secret:*'", null);
                    } else {
                        database.delete(entries, null, null);
                    }
                    database.delete(schema + "credentials", null, null);
                    if (verifiedFormat) continue;
                }
                if (!verifiedFormat && !allowUnverified) throw new UnverifiedBackup();
                if (ended) throw new JSONException("备份结束记录后还有数据");
                if (record.has("end")) {
                    if (!verifiedFormat || !BACKUP_FORMAT.equals(record.getString("end"))
                            || record.getInt("rows") != rows || !hex(digest.digest()).equals(record.getString("sha256"))) {
                        throw new JSONException("备份校验失败");
                    }
                    ended = true;
                    continue;
                }
                if (!(record.opt("key") instanceof String) || !(record.opt("value") instanceof String)) {
                    throw new JSONException("键和值须为字符串");
                }
                String key = record.getString("key");
                String value = record.getString("value");
                String target = record.optString("database", "state");
                if (key.isEmpty() || !(target.equals("state") || target.equals("secrets")
                        || (entityBackup && target.equals("shared")))) {
                    throw new JSONException("备份数据集无效");
                }
                if (verifiedFormat && !includeCredentials && (target.equals("secrets") || key.startsWith("plugin-secret:"))) {
                    throw new IOException("普通备份不能包含凭据");
                }
                if (target.equals("state") && key.equals("run:main")) mainRun = new JSONObject(value);
                if (!entityBackup) {
                    insertBackupRow(database, target.equals("state") ? "entries" : "credentials", key, value);
                } else if (target.equals("secrets") && key.startsWith("plugin:")) {
                    insertBackupRow(database, entries, "plugin-secret:" + key, value);
                } else if (isModelKey(key)) {
                    Map<String, String> items = target.equals("secrets") ? credentials : config;
                    if (items.putIfAbsent(key, value) != null) throw new JSONException("键重复");
                } else if (target.equals("state") && !isSharedKey(key)) {
                    if (verifiedFormat && !includeCredentials && key.startsWith("plugin:")) {
                        JSONObject install = new JSONObject(value);
                        try (Cursor old = database.rawQuery("SELECT " + VALUE_COLUMNS + " FROM prior_plugins WHERE key = ?", new String[]{key})) {
                            JSONObject refs = old.moveToFirst()
                                    ? new JSONObject(readValue(database, "prior_plugins", key, old, 0)).optJSONObject("secretRefs") : null;
                            install.put("secretRefs", refs != null ? refs : new JSONObject());
                        }
                        value = install.toString();
                    }
                    insertBackupRow(database, entries, key, value);
                }
                if (verifiedFormat) hashLine(digest, line);
                rows++;
            } catch (JSONException | android.database.sqlite.SQLiteConstraintException error) {
                throw new IOException("备份第 " + lineNumber + " 行无效，或键重复", error);
            }
        }
        if (cancelled.getAsBoolean()) throw new IOException("恢复已取消");
        if (verifiedFormat && !ended) throw new IOException("备份缺少结束记录，文件可能不完整");
        if (mainRun == null || !"main".equals(mainRun.optString("id")) || !"main".equals(mainRun.optString("scope"))
                || mainRun.optJSONArray("inbox") == null) throw new IOException("此文件缺少 Nexus 主运行记录");
        if (mainRun.has("historyCount")) {
            int expected = mainRun.getInt("historyCount");
            try (Cursor cursor = database.rawQuery(
                    "SELECT count(*) FROM " + entries + " WHERE key >= 'history:main:' AND key < 'history:main;'", null)) {
                if (!cursor.moveToFirst() || cursor.getInt(0) != expected) throw new IOException("备份的主交流历史不完整");
            }
        }
        if (recovery != null) {
            JSONArray entities = recovery.optJSONArray("entities");
            if (entities == null) entities = new JSONArray();
            String title = mainRun.isNull("title") ? "" : mainRun.optString("title").trim();
            entities.put(new JSONObject().put("id", recovery.getString("activeId"))
                    .put("name", title.isEmpty() ? "灵" : title).put("createdAt", System.currentTimeMillis()));
            recovery.put("entities", entities);
            database.execSQL("INSERT OR REPLACE INTO shared.entries(key, value) VALUES ('entities:registry', ?)",
                    new Object[]{recovery.toString()});
        }
        String merge = includeCredentials ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
        for (var entry : config.entrySet()) {
            database.execSQL(merge + " INTO shared.entries(key, value) VALUES (?, ?)", new Object[]{entry.getKey(), entry.getValue()});
        }
        for (var entry : credentials.entrySet()) {
            database.execSQL("INSERT OR REPLACE INTO shared.credentials(key, value) VALUES (?, ?)", new Object[]{entry.getKey(), entry.getValue()});
        }
        return rows;
    }

    private static void insertBackupRow(SQLiteDatabase database, String table, String key, String value) {
        database.execSQL("INSERT INTO " + table + "(key, value) VALUES (?, ?)", new Object[]{key, value});
    }

    private static MessageDigest backupDigest() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (java.security.NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }

    private static void hashLine(MessageDigest digest, String line) {
        digest.update(line.getBytes(StandardCharsets.UTF_8));
        digest.update((byte) '\n');
    }

    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            text.append(Character.forDigit((value & 255) >> 4, 16));
            text.append(Character.forDigit(value & 15, 16));
        }
        return text.toString();
    }

    private static void beginRead(SQLiteDatabase database) {
        if (Build.VERSION.SDK_INT >= 35) database.beginTransactionReadOnly();
        else database.beginTransactionNonExclusive();
    }

    private static String readValue(SQLiteDatabase database, String table, String key, Cursor cursor, int column) {
        long length = cursor.getLong(column);
        if (length == 0) return "";
        byte[] first = cursor.getBlob(column + 1);
        if (length <= VALUE_CHUNK) return new String(first, StandardCharsets.UTF_8);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        bytes.write(first, 0, first.length);
        long offset = first.length;
        while (offset < length) {
            try (Cursor chunk = database.rawQuery(
                    "SELECT substr(CAST(value AS BLOB), ?, ?) FROM " + table + " WHERE key = ?",
                    new String[]{Long.toString(offset + 1), Integer.toString(VALUE_CHUNK), key})) {
                if (!chunk.moveToFirst()) throw new IllegalStateException("Stored value disappeared during read");
                byte[] part = chunk.getBlob(0);
                if (part.length == 0) throw new IllegalStateException("Stored value could not be read completely");
                bytes.write(part, 0, part.length);
                offset += part.length;
            }
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }
}
