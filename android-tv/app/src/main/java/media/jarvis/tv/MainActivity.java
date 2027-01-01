package media.jarvis.tv;

import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import javax.net.ssl.SSLException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Jarvis Media for Android TV / Google TV.
 *
 * A thin shell around the Jarvis Media website running on the home PC. All of
 * the interface lives on the server, so updating the site updates this app.
 * The shell adds what a TV needs and a browser lacks: a launcher tile, remote
 * Back handling, a way to hand a title to the Plex app, and a setup screen for
 * the server address.
 *
 * The APK is built once by CI, so it can't know this home's address. When no
 * address is saved yet, or the saved one stops answering (the PC got a new IP
 * from the router), the app looks for the server: first by its Tailscale name,
 * then on the TV's own network.
 *
 * When it still cannot be reached, one screen says why (no network, Tailscale,
 * the computer, or Jarvis) with one button, and goes away by itself once the
 * server answers. A Tailscale that is off is first asked to connect, with its
 * own broadcast; if that brings no VPN within a few seconds, the screen offers
 * to open it. Neither has been tried on a TV box.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "jarvis";
    private static final String PREF_SERVER_URL = "server_url";
    private static final String PLEX_PACKAGE = "com.plexapp.android";
    private static final String TAILSCALE_PACKAGE = "com.tailscale.ipn";
    private static final String TAILSCALE_RECEIVER = "com.tailscale.ipn.IPNReceiver";
    private static final String TAILSCALE_CONNECT = "com.tailscale.ipn.CONNECT_VPN";
    /** How long Tailscale has to connect before the screen about it shows. */
    private static final long CONNECT_WAIT_MS = 6_000;
    /** How often the problem screen looks again. */
    private static final long RECHECK_MS = 5_000;
    /** A restart of Jarvis is over within this, and needs no screen of its own. */
    private static final long LOST_CONFIRM_MS = 8_000;
    /** A new VPN network needs a moment before names resolve through it. */
    private static final long SETTLE_MS = 1_000;
    /** As many addresses as the server takes. */
    private static final int MAX_ADDRESSES = 8;
    private static final int BACKGROUND = Color.rgb(10, 10, 10);
    private static final int ACCENT = Color.rgb(99, 102, 241);
    /** Show the setup screen instead of a black window if the page hasn't loaded by then. */
    private static final long LOAD_TIMEOUT_MS = 12_000;
    private static final int PROBE_THREADS = 48;
    private static final int PROBE_CONNECT_TIMEOUT_MS = 800;
    private static final int PROBE_READ_TIMEOUT_MS = 3_000;
    private static final int PROBE_MAX_BYTES = 8_192;

    private WebView webView;
    private LinearLayout setupView;
    private EditText addressInput;
    private TextView setupMessage;
    private SharedPreferences prefs;
    /** Set when the main page failed to load, so onPageFinished does not hide the setup screen. */
    private boolean loadFailed;
    /** The network search runs at most once per failed connection streak, so a dead server can't loop it. */
    private boolean searchedThisLaunch;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable loadTimeout = () -> {
        webView.stopLoading();
        onLoadFailed();
    };
    private ExecutorService search;

    private LinearLayout problemView;
    private TextView problemMessage;
    private Button problemButton;
    private ConnectivityManager network;
    /** The page is up, so coming back is a matter of showing it again. */
    private boolean pageLoaded;
    /** The page failed to load although the server answered: once is tried again. */
    private boolean retriedLoad;
    private boolean resumed;
    private boolean waitingForVpn;
    /** When the wait for the connect broadcast ends; 0 before it is sent. */
    private long connectDeadline;
    /** Only the answer to the latest check counts. */
    private int checkNumber;
    private final Runnable recheck = this::check;
    private final ConnectivityManager.NetworkCallback networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network available) {
            NetworkCapabilities caps = network.getNetworkCapabilities(available);
            boolean vpn = caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
            main.post(() -> onNetwork(vpn));
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BACKGROUND);
        webView = buildWebView();
        setupView = buildSetupView();
        root.addView(webView, matchParent());
        root.addView(setupView, matchParent());
        problemView = buildProblemView();
        root.addView(problemView, matchParent());
        setContentView(root);

        network = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        // A VPN is not among the networks a plain request asks for.
        network.registerNetworkCallback(
                new NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(),
                networkCallback);

        if (savedInstanceState != null && webView.restoreState(savedInstanceState) != null) {
            showWeb();
        } else if (!prefs.contains(PREF_SERVER_URL)) {
            // First run: the built-in default is almost certainly not this home's PC.
            findServer();
        } else {
            connect();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    /** Pauses what plays in the page while another app is on the screen. */
    @Override
    protected void onPause() {
        resumed = false;
        main.removeCallbacks(recheck);
        webView.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        webView.onResume();
        tellAddresses();
        resumed = true;
        // Back from Tailscale or the network settings.
        if (problemView.getVisibility() == View.VISIBLE || connectDeadline != 0) check();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        network.unregisterNetworkCallback(networkCallback);
        if (search != null) search.shutdownNow();
        ((ViewGroup) webView.getParent()).removeView(webView);
        webView.destroy();
        super.onDestroy();
    }

    // --- server address ---

    private String serverUrl() {
        return prefs.getString(PREF_SERVER_URL, BuildConfig.DEFAULT_SERVER_URL);
    }

    private void connect() {
        // An address was chosen: what a search still finds must not replace it.
        if (search != null) {
            search.shutdownNow();
            search = null;
        }
        loadFailed = false;
        pageLoaded = false;
        showWeb();
        main.removeCallbacks(loadTimeout);
        main.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
        webView.loadUrl(serverUrl() + "/?tv=1");
    }

    private void onLoadFailed() {
        main.removeCallbacks(loadTimeout);
        if (loadFailed) return;
        loadFailed = true;
        // Searching the home network only helps an address on it.
        if (!searchedThisLaunch && !ServerAddress.needsTailscale(Uri.parse(serverUrl()).getHost())) findServer();
        else check();
    }

    // --- why the server cannot be reached ---

    /** Find out what is wrong, off the UI thread, then show it or come back. */
    private void check() {
        main.removeCallbacks(recheck);
        final int number = ++checkNumber;
        final String url = serverUrl();
        new Thread(() -> {
            Diagnosis.Reach reach = reach(url);
            Diagnosis.Problem problem = Diagnosis.of(hasNetwork(),
                    ServerAddress.needsTailscale(Uri.parse(url).getHost()), tailscaleLaunch() != null, vpnActive(), reach);
            runOnUiThread(() -> {
                if (number == checkNumber && !isDestroyed()) answer(problem);
            });
        }, "jarvis-check").start();
    }

    private void answer(Diagnosis.Problem problem) {
        if (problem == Diagnosis.Problem.TAILSCALE_OFF && connectDeadline == 0) {
            connectDeadline = SystemClock.elapsedRealtime() + CONNECT_WAIT_MS;
            sendBroadcast(new Intent(TAILSCALE_CONNECT)
                    .setClassName(TAILSCALE_PACKAGE, TAILSCALE_RECEIVER)
                    .addFlags(Intent.FLAG_INCLUDE_STOPPED_PACKAGES));
        }
        if (problem != Diagnosis.Problem.NONE && SystemClock.elapsedRealtime() < connectDeadline) {
            main.removeCallbacks(loadTimeout);
            if (!pageLoaded) webView.setVisibility(View.INVISIBLE);
            if (resumed) main.postDelayed(recheck, SETTLE_MS);
            return;
        }
        if (problem == Diagnosis.Problem.NONE) {
            connectDeadline = 0;
            waitingForVpn = false;
            if (pageLoaded) showWeb();
            else if (!retriedLoad) {
                retriedLoad = true;
                connect();
            } else showSetup(getString(R.string.cannot_reach, serverUrl()));
            return;
        }
        // First run with nothing wrong on the TV's side: the address is what is missing.
        boolean serverSide = problem == Diagnosis.Problem.SERVER_OFF || problem == Diagnosis.Problem.JARVIS_DOWN;
        if (serverSide && !prefs.contains(PREF_SERVER_URL)) {
            showSetup(getString(R.string.not_found));
            return;
        }
        showProblem(problem);
    }

    private void showProblem(Diagnosis.Problem problem) {
        switch (problem) {
            case NO_NETWORK:
                problemText(R.string.no_network, R.string.network_settings, () -> open(new Intent(Settings.ACTION_SETTINGS)));
                break;
            case TAILSCALE_MISSING:
                problemText(R.string.tailscale_missing, R.string.get_tailscale,
                        () -> open(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + TAILSCALE_PACKAGE))));
                break;
            case TAILSCALE_OFF:
                problemText(R.string.tailscale_off, R.string.open_tailscale, () -> {
                    waitingForVpn = true;
                    open(tailscaleLaunch());
                });
                break;
            case JARVIS_DOWN:
                problemText(R.string.jarvis_down, R.string.retry, this::connect);
                break;
            default:
                problemText(R.string.server_off, R.string.retry, this::connect);
        }
        main.removeCallbacks(loadTimeout);
        webView.setVisibility(View.INVISIBLE);
        setupView.setVisibility(View.GONE);
        if (problemView.getVisibility() != View.VISIBLE) {
            problemView.setVisibility(View.VISIBLE);
            problemButton.requestFocus();
        }
        if (resumed) main.postDelayed(recheck, RECHECK_MS);
    }

    private void problemText(int message, int button, Runnable action) {
        problemMessage.setText(message);
        problemButton.setText(button);
        problemButton.setOnClickListener(v -> action.run());
    }

    private void open(Intent intent) {
        if (intent == null) return;
        try {
            startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            Toast.makeText(this, e.getClass().getSimpleName(), Toast.LENGTH_LONG).show();
        }
    }

    private Intent tailscaleLaunch() {
        PackageManager packages = getPackageManager();
        Intent launch = packages.getLeanbackLaunchIntentForPackage(TAILSCALE_PACKAGE);
        return launch != null ? launch : packages.getLaunchIntentForPackage(TAILSCALE_PACKAGE);
    }

    private void onNetwork(boolean vpn) {
        if (vpn && waitingForVpn) {
            waitingForVpn = false;
            // Android may refuse this from the background; the message then says what to press.
            startActivity(new Intent(this, MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
            main.postDelayed(() -> {
                if (!resumed) Toast.makeText(this, R.string.tailscale_connected, Toast.LENGTH_LONG).show();
            }, 2 * SETTLE_MS);
        }
        if (problemView.getVisibility() == View.VISIBLE) main.postDelayed(recheck, SETTLE_MS);
    }

    private boolean hasNetwork() {
        for (Network each : network.getAllNetworks()) {
            NetworkCapabilities caps = network.getNetworkCapabilities(each);
            if (caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    && !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
        }
        return false;
    }

    private boolean vpnActive() {
        for (Network each : network.getAllNetworks()) {
            NetworkCapabilities caps = network.getNetworkCapabilities(each);
            if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
        }
        return false;
    }

    /** What answers at the saved address; follows the one move to the server's own https name. */
    private static Diagnosis.Reach reach(String base) {
        HttpURLConnection conn = null;
        try {
            if (probe(base) != null) return Diagnosis.Reach.JARVIS;
            conn = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            conn.setConnectTimeout(PROBE_READ_TIMEOUT_MS);
            conn.setReadTimeout(PROBE_READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.getResponseCode();
            String moved = conn.getHeaderField("Location");
            if (moved != null) {
                Uri target = Uri.parse(moved);
                if (ServerAddress.isOwnHttpsName(Uri.parse(base).getHost(), target.getScheme(), target.getHost(), target.getPort())) {
                    return reach(ServerAddress.origin("https", target.getHost(), target.getPort()));
                }
            }
            return Diagnosis.Reach.NOT_JARVIS;
        } catch (ConnectException e) {
            // Refused is a computer that is on with nothing listening.
            return String.valueOf(e.getMessage()).contains("ECONNREFUSED") ? Diagnosis.Reach.NOT_JARVIS : Diagnosis.Reach.NOTHING;
        } catch (SSLException e) {
            return Diagnosis.Reach.NOT_JARVIS;
        } catch (IOException e) {
            return Diagnosis.Reach.NOTHING;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // --- finding the server on the local network ---

    /** Look for Jarvis Media on the TV's network, save the address it answers on, and connect. */
    private void findServer() {
        searchedThisLaunch = true;
        showSetup(getString(R.string.searching));
        if (search != null) search.shutdownNow();
        ExecutorService pool = Executors.newFixedThreadPool(PROBE_THREADS);
        search = pool;
        Uri saved = Uri.parse(serverUrl());
        // A saved name (Tailscale) has no port of its own; the home network scan uses the LAN port.
        final int probePort = saved.getPort() > 0 && saved.getPort() != 80 && saved.getPort() != 443 ? saved.getPort() : ServerAddress.LAN_PORT;
        String savedHost = saved.getHost();
        new Thread(() -> {
            // Tailscale mode first: the server only answers there, by name, through Tailscale Serve.
            String byName = probe("http://" + ServerAddress.TAILNET_NAME);
            final String found = byName != null ? byName : scan(pool, candidateHosts(savedHost), probePort);
            pool.shutdownNow();
            runOnUiThread(() -> {
                if (search != pool) return;
                search = null;
                if (found != null) {
                    prefs.edit().putString(PREF_SERVER_URL, found).apply();
                    connect();
                } else {
                    check();
                }
            });
        }, "jarvis-find-server").start();
    }

    /** The saved host first, then every address in the TV's own /24 network(s). */
    static List<String> candidateHosts(String savedHost) {
        Set<String> hosts = new LinkedHashSet<>();
        if (savedHost != null && !savedHost.isEmpty()) hosts.add(savedHost);
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback()) continue;
                for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                    InetAddress addr = ia.getAddress();
                    if (!(addr instanceof Inet4Address) || !addr.isSiteLocalAddress()) continue;
                    byte[] b = addr.getAddress();
                    String prefix = (b[0] & 0xff) + "." + (b[1] & 0xff) + "." + (b[2] & 0xff) + ".";
                    int self = b[3] & 0xff;
                    for (int i = 1; i <= 254; i++) if (i != self) hosts.add(prefix + i);
                }
            }
        } catch (Exception ignored) {
            // No network information: only the saved host is tried.
        }
        return new ArrayList<>(hosts);
    }

    /** Probe every host at once (bounded by the pool); return the first Jarvis Media address, or null. */
    private static String scan(ExecutorService pool, List<String> hosts, int port) {
        ExecutorCompletionService<String> done = new ExecutorCompletionService<>(pool);
        List<Future<String>> tasks = new ArrayList<>();
        try {
            // Refused when the search was cancelled while the name was being tried.
            for (String host : hosts) tasks.add(done.submit(() -> probe("http://" + host + ":" + port)));
            for (int i = 0; i < tasks.size(); i++) {
                Future<String> f = done.poll(PROBE_CONNECT_TIMEOUT_MS + PROBE_READ_TIMEOUT_MS + 5_000L, TimeUnit.MILLISECONDS);
                if (f == null) break;
                String url = f.get();
                if (url != null) return url;
            }
        } catch (Exception ignored) {
            // Cancelled, interrupted (the app closed) or a probe blew up: give up quietly.
        } finally {
            for (Future<String> f : tasks) f.cancel(true);
        }
        return null;
    }

    /** Returns {@code base} (normalized) if base/api/health answers like Jarvis Media, else null. */
    private static String probe(String base) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            conn.setConnectTimeout(PROBE_CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(PROBE_READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            if (conn.getResponseCode() != 200) return null;
            byte[] buf = new byte[PROBE_MAX_BYTES];
            int len = 0;
            try (InputStream in = conn.getInputStream()) {
                int n;
                while (len < buf.length && (n = in.read(buf, len, buf.length - len)) > 0) len += n;
            }
            String body = new String(buf, 0, len, StandardCharsets.UTF_8);
            boolean jarvis = body.contains("\"ok\":true") && body.contains("\"plexMachineId\"") && body.contains("\"features\"");
            return jarvis ? ServerAddress.normalize(base) : null;
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    // --- views ---

    private static FrameLayout.LayoutParams matchParent() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView buildWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(BACKGROUND);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " JarvisTV/" + BuildConfig.VERSION_NAME);

        view.addJavascriptInterface(new Bridge(), "JarvisTVBridge");
        view.setWebChromeClient(new WebChromeClient());
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                Uri target = request.getUrl();
                Uri home = Uri.parse(serverUrl());
                boolean sameServer = target.getHost() != null
                        && target.getHost().equalsIgnoreCase(home.getHost())
                        && target.getPort() == home.getPort();
                if (sameServer) return false;
                // In Tailscale mode "http://jarvis" redirects to the server's
                // https name. Follow that one move and remember it.
                if (ServerAddress.isOwnHttpsName(home.getHost(), target.getScheme(), target.getHost(), target.getPort())) {
                    prefs.edit().putString(PREF_SERVER_URL,
                            ServerAddress.origin("https", target.getHost().toLowerCase(java.util.Locale.ROOT), target.getPort())).apply();
                    return false;
                }
                // Only the Jarvis Media server may be shown in this window: the
                // page can talk to the native bridge, so nothing else is loaded.
                return true;
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                onLoadFailed();
            }

            /** Android ended the page's process, for its memory for example: start over instead of closing the app. */
            @TargetApi(26) // never called by older versions
            @Override
            public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                recreate();
                return true;
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                main.removeCallbacks(loadTimeout);
                if (!loadFailed) {
                    showWeb();
                    searchedThisLaunch = false;
                    retriedLoad = false;
                    pageLoaded = true;
                    tellAddresses();
                }
            }
        });
        return view;
    }

    private LinearLayout buildSetupView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BACKGROUND);
        box.setPadding(dp(96), dp(48), dp(96), dp(48));
        box.setVisibility(View.GONE);

        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 30);
        title.setGravity(Gravity.CENTER);

        setupMessage = new TextView(this);
        setupMessage.setTextColor(Color.rgb(170, 170, 170));
        setupMessage.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        setupMessage.setGravity(Gravity.CENTER);
        setupMessage.setPadding(0, dp(12), 0, dp(20));

        addressInput = new EditText(this);
        addressInput.setSingleLine(true);
        addressInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressInput.setImeOptions(EditorInfo.IME_ACTION_GO);
        addressInput.setTextColor(Color.WHITE);
        addressInput.setHint(R.string.address_hint);
        addressInput.setHintTextColor(Color.rgb(110, 110, 110));
        addressInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        addressInput.setGravity(Gravity.CENTER);
        addressInput.setOnEditorActionListener((v, actionId, event) -> {
            saveAddressAndConnect();
            return true;
        });

        LinearLayout buttons = new LinearLayout(this);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setGravity(Gravity.CENTER);
        buttons.setPadding(0, dp(20), 0, 0);
        Button connect = new Button(this);
        connect.setText(R.string.connect);
        connect.setOnClickListener(v -> saveAddressAndConnect());
        Button retry = new Button(this);
        retry.setText(R.string.retry);
        retry.setOnClickListener(v -> connect());
        Button find = new Button(this);
        find.setText(R.string.find);
        find.setOnClickListener(v -> findServer());
        buttons.addView(connect);
        buttons.addView(retry);
        buttons.addView(find);

        LinearLayout.LayoutParams wide = new LinearLayout.LayoutParams(dp(480), ViewGroup.LayoutParams.WRAP_CONTENT);
        box.addView(title);
        box.addView(setupMessage);
        box.addView(addressInput, wide);
        box.addView(buttons);
        return box;
    }

    /** One sentence and one button. Back opens the menu with the address in it. */
    private LinearLayout buildProblemView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(BACKGROUND);
        box.setPadding(dp(96), dp(48), dp(96), dp(48));
        box.setVisibility(View.GONE);

        problemMessage = new TextView(this);
        problemMessage.setTextColor(Color.WHITE);
        problemMessage.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        problemMessage.setGravity(Gravity.CENTER);
        problemMessage.setPadding(0, 0, 0, dp(28));

        problemButton = new Button(this);
        box.addView(problemMessage);
        box.addView(problemButton, new LinearLayout.LayoutParams(dp(320), ViewGroup.LayoutParams.WRAP_CONTENT));
        return box;
    }

    private void showWeb() {
        main.removeCallbacks(recheck);
        problemView.setVisibility(View.GONE);
        setupView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        webView.requestFocus();
    }

    private void showSetup(String message) {
        main.removeCallbacks(recheck);
        checkNumber++;
        problemView.setVisibility(View.GONE);
        setupMessage.setText(message);
        // Already on the screen: someone may be typing an address.
        if (setupView.getVisibility() != View.VISIBLE) addressInput.setText(serverUrl());
        webView.setVisibility(View.INVISIBLE);
        setupView.setVisibility(View.VISIBLE);
        addressInput.requestFocus();
    }

    private void saveAddressAndConnect() {
        String address = ServerAddress.normalize(addressInput.getText().toString());
        if (address == null) {
            Toast.makeText(this, R.string.bad_address, Toast.LENGTH_LONG).show();
            return;
        }
        prefs.edit().putString(PREF_SERVER_URL, address).apply();
        connect();
    }

    // --- remote control ---

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && problemView.getVisibility() == View.VISIBLE) {
            confirmExit();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_BACK && setupView.getVisibility() != View.VISIBLE) {
            // Let the page close an open sheet or step back a screen first.
            webView.evaluateJavascript(
                    "(function(){try{return !!(window.JarvisNav&&window.JarvisNav.back())}catch(e){return false}})()",
                    handled -> {
                        if (!"true".equals(handled)) confirmExit();
                    });
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    private void confirmExit() {
        new AlertDialog.Builder(this)
                .setTitle(R.string.app_name)
                .setItems(new CharSequence[]{
                        getString(R.string.exit),
                        getString(R.string.change_address),
                        getString(R.string.reload),
                        getString(R.string.cancel)
                }, (dialog, which) -> {
                    if (which == 0) finish();
                    else if (which == 1) showSetup(getString(R.string.enter_address));
                    else if (which == 2) connect();
                })
                .show();
    }

    /**
     * Put the TV's addresses on the Jarvis page, for the server to tell which
     * Plex player is this TV. Set on the page rather than offered by the bridge,
     * which an embedded frame could ask too.
     */
    private void tellAddresses() {
        String current = webView.getUrl();
        if (current == null || !current.startsWith(serverUrl())) return;
        StringBuilder list = new StringBuilder();
        int count = 0;
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback()) continue;
                for (InetAddress address : Collections.list(nif.getInetAddresses())) {
                    if (!(address instanceof Inet4Address) || count == MAX_ADDRESSES) continue;
                    list.append(count++ == 0 ? "\"" : ",\"").append(address.getHostAddress()).append('"');
                }
            }
        } catch (Exception ignored) {
            // No network information: the server goes by where the page's requests come from.
        }
        webView.evaluateJavascript("window.JarvisTVAddresses=[" + list + "]", null);
    }

    // --- bridge exposed to the page as window.JarvisTVBridge ---

    private final class Bridge {
        /** Open a library item in the Plex app, or just open Plex if the deep link is not understood. */
        @JavascriptInterface
        public void openPlex(String machineId, String ratingKey) {
            if (machineId == null || ratingKey == null
                    || !machineId.matches("[A-Za-z0-9-]{1,64}") || !ratingKey.matches("\\d{1,12}")) {
                return;
            }
            runOnUiThread(() -> {
                // Only the Jarvis page itself may hand off to Plex, not an
                // embedded frame such as a YouTube trailer.
                String current = webView.getUrl();
                if (current == null || !current.startsWith(serverUrl())) return;
                launchPlex(machineId, ratingKey);
            });
        }

        /** The page stopped getting answers. Look for the reason if that lasts. */
        @JavascriptInterface
        public void serverLost() {
            runOnUiThread(() -> {
                if (!pageLoaded || problemView.getVisibility() == View.VISIBLE) return;
                main.removeCallbacks(recheck);
                main.postDelayed(recheck, LOST_CONFIRM_MS);
            });
        }

        @JavascriptInterface
        public String version() {
            return BuildConfig.VERSION_NAME;
        }
    }

    private void launchPlex(String machineId, String ratingKey) {
        Intent deepLink = new Intent(Intent.ACTION_VIEW, Uri.parse(
                "plex://server://" + machineId + "/com.plexapp.plugins.library/library/metadata/" + ratingKey));
        deepLink.setPackage(PLEX_PACKAGE);
        // NEW_TASK only. CLEAR_TASK (tried to start Plex afresh at the title)
        // made Plex show "Can't Play This: this format isn't supported" without
        // even asking the server: its link handler needs Plex's own task.
        deepLink.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(deepLink);
            return;
        } catch (ActivityNotFoundException | SecurityException ignored) {
            // Fall through: open the Plex app at its home screen instead.
        }
        Intent launcher = getPackageManager().getLeanbackLaunchIntentForPackage(PLEX_PACKAGE);
        if (launcher == null) launcher = getPackageManager().getLaunchIntentForPackage(PLEX_PACKAGE);
        if (launcher == null) {
            Toast.makeText(this, R.string.plex_missing, Toast.LENGTH_LONG).show();
            return;
        }
        launcher.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(launcher);
    }
}
