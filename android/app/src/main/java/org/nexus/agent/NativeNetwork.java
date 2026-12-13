package org.nexus.agent;

import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;
import okhttp3.Call;
import okhttp3.Credentials;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class NativeNetwork {
    private static final int WEB_CAP = 768 * 1024;
    private static final int BINARY_CAP = 512 * 1024;
    private static boolean credentialHeader(String name) {
        return name.toLowerCase(Locale.ROOT).matches("authorization|proxy-authorization|cookie2?|(?:.*[-_])?(?:token|secret|auth|api[-_]?key)");
    }
    interface Events {
        void send(String type, Object value) throws JSONException;
    }

    static final class Operation {
        private boolean cancelled;
        private Call call;

        synchronized void attach(Call next) {
            call = next;
            if (cancelled) next.cancel();
        }

        synchronized void cancel() {
            cancelled = true;
            if (call != null) call.cancel();
        }

        synchronized boolean isCancelled() { return cancelled; }
    }

    private final OkHttpClient modelClient = new OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .addNetworkInterceptor(chain -> {
                Request request = chain.request();
                HttpUrl original = chain.call().request().url();
                HttpUrl target = request.url();
                if (!original.scheme().equals(target.scheme()) || !original.host().equals(target.host())
                        || original.port() != target.port()) {
                    request = request.newBuilder().removeHeader("Authorization").removeHeader("x-api-key")
                            .removeHeader("x-subscription-token").build();
                }
                return chain.proceed(request);
            }).build();
    private final OkHttpClient modelClientWithoutRedirects = modelClient.newBuilder()
            .followRedirects(false).followSslRedirects(false).build();
    private final OkHttpClient webClient = modelClientWithoutRedirects.newBuilder().callTimeout(60, TimeUnit.SECONDS).build();

    void fetch(JSONObject input, Operation operation, Events events) throws IOException, JSONException {
        Request.Builder builder = new Request.Builder().url(input.getString("url"));
        JSONArray headers = input.getJSONArray("headers");
        for (int i = 0; i < headers.length(); i++) {
            JSONArray header = headers.getJSONArray(i);
            builder.addHeader(header.getString(0), header.getString(1));
        }
        RequestBody body = input.isNull("body") ? null
                : RequestBody.create(null, Base64.decode(input.getString("body"), Base64.DEFAULT));
        builder.method(input.getString("method"), body);
        String redirect = input.optString("redirect", "follow");
        Call call = ("follow".equals(redirect) ? modelClient : modelClientWithoutRedirects).newCall(builder.build());
        operation.attach(call);
        try (Response response = call.execute()) {
            if ("error".equals(redirect) && response.isRedirect() && response.header("Location") != null) {
                throw new IOException("Model request redirected");
            }
            JSONArray resultHeaders = new JSONArray();
            for (int i = 0; i < response.headers().size(); i++) {
                resultHeaders.put(new JSONArray().put(response.headers().name(i)).put(response.headers().value(i)));
            }
            events.send("headers", new JSONObject().put("status", response.code()).put("statusText", response.message())
                    .put("url", response.request().url().toString()).put("headers", resultHeaders));
            ResponseBody responseBody = response.body();
            if (responseBody != null) {
                try (InputStream stream = responseBody.byteStream()) {
                    byte[] buffer = new byte[8192];
                    int count;
                    while ((count = stream.read(buffer)) != -1) {
                        if (operation.isCancelled()) return;
                        events.send("chunk", Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP));
                    }
                }
            }
            if (!operation.isCancelled()) events.send("end", JSONObject.NULL);
        }
    }

    JSONObject readWeb(JSONObject input, Operation operation) throws IOException, JSONException {
        HttpUrl url = checkedUrl(HttpUrl.parse(input.getString("url")));
        JSONArray domains = !input.isNull("domains") ? input.getJSONArray("domains") : null;
        JSONObject headers = input.getJSONObject("headers");
        for (Iterator<String> names = headers.keys(); names.hasNext();) {
            if (names.next().toLowerCase(Locale.ROOT).matches("host|content-length|transfer-encoding|connection|upgrade|trailer"))
                throw new IOException("Restricted request header");
        }
        boolean legacyPost = !input.isNull("json");
        String method = legacyPost ? "POST" : input.optString("method", "GET");
        if (!method.matches("GET|POST|PUT|PATCH|DELETE")) throw new IOException("Unsupported HTTP method");
        byte[] bytes = null;
        if (legacyPost) bytes = input.getString("json").getBytes(StandardCharsets.UTF_8);
        else if (!input.isNull("bodyBase64")) bytes = Base64.decode(input.getString("bodyBase64"), Base64.NO_WRAP);
        else if (!input.isNull("body")) bytes = input.getString("body").getBytes(StandardCharsets.UTF_8);
        if (!legacyPost && bytes != null && bytes.length > BINARY_CAP) throw new IOException("Request exceeds 512 KiB");
        if (bytes != null && method.equals("GET")) throw new IOException("GET cannot have a body");
        boolean binary = "base64".equals(input.optString("responseType"));
        boolean forward = true;
        List<String> secrets = credentials(headers);
        if (!url.password().isEmpty()) secrets.add(url.password());
        for (int hop = 0; hop <= 4; hop++) {
            if (operation.isCancelled()) throw new IOException("Request cancelled");
            checkDomain(url, domains);
            if (input.has("method") && (!url.username().isEmpty() || !url.password().isEmpty()))
                throw new IOException("Use authentication headers");
            Request initial = webRequest(url, headers, forward);
            String type = legacyPost ? "application/json" : initial.header("Content-Type");
            RequestBody body = null;
            if (bytes != null || method.matches("POST|PUT|PATCH")) {
                body = RequestBody.create(bytes == null ? new byte[0] : bytes, type == null ? null : MediaType.get(type));
            }
            Request.Builder builder = initial.newBuilder().method(method, body);
            if ("GET".equals(method) && hop > 0) builder.removeHeader("Content-Type");
            Call call = webClient.newCall(builder.build());
            operation.attach(call);
            try (Response response = call.execute()) {
                int status = response.code();
                String location = response.header("Location");
                if (location != null && (status == 301 || status == 302 || status == 303 || status == 307 || status == 308)) {
                    HttpUrl next = checkedUrl(url.resolve(location));
                    checkDomain(next, domains);
                    if (legacyPost) throw new IOException("JSON POST redirect refused");
                    if (status == 303 || ((status == 301 || status == 302) && method.equals("POST"))) {
                        method = "GET";
                        bytes = null;
                    }
                    if (!url.scheme().equals(next.scheme()) || !url.host().equals(next.host()) || url.port() != next.port()) {
                        if (bytes != null && bytes.length > 0) throw new IOException("Cross-origin body redirect refused");
                        forward = false;
                        next = next.newBuilder().username("").password("").build();
                    }
                    url = next;
                    continue;
                }
                ResponseBody content = response.body();
                int cap = binary ? BINARY_CAP : WEB_CAP;
                byte[] data = readBytes(content, response.header("Content-Encoding", ""), cap);
                boolean truncated = data.length > cap;
                if (truncated) data = Arrays.copyOf(data, cap);
                JSONObject result = new JSONObject().put("url", url.toString()).put("status", status)
                        .put("contentType", response.header("Content-Type", ""));
                if (operation.isCancelled()) throw new IOException("Request cancelled");
                if (binary) {
                    String raw = new String(data, StandardCharsets.ISO_8859_1);
                    for (String secret : secrets) {
                        raw = raw.replace(new String(secret.getBytes(StandardCharsets.UTF_8), StandardCharsets.ISO_8859_1), "[redacted]");
                        if (raw.length() > cap) { raw = raw.substring(0, cap); truncated = true; }
                    }
                    byte[] safe = raw.getBytes(StandardCharsets.ISO_8859_1);
                    return result.put("body", Base64.encodeToString(safe, 0, Math.min(cap, safe.length), Base64.NO_WRAP))
                            .put("encoding", "base64").put("truncated", truncated || safe.length > cap);
                }
                String text = redact(new String(data, charset(content)), secrets);
                return webText(result, text, truncated);
            }
        }
        throw new IOException("Too many redirects");
    }

    static void checkDomain(HttpUrl url, JSONArray domains) throws IOException, JSONException {
        if (domains == null) return;
        for (int i = 0; i < domains.length(); i++) {
            if (url.host().equalsIgnoreCase(domains.getString(i))) return;
        }
        throw new IOException("Host not allowed by networkDomains: " + url.host());
    }

    static List<String> credentials(JSONObject headers) throws JSONException {
        List<String> credentials = new ArrayList<>();
        for (Iterator<String> names = headers.keys(); names.hasNext();) {
            String name = names.next();
            if (credentialHeader(name)) {
                String value = headers.getString(name);
                if (!value.isEmpty()) credentials.add(value);
                String token = value.replaceFirst("(?i)^(Bearer|Basic)\\s+", "");
                if (!token.isEmpty() && !token.equals(value)) credentials.add(token);
                if (name.equalsIgnoreCase("cookie")) for (String part : value.split(";")) {
                    String cookie = part.substring(part.indexOf('=') + 1).trim();
                    if (!cookie.isEmpty()) credentials.add(cookie);
                }
            }
        }
        return credentials;
    }

    static Request webRequest(HttpUrl url, JSONObject headers, boolean forwardCredentials) throws JSONException {
        Request.Builder builder = new Request.Builder().url(url).get()
                .header("User-Agent", "Mozilla/5.0 (compatible; Nexus)")
                .header("Accept", "text/html,text/plain,application/json");
        for (Iterator<String> names = headers.keys(); names.hasNext();) {
            String name = names.next();
            if (forwardCredentials || !credentialHeader(name)) {
                builder.header(name, headers.getString(name));
            }
        }
        if (forwardCredentials && builder.build().header("Authorization") == null
                && (!url.username().isEmpty() || !url.password().isEmpty())) {
            builder.header("Authorization", Credentials.basic(url.username(), url.password(), StandardCharsets.UTF_8));
        }
        return builder.build();
    }

    static JSONObject webText(JSONObject result, String text, boolean truncated) throws JSONException {
        byte[] utf8 = text.getBytes(StandardCharsets.UTF_8);
        if (!truncated && utf8.length <= WEB_CAP) return result.put("body", text);
        String marker = "\n[内容已截断]";
        int end = Math.min(utf8.length, WEB_CAP - marker.getBytes(StandardCharsets.UTF_8).length);
        while (end > 0 && end < utf8.length && (utf8[end] & 0xc0) == 0x80) end--;
        return result.put("truncated", true).put("body", new String(utf8, 0, end, StandardCharsets.UTF_8) + marker);
    }

    static String redact(String text, List<String> credentials) {
        for (String credential : credentials) {
            text = text.replace(credential, "[已隐藏]");
            if (text.length() > WEB_CAP + 1) text = text.substring(0, WEB_CAP + 1);
        }
        return text;
    }

    static HttpUrl checkedUrl(HttpUrl url) throws IOException {
        if (url == null) throw new IOException("Web reads require an HTTP(S) URL");
        return url;
    }

    static String readBody(ResponseBody body, String encoding) throws IOException {
        byte[] data = readBytes(body, encoding, WEB_CAP);
        return new String(data, 0, Math.min(data.length, WEB_CAP), charset(body)) + (data.length > WEB_CAP ? "\n[内容已截断]" : "");
    }

    private static Charset charset(ResponseBody body) {
        return body == null || body.contentType() == null ? StandardCharsets.UTF_8 : body.contentType().charset(StandardCharsets.UTF_8);
    }

    private static byte[] readBytes(ResponseBody body, String encoding, int cap) throws IOException {
        if (body == null) return new byte[0];
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        InputStream input = body.byteStream();
        if (encoding.equalsIgnoreCase("gzip")) input = new GZIPInputStream(input);
        else if (encoding.equalsIgnoreCase("deflate")) input = new InflaterInputStream(input);
        else if (!encoding.isEmpty() && !encoding.equalsIgnoreCase("identity")) throw new IOException("Unsupported web content encoding");
        try (InputStream stream = input) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                int take = Math.min(count, cap + 1 - bytes.size());
                bytes.write(buffer, 0, take);
                if (bytes.size() > cap) break;
            }
        }
        return bytes.toByteArray();
    }

    void close() { }
}
