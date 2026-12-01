package io.silentsuite.sync.ui;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.util.Log;
import android.view.View;

import androidx.core.view.GravityCompat;
import androidx.drawerlayout.widget.DrawerLayout;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.Configurator;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import io.silentsuite.sync.R;

/** Failure-only evidence for the diagnostic CI lane's synthetic drawer fixture. */
final class Api35DrawerFocusProbe {
    private static final String MARKER = "API35_DRAWER_FOCUS_V1=";
    private static final String CAPTURE_ERROR = "API35_DRAWER_FOCUS_CAPTURE_ERROR";
    private static final int SHELL_LIMIT = 128 * 1024;
    private static final String PACKAGE =
            "(?:io\\.silentsuite\\.android(?:\\.test)?|android|com\\.(?:android|google\\.android)(?:\\.[A-Za-z0-9_]+)*)";
    private static final Pattern COMPONENT =
            Pattern.compile("(?<![.\\w])(" + PACKAGE + "/\\.?[A-Za-z_$][\\w.$]{0,150})(?![.\\w$])");
    private static final Pattern INPUT_WINDOWS = Pattern.compile(
            "(?m)^[ \\t]*FocusedWindows:[ \\t]*(<none>)?\\R((?:[ \\t]+displayId=[^\\r\\n]+\\R)*)");
    private static final Pattern WINDOW = Pattern.compile(
            "(?m)^  Window #\\d+ Window\\{[^ }]+ u\\d+ ([^}\\r\\n]+)\\}:");
    private static final Pattern FOCUS_EVENT = Pattern.compile(
            "(?m)^[ \\t]*(\\d{10})\\.(\\d{3})[ \\t]+\\d+[ \\t]+\\d+[ \\t]+I[ \\t]+input_focus"
                    + "[ \\t]*:[ \\t]*\\[?Focus (entering|leaving) ([^\\r\\n]+?)(?:,[ \\t]*reason=|\\]?$)");
    private static final List<String> SYSTEM_WINDOWS = List.of(
            "Application Not Responding", "BiometricPrompt", "Dream", "InputMethod", "Keyguard",
            "NavigationBar", "NotificationShade", "PermissionDialog", "ScreenDecorOverlay",
            "Splash Screen", "StatusBar", "Toast", "VolumeDialog", "Wallpaper");

    private final String run;
    private final String attempt;
    private final String checkout;
    private volatile UiState before;
    private volatile UiState last;
    private long injectionStartedMs;
    private long injectionReturnedMs;

    private Api35DrawerFocusProbe(String run, String attempt, String checkout) {
        this.run = run;
        this.attempt = attempt;
        this.checkout = checkout;
    }

    static Api35DrawerFocusProbe create() {
        Bundle args = InstrumentationRegistry.getArguments();
        if (Build.VERSION.SDK_INT != 35 || !"35:all".equals(args.getString("scenarioShard"))
                || !"account-recreation-focus".equals(args.getString("scenarioJob"))) {
            return null;
        }
        String run = args.getString("scenarioRun", "");
        String attempt = args.getString("scenarioAttempt", "");
        String checkout = args.getString("scenarioCheckout", "");
        if (!run.matches("[1-9][0-9]{0,19}") || !attempt.matches("[1-9][0-9]{0,19}")
                || !checkout.matches("[0-9a-f]{40}")) {
            return null;
        }
        return new Api35DrawerFocusProbe(run, attempt, checkout);
    }

    void beforeBack(Activity activity) {
        before = new UiState(activity);
    }

    void injectionStarted() {
        injectionStartedMs = System.currentTimeMillis();
    }

    void injectionReturned() {
        injectionReturnedMs = System.currentTimeMillis();
    }

    void lastPoll(Activity activity) {
        last = new UiState(activity);
    }

