package xyz.echomancer.app;

import android.content.Context;
import android.text.TextUtils;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Properties;
import java.util.Set;

/** Overlay consent and app exclusions belong to this installation only. */
final class ReaderOverlaySettings {
    private static final String NAME = "reader_overlay";
    private final AtomicFile file;
    private final Properties values = new Properties();

    ReaderOverlaySettings(Context context) {
        file = new AtomicFile(new File(context.getNoBackupFilesDir(), NAME));
        // The old preferences were backup-eligible; their origin cannot be verified on restore.
        context.deleteSharedPreferences(NAME);
        try (FileInputStream input = file.openRead()) {
            values.load(input);
        } catch (IOException | IllegalArgumentException invalid) {
            values.clear();
        }
    }

    boolean enabled() { return Boolean.parseBoolean(values.getProperty("enabled")); }
    boolean consented() { return Boolean.parseBoolean(values.getProperty("consented")); }

    Set<String> hidden() {
        String apps = values.getProperty("hidden", "");
        return apps.isEmpty() ? Collections.emptySet() : new HashSet<>(Arrays.asList(apps.split("\n")));
    }

    void setEnabled(boolean enabled) { set("enabled", Boolean.toString(enabled)); }
    void consent() { set("consented", "true"); }
    void setHidden(Set<String> apps) { set("hidden", TextUtils.join("\n", apps)); }

    private void set(String key, String value) {
        values.setProperty(key, value);
        FileOutputStream output = null;
        try {
            output = file.startWrite();
            values.store(output, null);
            file.finishWrite(output);
        } catch (IOException failure) {
            file.failWrite(output);
        }
    }
}
