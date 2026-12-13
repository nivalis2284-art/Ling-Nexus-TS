package org.nexus.agent;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import static org.junit.Assert.*;

public class ApkUpdateTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private final ApkCache cache = new ApkCache();
    private final String hash = "a".repeat(64);

    @Test public void resumeWithoutSettingsResultReleasesDeniedRequestAndAllowsRetry() {
        InstallPermission permission = new InstallPermission();
        var replies = new ArrayList<String>();
        permission.request(replies::add);
        permission.returned(() -> false);
        assertFalse(permission.waiting());
        assertTrue(replies.get(0).contains("未获得安装权限"));
        permission.request(replies::add);
        permission.returned(() -> true);
        permission.returned(() -> { throw new AssertionError("permission checked twice"); });
        assertEquals(2, replies.size());
        assertNull(replies.get(1));
    }

    @Test public void destroyAndSettingsFailureCannotLaterStartAnInstall() {
        InstallPermission permission = new InstallPermission();
        var replies = new ArrayList<String>();
        permission.request(replies::add);
        permission.finish("取消");
        permission.returned(() -> true);
        assertEquals(1, replies.size());
        assertEquals("取消", replies.get(0));
        permission.request(replies::add);
        permission.returned(() -> { throw new SecurityException(); });
        assertNotNull(replies.get(1));
        assertFalse(permission.waiting());
    }

    @Test public void cleanupPreservesActiveApkAndUnrelatedFilesUntilCancellation() throws Exception {
        File dir = temp.getRoot();
        File other = temp.newFile("user.apk");
        File part = temp.newFile("download-1.part");
        File stale = temp.newFile("b".repeat(64) + ".apk");
        cache.stage(temp.newFile("ready.part"), hash);
        File file = cache.verified(dir, hash, apk -> assertTrue(apk.isFile()));
        cache.clearOld(dir);
        assertTrue(file.exists());
        assertTrue(other.exists());
        assertTrue(part.exists());
        assertFalse(stale.exists());
        assertThrows(IOException.class, () -> cache.stage(part, hash));
        assertThrows(IOException.class, () -> cache.verified(dir, hash, apk -> fail()));
        InstallPermission permission = new InstallPermission();
        permission.request(error -> { if (error != null) cache.finish(file); });
        permission.finish("取消");
        assertFalse(file.exists());
        cache.stage(part, hash);
        File retry = cache.verified(dir, hash, apk -> {});
        cache.finish(file);
        assertTrue(retry.exists());
        cache.finish(retry);
        assertFalse(retry.exists());
    }

    @Test public void failedVerificationDeletesOnlyTheRejectedApkAndUnlocksAnotherAttempt() throws Exception {
        File dir = temp.getRoot();
        File file = temp.newFile(hash + ".apk");
        assertThrows(IOException.class, () -> cache.verified(dir, hash, apk -> { throw new IOException("SHA-256"); }));
        assertFalse(file.exists());
        cache.stage(temp.newFile("retry.part"), hash);
        cache.finish(cache.verified(dir, hash, apk -> {}));
        assertFalse(file.exists());
    }
}
