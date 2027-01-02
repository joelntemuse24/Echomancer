package xyz.echomancer.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.content.Intent;
import android.os.Bundle;
import android.os.Looper;
import java.io.File;
import java.io.IOException;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowAlertDialog;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class ReaderActivityTest {
    private Application app;
    private File credentials;

    @Before public void connectReaderLocally() throws IOException {
        app = RuntimeEnvironment.getApplication();
        // Only provide the connection marker; Robolectric records service starts without running the service.
        credentials = new File(app.getNoBackupFilesDir(), "sonalit-reader-credentials");
        assertTrue(credentials.createNewFile());
    }

    @After public void cleanUp() {
        ReaderPlayback.stopReader();
        assertTrue(credentials.delete());
    }

    @Test public void cancellingSelectionDoesNotStartReaderRequests() {
        try (ActivityController<ReaderActivity> controller = openSelection("Résumé")) {
            ReaderActivity activity = controller.get();
            assertNotNull(ShadowAlertDialog.getLatestAlertDialog());
            assertNoReadStarted();

            ShadowAlertDialog.getLatestAlertDialog().getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            shadowOf(Looper.getMainLooper()).idle();

            assertTrue(activity.isFinishing());
            assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).getResultCode());
            assertNull(shadowOf(activity).getResultIntent());
            assertNoReadStarted();
        }
    }

    @Test public void dismissingWithBackDoesNotStartReaderRequests() {
        try (ActivityController<ReaderActivity> controller = openSelection("Résumé")) {
            ShadowAlertDialog.getLatestAlertDialog().onBackPressed();
            shadowOf(Looper.getMainLooper()).idle();

            assertTrue(controller.get().isFinishing());
            assertNoReadStarted();
        }
    }

    @Test public void acceptingStartsReaderWithExactOneWordAndDoesNotReplaceSelection() {
        String word = "Re\u0301sume\u0301";
        try (ActivityController<ReaderActivity> controller = openSelection(word)) {
            ReaderActivity activity = controller.get();
            AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
            assertTrue(shadowOf(dialog).getMessage().toString().endsWith("\n\n" + word));
            assertNoReadStarted();

            dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            shadowOf(Looper.getMainLooper()).idle();

            Intent service = shadowOf(app).getNextStartedService();
            assertNotNull(service);
            assertEquals(ReaderPlayback.class.getName(), service.getComponent().getClassName());
            assertNull(service.getExtras());
            ReaderStartQueue<?> queue = ReflectionHelpers.getStaticField(ReaderPlayback.class, "starts");
            Object pending = ReflectionHelpers.getField(queue, "source");
            assertEquals(word, ReflectionHelpers.callInstanceMethod(pending, "value"));
            assertNull(shadowOf(app).getNextStartedService());
            assertTrue(activity.isFinishing());
            assertEquals(Activity.RESULT_CANCELED, shadowOf(activity).getResultCode());
            assertNull(shadowOf(activity).getResultIntent());
        }
    }

    @Test public void replacingAnIntentRequiresConfirmingTheNewSelection() {
        try (ActivityController<ReaderActivity> controller = openSelection("One")) {
            AlertDialog first = ShadowAlertDialog.getLatestAlertDialog();
            controller.newIntent(selection("Two"));
            AlertDialog second = ShadowAlertDialog.getLatestAlertDialog();
            assertFalse(first.isShowing());
            assertTrue(shadowOf(second).getMessage().toString().endsWith("\n\nTwo"));
            assertNoReadStarted();
        }
    }

    @Test public void recreationDropsUnconfirmedSelection() {
        try (ActivityController<ReaderActivity> controller = openSelection("Private")) {
            Bundle state = new Bundle();
            controller.saveInstanceState(state);
            assertFalse(state.toString().contains("Private"));
            assertNull(controller.get().getIntent().getExtras());
            try (ActivityController<ReaderActivity> recreated = Robolectric.buildActivity(ReaderActivity.class, selection("Private")).create(state)) {
                assertTrue(recreated.get().isFinishing());
                assertNoReadStarted();
            }
        }
    }

    @Test public void sharedTextAndUrlBothRequireConfirmation() {
        for (String shared : new String[] {"A shared article.", "https://example.com/article"}) {
            Intent intent = new Intent(app, ReaderActivity.class).setAction(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, shared);
            try (ActivityController<ReaderActivity> controller = Robolectric.buildActivity(ReaderActivity.class, intent).setup()) {
                AlertDialog dialog = ShadowAlertDialog.getLatestAlertDialog();
                assertNotNull(dialog);
                assertTrue(shadowOf(dialog).getMessage().toString().endsWith("\n\n" + ReaderActivity.preview(shared, shared.startsWith("http"))));
                assertNoReadStarted();
                dialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
                shadowOf(Looper.getMainLooper()).idle();
                assertTrue(controller.get().isFinishing());
                assertNoReadStarted();
            }
        }
    }

    @Test public void linkPreviewIsLiteralBoundedAndDirectionallyIsolated() {
        String url = "https://example.com/\u202E" + "a".repeat(479) + "🟢";
        String preview = ReaderActivity.preview(url, true);
        assertTrue(preview.startsWith("\u2066https://example.com/\\u{202e}"));
        assertTrue(preview.endsWith("…\u2069"));
        assertFalse(preview.contains("\u202E"));
        assertFalse(preview.codePoints().anyMatch(c -> c >= 0xD800 && c <= 0xDFFF));
    }

    private ActivityController<ReaderActivity> openSelection(String text) {
        return Robolectric.buildActivity(ReaderActivity.class, selection(text)).setup();
    }

    private Intent selection(String text) {
        return new Intent(app, ReaderActivity.class).setAction(Intent.ACTION_PROCESS_TEXT).setType("text/plain")
            .putExtra(Intent.EXTRA_PROCESS_TEXT, text);
    }

    private void assertNoReadStarted() {
        assertNull(shadowOf(app).getNextStartedService());
        assertFalse(ReaderPlayback.hasQueuedRead());
    }
}
