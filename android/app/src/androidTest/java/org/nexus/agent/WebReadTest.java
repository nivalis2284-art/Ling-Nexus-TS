package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.concurrent.CompletableFuture;
import java.util.zip.GZIPOutputStream;
import okhttp3.HttpUrl;
import okhttp3.Request;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.Assume;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class WebReadTest {
    @Test public void readsLocalHttpAndPostsJsonWithNormalHeaders() throws Exception {
        try (java.net.ServerSocket server = new java.net.ServerSocket(0)) {
            CompletableFuture<String> request = new CompletableFuture<>();
            Thread peer = new Thread(() -> {
                try (java.net.Socket socket = server.accept()) {
                    socket.setSoTimeout(5000);
                    var input = new java.io.BufferedReader(new java.io.InputStreamReader(socket.getInputStream(), java.nio.charset.StandardCharsets.UTF_8));
                    StringBuilder head = new StringBuilder();
                    String line;
                    int length = 0;
                    while (!(line = input.readLine()).isEmpty()) {
                        head.append(line).append('\n');
                        if (line.toLowerCase(java.util.Locale.ROOT).startsWith("content-length:")) length = Integer.parseInt(line.substring(15).trim());
                    }
                    char[] body = new char[length];
                    int read = 0;
                    while (read < body.length) read += input.read(body, read, body.length - read);
                    request.complete(head + new String(body));
                    socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".getBytes(java.nio.charset.StandardCharsets.US_ASCII));
                } catch (Exception error) { request.completeExceptionally(error); }
            });
            peer.start();
            NativeNetwork network = new NativeNetwork();
            try {
                JSONObject input = new JSONObject().put("url", "http://127.0.0.1:" + server.getLocalPort() + "/test")
                        .put("headers", new JSONObject().put("X-Custom", "allowed")).put("json", "{\"hello\":1}");
                JSONObject response = network.readWeb(input.put("domains", JSONObject.NULL), new NativeNetwork.Operation());
                assertEquals("ok", response.getString("body"));
                String sent = request.get(5, java.util.concurrent.TimeUnit.SECONDS);
                assertTrue(sent.startsWith("POST /test"));
                assertTrue(sent.toLowerCase(java.util.Locale.ROOT).contains("x-custom: allowed"));
                assertTrue(sent.endsWith("{\"hello\":1}"));
                assertEquals(8080, NativeNetwork.checkedUrl(HttpUrl.parse("http://localhost:8080/")).port());
            } finally { network.close(); }
        }
    }

    @Test public void binaryPatchAndRedirectChecksUseTheNativeTransport() throws Exception {
        NativeNetwork network = new NativeNetwork();
        try (java.net.ServerSocket server = new java.net.ServerSocket(0)) {
            server.setSoTimeout(5000);
            CompletableFuture<Void> served = new CompletableFuture<>();
            new Thread(() -> {
                try {
                    for (int i = 0; i < 2; i++) {
                        try (java.net.Socket peer = server.accept()) {
                            peer.setSoTimeout(5000);
                            var input = new java.io.BufferedReader(new java.io.InputStreamReader(
                                    peer.getInputStream(), java.nio.charset.StandardCharsets.ISO_8859_1));
                            assertTrue(input.readLine().startsWith(i == 0 ? "PATCH " : "GET "));
                            String line;
                            while (!(line = input.readLine()).isEmpty()) { }
                            if (i == 0) assertEquals(255, input.read());
                            String reply = i == 0 ? "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                                    : "HTTP/1.1 302 Found\r\nLocation: http://localhost:" + server.getLocalPort()
                                    + "/blocked\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            peer.getOutputStream().write(reply.getBytes(java.nio.charset.StandardCharsets.US_ASCII));
                        }
                    }
                    served.complete(null);
                } catch (Throwable error) { served.completeExceptionally(error); }
            }).start();
            JSONObject input = new JSONObject().put("url", "http://127.0.0.1:" + server.getLocalPort() + "/test")
                    .put("domains", new JSONArray().put("127.0.0.1")).put("method", "PATCH")
                    .put("headers", new JSONObject().put("Content-Type", "application/octet-stream"))
                    .put("bodyBase64", "/w==").put("responseType", "base64");
            assertEquals("b2s=", network.readWeb(input, new NativeNetwork.Operation()).getString("body"));
            input.remove("bodyBase64");
            input.put("method", "GET");
            IOException error = assertThrows(IOException.class, () -> network.readWeb(input, new NativeNetwork.Operation()));
            assertTrue(error.getMessage().contains("networkDomains"));
            served.get(5, java.util.concurrent.TimeUnit.SECONDS);
            input.put("domains", new JSONArray());
            assertTrue(assertThrows(IOException.class, () -> network.readWeb(input, new NativeNetwork.Operation()))
                    .getMessage().contains("networkDomains"));
        } finally { network.close(); }
    }

    @Test public void forwardsNormalHeadersAndRedactsCredentials() throws Exception {
        JSONObject headers = new JSONObject().put("Authorization", "Bearer token-123")
                .put("Cookie", "sid=hidden").put("X-Subscription-Token", "private-key").put("X-Other", "forward-this");
        HttpUrl url = HttpUrl.parse("https://example.com/");
        Request initial = NativeNetwork.webRequest(url, headers, true);
        assertTrue(initial.header("User-Agent").contains("Mozilla"));
        assertEquals("Bearer token-123", initial.header("Authorization"));
        assertEquals("forward-this", initial.header("X-Other"));
        Request redirected = NativeNetwork.webRequest(url, headers, false);
        assertNull(redirected.header("Authorization"));
        assertNull(redirected.header("Cookie"));
        assertNull(redirected.header("X-Subscription-Token"));
        assertEquals("[已隐藏] [已隐藏]", NativeNetwork.redact("token-123 private-key", NativeNetwork.credentials(headers)));
    }

    @Test public void redactedResponseIncludesMarkerWithinUtf8Limit() throws Exception {
        String redacted = NativeNetwork.redact(new String(new char[120000]).replace('\0', 'x'), java.util.Collections.singletonList("x"));
        JSONObject result = NativeNetwork.webText(new JSONObject(), redacted, false);
        assertTrue(result.getBoolean("truncated"));
        assertTrue(result.getString("body").endsWith("[内容已截断]"));
        assertTrue(result.getString("body").getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 768 * 1024);
    }

    @Test public void truncatesDecodedContentAndCancelsCalls() throws Exception {
        byte[] large = new byte[768 * 1024 + 1];
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (GZIPOutputStream gzip = new GZIPOutputStream(bytes)) { gzip.write(large); }
        assertTrue(NativeNetwork.readBody(ResponseBody.create(null, bytes.toByteArray()), "gzip").endsWith("[内容已截断]"));
        assertThrows(IOException.class, () -> NativeNetwork.readBody(ResponseBody.create(null, new byte[1]), "br"));
        NativeNetwork.Operation operation = new NativeNetwork.Operation();
        operation.cancel();
        okhttp3.Call call = new okhttp3.OkHttpClient().newCall(new Request.Builder().url("http://localhost/").build());
        operation.attach(call);
        assertTrue(call.isCanceled());
    }

    @Test public void readsPublicPageWhenExplicitlyRequested() throws Exception {
        Assume.assumeTrue("true".equals(InstrumentationRegistry.getArguments().getString("publicRead")));
        NativeNetwork network = new NativeNetwork();
        try {
            JSONObject input = new JSONObject().put("url", "https://example.com/").put("headers", new JSONObject());
            JSONObject response = network.readWeb(input, new NativeNetwork.Operation());
            assertEquals(200, response.getInt("status"));
            assertTrue(response.getString("body").contains("Example Domain"));
        } finally {
            network.close();
        }
    }
}
