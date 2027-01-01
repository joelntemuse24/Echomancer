package xyz.echomancer.app;

import java.io.File;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** App-private replay storage. The key lives only with the current read. */
final class ReaderReplay {
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final int IV_BYTES = 12;
    private final File directory;
    private SecretKeySpec key;

    ReaderReplay(File root) {
        directory = new File(root, UUID.randomUUID().toString());
        byte[] secret = new byte[32];
        RANDOM.nextBytes(secret);
        key = new SecretKeySpec(secret, "AES");
    }

    synchronized File save(byte[] bytes) throws IOException {
        if (key == null) throw new IOException("Read ended.");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("Could not buffer reader audio.");
        File file = File.createTempFile("part", ".dat", directory);
        byte[] iv = new byte[IV_BYTES];
        RANDOM.nextBytes(iv);
        try (var output = new java.io.FileOutputStream(file)) {
            output.write(iv);
            output.write(cipher(Cipher.ENCRYPT_MODE, iv).doFinal(bytes));
            return file;
        } catch (IOException | GeneralSecurityException error) {
            file.delete();
            throw new IOException("Could not buffer reader audio.", error);
        }
    }

    synchronized byte[] load(File file) throws IOException {
        if (key == null) throw new IOException("Read ended.");
        try (var input = new java.io.FileInputStream(file); var output = new java.io.ByteArrayOutputStream()) {
            byte[] block = new byte[8192];
            for (int n; (n = input.read(block)) != -1;) output.write(block, 0, n);
            byte[] encoded = output.toByteArray();
            if (encoded.length <= IV_BYTES) throw new IOException("Missing buffered reader audio.");
            Cipher cipher = cipher(Cipher.DECRYPT_MODE, java.util.Arrays.copyOf(encoded, IV_BYTES));
            return cipher.doFinal(encoded, IV_BYTES, encoded.length - IV_BYTES);
        } catch (GeneralSecurityException error) {
            throw new IOException("Could not open buffered reader audio.", error);
        }
    }

    private Cipher cipher(int mode, byte[] iv) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, key, new GCMParameterSpec(128, iv));
        return cipher;
    }

    // Invalidate synchronously; cleanup may run after the player has released its sources.
    synchronized void invalidate() { key = null; }
    void delete() { remove(directory); }

    static void clearOrphans(File root) { remove(root); }

    private static void remove(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) remove(child);
        file.delete();
    }
}
