package org.nexus.agent;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import org.junit.Test;

public class BridgeCapabilityTest {
    @Test public void storageAndNetworkMethodsAreOnlyInTheServiceDispatchTable() {
        for (String method : new String[]{"storage.get", "storage.list", "storage.range", "storage.set",
                "network.fetch", "network.readWeb", "update.download"}) {
            assertTrue(method, NativeBridge.runtimeCapability(method));
            assertFalse(method, NativeBridge.activityCapability(method));
        }
        for (String method : new String[]{"storage.export", "storage.restore.select", "storage.restore.commit",
                "update.install", "frontend.list", "attachment.export", "activity.agent.call", "activity.agent.events"}) {
            assertFalse(method, NativeBridge.runtimeCapability(method));
            assertTrue(method, NativeBridge.activityCapability(method));
        }
    }
}
