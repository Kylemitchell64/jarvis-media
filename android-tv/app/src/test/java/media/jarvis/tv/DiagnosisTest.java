package media.jarvis.tv;

import static media.jarvis.tv.Diagnosis.Problem;
import static media.jarvis.tv.Diagnosis.Reach;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DiagnosisTest {
    @Test
    public void anAnsweringServerIsNoProblem() {
        assertEquals(Problem.NONE, Diagnosis.of(true, true, true, false, Reach.JARVIS));
    }

    @Test
    public void tellsTheCausesApartInOrder() {
        assertEquals(Problem.NO_NETWORK, Diagnosis.of(false, true, true, false, Reach.NOTHING));
        assertEquals(Problem.TAILSCALE_MISSING, Diagnosis.of(true, true, false, false, Reach.NOTHING));
        assertEquals(Problem.TAILSCALE_OFF, Diagnosis.of(true, true, true, false, Reach.NOTHING));
        assertEquals(Problem.SERVER_OFF, Diagnosis.of(true, true, true, true, Reach.NOTHING));
        assertEquals(Problem.JARVIS_DOWN, Diagnosis.of(true, true, true, true, Reach.NOT_JARVIS));
    }

    @Test
    public void aHomeNetworkAddressDoesNotNeedTailscale() {
        assertEquals(Problem.SERVER_OFF, Diagnosis.of(true, false, false, false, Reach.NOTHING));
    }

    @Test
    public void knowsWhichAddressesNeedTailscale() {
        assertTrue(ServerAddress.needsTailscale("jarvis"));
        assertTrue(ServerAddress.needsTailscale("jarvis.example.ts.net"));
        assertTrue(ServerAddress.needsTailscale("100.100.1.2"));
        assertFalse(ServerAddress.needsTailscale("192.168.1.50"));
        assertFalse(ServerAddress.needsTailscale("100.20.1.2"));
        assertFalse(ServerAddress.needsTailscale("pc.local"));
    }
}
