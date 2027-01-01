package media.jarvis.tv;

/**
 * Why the server cannot be reached, kept free of Android classes so it can be
 * unit tested on the build machine.
 */
final class Diagnosis {
    /** What asking the server's address for its health came to. */
    enum Reach {
        JARVIS,
        /** The computer answered (an error page, a refused connection), but not as Jarvis. */
        NOT_JARVIS,
        NOTHING
    }

    enum Problem { NONE, NO_NETWORK, TAILSCALE_MISSING, TAILSCALE_OFF, SERVER_OFF, JARVIS_DOWN }

    private Diagnosis() { }

    /**
     * @param tailscale whether the server's address is one only Tailscale reaches
     * @param vpn       whether any VPN is active; Android does not say whose, or
     *                  why it is not, so "off" and "signed out" are one answer
     */
    static Problem of(boolean network, boolean tailscale, boolean installed, boolean vpn, Reach reach) {
        if (reach == Reach.JARVIS) return Problem.NONE;
        if (!network) return Problem.NO_NETWORK;
        if (tailscale && !vpn) return installed ? Problem.TAILSCALE_OFF : Problem.TAILSCALE_MISSING;
        return reach == Reach.NOT_JARVIS ? Problem.JARVIS_DOWN : Problem.SERVER_OFF;
    }
}
