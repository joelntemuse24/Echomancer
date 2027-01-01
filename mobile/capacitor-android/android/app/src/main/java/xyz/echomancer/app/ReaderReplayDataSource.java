package xyz.echomancer.app;

import android.net.Uri;
import androidx.annotation.OptIn;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.ByteArrayDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

@OptIn(markerClass = UnstableApi.class)
final class ReaderReplayDataSource implements DataSource {
    private final ReaderReplay replay;
    private final File file;
    private final List<TransferListener> listeners = new ArrayList<>();
    private ByteArrayDataSource open;

    ReaderReplayDataSource(ReaderReplay replay, File file) { this.replay = replay; this.file = file; }

    @Override public void addTransferListener(TransferListener listener) {
        listeners.add(listener);
        if (open != null) open.addTransferListener(listener);
    }

    @Override public long open(DataSpec spec) throws IOException {
        open = new ByteArrayDataSource(replay.load(file));
        for (TransferListener listener : listeners) open.addTransferListener(listener);
        return open.open(spec);
    }

    @Override public int read(byte[] target, int offset, int length) throws IOException {
        if (open == null) throw new IOException("Reader audio is not open.");
        return open.read(target, offset, length);
    }

    @Override public Uri getUri() { return open == null ? null : open.getUri(); }
    @Override public void close() { if (open != null) { open.close(); open = null; } }
}
