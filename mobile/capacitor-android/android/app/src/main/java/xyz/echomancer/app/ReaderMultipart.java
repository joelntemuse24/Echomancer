package xyz.echomancer.app;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ReaderMultipart {
    private static final Pattern CONTENT = Pattern.compile("multipart/mixed\\s*;\\s*boundary=\"?([a-zA-Z0-9-]{1,70})\"?");
    private final InputStream in;
    private final String marker;
    record Part(String mime, byte[] bytes) {}

    ReaderMultipart(String content, InputStream in) throws IOException {
        Matcher match = CONTENT.matcher(content);
        if (!match.matches()) throw invalid();
        marker = "--" + match.group(1);
        this.in = in;
    }

    Part next() throws IOException {
        String boundary = line();
        if ((marker + "--").equals(boundary)) return null;
        if (!marker.equals(boundary)) throw invalid();
        String mime = null;
        long length = -1;
        String header;
        while (!(header = line()).isEmpty()) {
            int colon = header.indexOf(':');
            if (colon < 1) throw invalid();
            String key = header.substring(0, colon).toLowerCase(Locale.ROOT);
            String value = header.substring(colon + 1).trim();
            if (key.equals("content-type") && mime == null) mime = value;
            else if (key.equals("content-length") && length == -1 && value.matches("[0-9]{1,8}")) length = Long.parseLong(value);
            else throw invalid();
        }
        if (!("application/json".equals(mime) || "audio/mpeg".equals(mime)) || length <= 0 || length > 16 * 1024 * 1024) throw invalid();
        byte[] bytes = new byte[(int) length];
        for (int read = 0; read < length;) {
            int n = in.read(bytes, read, bytes.length - read);
            if (n < 0) throw new EOFException();
            read += n;
        }
        if (!line().isEmpty()) throw invalid();
        return new Part(mime, bytes);
    }

    private String line() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int n = 0; n < 512; n++) {
            int c = in.read();
            if (c == -1) throw new EOFException();
            if (c == '\r') {
                if (in.read() != '\n') throw invalid();
                return new String(line.toByteArray(), StandardCharsets.US_ASCII);
            }
            line.write(c);
        }
        throw invalid();
    }

    private static IOException invalid() { return new IOException("Invalid reader response."); }
}
