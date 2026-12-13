package org.nexus.agent;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ModelRedirectTest {
    @Test public void manualRedirectReturnsTheRedirectResponseToTheHost() throws Exception {
        try (ServerSocket origin = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            origin.setSoTimeout(5000);
            ExecutorService server = Executors.newSingleThreadExecutor();
            NativeNetwork network = new NativeNetwork();
            try {
                Future<?> fixture = server.submit(() -> {
                    try (Socket first = origin.accept()) {
                        readKey(first);
                        respond(first, "302 Found", "Location: /next\r\n", "");
                    } finally {
                        origin.close();
                    }
                    return null;
                });
                List<JSONObject> headers = new ArrayList<>();
                network.fetch(new JSONObject()
                                .put("url", "http://127.0.0.1:" + origin.getLocalPort() + "/models")
                                .put("method", "GET").put("headers", new JSONArray())
                                .put("body", JSONObject.NULL).put("redirect", "manual"),
                        new NativeNetwork.Operation(), (type, value) -> {
                            if (type.equals("headers")) headers.add((JSONObject) value);
                        });
                fixture.get(5, TimeUnit.SECONDS);
                assertEquals(1, headers.size());
                assertEquals(302, headers.get(0).getInt("status"));
            } finally {
                network.close();
                server.shutdownNow();
            }
        }
    }

    @Test public void modelKeyStopsAtCrossOriginRedirect() throws Exception {
        try (ServerSocket origin = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
             ServerSocket destination = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            origin.setSoTimeout(5000);
            destination.setSoTimeout(5000);
            ExecutorService servers = Executors.newFixedThreadPool(2);
            NativeNetwork network = new NativeNetwork();
            try {
                Future<List<String>> originKeys = servers.submit(() -> {
                    List<String> keys = new ArrayList<>();
                    try (Socket first = origin.accept()) {
                        keys.add(readKey(first));
                        respond(first, "302 Found", "Location: /same\r\n", "");
                    }
                    try (Socket second = origin.accept()) {
                        keys.add(readKey(second));
                        respond(second, "302 Found", "Location: http://127.0.0.1:" + destination.getLocalPort() + "/models\r\n", "");
                    }
                    return keys;
                });
                Future<String> destinationKey = servers.submit(() -> {
                    try (Socket socket = destination.accept()) {
                        String key = readKey(socket);
                        respond(socket, "200 OK", "Content-Type: application/json\r\n", "{\"data\":[]}");
                        return key;
                    }
                });
                JSONObject input = new JSONObject()
                        .put("url", "http://127.0.0.1:" + origin.getLocalPort() + "/models")
                        .put("method", "GET")
                        .put("headers", new JSONArray().put(new JSONArray().put("x-api-key").put("private-key")))
                        .put("body", JSONObject.NULL);
                List<String> events = new ArrayList<>();
                network.fetch(input, new NativeNetwork.Operation(), (type, value) -> events.add(type));
                assertEquals(List.of("private-key", "private-key"), originKeys.get(5, TimeUnit.SECONDS));
                assertNull(destinationKey.get(5, TimeUnit.SECONDS));
                assertEquals(List.of("headers", "chunk", "end"), events);
            } finally {
                network.close();
                servers.shutdownNow();
            }
        }
    }

    private static String readKey(Socket socket) throws Exception {
        socket.setSoTimeout(5000);
        BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
        String key = null;
        String line;
        while ((line = reader.readLine()) != null && !line.isEmpty()) {
            if (line.toLowerCase(Locale.ROOT).startsWith("x-api-key:")) key = line.substring(line.indexOf(':') + 1).trim();
        }
        return key;
    }

    private static void respond(Socket socket, String status, String headers, String body) throws Exception {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        OutputStream output = socket.getOutputStream();
        output.write(("HTTP/1.1 " + status + "\r\n" + headers + "Content-Length: " + bytes.length + "\r\nConnection: close\r\n\r\n")
                .getBytes(StandardCharsets.US_ASCII));
        output.write(bytes);
        output.flush();
    }
}
