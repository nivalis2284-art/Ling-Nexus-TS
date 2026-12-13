package org.nexus.agent;

import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/** Both the settings result and Activity resume can report the same return. */
final class InstallPermission {
    private Consumer<String> pending;

    boolean waiting() { return pending != null; }

    void request(Consumer<String> result) {
        if (waiting()) throw new IllegalStateException("已有待处理的安装权限请求");
        pending = result;
    }

    void returned(BooleanSupplier allowed) {
        if (!waiting()) return;
        boolean granted;
        try {
            granted = allowed.getAsBoolean();
        } catch (RuntimeException error) {
            finish("无法读取安装权限，请检查系统设置后重试。");
            return;
        }
        finish(granted ? null : "未获得安装权限，请允许 Nexus 安装应用后重试。");
    }

    void finish(String error) {
        Consumer<String> result = pending;
        pending = null;
        if (result != null) result.accept(error);
    }
}
