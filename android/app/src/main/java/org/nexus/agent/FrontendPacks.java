package org.nexus.agent;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Private storage and startup state for Android frontend packs. */
final class FrontendPacks {
    static final String BUILTIN = "builtin:default";
    private static final long MAX_ARCHIVE = 18L * 1024 * 1024;
    private static final long MAX_EXPANDED = 64L * 1024 * 1024;
    private static FrontendPacks current;
    private final File root;
    private final File cache;
    private final SharedPreferences preferences;

    static synchronized FrontendPacks forActivity(Context context) throws IOException {
        if (current == null) current = new FrontendPacks(context.getApplicationContext());
        return current;
    }

    FrontendPacks(Context context) throws IOException {
        root = new File(context.getFilesDir(), "frontends");
        cache = context.getCacheDir();
        if (!root.isDirectory() && !root.mkdirs()) throw new IOException("无法创建前端包目录");
        preferences = context.getSharedPreferences("frontend-packs", Context.MODE_PRIVATE);
    }

    synchronized JSONObject list() throws IOException, JSONException {
        JSONArray packs = new JSONArray().put(builtin());
        File[] directories = root.listFiles();
        if (directories == null) throw new IOException("无法读取前端包目录");
        java.util.Arrays.sort(directories, (a, b) -> a.getName().compareTo(b.getName()));
        for (File directory : directories) {
            if (!directory.isDirectory() || !validId(directory.getName())) continue;
            try {
                packs.put(readManifest(packDirectory(directory.getName()), directory.getName()));
            } catch (IOException | JSONException | IllegalArgumentException ignored) {
                // An incomplete or damaged pack cannot be selected.
            }
        }
        JSONObject result = new JSONObject().put("packs", packs).put("selected", selected());
        return result;
    }

    JSONObject importArchive(InputStream input, BooleanSupplier cancelled) throws IOException, JSONException {
        File archive = File.createTempFile("frontend-", ".zip", cache);
        File staging = File.createTempFile("frontend-", ".dir", cache);
        if (!staging.delete() || !staging.mkdir()) {
            archive.delete();
            throw new IOException("无法创建前端包临时目录");
        }
        try {
            try (FileOutputStream output = new FileOutputStream(archive)) {
                copy(input, output, MAX_ARCHIVE, cancelled, "前端包压缩文件不能超过 18 MiB");
            }
            extract(archive, staging, cancelled);
            JSONObject pack = readManifest(staging, null);
            String id = pack.getString("id");
            synchronized (this) {
                if (cancelled.getAsBoolean()) throw new IOException("导入已取消");
                File destination = packDirectory(id);
                File previous = File.createTempFile("frontend-previous-", ".dir", cache);
                if (!previous.delete()) throw new IOException("无法创建前端包临时目录");
                boolean replaced = destination.exists();
                if (replaced && !destination.renameTo(previous)) throw new IOException("无法替换前端包");
                if (!staging.renameTo(destination)) {
                    if (replaced && !previous.renameTo(destination)) throw new IOException("无法恢复原前端包");
                    throw new IOException("无法保存前端包");
                }
                deleteTree(previous);
            }
            return pack;
        } finally {
            archive.delete();
            deleteTree(staging);
        }
    }

    synchronized void select(String id) throws IOException, JSONException {
        if (!BUILTIN.equals(id)) readManifest(packDirectory(id), id);
        commit(preferences.edit().putString("selected", id));
    }

    synchronized void remove(String id) throws IOException {
        if (BUILTIN.equals(id)) throw new IllegalArgumentException("内置前端包不能移除");
        File directory = packDirectory(id);
        if (!directory.isDirectory()) throw new IOException("前端包不存在");
        File removed = File.createTempFile("frontend-removed-", ".dir", cache);
        if (!removed.delete() || !directory.renameTo(removed)) throw new IOException("无法移除前端包");
        try {
            if (id.equals(selected())) {
                commit(preferences.edit().putString("selected", BUILTIN));
            }
        } catch (IOException error) {
            if (!removed.renameTo(directory)) throw new IOException("无法恢复前端包目录", error);
            throw error;
        }
        deleteTree(removed);
    }

