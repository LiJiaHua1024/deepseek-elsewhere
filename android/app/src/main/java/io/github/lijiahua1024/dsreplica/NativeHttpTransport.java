package io.github.lijiahua1024.dsreplica;

import android.util.Base64;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.charset.IllegalCharsetNameException;
import java.nio.charset.StandardCharsets;
import java.nio.charset.UnsupportedCharsetException;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import org.json.JSONException;
import org.json.JSONObject;

/** Executes one-shot HTTP(S) requests on a background thread for the bundled WebView. */
final class NativeHttpTransport {
    private static final int DEFAULT_TIMEOUT_MS = 15_000;
    private static final int MIN_TIMEOUT_MS = 1_000;
    private static final int MAX_TIMEOUT_MS = 120_000;
    private static final int MAX_REDIRECTS = 5;
    private static final int MAX_BODY_BYTES = 2 * 1024 * 1024;
    private static final int MAX_BINARY_BODY_BYTES = 32 * 1024 * 1024;
    private static final String DEFAULT_USER_AGENT =
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

    private final Map<String, Call> activeCalls = new ConcurrentHashMap<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();

    boolean begin(String requestId, String payloadJson, Consumer<String> emit) {
        if (requestId == null || requestId.isEmpty() || payloadJson == null || emit == null) {
            return false;
        }
        try {
            JSONObject payload = new JSONObject(payloadJson);
            String rawUrl = payload.optString("url", "");
            URI initialUri = parseWebUri(rawUrl);
            if (initialUri == null) {
                return false;
            }
            String method = payload.optString("method", "GET").toUpperCase(Locale.ROOT);
            if (!"GET".equals(method)
                    && !"HEAD".equals(method)
                    && !"POST".equals(method)
                    && !"PUT".equals(method)
                    && !"PATCH".equals(method)
                    && !"DELETE".equals(method)
                    && !"MKCOL".equals(method)) {
                return false;
            }
            int timeoutMs = payload.has("timeoutMs")
                ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, payload.optInt("timeoutMs", DEFAULT_TIMEOUT_MS)))
                : DEFAULT_TIMEOUT_MS;
            String bodyBase64 = payload.isNull("bodyBase64") ? null : payload.optString("bodyBase64", null);
            String body = payload.isNull("body") ? null : payload.optString("body", null);
            final byte[] bodyBytes;
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                if (bodyBase64 != null) {
                    bodyBytes = bodyBase64.isEmpty() ? new byte[0] : Base64.decode(bodyBase64, Base64.DEFAULT);
                } else if (body != null) {
                    bodyBytes = body.getBytes(StandardCharsets.UTF_8);
                } else {
                    bodyBytes = null;
                }
            } else {
                bodyBytes = null;
            }
            boolean binaryResponse = "base64".equalsIgnoreCase(payload.optString("responseEncoding", "text"));
            List<HeaderEntry> headers = parseHeaders(payload.optJSONObject("headers"));

            Call call = new Call();
            Call previous = activeCalls.putIfAbsent(requestId, call);
            if (previous != null) {
                return false;
            }
            workers.execute(() -> run(requestId, call, initialUri, method, headers, bodyBytes, timeoutMs, binaryResponse, emit));
            return true;
        } catch (JSONException | IllegalArgumentException ignored) {
            return false;
        }
    }

    boolean beginMultipartAudio(String requestId, String payloadJson, byte[] wavBytes, Consumer<String> emit) {
        if (requestId == null || requestId.isEmpty() || payloadJson == null || wavBytes == null
                || wavBytes.length == 0 || emit == null) {
            return false;
        }
        try {
            JSONObject payload = new JSONObject(payloadJson);
            URI initialUri = parseWebUri(payload.optString("url", ""));
            if (initialUri == null) {
                return false;
            }
            int timeoutMs = payload.has("timeoutMs")
                ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, payload.optInt("timeoutMs", 60_000)))
                : 60_000;
            String fileField = payload.optString("fileField", "file");
            if (fileField.isEmpty()) fileField = "file";
            String fileName = payload.optString("fileName", "recording.wav");
            if (fileName.isEmpty()) fileName = "recording.wav";
            String fileMime = payload.optString("fileMime", "audio/wav");
            if (fileMime.isEmpty()) fileMime = "audio/wav";

            String boundary = "----ElsewhereBoundary" + UUID.randomUUID().toString().replace("-", "");
            List<HeaderEntry> headers = parseHeaders(payload.optJSONObject("headers"));
            headers.removeIf(entry -> "content-type".equalsIgnoreCase(entry.name));
            headers.add(new HeaderEntry("Content-Type", "multipart/form-data; boundary=" + boundary));

            ByteArrayOutputStream multipart = new ByteArrayOutputStream();
            JSONObject fields = payload.optJSONObject("fields");
            if (fields != null) {
                Iterator<String> keys = fields.keys();
                while (keys.hasNext()) {
                    String name = keys.next();
                    if (name == null || name.isEmpty() || fields.isNull(name)) continue;
                    String value = fields.optString(name, "");
                    writeMultipartTextField(multipart, boundary, name, value);
                }
            }
            writeMultipartFileField(multipart, boundary, fileField, fileName, fileMime, wavBytes);
            multipart.write(("--" + boundary + "--\r\n").getBytes(StandardCharsets.US_ASCII));
            byte[] bodyBytes = multipart.toByteArray();

            Call call = new Call();
            Call previous = activeCalls.putIfAbsent(requestId, call);
            if (previous != null) {
                return false;
            }
            workers.execute(() -> run(requestId, call, initialUri, "POST", headers, bodyBytes, timeoutMs, false, emit));
            return true;
        } catch (JSONException | IOException | IllegalArgumentException ignored) {
            return false;
        }
    }

    private static void writeMultipartTextField(
        ByteArrayOutputStream out,
        String boundary,
        String name,
        String value
    ) throws IOException {
        String safeName = sanitizeQuotedHeaderValue(name);
        out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(("Content-Disposition: form-data; name=\"" + safeName + "\"\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        out.write(value.getBytes(StandardCharsets.UTF_8));
        out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
    }

    private static void writeMultipartFileField(
        ByteArrayOutputStream out,
        String boundary,
        String fieldName,
        String fileName,
        String mimeType,
        byte[] bytes
    ) throws IOException {
        String safeField = sanitizeQuotedHeaderValue(fieldName);
        String safeFile = sanitizeQuotedHeaderValue(fileName);
        String safeMime = mimeType.replace("\r", "").replace("\n", "");
        out.write(("--" + boundary + "\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(("Content-Disposition: form-data; name=\"" + safeField + "\"; filename=\"" + safeFile + "\"\r\n")
            .getBytes(StandardCharsets.UTF_8));
        out.write(("Content-Type: " + safeMime + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
    }

    private static String sanitizeQuotedHeaderValue(String value) {
        return value.replace("\r", "").replace("\n", "").replace("\"", "_");
    }

    private void run(
        String requestId,
        Call call,
        URI initialUri,
        String initialMethod,
        List<HeaderEntry> headers,
        byte[] initialBody,
        int timeoutMs,
        boolean binaryResponse,
        Consumer<String> emit
    ) {
        URI currentUri = initialUri;
        String currentMethod = initialMethod;
        byte[] currentBody = initialBody;
        int redirects = 0;
        int maxBytes = binaryResponse ? MAX_BINARY_BODY_BYTES : MAX_BODY_BYTES;
        HttpURLConnection conn = null;
        try {
            while (true) {
                if (call.cancelled) {
                    return;
                }
                boolean hostChanged = !sameOrigin(initialUri, currentUri);
                if ("MKCOL".equals(currentMethod)) {
                    RawHttpResult raw = executeSocketHop(call, currentUri, currentMethod, headers, hostChanged, currentBody, timeoutMs, maxBytes);
                    if (call.cancelled) {
                        return;
                    }
                    if (isRedirect(raw.status)) {
                        if (redirects >= MAX_REDIRECTS) {
                            emitError(requestId, "Too many redirects", emit);
                            return;
                        }
                        String location = raw.headers.optString("location", "");
                        if (location.isEmpty()) {
                            emitError(requestId, "Redirect missing Location header", emit);
                            return;
                        }
                        URI nextUri = parseWebUri(currentUri.resolve(location).toString());
                        if (nextUri == null) {
                            emitError(requestId, "Invalid redirect target", emit);
                            return;
                        }
                        if (raw.status == 303 || ((raw.status == 301 || raw.status == 302) && "POST".equals(currentMethod))) {
                            currentMethod = "GET";
                            currentBody = null;
                        }
                        currentUri = nextUri;
                        redirects++;
                        continue;
                    }
                    emitBodyResult(requestId, raw.status, raw.contentType, raw.headers, raw.bytes, raw.truncated, binaryResponse, emit);
                    return;
                }

                conn = (HttpURLConnection) currentUri.toURL().openConnection();
                call.connection = conn;
                if (call.cancelled) {
                    return;
                }
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                conn.setRequestMethod(currentMethod);

                boolean hasUserAgent = false;
                for (HeaderEntry entry : headers) {
                    String lower = entry.name.toLowerCase(Locale.ROOT);
                    if ("accept-encoding".equals(lower)) {
                        continue;
                    }
                    if (hostChanged && isSensitiveHeader(lower)) {
                        continue;
                    }
                    if ("user-agent".equals(lower)) {
                        hasUserAgent = true;
                    }
                    conn.setRequestProperty(entry.name, entry.value);
                }
                if (!hasUserAgent) {
                    conn.setRequestProperty("User-Agent", DEFAULT_USER_AGENT);
                }

                if (!"GET".equals(currentMethod) && !"HEAD".equals(currentMethod) && currentBody != null) {
                    byte[] data = currentBody;
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(data.length);
                    try (OutputStream output = conn.getOutputStream()) {
                        if (data.length > 0) {
                            output.write(data);
                        }
                    }
                }

                int status = conn.getResponseCode();
                if (isRedirect(status)) {
                    if (redirects >= MAX_REDIRECTS) {
                        if (!call.cancelled) {
                            emitError(requestId, "Too many redirects", emit);
                        }
                        return;
                    }
                    String location = conn.getHeaderField("Location");
                    if (location == null || location.isEmpty()) {
                        if (!call.cancelled) {
                            emitError(requestId, "Redirect missing Location header", emit);
                        }
                        return;
                    }
                    URI nextUri = parseWebUri(currentUri.resolve(location).toString());
                    if (nextUri == null) {
                        if (!call.cancelled) {
                            emitError(requestId, "Invalid redirect target", emit);
                        }
                        return;
                    }
                    if (status == 303 || ((status == 301 || status == 302) && "POST".equals(currentMethod))) {
                        currentMethod = "GET";
                        currentBody = null;
                    }
                    currentUri = nextUri;
                    redirects++;
                    conn.disconnect();
                    call.connection = null;
                    conn = null;
                    continue;
                }

                String contentType = conn.getContentType();
                JSONObject responseHeaders = collectResponseHeaders(conn);
                boolean truncated = false;
                byte[] responseBytes = new byte[0];
                if (!"HEAD".equals(currentMethod)) {
                    try (InputStream input = status >= 400 ? conn.getErrorStream() : conn.getInputStream()) {
                        if (input != null) {
                            ByteArrayOutputStream output = new ByteArrayOutputStream();
                            byte[] buffer = new byte[8192];
                            int total = 0;
                            int count;
                            while (!call.cancelled && total < maxBytes
                                    && (count = input.read(buffer, 0, Math.min(buffer.length, maxBytes - total))) != -1) {
                                output.write(buffer, 0, count);
                                total += count;
                            }
                            if (!call.cancelled && total == maxBytes && input.read() != -1) {
                                truncated = true;
                            }
                            responseBytes = output.toByteArray();
                        }
                    }
                }
                if (!call.cancelled) {
                    emitBodyResult(requestId, status, contentType, responseHeaders, responseBytes, truncated, binaryResponse, emit);
                }
                return;
            }
        } catch (IOException | RuntimeException error) {
            if (!call.cancelled) {
                String message = error.getMessage();
                emitError(requestId, message != null && !message.isEmpty() ? message : error.getClass().getSimpleName(), emit);
            }
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
            activeCalls.remove(requestId, call);
        }
    }

    private RawHttpResult executeSocketHop(
        Call call,
        URI uri,
        String method,
        List<HeaderEntry> headers,
        boolean hostChanged,
        byte[] body,
        int timeoutMs,
        int maxBytes
    ) throws IOException {
        boolean https = "https".equalsIgnoreCase(uri.getScheme());
        String host = uri.getHost();
        int port = effectivePort(uri);
        Socket rawSocket = new Socket();
        Socket active = rawSocket;
        call.socket = rawSocket;
        try {
            rawSocket.connect(new InetSocketAddress(host, port), timeoutMs);
            rawSocket.setSoTimeout(timeoutMs);
            if (https) {
                SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                    .createSocket(rawSocket, host, port, true);
                active = ssl;
                call.socket = ssl;
                ssl.setSoTimeout(timeoutMs);
                ssl.startHandshake();
                if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.getSession())) {
                    throw new SSLPeerUnverifiedException("Hostname " + host + " not verified");
                }
            }
            String path = uri.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            if (uri.getRawQuery() != null) path += "?" + uri.getRawQuery();
            StringBuilder req = new StringBuilder();
            req.append(method).append(' ').append(path).append(" HTTP/1.1\r\n");
            boolean hasHost = false;
            boolean hasUserAgent = false;
            for (HeaderEntry entry : headers) {
                String lower = entry.name.toLowerCase(Locale.ROOT);
                if ("accept-encoding".equals(lower) || "connection".equals(lower) || "content-length".equals(lower)) {
                    continue;
                }
                if (hostChanged && isSensitiveHeader(lower)) {
                    continue;
                }
                if ("host".equals(lower)) hasHost = true;
                if ("user-agent".equals(lower)) hasUserAgent = true;
                req.append(entry.name.replace("\r", "").replace("\n", ""))
                    .append(": ")
                    .append(entry.value.replace("\r", "").replace("\n", ""))
                    .append("\r\n");
            }
            if (!hasHost) {
                String hostHeader = uri.getPort() != -1 ? host + ":" + uri.getPort() : host;
                req.append("Host: ").append(hostHeader).append("\r\n");
            }
            if (!hasUserAgent) {
                req.append("User-Agent: ").append(DEFAULT_USER_AGENT).append("\r\n");
            }
            req.append("Connection: close\r\n");
            if (body != null && !"GET".equals(method) && !"HEAD".equals(method)) {
                req.append("Content-Length: ").append(body.length).append("\r\n");
            }
            req.append("\r\n");

            OutputStream out = active.getOutputStream();
            out.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (body != null && body.length > 0 && !"GET".equals(method) && !"HEAD".equals(method)) {
                out.write(body);
            }
            out.flush();

            BufferedInputStream in = new BufferedInputStream(active.getInputStream());
            String statusLine = readAsciiLine(in);
            if (statusLine == null || !statusLine.startsWith("HTTP/")) {
                throw new IOException("Invalid HTTP response");
            }
            String[] statusParts = statusLine.split(" ", 3);
            int status = statusParts.length >= 2 ? Integer.parseInt(statusParts[1]) : 0;
            JSONObject responseHeaders = new JSONObject();
            String contentType = "";
            int contentLength = -1;
            boolean chunked = false;
            String line;
            while ((line = readAsciiLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon <= 0) continue;
                String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = line.substring(colon + 1).trim();
                try {
                    String prev = responseHeaders.optString(name, null);
                    responseHeaders.put(name, prev != null && !prev.isEmpty() ? prev + ", " + value : value);
                } catch (JSONException ignored) {
                }
                if ("content-type".equals(name)) contentType = value;
                if ("content-length".equals(name)) {
                    try {
                        contentLength = Integer.parseInt(value);
                    } catch (NumberFormatException ignored) {
                    }
                }
                if ("transfer-encoding".equals(name) && value.toLowerCase(Locale.ROOT).contains("chunked")) {
                    chunked = true;
                }
            }
            boolean truncated = false;
            ByteArrayOutputStream bodyOut = new ByteArrayOutputStream();
            if (!"HEAD".equals(method) && status != 204 && status != 304) {
                if (chunked) {
                    truncated = readChunkedBody(in, bodyOut, maxBytes, call);
                } else if (contentLength >= 0) {
                    truncated = readFixedBody(in, bodyOut, contentLength, maxBytes, call);
                } else {
                    truncated = readUntilEof(in, bodyOut, maxBytes, call);
                }
            }
            return new RawHttpResult(status, contentType, responseHeaders, bodyOut.toByteArray(), truncated);
        } finally {
            call.socket = null;
            try {
                active.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') buf.write(b);
        }
        if (!any && buf.size() == 0) return null;
        return buf.toString(StandardCharsets.ISO_8859_1.name());
    }

    private static boolean readFixedBody(InputStream in, ByteArrayOutputStream out, int length, int maxBytes, Call call) throws IOException {
        byte[] buffer = new byte[8192];
        int remaining = length;
        int total = 0;
        while (!call.cancelled && remaining > 0 && total < maxBytes) {
            int toRead = Math.min(buffer.length, Math.min(remaining, maxBytes - total));
            int count = in.read(buffer, 0, toRead);
            if (count == -1) break;
            out.write(buffer, 0, count);
            remaining -= count;
            total += count;
        }
        return !call.cancelled && remaining > 0 && total == maxBytes;
    }

    private static boolean readUntilEof(InputStream in, ByteArrayOutputStream out, int maxBytes, Call call) throws IOException {
        byte[] buffer = new byte[8192];
        int total = 0;
        int count;
        while (!call.cancelled && total < maxBytes
                && (count = in.read(buffer, 0, Math.min(buffer.length, maxBytes - total))) != -1) {
            out.write(buffer, 0, count);
            total += count;
        }
        return !call.cancelled && total == maxBytes && in.read() != -1;
    }

    private static boolean readChunkedBody(InputStream in, ByteArrayOutputStream out, int maxBytes, Call call) throws IOException {
        byte[] buffer = new byte[8192];
        int total = 0;
        while (!call.cancelled) {
            String sizeLine = readAsciiLine(in);
            if (sizeLine == null) break;
            int semi = sizeLine.indexOf(';');
            String hex = (semi >= 0 ? sizeLine.substring(0, semi) : sizeLine).trim();
            if (hex.isEmpty()) continue;
            int chunkSize = Integer.parseInt(hex, 16);
            if (chunkSize == 0) break;
            int remaining = chunkSize;
            while (!call.cancelled && remaining > 0) {
                int count = in.read(buffer, 0, Math.min(buffer.length, remaining));
                if (count == -1) return false;
                if (total < maxBytes) {
                    int writeLen = Math.min(count, maxBytes - total);
                    out.write(buffer, 0, writeLen);
                    total += writeLen;
                    if (writeLen < count) {
                        return true;
                    }
                } else {
                    return true;
                }
                remaining -= count;
            }
            readAsciiLine(in);
        }
        return false;
    }

    private static void emitBodyResult(
        String id,
        int status,
        String contentType,
        JSONObject responseHeaders,
        byte[] bytes,
        boolean truncated,
        boolean binaryResponse,
        Consumer<String> emit
    ) {
        String text = "";
        String bodyBase64 = null;
        if (binaryResponse) {
            bodyBase64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
        } else {
            text = new String(bytes, resolveCharset(contentType));
        }
        emitResponse(id, status >= 200 && status < 300, status, contentType, responseHeaders, text, bodyBase64, truncated, emit);
    }

    void cancel(String requestId) {
        Call call = activeCalls.remove(requestId);
        if (call == null) {
            return;
        }
        call.cancelled = true;
        HttpURLConnection conn = call.connection;
        if (conn != null) {
            conn.disconnect();
        }
        Socket socket = call.socket;
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    void close() {
        workers.shutdownNow();
        for (String id : activeCalls.keySet()) {
            cancel(id);
        }
    }

    private static URI parseWebUri(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) {
            return null;
        }
        try {
            URI uri = URI.create(rawUrl);
            String scheme = uri.getScheme();
            if ((!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))
                    || uri.getHost() == null
                    || uri.getUserInfo() != null) {
                return null;
            }
            return uri;
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static boolean sameOrigin(URI a, URI b) {
        String schemeA = a.getScheme();
        String schemeB = b.getScheme();
        String hostA = a.getHost();
        String hostB = b.getHost();
        if (schemeA == null || schemeB == null || hostA == null || hostB == null) {
            return false;
        }
        return schemeA.equalsIgnoreCase(schemeB)
            && hostA.equalsIgnoreCase(hostB)
            && effectivePort(a) == effectivePort(b);
    }

    private static int effectivePort(URI uri) {
        int port = uri.getPort();
        if (port != -1) {
            return port;
        }
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    private static boolean isSensitiveHeader(String lowerName) {
        return "authorization".equals(lowerName)
            || "x-api-key".equals(lowerName)
            || "x-subscription-token".equals(lowerName)
            || "x-amz-security-token".equals(lowerName);
    }

    private static boolean isRedirect(int status) {
        return status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
    }

    private static List<HeaderEntry> parseHeaders(JSONObject headersObj) {
        List<HeaderEntry> list = new ArrayList<>();
        if (headersObj == null) {
            return list;
        }
        Iterator<String> keys = headersObj.keys();
        while (keys.hasNext()) {
            String name = keys.next();
            if (name != null && !name.isEmpty() && !headersObj.isNull(name)) {
                String value = headersObj.optString(name, null);
                if (value != null) {
                    list.add(new HeaderEntry(name, value));
                }
            }
        }
        return list;
    }

    private static Charset resolveCharset(String contentType) {
        if (contentType == null || contentType.isEmpty()) {
            return StandardCharsets.UTF_8;
        }
        String[] parts = contentType.split(";");
        for (int i = 1; i < parts.length; i++) {
            String part = parts[i].trim();
            if (part.regionMatches(true, 0, "charset=", 0, 8)) {
                String raw = part.substring(8).trim();
                if (raw.length() >= 2 && ((raw.startsWith("\"") && raw.endsWith("\""))
                        || (raw.startsWith("'") && raw.endsWith("'")))) {
                    raw = raw.substring(1, raw.length() - 1).trim();
                }
                if (!raw.isEmpty()) {
                    try {
                        return Charset.forName(raw);
                    } catch (IllegalCharsetNameException | UnsupportedCharsetException ignored) {
                        return StandardCharsets.UTF_8;
                    }
                }
            }
        }
        return StandardCharsets.UTF_8;
    }

    private static JSONObject collectResponseHeaders(HttpURLConnection conn) {
        JSONObject map = new JSONObject();
        Map<String, List<String>> fields = conn.getHeaderFields();
        if (fields == null) {
            return map;
        }
        for (Map.Entry<String, List<String>> entry : fields.entrySet()) {
            String key = entry.getKey();
            List<String> values = entry.getValue();
            if (key == null || values == null || values.isEmpty()) {
                continue;
            }
            String lower = key.toLowerCase(Locale.ROOT);
            String joined = String.join(", ", values);
            try {
                map.put(lower, joined);
            } catch (JSONException ignored) {
            }
        }
        return map;
    }

    private static void emitResponse(
        String id,
        boolean ok,
        int status,
        String contentType,
        JSONObject headers,
        String text,
        String bodyBase64,
        boolean truncated,
        Consumer<String> emit
    ) {
        try {
            JSONObject json = new JSONObject();
            json.put("id", id);
            json.put("ok", ok);
            json.put("status", status);
            json.put("contentType", contentType != null ? contentType : "");
            json.put("headers", headers != null ? headers : new JSONObject());
            json.put("text", text != null ? text : "");
            if (bodyBase64 != null) {
                json.put("bodyBase64", bodyBase64);
            }
            json.put("truncated", truncated);
            emit.accept(safeJson(json));
        } catch (JSONException ignored) {
        }
    }

    private static void emitError(String id, String message, Consumer<String> emit) {
        try {
            JSONObject json = new JSONObject();
            json.put("id", id);
            json.put("ok", false);
            json.put("status", 0);
            json.put("contentType", "");
            json.put("text", "");
            json.put("error", message);
            emit.accept(safeJson(json));
        } catch (JSONException ignored) {
        }
    }

    private static String safeJson(JSONObject json) {
        return json.toString()
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029");
    }

    private static final class HeaderEntry {
        final String name;
        final String value;

        HeaderEntry(String name, String value) {
            this.name = name;
            this.value = value;
        }
    }

    private static final class RawHttpResult {
        final int status;
        final String contentType;
        final JSONObject headers;
        final byte[] bytes;
        final boolean truncated;

        RawHttpResult(int status, String contentType, JSONObject headers, byte[] bytes, boolean truncated) {
            this.status = status;
            this.contentType = contentType;
            this.headers = headers;
            this.bytes = bytes;
            this.truncated = truncated;
        }
    }

    private static final class Call {
        volatile boolean cancelled;
        volatile HttpURLConnection connection;
        volatile Socket socket;
    }
}
