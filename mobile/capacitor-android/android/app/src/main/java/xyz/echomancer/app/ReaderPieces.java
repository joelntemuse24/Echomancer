package xyz.echomancer.app;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Java port of readerPieceSpans; parity is checked against shared fixtures. */
final class ReaderPieces {
    private static final int LIMIT = 800;
    private static final String SPACE = "[\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]";
    private static final Pattern BOUNDARY = Pattern.compile("[.!?\u2026]+[\"\u201d\u2019)\\]]*(?=" + SPACE + "|\\z)|\\n[ \\t]*\\n+");
    private static final Pattern ABBREV = Pattern.compile("(?:^|" + SPACE + ")(?:mr|mrs|ms|dr|st|jr|sr|vs|etc)\\.?$", Pattern.CASE_INSENSITIVE);
    record Span(int start, int end) {}

    static List<Span> split(String text) {
        List<Span> spans = new ArrayList<>();
        Matcher cuts = BOUNDARY.matcher(text);
        int start = 0;
        while (cuts.find()) {
            boolean paragraph = text.charAt(cuts.start()) == '\n';
            if (!paragraph && ABBREV.matcher(text.substring(Math.max(0, cuts.start() - 5), cuts.start() + 1)).find()) continue;
            splitSpan(text, start, paragraph ? cuts.start() : cuts.end(), spans);
            start = cuts.end();
        }
        splitSpan(text, start, text.length(), spans);
        return spans;
    }

    private static void splitSpan(String text, int start, int end, List<Span> spans) {
        while (start < end) {
            while (start < end && space(text.charAt(start))) start++;
            if (start == end) return;
            int cut = start + Math.min(LIMIT, end - start);
            if (cut < end) {
                int word = cut;
                while (word > start && !space(text.charAt(word))) word--;
                if (word > start) cut = word;
                else if (Character.isHighSurrogate(text.charAt(cut - 1))) cut--;
            }
            while (space(text.charAt(cut - 1))) cut--;
            spans.add(new Span(start, cut));
            start = cut;
        }
    }

    static boolean space(char c) {
        return c >= 9 && c <= 13 || c == ' ' || c == 0xa0 || c == 0x1680 || c >= 0x2000 && c <= 0x200a
            || c == 0x2028 || c == 0x2029 || c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff;
    }
}