    void captureFailure(AssertionError original) {
        long failedMs = System.currentTimeMillis();
        long snapshotStartMs = System.currentTimeMillis();
        try {
            Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
            UiAutomation automation = instrumentation.getUiAutomation(
                    Configurator.getInstance().getUiAutomationFlags());
            JSONObject snapshot = new JSONObject();
            JSONObject reads = new JSONObject();
            JSONObject body = new JSONObject()
                    .put("run", run).put("attempt", attempt).put("checkout", checkout)
                    .put("failedMs", failedMs)
                    .put("injectionStartedMs", injectionStartedMs)
                    .put("injectionReturnedMs", injectionReturnedMs)
                    .put("before", before == null ? JSONObject.NULL : before.json())
                    .put("lastPoll", last == null ? JSONObject.NULL : last.json())
                    .put("snapshotStartedMs", snapshotStartMs)
                    .put("snapshot", snapshot).put("reads", reads);

            String input = read(automation, "dumpsys -t 1 input", reads, "input");
            String window = read(automation, "dumpsys -t 1 window", reads, "window");
            String power = read(automation, "dumpsys -t 1 power", reads, "power");
            String activity = read(automation, "dumpsys -t 1 activity activities", reads, "activity");
            body.put("snapshotFinishedMs", System.currentTimeMillis());
            snapshot.put("inputFocus", inputFocus(input))
                    .put("wmFocus", fieldClass("mCurrentFocus", window))
                    .put("resumed", fieldClass("(?:topResumedActivity|mResumedActivity)", activity))
                    .put("screenOnFully", field("\\bmScreenOnFully=(true|false)\\b", window))
                    .put("wakefulness", field("(?m)^\\s*mWakefulness=(Awake|Asleep|Dreaming|Dozing)$", power))
                    .put("visibleWindows", windows(window));
            int keyguardStart = window.indexOf("KeyguardServiceDelegate");
            String keyguard = keyguardStart < 0 ? "" : window.substring(keyguardStart);
            snapshot.put("keyguardShowing", field("(?m)^\\s*showing=(true|false)$", keyguard))
                    .put("keyguardOccluded", field("(?m)^\\s*occluded=(true|false)$", keyguard))
                    .put("keyguardInputRestricted", field("(?m)^\\s*inputRestricted=(true|false)$", keyguard))
                    .put("keyguardScreen", field("(?m)^\\s*screenState=(SCREEN_STATE_[A-Z_]{1,16})$", keyguard));

            long startMs = (injectionStartedMs == 0 ? failedMs : injectionStartedMs) - 3_000;
            String tail = String.format(java.util.Locale.ROOT, "%d.%03d", startMs / 1000, startMs % 1000);
            String events = read(automation, "logcat -b events -t " + tail
                    + " -v threadtime -v epoch -s input_focus:I", reads, "events");
            body.put("focusHistoryStartMs", startMs);
            addFocusHistory(body, events, startMs, failedMs);
            attach(original, body.toString());
        } catch (Exception ignored) {
            // Preserve the original assertion even if the diagnostic infrastructure fails.
            attachRecord(original, CAPTURE_ERROR);
        }
    }

    private static void attach(AssertionError original, String payload) {
        attachRecord(original, MARKER + payload);
    }

    private static void attachRecord(AssertionError original, String record) {
        AssertionError evidence = new AssertionError(record);
        evidence.setStackTrace(new StackTraceElement[0]);
        original.addSuppressed(evidence);
        if (record.length() <= 3_600) {
            Log.i("API35DrawerFocus", record);
        }
    }

    private static String read(UiAutomation automation, String command, JSONObject reads, String key)
            throws JSONException {
        // UiAutomation executes an argv string directly. Bound each command and its bytes,
        // and keep the unfiltered pipe contents in memory.
        try (ParcelFileDescriptor.AutoCloseInputStream input =
                     new ParcelFileDescriptor.AutoCloseInputStream(
                             automation.executeShellCommand("timeout 2 " + command))) {
            byte[] data = input.readNBytes(SHELL_LIMIT + 1);
            if (data.length > SHELL_LIMIT) {
                reads.put(key, "LIMIT");
                return "";
            }
            reads.put(key, data.length == 0 ? "EMPTY" : "READ");
            return new String(data, StandardCharsets.UTF_8);
        } catch (IOException | RuntimeException ignored) {
            reads.put(key, "UNAVAILABLE");
            return "";
        }
    }

    private static String inputFocus(String input) {
        Matcher block = INPUT_WINDOWS.matcher(input);
        String display = field("(?m)^\\s*FocusedDisplayId: (\\d+)$", input);
        if (!block.find() || display.isEmpty()) return "unavailable";
        if (block.group(1) != null) return "none";
        String name = field("(?m)^\\s*displayId=" + display + ", name='([^\\r\\n]*)'$", block.group(2));
        return name.isEmpty() ? "none" : windowClass(name);
    }

