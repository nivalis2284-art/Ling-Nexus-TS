package org.nexus.agent;

import java.io.File;
import java.io.IOException;
import java.util.regex.Pattern;

/** Shared by the service download worker and the Activity's installer callback. */
final class ApkCache {
    private static final Pattern APK = Pattern.compile("[0-9a-f]{64}\\.apk");
    private File installing;

    synchronized void clearOld(File directory) {
        File[] files = directory.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (!file.equals(installing) && APK.matcher(file.getName()).matches() && file.isFile()) file.delete();
        }
    }

    synchronized void stage(File temp, String digest) throws IOException {
        File target = new File(temp.getParentFile(), digest + ".apk");
        if (target.equals(installing) || !temp.renameTo(target)) throw new IOException("未能保存安装包，请重试。");
    }

    interface Verifier {
        void check(File file) throws Exception;
    }

    File verified(File directory, String digest, Verifier verifier) throws Exception {
        File file = take(directory, digest);
        try {
            verifier.check(file);
            return file;
        } catch (Exception error) {
            finish(file);
            throw error;
        }
    }

    private synchronized File take(File directory, String digest) throws IOException {
        if (installing != null) throw new IOException("请先完成上一次安装。");
        if (!APK.matcher(digest + ".apk").matches()) throw new IOException("无效的安装包校验值");
        File file = new File(directory, digest + ".apk");
        if (!file.isFile()) throw new IOException("请重新下载安装包。");
        installing = file;
        return file;
    }

    synchronized void finish(File file) {
        if (installing != file) return;
        installing = null;
        file.delete();
    }
}