    synchronized WebResourceResponse openAsset(String path) {
        int slash = path.indexOf('/');
        if (slash <= 0 || !validId(path.substring(0, slash)) || !safePath(path.substring(slash + 1))) {
            return notFound();
        }
        try {
            File directory = packDirectory(path.substring(0, slash));
            File file = within(directory, path.substring(slash + 1));
            if (!file.isFile()) return notFound();
            String mime = mimeType(file.getName());
            String encoding = mime.startsWith("text/") || mime.equals("application/json") ? "UTF-8" : null;
            return new WebResourceResponse(mime, encoding, new FileInputStream(file));
        } catch (IOException | IllegalArgumentException error) {
            return notFound();
        }
    }

    private String selected() {
        return preferences.getString("selected", BUILTIN);
    }

    private static void commit(SharedPreferences.Editor editor) throws IOException {
        if (!editor.commit()) throw new IOException("无法保存前端包设置");
    }

    private File packDirectory(String id) throws IOException {
        if (!validId(id)) throw new IllegalArgumentException("前端包 ID 无效");
        return within(root, id);
    }

    private static boolean validId(String id) {
        return id != null && id.matches("[a-z0-9][a-z0-9_-]{0,63}");
    }

    private static boolean safePath(String path) {
        if (path == null || path.isEmpty() || path.startsWith("/") || path.endsWith("/")) return false;
        for (String part : path.split("/", -1)) {
            if (part.isEmpty() || part.equals(".") || part.equals("..")
                    || part.endsWith(".") || part.endsWith(" ")) return false;
            for (int index = 0; index < part.length(); index++) {
                char character = part.charAt(index);
                if (Character.isISOControl(character) || "<>:\"\\|?*%#".indexOf(character) >= 0) return false;
            }
        }
        return true;
    }

    private static File within(File directory, String path) throws IOException {
        if (!safePath(path)) throw new IOException("前端包路径无效");
        File root = directory.getCanonicalFile();
        File file = new File(root, path).getCanonicalFile();
        if (!file.getPath().startsWith(root.getPath() + File.separator)) throw new IOException("前端包路径越界");
        return file;
    }

    private static JSONObject readManifest(File directory, String expectedId) throws IOException, JSONException {
        File manifest = within(directory, "manifest.json");
        if (!manifest.isFile()) throw new IOException("前端包缺少 manifest.json");
        if (manifest.length() > 64 * 1024) throw new IOException("前端包清单不能超过 64 KiB");
        JSONObject source = new JSONObject(new String(Files.readAllBytes(manifest.toPath()), StandardCharsets.UTF_8));
        String id = string(source, "id");
        if (!validId(id) || expectedId != null && !expectedId.equals(id)) throw new IOException("前端包 ID 无效");
        String name = string(source, "name");
        String version = string(source, "version");
        String description = string(source, "description");
        String author = string(source, "author");
        Object apiVersion = source.opt("apiVersion");
        if (!(apiVersion instanceof Number) || ((Number) apiVersion).doubleValue() != 1) {
            throw new IOException("前端包 apiVersion 必须为数字 1");
        }
        String entry = string(source, "entry");
        String entryLower = entry.toLowerCase(Locale.ROOT);
        if (!(entryLower.endsWith(".js") || entryLower.endsWith(".mjs")) || !within(directory, entry).isFile()) {
            throw new IOException("前端包入口必须是存在的 .js 或 .mjs 文件");
        }
        JSONArray platforms = source.optJSONArray("platforms");
        if (platforms == null) throw new IOException("前端包缺少 platforms");
        boolean android = false;
        JSONArray supportedPlatforms = new JSONArray();
        Set<String> seenPlatforms = new HashSet<>();
        for (int index = 0; index < platforms.length(); index++) {
            Object platform = platforms.get(index);
            if (!(platform instanceof String) || !(platform.equals("android") || platform.equals("desktop"))) {
                throw new IOException("前端包 platforms 无效");
            }
            if (platform.equals("android")) android = true;
            if (seenPlatforms.add((String) platform)) supportedPlatforms.put(platform);
        }
        if (!android) throw new IOException("前端包不支持 Android");
        JSONObject pack = new JSONObject().put("id", id).put("name", name).put("version", version)
                .put("description", description).put("author", author).put("entry", entry)
                .put("apiVersion", 1).put("platforms", supportedPlatforms);
        if (source.has("styles")) {
            JSONArray styles = source.optJSONArray("styles");
            if (styles == null) throw new IOException("前端包 styles 必须是数组");
            JSONArray normalizedStyles = new JSONArray();
            for (int index = 0; index < styles.length(); index++) {
                Object value = styles.get(index);
                if (!(value instanceof String)) throw new IOException("前端包样式必须是 .css 文件路径");
                String path = ((String) value).trim();
                if (!path.toLowerCase(Locale.ROOT).endsWith(".css") || !within(directory, path).isFile()) {
                    throw new IOException("前端包样式必须是存在的 .css 文件");
                }
                normalizedStyles.put(path);
            }
            pack.put("styles", normalizedStyles);
        }
        return pack;
    }

