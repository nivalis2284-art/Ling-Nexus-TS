package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import android.webkit.WebResourceResponse;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.UUID;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class FrontendPacksTest {
    private Context original;
    private Context isolated;
    private File directory;
    private String preferencesName;
    private FrontendPacks packs;

    @Before public void setUp() throws Exception {
        original = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String suffix = UUID.randomUUID().toString();
        directory = new File(original.getCacheDir(), "frontend-test-" + suffix);
        assertTrue(directory.mkdir());
        File files = new File(directory, "files");
        File cache = new File(directory, "cache");
        assertTrue(files.mkdir());
        assertTrue(cache.mkdir());
        preferencesName = "frontend-test-" + suffix;
        isolated = new ContextWrapper(original) {
            @Override public File getFilesDir() { return files; }
            @Override public File getCacheDir() { return cache; }
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return original.getSharedPreferences(preferencesName, mode);
            }
        };
        packs = new FrontendPacks(isolated);
    }

    @After public void tearDown() {
        original.deleteSharedPreferences(preferencesName);
        deleteTree(directory);
    }

    @Test public void importsServesSelectsAndKeepsInstalledPack() throws Exception {
        JSONObject imported = importZip(validZip());
        assertEquals("demo-pack", imported.getString("id"));
        assertEquals("entry.mjs", imported.getString("entry"));
        assertEquals(2, packs.list().getJSONArray("packs").length());
        WebResourceResponse entry = packs.openAsset("demo-pack/entry.mjs");
        assertEquals("text/javascript", entry.getMimeType());
        assertEquals("export const ok = true;", new String(entry.getData().readAllBytes(), StandardCharsets.UTF_8));
        assertEquals("text/css", packs.openAsset("demo-pack/样式/main.css").getMimeType());
        assertEquals("application/json", packs.openAsset("demo-pack/data.map").getMimeType());
        assertEquals("font/woff2", packs.openAsset("demo-pack/font.woff2").getMimeType());
        assertEquals("application/octet-stream", packs.openAsset("demo-pack/file.unknown").getMimeType());
        assertEquals(404, packs.openAsset("demo-pack/../manifest.json").getStatusCode());
        assertEquals(404, packs.openAsset("demo-pack/%2e%2e/manifest.json").getStatusCode());
        assertEquals(404, packs.openAsset("other/entry.mjs").getStatusCode());

        packs.select("demo-pack");
        FrontendPacks restarted = new FrontendPacks(isolated);
        assertEquals("demo-pack", restarted.list().getString("selected"));
        restarted.remove("demo-pack");
        assertEquals(FrontendPacks.BUILTIN, restarted.list().getString("selected"));
        assertEquals(1, restarted.list().getJSONArray("packs").length());
        assertThrows(IllegalArgumentException.class, () -> restarted.remove(FrontendPacks.BUILTIN));
    }

    @Test public void rejectsUnsafePathsAndInvalidManifest() throws Exception {
        String[] paths = {"../outside.js", "/absolute.js", "dir//entry.js", "dir/./entry.js",
                "dir /entry.js", "dir./entry.js", "a:b.js",
                "a\\b.js", "a?.js", "a#.js", "a%20b.js", "a*.js", "a|b.js", "a<b.js"};
        for (String path : paths) {
            byte[] archive = zip(manifest("demo-pack"), path, new byte[]{1});
            assertThrows("accepted " + path, IOException.class, () -> importZip(archive));
        }
        JSONObject badApi = manifest("demo-pack").put("apiVersion", "1");
        assertThrows(IOException.class, () -> importZip(zip(badApi, "entry.mjs", new byte[]{1})));
        JSONObject badId = manifest("Invalid ID");
        assertThrows(IOException.class, () -> importZip(zip(badId, "entry.mjs", new byte[]{1})));
        JSONObject badPlatform = manifest("demo-pack").put("platforms", new JSONArray().put("desktop"));
        assertThrows(IOException.class, () -> importZip(zip(badPlatform, "entry.mjs", new byte[]{1})));
        assertEquals(1, packs.list().getJSONArray("packs").length());
    }

    @Test public void enforcesArchiveExpandedAndEntryLimits() throws Exception {
        InputStream oversized = new InputStream() {
            private long remaining = 18L * 1024 * 1024 + 1;
            @Override public int read() { return remaining-- > 0 ? 0 : -1; }
            @Override public int read(byte[] buffer, int offset, int length) {
                if (remaining <= 0) return -1;
                int count = (int) Math.min(remaining, length);
                remaining -= count;
                return count;
            }
        };
        assertThrows(IOException.class, () -> packs.importArchive(oversized, () -> false));
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            add(zip, "manifest.json", manifest("large").toString().getBytes(StandardCharsets.UTF_8));
            zip.putNextEntry(new ZipEntry("entry.mjs"));
            byte[] zeros = new byte[8192];
            for (int index = 0; index < 8192; index++) zip.write(zeros);
            zip.write(0);
            zip.closeEntry();
        }
        assertThrows(IOException.class, () -> importZip(bytes.toByteArray()));
        bytes.reset();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            for (int index = 0; index < 2049; index++) add(zip, "file" + index, new byte[0]);
        }
        assertThrows(IOException.class, () -> importZip(bytes.toByteArray()));
        assertEquals(1, packs.list().getJSONArray("packs").length());
    }

    @Test public void upgradesExistingIdWithoutLosingSelection() throws Exception {
        importZip(validZip());
        packs.select("demo-pack");
        byte[] upgrade = zip(manifest("demo-pack").put("version", "2"), "entry.mjs", "new version".getBytes(StandardCharsets.UTF_8));
        assertEquals("2", importZip(upgrade).getString("version"));
        assertEquals("demo-pack", packs.list().getString("selected"));
        assertEquals("new version", new String(packs.openAsset("demo-pack/entry.mjs").getData().readAllBytes(), StandardCharsets.UTF_8));
        assertThrows(IOException.class, () -> importZip(zip(manifest("demo-pack"), "../outside", new byte[]{1})));
        assertEquals("new version", new String(packs.openAsset("demo-pack/entry.mjs").getData().readAllBytes(), StandardCharsets.UTF_8));
    }

    @Test public void acceptsSmallZip64Archive() throws Exception {
        byte[] original = validZip();
        int end = original.length - 22;
        ByteBuffer footer = ByteBuffer.wrap(original, end, 22).slice().order(ByteOrder.LITTLE_ENDIAN);
        int entries = Short.toUnsignedInt(footer.getShort(10));
        long directorySize = Integer.toUnsignedLong(footer.getInt(12));
        long directoryOffset = Integer.toUnsignedLong(footer.getInt(16));
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        bytes.write(original, 0, end);
        ByteBuffer zip64 = ByteBuffer.allocate(56).order(ByteOrder.LITTLE_ENDIAN);
        zip64.putInt(0x06064b50).putLong(44).putShort((short) 45).putShort((short) 45)
                .putInt(0).putInt(0).putLong(entries).putLong(entries).putLong(directorySize).putLong(directoryOffset);
        bytes.write(zip64.array());
        ByteBuffer locator = ByteBuffer.allocate(20).order(ByteOrder.LITTLE_ENDIAN);
        locator.putInt(0x07064b50).putInt(0).putLong(end).putInt(1);
        bytes.write(locator.array());
        footer.putShort(8, (short) 0xffff).putShort(10, (short) 0xffff)
                .putInt(12, -1).putInt(16, -1);
        bytes.write(original, end, 22);
        assertEquals("demo-pack", importZip(bytes.toByteArray()).getString("id"));
    }

    private JSONObject importZip(byte[] bytes) throws Exception {
        return packs.importArchive(new ByteArrayInputStream(bytes), () -> false);
    }

    private static JSONObject manifest(String id) throws Exception {
        return new JSONObject().put("id", id).put("name", "Example").put("version", "1")
                .put("description", "Example pack").put("author", "Example author").put("entry", "entry.mjs")
                .put("apiVersion", 1).put("platforms", new JSONArray().put("android"));
    }

    private static byte[] validZip() throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            add(zip, "样式/", new byte[0]);
            add(zip, "manifest.json", manifest("demo-pack").put("styles", new JSONArray().put("样式/main.css"))
                    .toString().getBytes(StandardCharsets.UTF_8));
            add(zip, "entry.mjs", "export const ok = true;".getBytes(StandardCharsets.UTF_8));
            add(zip, "样式/main.css", "body {}".getBytes(StandardCharsets.UTF_8));
            add(zip, "data.map", new byte[0]);
            add(zip, "font.woff2", new byte[0]);
            add(zip, "file.unknown", new byte[0]);
        }
        return bytes.toByteArray();
    }

    private static byte[] zip(JSONObject manifest, String path, byte[] content) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(bytes)) {
            add(zip, "manifest.json", manifest.toString().getBytes(StandardCharsets.UTF_8));
            add(zip, path, content);
        }
        return bytes.toByteArray();
    }

    private static void add(ZipOutputStream zip, String name, byte[] content) throws IOException {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(content);
        zip.closeEntry();
    }

    private static void deleteTree(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) for (File child : children) deleteTree(child);
        }
        file.delete();
    }
}