    private static String fieldClass(String key, String data) {
        String value = field("(?m)^\\s*" + key + "=(.+)$", data);
        return value.isEmpty() ? "unavailable" : windowClass(value);
    }

    private static JSONArray windows(String window) throws JSONException {
        int listStart = window.indexOf("WINDOW MANAGER WINDOWS");
        String data = listStart < 0 ? "" : window.substring(listStart);
        Matcher blocks = WINDOW.matcher(data);
        JSONArray result = new JSONArray();
        int offset = 0;
        while (result.length() < 8 && blocks.find(offset)) {
            String title = blocks.group(1);
            int bodyStart = blocks.end();
            offset = blocks.find() ? blocks.start() : data.length();
            String body = data.substring(bodyStart, offset);
            if ("true".equals(field("(?m)^\\s*isOnScreen=(true|false)$", body))) {
                result.put(new JSONObject()
                        .put("class", windowClass(title))
                        .put("package", field("\\bpackage=(" + PACKAGE + ")\\s", body))
                        .put("type", field("\\bty=([A-Z][A-Z_]{1,39}|\\d{1,5})(?=\\s|})", body))
                        .put("visible", field("(?m)^\\s*isVisible=(true|false)$", body)));
            }
        }
        return result;
    }

    private static void addFocusHistory(JSONObject output, String text, long fromMs, long toMs)
            throws JSONException {
        Matcher match = FOCUS_EVENT.matcher(text);
        List<JSONObject> before = new ArrayList<>();
        List<JSONObject> after = new ArrayList<>();
        while (match.find()) {
            long epochMs = Long.parseLong(match.group(1)) * 1000 + Integer.parseInt(match.group(2));
            if (epochMs < fromMs || epochMs > toMs) continue;
            JSONObject event = new JSONObject().put("epochMs", epochMs)
                    .put("change", match.group(3)).put("class", windowClass(match.group(4)));
            if (epochMs < output.getLong("injectionStartedMs")) {
                before.add(event);
            } else {
                after.add(event);
            }
        }
        JSONArray history = new JSONArray();
        for (JSONObject event : before.subList(Math.max(0, before.size() - 3), before.size())) {
            history.put(event);
        }
        for (JSONObject event : after.subList(0, Math.min(12, after.size()))) {
            history.put(event);
        }
        output.put("focusHistory", history).put("focusHistoryOmitted",
                Math.max(0, before.size() - 3) + Math.max(0, after.size() - 12));
    }

    private static String windowClass(String raw) {
        Matcher component = COMPONENT.matcher(raw);
        if (component.find()) return component.group(1);
        String wrapped = field("^Window\\{[^ }]+ u\\d+ ([^}]+)\\}$", raw);
        String title = (wrapped.isEmpty() ? raw : wrapped).replaceFirst("^(?:[0-9a-f]+ )?(?:u\\d+ )?", "");
        for (String label : SYSTEM_WINDOWS) {
            if (title.matches(Pattern.quote(label) + "(?:\\d+|[- ].*)?")) return label;
        }
        return "null".equals(title) || "<none>".equals(title) ? "none" : "unclassified";
    }

    private static String field(String pattern, String value) {
        Matcher match = Pattern.compile(pattern).matcher(value);
        return match.find() ? match.group(1) : "";
    }

    private static final class UiState {
        final long epochMs = System.currentTimeMillis();
        final boolean activityFocus;
        final boolean decorFocus;
        final boolean decorVisible;
        final boolean drawerOpen;
        final boolean finishing;

        UiState(Activity activity) {
            View decor = activity.getWindow().peekDecorView();
            DrawerLayout drawer = activity.findViewById(R.id.drawer_layout);
            activityFocus = activity.hasWindowFocus();
            decorFocus = decor != null && decor.hasWindowFocus();
            decorVisible = decor != null && decor.isShown();
            drawerOpen = drawer != null && drawer.isDrawerOpen(GravityCompat.START);
            finishing = activity.isFinishing();
        }

        JSONObject json() throws JSONException {
            return new JSONObject().put("epochMs", epochMs).put("activityFocus", activityFocus)
                    .put("decorFocus", decorFocus).put("decorVisible", decorVisible)
                    .put("drawerOpen", drawerOpen).put("finishing", finishing);
        }
    }
}
