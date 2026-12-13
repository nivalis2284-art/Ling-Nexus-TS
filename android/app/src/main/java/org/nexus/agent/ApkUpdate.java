package org.nexus.agent;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import org.json.JSONObject;

final class ApkUpdate {
    private static final OkHttpClient client = new OkHttpClient.Builder()
            .followSslRedirects(false).callTimeout(5, TimeUnit.MINUTES).readTimeout(30, TimeUnit.SECONDS).build();

    static final ApkCache cache = new ApkCache();

    static File directory(Context context) {
        return new File(context.getCacheDir(), "updates");
    }

    private static String digest(InputStream input, OutputStream copy) throws Exception {
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        byte[] bytes = new byte[65536];
        int count;
        while ((count = input.read(bytes)) != -1) {
            sha.update(bytes, 0, count);
            if (copy != null) copy.write(bytes, 0, count);
        }
        StringBuilder hex = new StringBuilder();
        for (byte b : sha.digest()) hex.append(String.format("%02x", b & 255));
        return hex.toString();
    }

    // Only the service runtime can stage files. The activity can only request a verified digest.
    static String download(Context context, JSONObject asset, NativeNetwork.Operation operation) throws Exception {
        File dir = directory(context);
        if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("无法创建更新缓存");
        cache.clearOld(dir);
        File temp = File.createTempFile("download-", ".part", dir);
        try {
            var call = client.newCall(new Request.Builder().url(asset.getString("url")).build());
            operation.attach(call);
            String actual;
            try (var response = call.execute()) {
                if (!response.isSuccessful() || response.body() == null) {
                    throw new IOException("下载失败，GitHub 返回 HTTP " + response.code());
                }
                try (var output = new java.io.FileOutputStream(temp)) {
                    actual = digest(response.body().byteStream(), output);
                }
            } catch (java.io.InterruptedIOException error) {
                throw new IOException("下载超时，请检查网络后重试。", error);
            } catch (IOException error) {
                throw new IOException("安装包下载失败，请检查网络与可用空间。" + error.getMessage(), error);
            }
            if (!actual.equals(asset.getString("sha256"))) throw new IOException("SHA-256 校验失败，已阻止安装。");
            if (operation.isCancelled()) throw new IOException("下载已取消。");
            cache.stage(temp, actual);
            return actual;
        } finally {
            temp.delete();
        }
    }

    static File verified(Context context, JSONObject input) throws Exception {
        String expected = input.getString("sha256");
        return cache.verified(directory(context), expected,
                apk -> verify(context, apk, expected, input.getString("version")));
    }

    @SuppressWarnings("deprecation") // GET_SIGNATURES and versionCode also work on API 26 and 27.
    private static void verify(Context context, File apk, String expected, String version) throws Exception {
        try (var file = new java.io.FileInputStream(apk)) {
            if (!expected.equals(digest(file, null))) throw new IOException("SHA-256 校验失败，已阻止安装。");
        }
        PackageManager pm = context.getPackageManager();
        PackageInfo next = pm.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNATURES);
        PackageInfo current = pm.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES);
        if (next == null || !current.packageName.equals(next.packageName)
                || !version.equals(next.versionName) || next.versionCode <= current.versionCode) {
            throw new IOException("安装包与当前应用或目标版本不匹配，已阻止安装。");
        }
        if (next.signatures == null || next.signatures.length == 0 || !Arrays.equals(current.signatures, next.signatures)) {
            throw new IOException("新版与当前应用的签名不同，无法覆盖更新。请保留当前应用并先备份数据。");
        }
    }
}
