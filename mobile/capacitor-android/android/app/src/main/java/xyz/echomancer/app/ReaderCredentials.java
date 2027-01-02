package xyz.echomancer.app;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class ReaderCredentials {
    private static final String KEY = "sonalit-reader-credentials";
    private static final int IV_BYTES = 12;
    private final AtomicFile file;
    private final File disconnectMarker;

    ReaderCredentials(Context context) { this(context.getNoBackupFilesDir()); }

    ReaderCredentials(File directory) {
        file = new AtomicFile(new File(directory, KEY));
        disconnectMarker = new File(directory, KEY + ".disconnected");
        // A killed process cannot resume a locally disconnected family.
        if (disconnectMarker.exists()) finishDisconnect();
    }

    synchronized boolean beginDisconnect() {
        try (FileOutputStream marker = new FileOutputStream(disconnectMarker)) {
            marker.getFD().sync();
            return true;
        } catch (IOException failure) {
            file.delete();
            return false;
        }
    }

    synchronized void finishDisconnect() {
        file.delete();
        if (!file.getBaseFile().exists()) disconnectMarker.delete();
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey existing = (SecretKey) store.getKey(KEY, null);
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    boolean exists() { return !disconnectMarker.exists() && hasStoredCredentials(); }

    boolean hasStoredCredentials() { return file.getBaseFile().isFile(); }

    String load() throws IOException { return exists() ? loadForRevocation() : null; }

    synchronized String loadForRevocation() throws IOException {
        if (!hasStoredCredentials()) return null;
        try {
            byte[] data = Base64.decode(file.readFully(), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, data, 0, IV_BYTES));
            return new String(cipher.doFinal(data, IV_BYTES, data.length - IV_BYTES), StandardCharsets.UTF_8);
        } catch (Exception error) {
            clear();
            throw new IOException("Connect the Android reader again.");
        }
    }

    synchronized void save(String refresh) throws IOException {
        FileOutputStream output = null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = cipher.getIV();
            if (iv.length != IV_BYTES) throw new IOException();
            byte[] encrypted = cipher.doFinal(refresh.getBytes(StandardCharsets.UTF_8));
            byte[] data = Arrays.copyOf(iv, IV_BYTES + encrypted.length);
            System.arraycopy(encrypted, 0, data, IV_BYTES, encrypted.length);
            output = file.startWrite();
            output.write(Base64.encode(data, Base64.NO_WRAP));
            file.finishWrite(output);
        } catch (Exception error) {
            if (output != null) file.failWrite(output);
            throw new IOException("Could not save the reader connection.");
        }
    }

    synchronized void clear() { file.delete(); }
}
