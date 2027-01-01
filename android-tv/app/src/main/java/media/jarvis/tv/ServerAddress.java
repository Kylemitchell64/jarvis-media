package media.jarvis.tv;

import java.net.URI;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * Rules for the server address, kept free of Android classes so they can be
 * unit tested on the build machine.
 *
 * Two kinds of address exist:
 * - On the home network the server listens on plain http, port 8090, at the
 *   PC's IP address ("192.168.1.50" becomes "http://192.168.1.50:8090").
 * - In Tailscale mode it is reached by name through Tailscale Serve: "jarvis"
 *   (MagicDNS short name, plain http on port 80, which the server redirects)
 *   or its full "https://jarvis.example.ts.net" name. Names keep the scheme's
 *   default port.
 */
final class ServerAddress {
    static final int LAN_PORT = 8090;
    /** The MagicDNS name the setup script gives the PC; tried before scanning the network. */
    static final String TAILNET_NAME = "jarvis";

    private static final Pattern IPV4 = Pattern.compile("^\\d{1,3}(\\.\\d{1,3}){3}$");
    private static final Pattern LABEL = Pattern.compile("^[a-z0-9-]+$");

    private ServerAddress() { }

    /**
     * Accepts "192.168.1.5", "192.168.1.5:8090", "jarvis", "jarvis.example.ts.net"
     * or a full URL. Returns "scheme://host[:port]" with no path, or null when it
     * cannot be a server address.
     */
    static String normalize(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) return null;
        if (!value.matches("(?i)^https?://.*")) value = (isTailnetFullName(hostPart(value)) ? "https://" : "http://") + value;
        URI uri;
        try {
            uri = new URI(value);
        } catch (Exception e) {
            return null;
        }
        String host = uri.getHost();
        if (host == null || host.isEmpty()) return null;
        host = host.toLowerCase(Locale.ROOT);
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port == -1 && IPV4.matcher(host).matches()) port = LAN_PORT;
        return origin(scheme, host, port);
    }

    /** The "scheme://host[:port]" of a URL, leaving out the scheme's default port. */
    static String origin(String scheme, String host, int port) {
        boolean defaultPort = port == -1
                || ("http".equals(scheme) && port == 80)
                || ("https".equals(scheme) && port == 443);
        return scheme + "://" + host + (defaultPort ? "" : ":" + port);
    }

    /** True for a MagicDNS full name such as "jarvis.example.ts.net". */
    static boolean isTailnetFullName(String host) {
        if (host == null) return false;
        String[] parts = host.toLowerCase(Locale.ROOT).split("\\.");
        return parts.length == 4 && "ts".equals(parts[2]) && "net".equals(parts[3])
                && LABEL.matcher(parts[0]).matches() && LABEL.matcher(parts[1]).matches();
    }

    /** True for an address only Tailscale reaches: a MagicDNS name, or an address in its 100.64.0.0/10. */
    static boolean needsTailscale(String host) {
        if (host == null) return false;
        if (IPV4.matcher(host).matches()) {
            String[] parts = host.split("\\.");
            int second = Integer.parseInt(parts[1]);
            return "100".equals(parts[0]) && second >= 64 && second <= 127;
        }
        return !host.contains(".") || isTailnetFullName(host);
    }

    /**
     * True when the server at {@code savedHost} redirected the app to its own
     * HTTPS name: "jarvis" may move to "https://jarvis.<tailnet>.ts.net" and
     * nowhere else. The window only ever shows the Jarvis Media server, because
     * the page can call the app's native bridge.
     */
    static boolean isOwnHttpsName(String savedHost, String targetScheme, String targetHost, int targetPort) {
        if (savedHost == null || targetHost == null) return false;
        String saved = savedHost.toLowerCase(Locale.ROOT);
        String target = targetHost.toLowerCase(Locale.ROOT);
        return "https".equalsIgnoreCase(targetScheme)
                && (targetPort == -1 || targetPort == 443)
                && LABEL.matcher(saved).matches()
                && isTailnetFullName(target)
                && target.startsWith(saved + ".");
    }

    private static String hostPart(String value) {
        int end = value.length();
        for (char c : new char[] {':', '/', '?', '#'}) {
            int i = value.indexOf(c);
            if (i >= 0 && i < end) end = i;
        }
        return value.substring(0, end);
    }
}
