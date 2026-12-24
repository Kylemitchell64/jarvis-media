package media.jarvis.tv;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ServerAddressTest {
    @Test
    public void homeNetworkAddressesGetThePort() {
        assertEquals("http://192.168.1.5:8090", ServerAddress.normalize("192.168.1.5"));
        assertEquals("http://192.168.1.5:9000", ServerAddress.normalize("192.168.1.5:9000"));
        assertEquals("http://192.168.1.5:8090", ServerAddress.normalize(" http://192.168.1.5:8090/some/page "));
    }

    @Test
    public void namesKeepTheDefaultPort() {
        assertEquals("http://jarvis", ServerAddress.normalize("jarvis"));
        assertEquals("http://jarvis", ServerAddress.normalize("http://JARVIS:80/"));
        assertEquals("https://jarvis.tail1234.ts.net", ServerAddress.normalize("jarvis.tail1234.ts.net"));
        assertEquals("https://jarvis.tail1234.ts.net", ServerAddress.normalize("https://jarvis.tail1234.ts.net:443/?tv=1"));
    }

    @Test
    public void rejectsNonAddresses() {
        assertNull(ServerAddress.normalize(""));
        assertNull(ServerAddress.normalize("   "));
        assertNull(ServerAddress.normalize(null));
        assertNull(ServerAddress.normalize("http://"));
        assertNull(ServerAddress.normalize("not an address"));
    }

    @Test
    public void followsOnlyTheServersOwnHttpsName() {
        assertTrue(ServerAddress.isOwnHttpsName("jarvis", "https", "jarvis.tail1234.ts.net", -1));
        assertTrue(ServerAddress.isOwnHttpsName("jarvis", "https", "jarvis.tail1234.ts.net", 443));
        // Another machine, another scheme, port or domain: refused.
        assertFalse(ServerAddress.isOwnHttpsName("jarvis", "https", "other.tail1234.ts.net", -1));
        assertFalse(ServerAddress.isOwnHttpsName("jarvis", "http", "jarvis.tail1234.ts.net", -1));
        assertFalse(ServerAddress.isOwnHttpsName("jarvis", "https", "jarvis.tail1234.ts.net", 8443));
        assertFalse(ServerAddress.isOwnHttpsName("jarvis", "https", "jarvis.example.com", -1));
        assertFalse(ServerAddress.isOwnHttpsName("jarvis", "https", "jarvis.evil.ts.net.example.com", -1));
        // Only a short name may move; an IP address or a full name stays put.
        assertFalse(ServerAddress.isOwnHttpsName("192.168.1.5", "https", "jarvis.tail1234.ts.net", -1));
        assertFalse(ServerAddress.isOwnHttpsName("jarvis.tail1234.ts.net", "https", "jarvis.tail1234.ts.net", -1));
    }
}
