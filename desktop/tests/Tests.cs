using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace JarvisTray.Tests
{
    /// <summary>
    /// Console tests for the logic behind the tray app: health, the RESULT line, the state
    /// board, the tooltip and the script runner. No window is opened. Run by build.ps1 -Test.
    /// The optional argument is the repository root; it enables the test of scripts/get-port.ps1.
    /// </summary>
    internal static class Program
    {
        private static int _passed;
        private static string _repoRoot;
        private static readonly List<string> Failures = new List<string>();

        private static int Main(string[] args)
        {
            _repoRoot = args.Length > 0 ? args[0] : null;

            RunTest("RESULT line: the last one wins", ResultLastWins);
            RunTest("RESULT line: CRLF line endings", ResultCrlf);
            RunTest("RESULT line: missing, unknown or misplaced lines are not results", ResultMissing);
            RunTest("ports: both values are read", PortsParse);
            RunTest("ports: a missing or out-of-range value fails", PortsRejected);
            RunTest("health: Jarvis's reply is parsed and unknown fields are ignored", HealthParse);
            RunTest("health: ok false or junk is Unexpected", HealthParseRejected);
            RunTest("health: a 200 answer from the server is read over HTTP", HealthFetchOk);
            RunTest("health: an error status is Unexpected, not a crash", HealthFetchErrorStatus);
            RunTest("health: a page that is not JSON is Unexpected", HealthFetchNotJson);
            RunTest("health: a closed port is NoAnswer", HealthFetchClosedPort);
            RunTest("health: a server that never answers times out as NoAnswer", HealthFetchTimeout);
            RunTest("board: Jarvis answering, services mapped from its words", BoardFromHealth);
            RunTest("board: Jarvis not answering, services are not checked", BoardWhenJarvisDown);
            RunTest("board: Jarvis port unknown is Not checked", BoardPortUnknown);
            RunTest("board: pending board has six cards in order", BoardPending);
            RunTest("colour: all fine is green", ColourGreen);
            RunTest("colour: a service down is amber", ColourAmber);
            RunTest("colour: Jarvis not answering is red even when others are down", ColourRed);
            RunTest("colour: a service not checked is amber, never green", ColourUnknownAmber);
            RunTest("colour: a service not set up does not count against green", ColourNotSetGreen);
            RunTest("tooltip: says the problem in words and stays within 63 characters", TooltipWords);
            RunTest("tooltip: counts further problems", TooltipCountsMore);
            RunTest("tailscale: BackendState is read from status JSON", TailscaleState);
            RunTest("tailscale: each state maps to the right card", TailscaleCards);
            RunTest("tailscale: no binary is Not installed", TailscaleMissing);
            RunTest("go links: process running is Running, otherwise Not running", GoLinksCards);
            RunTest("project: the folder is found above the program, or in the profile", ProjectFind);
            RunTest("project: a folder missing one required file is not the project", ProjectNeedsEveryFile);
            RunTest("runner: arguments run the script hidden with a quoted path", RunnerArguments);
            RunTest("runner: fixed script names under scripts\\", RunnerFixedPaths);
            RunTest("runner: a stand-in script's RESULT line is read", RunnerReadsResult);
            RunTest("runner: a non-zero exit and a failed RESULT line are reported", RunnerReportsFailure);
            RunTest("runner: a script with no RESULT line counts as failed", RunnerNoResultLine);
            if (_repoRoot != null)
            {
                RunTest("runner: scripts/get-port.ps1 prints both ports through common.ps1", RunnerGetPort);
            }
            else
            {
                Console.WriteLine("skip runner: scripts/get-port.ps1 (no repository root given)");
            }

            Console.WriteLine();
            Console.WriteLine("{0} passed, {1} failed", _passed, Failures.Count);
            foreach (string failure in Failures)
            {
                Console.WriteLine("FAILED: " + failure);
            }
            return Failures.Count == 0 ? 0 : 1;
        }

        // --- Harness -------------------------------------------------------------------------

        private static void RunTest(string name, Action test)
        {
            try
            {
                test();
                _passed++;
                Console.WriteLine("ok    " + name);
            }
            catch (Exception ex)
            {
                Failures.Add(name + ": " + ex.Message);
                Console.WriteLine("FAIL  " + name + " - " + ex.Message);
            }
        }

        private static void Check(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }

        private static void Eq<T>(T expected, T actual, string what)
        {
            if (!Equals(expected, actual))
            {
                throw new InvalidOperationException(what + ": expected '" + expected + "' but got '" + actual + "'");
            }
        }

        private static ServiceStatus Find(List<ServiceStatus> board, string key)
        {
            foreach (ServiceStatus s in board)
            {
                if (s.Key == key) return s;
            }
            throw new InvalidOperationException("no card " + key);
        }

        private static HealthReading OkHealth(string plex, string jellyfin, string qbt)
        {
            return new HealthReading(HealthKind.Ok, "3.0.0", "abc1234", plex, jellyfin, qbt);
        }

        private static HealthReading NoAnswer()
        {
            return new HealthReading(HealthKind.NoAnswer, null, null, null, null, null);
        }

        // --- RESULT line ---------------------------------------------------------------------

        private static void ResultLastWins()
        {
            string status;
            string detail;
            Check(ScriptRunner.TryReadResult("noise\nRESULT: failed - first\nmore\nRESULT: ok - running commit abc\n", out status, out detail), "found");
            Eq("ok", status, "status");
            Eq("running commit abc", detail, "detail");
        }

        private static void ResultCrlf()
        {
            string status;
            string detail;
            Check(ScriptRunner.TryReadResult("Done\r\nRESULT: failed - nope\r\n", out status, out detail), "found");
            Eq("failed", status, "status");
            Eq("nope", detail, "detail");
        }

        private static void ResultMissing()
        {
            string status;
            string detail;
            Check(!ScriptRunner.TryReadResult("nothing here", out status, out detail), "no result line");
            Check(!ScriptRunner.TryReadResult("RESULT: maybe - x", out status, out detail), "unknown word");
            Check(!ScriptRunner.TryReadResult("prefix RESULT: ok - x", out status, out detail), "must start the line");
            Check(!ScriptRunner.TryReadResult("RESULT: ok -", out status, out detail), "needs a detail");
            Check(!ScriptRunner.TryReadResult(null, out status, out detail), "null output");
        }

        // --- Ports ---------------------------------------------------------------------------

        private static void PortsParse()
        {
            int jarvis;
            int plex;
            Check(JarvisPorts.TryParse("jarvis=8090\nplex=32400\n", out jarvis, out plex), "both present");
            Eq(8090, jarvis, "jarvis");
            Eq(32400, plex, "plex");
        }

        private static void PortsRejected()
        {
            int jarvis;
            int plex;
            Check(!JarvisPorts.TryParse("jarvis=8090\n", out jarvis, out plex), "plex missing");
            Check(!JarvisPorts.TryParse("jarvis=70000\nplex=32400\n", out jarvis, out plex), "jarvis out of range");
            Check(!JarvisPorts.TryParse("jarvis=0\nplex=32400\n", out jarvis, out plex), "zero is not a port");
            Check(!JarvisPorts.TryParse("jarvis=abc\nplex=32400\n", out jarvis, out plex), "not a number");
            Check(!JarvisPorts.TryParse(null, out jarvis, out plex), "null output");
        }

        // --- Health --------------------------------------------------------------------------

        private const string HealthJson =
            "{\"ok\":true,\"version\":\"3.0.0\",\"commit\":\"abc1234\",\"uptimeSec\":5,"
            + "\"services\":{\"tmdb\":\"ok\",\"plex\":\"ok\",\"qbt\":\"down\",\"jellyfin\":\"unconfigured\"},"
            + "\"features\":{\"delete\":true},\"connect\":{\"jarvis\":\"\"}}";

        private static void HealthParse()
        {
            HealthReading r = HealthReader.Parse(HealthJson);
            Eq(HealthKind.Ok, r.Kind, "kind");
            Eq("3.0.0", r.Version, "version");
            Eq("abc1234", r.Commit, "commit");
            Eq("ok", r.Plex, "plex");
            Eq("unconfigured", r.Jellyfin, "jellyfin");
            Eq("down", r.Qbt, "qbt");
        }

        private static void HealthParseRejected()
        {
            Eq(HealthKind.Unexpected, HealthReader.Parse("{\"ok\":false}").Kind, "ok false");
            Eq(HealthKind.Unexpected, HealthReader.Parse("<html>hello</html>").Kind, "html");
            Eq(HealthKind.Unexpected, HealthReader.Parse("").Kind, "empty");
            Eq(HealthKind.Unexpected, HealthReader.Parse(null).Kind, "null");
        }

        /// <summary>A one-shot HTTP server on 127.0.0.1. It reads the request, waits, then writes the raw reply.</summary>
        private static int ServeOnce(string rawReply, int delayMs)
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            var thread = new Thread(() =>
            {
                try
                {
                    using (TcpClient client = listener.AcceptTcpClient())
                    {
                        NetworkStream stream = client.GetStream();
                        var request = new byte[2048];
                        stream.Read(request, 0, request.Length);
                        Thread.Sleep(delayMs);
                        byte[] bytes = Encoding.UTF8.GetBytes(rawReply);
                        stream.Write(bytes, 0, bytes.Length);
                        stream.Flush();
                    }
                }
                catch (Exception)
                {
                    // The client went away (timeout tests); nothing to do.
                }
                finally
                {
                    listener.Stop();
                }
            });
            thread.IsBackground = true;
            thread.Start();
            return port;
        }

        private static string Reply(int status, string reason, string body)
        {
            return "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json\r\n"
                + "Content-Length: " + Encoding.UTF8.GetByteCount(body) + "\r\n"
                + "Connection: close\r\n\r\n" + body;
        }

        private static void HealthFetchOk()
        {
            int port = ServeOnce(Reply(200, "OK", HealthJson), 0);
            HealthReading r = HealthReader.Fetch(port, 3000);
            Eq(HealthKind.Ok, r.Kind, "kind");
            Eq("ok", r.Plex, "plex");
        }

        private static void HealthFetchErrorStatus()
        {
            int port = ServeOnce(Reply(500, "Internal Server Error", "{\"ok\":true}"), 0);
            Eq(HealthKind.Unexpected, HealthReader.Fetch(port, 3000).Kind, "kind");
        }

        private static void HealthFetchNotJson()
        {
            int port = ServeOnce(Reply(200, "OK", "<html>not jarvis</html>"), 0);
            Eq(HealthKind.Unexpected, HealthReader.Fetch(port, 3000).Kind, "kind");
        }

        private static void HealthFetchClosedPort()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            Eq(HealthKind.NoAnswer, HealthReader.Fetch(port, 2000).Kind, "kind");
        }

        private static void HealthFetchTimeout()
        {
            int port = ServeOnce(string.Empty, 4000);
            var watch = Stopwatch.StartNew();
            Eq(HealthKind.NoAnswer, HealthReader.Fetch(port, 500).Kind, "kind");
            Check(watch.ElapsedMilliseconds < 3500, "the timeout was not honoured");
        }

        // --- The state board -----------------------------------------------------------------

        private static void BoardFromHealth()
        {
            var health = OkHealth("ok", "unconfigured", "down");
            ServiceStatus jarvis = StatusBoard.Jarvis(null, health);
            Eq(ServiceLevel.Ok, jarvis.Level, "jarvis level");
            Eq("Running", jarvis.Words, "jarvis words");
            Check(jarvis.Detail.Contains("3.0.0"), "version shown");

            List<ServiceStatus> board = StatusBoard.Build(jarvis, health, TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            Eq(ServiceLevel.Ok, Find(board, StatusBoard.PlexKey).Level, "plex");
            Eq(ServiceLevel.NotSet, Find(board, StatusBoard.JellyfinKey).Level, "jellyfin");
            Eq(ServiceLevel.Down, Find(board, StatusBoard.QbtKey).Level, "qbt");
            Eq("Not answering", Find(board, StatusBoard.QbtKey).Words, "qbt words");
        }

        private static void BoardWhenJarvisDown()
        {
            ServiceStatus jarvis = StatusBoard.Jarvis(null, NoAnswer());
            Eq(ServiceLevel.Down, jarvis.Level, "jarvis level");
            Eq("Not answering", jarvis.Words, "jarvis words");

            List<ServiceStatus> board = StatusBoard.Build(jarvis, NoAnswer(), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            Eq(ServiceLevel.Unknown, Find(board, StatusBoard.PlexKey).Level, "plex");
            Eq("Not checked", Find(board, StatusBoard.PlexKey).Words, "plex words");
            Eq(ServiceLevel.Unknown, Find(board, StatusBoard.QbtKey).Level, "qbt");
        }

        private static void BoardPortUnknown()
        {
            ServiceStatus jarvis = StatusBoard.Jarvis("The scripts did not say which port Jarvis uses.", null);
            Eq(ServiceLevel.Unknown, jarvis.Level, "level");
            Eq("Not checked", jarvis.Words, "words");
        }

        private static void BoardPending()
        {
            List<ServiceStatus> board = StatusBoard.Pending();
            string[] keys = { "jarvis", "plex", "jellyfin", "qbt", "tailscale", "golinks" };
            Eq(keys.Length, board.Count, "count");
            for (int i = 0; i < keys.Length; i++)
            {
                Eq(keys[i], board[i].Key, "key " + i);
                Eq(StatusBoard.Checking, board[i].Words, "words " + i);
            }
        }

        // --- Colour and tooltip --------------------------------------------------------------

        private static List<ServiceStatus> AllOk()
        {
            var jarvis = StatusBoard.Jarvis(null, OkHealth("ok", "ok", "ok"));
            return StatusBoard.Build(jarvis, OkHealth("ok", "ok", "ok"), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
        }

        private static void ColourGreen()
        {
            List<ServiceStatus> board = AllOk();
            Eq(Light.Green, Overall.LightFor(board), "light");
            Eq("Jarvis Media: all checked services are fine", Overall.Tooltip(board), "tooltip");
        }

        private static void ColourAmber()
        {
            var jarvis = StatusBoard.Jarvis(null, OkHealth("down", "ok", "ok"));
            List<ServiceStatus> board = StatusBoard.Build(jarvis, OkHealth("down", "ok", "ok"), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            Eq(Light.Amber, Overall.LightFor(board), "light");
        }

        private static void ColourRed()
        {
            var jarvis = StatusBoard.Jarvis(null, NoAnswer());
            List<ServiceStatus> board = StatusBoard.Build(jarvis, NoAnswer(), TailscaleCard(ServiceLevel.Down), GoLinks(false));
            Eq(Light.Red, Overall.LightFor(board), "light");
        }

        private static void ColourUnknownAmber()
        {
            List<ServiceStatus> board = AllOk();
            board[4] = StatusBoard.NotChecked(StatusBoard.TailscaleKey, "Tailscale", "tailscale status did not answer in time.");
            Eq(Light.Amber, Overall.LightFor(board), "light");
        }

        private static void ColourNotSetGreen()
        {
            var jarvis = StatusBoard.Jarvis(null, OkHealth("ok", "unconfigured", "ok"));
            List<ServiceStatus> board = StatusBoard.Build(jarvis, OkHealth("ok", "unconfigured", "ok"), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            Eq(Light.Green, Overall.LightFor(board), "light");
        }

        private static void TooltipWords()
        {
            var jarvis = StatusBoard.Jarvis(null, OkHealth("down", "ok", "ok"));
            List<ServiceStatus> board = StatusBoard.Build(jarvis, OkHealth("down", "ok", "ok"), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            string tip = Overall.Tooltip(board);
            Eq("Jarvis Media: Plex not answering", tip, "tooltip");

            var red = StatusBoard.Jarvis(null, NoAnswer());
            string redTip = Overall.Tooltip(StatusBoard.Build(red, NoAnswer(), TailscaleCard(ServiceLevel.Ok), GoLinks(true)));
            Check(redTip.Contains("Jarvis"), "red tooltip names Jarvis");

            var longName = new List<ServiceStatus>();
            longName.Add(new ServiceStatus("x", new string('n', 200), ServiceLevel.Down, new string('w', 200), "d"));
            Check(Overall.Tooltip(longName).Length <= Overall.TooltipMax, "tooltip is capped at 63");
            Eq("Jarvis Media: checking...", Overall.Tooltip(StatusBoard.Pending()), "pending tooltip");
        }

        private static void TooltipCountsMore()
        {
            var jarvis = StatusBoard.Jarvis(null, OkHealth("down", "down", "ok"));
            List<ServiceStatus> board = StatusBoard.Build(jarvis, OkHealth("down", "down", "ok"), TailscaleCard(ServiceLevel.Ok), GoLinks(true));
            Eq("Jarvis Media: Plex not answering (+1 more)", Overall.Tooltip(board), "tooltip");
        }

        // --- Tailscale and go links -----------------------------------------------------------

        private static ServiceStatus TailscaleCard(ServiceLevel level)
        {
            return level == ServiceLevel.Ok
                ? TailscaleCheck.FromState("Running")
                : TailscaleCheck.FromState("Stopped");
        }

        private static ServiceStatus GoLinks(bool running)
        {
            return GoLinksCheck.FromRunning(running);
        }

        private static void TailscaleState()
        {
            string state;
            Check(TailscaleCheck.TryParseState("{\"Version\":\"1.80.0\",\"BackendState\":\"Running\",\"Self\":{\"HostName\":\"example\"}}", out state), "found");
            Eq("Running", state, "state");
            Check(!TailscaleCheck.TryParseState("{\"Version\":\"1.80.0\"}", out state), "no BackendState");
            Check(!TailscaleCheck.TryParseState(null, out state), "null");
        }

        private static void TailscaleCards()
        {
            Eq(ServiceLevel.Ok, TailscaleCheck.FromState("Running").Level, "Running");
            Eq("Connected", TailscaleCheck.FromState("Running").Words, "Running words");
            Eq(ServiceLevel.Down, TailscaleCheck.FromState("NeedsLogin").Level, "NeedsLogin");
            Eq("Needs sign-in", TailscaleCheck.FromState("NeedsLogin").Words, "NeedsLogin words");
            Eq(ServiceLevel.Down, TailscaleCheck.FromState("Stopped").Level, "Stopped");
            Eq(ServiceLevel.Unknown, TailscaleCheck.FromState("Starting").Level, "Starting");
            Eq(ServiceLevel.Down, TailscaleCheck.FromState("NoState").Level, "NoState");
            Eq("Not connected", TailscaleCheck.FromState("NoState").Words, "NoState words");
        }

        private static void TailscaleMissing()
        {
            string missing = Path.Combine(Path.GetTempPath(), "no-such-folder-" + Guid.NewGuid().ToString("N"), "tailscale.exe");
            ServiceStatus s = TailscaleCheck.Read(missing, 1000);
            Eq(ServiceLevel.NotSet, s.Level, "level");
            Eq("Not installed", s.Words, "words");
        }

        private static void GoLinksCards()
        {
            Eq(ServiceLevel.Ok, GoLinksCheck.FromRunning(true).Level, "running");
            Eq(ServiceLevel.Down, GoLinksCheck.FromRunning(false).Level, "not running");
            Eq("Not running", GoLinksCheck.FromRunning(false).Words, "words");
        }

        // --- Project folder ------------------------------------------------------------------

        private static string TempFolder(string name)
        {
            return Path.Combine(Path.GetTempPath(), "jarvis-tray-test-" + name + "-" + Guid.NewGuid().ToString("N"));
        }

        private static void MakeProject(string dir, bool includeAll)
        {
            Directory.CreateDirectory(Path.Combine(dir, "scripts"));
            File.WriteAllText(Path.Combine(dir, "server.js"), "// test\n");
            string[] scripts = includeAll
                ? new[] { "common.ps1", "get-port.ps1", "restart.ps1", "update.ps1" }
                : new[] { "common.ps1", "get-port.ps1", "restart.ps1" };
            foreach (string script in scripts)
            {
                File.WriteAllText(Path.Combine(dir, "scripts", script), "# test\n");
            }
        }

        private static void ProjectFind()
        {
            string temp = TempFolder("find");
            string project = Path.Combine(temp, "project");
            string profile = Path.Combine(temp, "profile");
            try
            {
                MakeProject(project, true);
                MakeProject(Path.Combine(profile, "JarvisMedia"), true);
                string above = Path.Combine(project, "desktop", "out");
                Eq(Path.GetFullPath(project), Path.GetFullPath(ProjectLocator.Find(above, null)), "found above");
                string outside = Path.Combine(temp, "empty");
                Directory.CreateDirectory(outside);
                Eq(Path.Combine(profile, "JarvisMedia"), ProjectLocator.Find(outside, profile), "profile fallback");
                Check(ProjectLocator.Find(outside, null) == null, "nothing found");
            }
            finally
            {
                Directory.Delete(temp, true);
            }
        }

        private static void ProjectNeedsEveryFile()
        {
            string temp = TempFolder("needs");
            try
            {
                MakeProject(temp, false);
                Check(!ProjectLocator.IsProject(temp), "update.ps1 is missing");
            }
            finally
            {
                Directory.Delete(temp, true);
            }
        }

        // --- Script runner -------------------------------------------------------------------

        private static void RunnerArguments()
        {
            string args = ScriptRunner.BuildArguments(@"C:\a b\x.ps1");
            Check(args.Contains("-NoProfile"), "no profile");
            Check(args.Contains("-ExecutionPolicy Bypass"), "execution policy");
            Check(args.Contains("-File \"C:\\a b\\x.ps1\""), "quoted path: " + args);
        }

        private static void RunnerFixedPaths()
        {
            Eq("restart.ps1", Path.GetFileName(ScriptRunner.ScriptPath(@"C:\p", Script.Restart)), "restart");
            Eq("update.ps1", Path.GetFileName(ScriptRunner.ScriptPath(@"C:\p", Script.Update)), "update");
            Eq("get-port.ps1", Path.GetFileName(ScriptRunner.ScriptPath(@"C:\p", Script.Ports)), "ports");
            Eq(Path.Combine(@"C:\p", "scripts", "update.ps1"), ScriptRunner.ScriptPath(@"C:\p", Script.Update), "full path");
        }

        private static string StandIn(string folder, string body)
        {
            Directory.CreateDirectory(folder);
            string path = Path.Combine(folder, "stand in.ps1");
            File.WriteAllText(path, body);
            return path;
        }

        private static void RunnerReadsResult()
        {
            string folder = TempFolder("run");
            try
            {
                string script = StandIn(folder, "Write-Host 'working'\r\nWrite-Host 'RESULT: ok - stand-in finished'\r\nexit 0\r\n");
                ScriptOutcome outcome = ScriptRunner.RunFile(script, folder);
                Check(outcome.Succeeded, "status " + outcome.Status + " output " + outcome.Output);
                Eq("stand-in finished", outcome.Detail, "detail");
                Check(outcome.Output.Contains("working"), "output kept");
            }
            finally
            {
                Directory.Delete(folder, true);
            }
        }

        private static void RunnerReportsFailure()
        {
            string folder = TempFolder("fail");
            try
            {
                string script = StandIn(folder, "Write-Host 'RESULT: failed - stand-in refused'\r\nexit 3\r\n");
                ScriptOutcome outcome = ScriptRunner.RunFile(script, folder);
                Eq("failed", outcome.Status, "status");
                Eq("stand-in refused", outcome.Detail, "detail");
                Eq(3, outcome.ExitCode, "exit code");
                Check(!outcome.Succeeded, "not a success");
            }
            finally
            {
                Directory.Delete(folder, true);
            }
        }

        private static void RunnerNoResultLine()
        {
            string folder = TempFolder("none");
            try
            {
                string script = StandIn(folder, "Write-Host 'hello'\r\n");
                ScriptOutcome outcome = ScriptRunner.RunFile(script, folder);
                Eq("failed", outcome.Status, "status");
                Check(outcome.Detail.Contains("no RESULT line"), "detail says there was no line: " + outcome.Detail);
            }
            finally
            {
                Directory.Delete(folder, true);
            }
        }

        private static void RunnerGetPort()
        {
            int jarvis;
            int plex;
            Check(JarvisPorts.Read(_repoRoot, out jarvis, out plex), "get-port.ps1 did not print both ports");
            Check(jarvis >= 1 && jarvis <= 65535, "jarvis port in range");
            Check(plex >= 1 && plex <= 65535, "plex port in range");
        }
    }
}