    private static String string(JSONObject object, String key) throws IOException {
        Object value = object.opt(key);
        if (!(value instanceof String) || ((String) value).trim().isEmpty()) {
            throw new IOException("前端包字段无效：" + key);
        }
        return ((String) value).trim();
    }

    private static JSONObject builtin() throws JSONException {
        return new JSONObject().put("id", BUILTIN).put("name", "Nexus 默认界面").put("version", "1.0.0")
                .put("description", "Nexus 内置工作台").put("author", "Nexus").put("entry", "entry.js")
                .put("styles", new JSONArray().put("style.css"))
                .put("apiVersion", 1).put("platforms", new JSONArray().put("desktop").put("android"));
    }

    private static void extract(File archive, File directory, BooleanSupplier cancelled) throws IOException {
        long expanded = 0;
        Set<String> paths = new HashSet<>();
        try (ZipInputStream zip = new ZipInputStream(new FileInputStream(archive))) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                if (cancelled.getAsBoolean()) throw new IOException("导入已取消");
                if (paths.size() >= 2048) throw new IOException("前端包不能超过 2048 个条目");
                String name = entry.getName();
                if (entry.isDirectory()) name = name.substring(0, name.length() - 1);
                if (!safePath(name) || !paths.add(name.toLowerCase(Locale.ROOT))) {
                    throw new IOException("前端包包含无效或重复路径");
                }
                File target = within(directory, name);
                if (entry.isDirectory()) {
                    if (!target.isDirectory() && !target.mkdirs()) throw new IOException("无法创建前端包目录");
                } else {
                    File parent = target.getParentFile();
                    if (!parent.isDirectory() && !parent.mkdirs()) throw new IOException("无法创建前端包目录");
                    if (target.exists()) throw new IOException("前端包包含重复路径");
                    try (FileOutputStream output = new FileOutputStream(target)) {
                        long limit = MAX_EXPANDED - expanded;
                        if (name.equals("manifest.json")) limit = Math.min(limit, 64 * 1024);
                        expanded += copy(zip, output, limit, cancelled, "前端包清单或解压后文件超出大小限制");
                    }
                }
                zip.closeEntry();
            }
        }
    }

    private static long copy(InputStream input, FileOutputStream output, long limit,
                             BooleanSupplier cancelled, String message) throws IOException {
        byte[] buffer = new byte[8192];
        long total = 0;
        int count;
        while ((count = input.read(buffer)) != -1) {
            if (cancelled.getAsBoolean()) throw new IOException("导入已取消");
            total += count;
            if (total > limit) throw new IOException(message);
            output.write(buffer, 0, count);
        }
        return total;
    }

    private static void deleteTree(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) deleteTree(child);
        }
        file.delete();
    }

    private static String mimeType(String name) {
        int dot = name.lastIndexOf('.');
        String extension = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
        switch (extension) {
            case "js": case "mjs": return "text/javascript";
            case "css": return "text/css";
            case "json": case "map": return "application/json";
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "webp": return "image/webp";
            case "avif": return "image/avif";
            case "gif": return "image/gif";
            case "svg": return "image/svg+xml";
            case "ico": return "image/x-icon";
            case "woff": return "font/woff";
            case "woff2": return "font/woff2";
            case "ttf": return "font/ttf";
            case "otf": return "font/otf";
            case "wasm": return "application/wasm";
            case "txt": return "text/plain";
            default: return "application/octet-stream";
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }
}
