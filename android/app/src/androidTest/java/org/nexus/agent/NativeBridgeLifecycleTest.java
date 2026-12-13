package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class NativeBridgeLifecycleTest {
    @Test public void backupNamesHandleNullAndUnsafeCharacters() throws Exception {
        assertEquals("nexus-state.jsonl", NativeBridge.backupName(new JSONObject().put("name", JSONObject.NULL)));
        assertEquals("nexus-青_禾_.jsonl", NativeBridge.backupName(new JSONObject().put("name", "青/禾?")));
    }

    @Test public void disconnectSettlesDispatchedCallsAndReconnectsSubscriptions() throws Exception {
        AtomicInteger started = new AtomicInteger();
        AtomicInteger failed = new AtomicInteger();
        AtomicInteger cancelled = new AtomicInteger();
        AtomicInteger subscriptions = new AtomicInteger();
        AtomicInteger unsubscribed = new AtomicInteger();
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
            NativeBridge bridge = new NativeBridge((MainActivity) null, null);
            try {
                Method withAgent = NativeBridge.class.getDeclaredMethod("withAgent", String.class, Function.class, boolean.class);
                withAgent.setAccessible(true);
                Function<AgentService.LocalBinder, Runnable> call = bound -> {
                    if (bound == null) failed.incrementAndGet();
                    else started.incrementAndGet();
                    return cancelled::incrementAndGet;
                };
                Function<AgentService.LocalBinder, Runnable> subscribe = bound -> {
                    subscriptions.incrementAndGet();
                    return unsubscribed::incrementAndGet;
                };
                withAgent.invoke(bridge, "call", call, false);
                withAgent.invoke(bridge, "events", subscribe, true);
                AgentService.LocalBinder binder = new AgentService().new LocalBinder();
                bridge.agentConnected(binder);
                bridge.agentDisconnected();
                assertEquals(1, started.get());
                assertEquals(1, failed.get());
                assertEquals(1, cancelled.get());
                assertEquals(1, unsubscribed.get());
                bridge.agentConnected(binder);
                assertEquals(2, subscriptions.get());
            } catch (ReflectiveOperationException error) {
                throw new AssertionError(error);
            } finally {
                bridge.close();
            }
        });
    }
}
