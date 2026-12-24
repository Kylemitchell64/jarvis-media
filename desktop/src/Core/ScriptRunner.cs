using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace JarvisTray
{
    /// <summary>The only scripts this app runs. Each one is a fixed file under the project's scripts folder.</summary>
    public enum Script
    {
        Restart,
        Update,
        Ports
    }

    /// <summary>How a script finished: its RESULT line, and everything it printed.</summary>
    public sealed class ScriptOutcome
    {
        public ScriptOutcome(int exitCode, string status, string detail, string output)
        {
            ExitCode = exitCode;
            Status = status;
            Detail = detail;
            Output = output;
        }

        public int ExitCode { get; private set; }

        /// <summary>"ok" or "failed". A script that printed no RESULT line counts as failed.</summary>
        public string Status { get; private set; }

        /// <summary>The text after "RESULT: ok - " or "RESULT: failed - ".</summary>
        public string Detail { get; private set; }

        public string Output { get; private set; }

        public bool Succeeded
        {
            get { return Status == "ok"; }
        }
    }

    /// <summary>Runs the existing PowerShell scripts hidden and reads their RESULT line.</summary>
    public static class ScriptRunner
    {
        private static readonly Regex ResultLine = new Regex(@"^RESULT: (ok|failed) - (.+)$");

        /// <summary>The Windows PowerShell 5.1 that every Windows 11 PC has.</summary>
        public static string PowerShellPath()
        {
            return Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        }

        /// <summary>The script file for a kind of run, under the project root.</summary>
        public static string ScriptPath(string root, Script script)
        {
            switch (script)
            {
                case Script.Restart:
                    return Path.Combine(root, "scripts", "restart.ps1");
                case Script.Update:
                    return Path.Combine(root, "scripts", "update.ps1");
                default:
                    return Path.Combine(root, "scripts", "get-port.ps1");
            }
        }

        /// <summary>Runs one of the fixed scripts. Blocking: call it off the UI thread.</summary>
        public static ScriptOutcome Run(string root, Script script)
        {
            return RunFile(ScriptPath(root, script), root);
        }

        /// <summary>Runs a script file hidden, with no arguments, and reads its output. Never throws.</summary>
        public static ScriptOutcome RunFile(string scriptPath, string workingDir)
        {
            try
            {
                var startInfo = new ProcessStartInfo(PowerShellPath(), BuildArguments(scriptPath));
                startInfo.UseShellExecute = false;
                startInfo.CreateNoWindow = true;
                startInfo.RedirectStandardOutput = true;
                startInfo.RedirectStandardError = true;
                startInfo.WorkingDirectory = workingDir;
                using (Process process = Process.Start(startInfo))
                {
                    // Read stderr in the background so a chatty script cannot block on a full pipe.
                    Task<string> errors = process.StandardError.ReadToEndAsync();
                    string output = process.StandardOutput.ReadToEnd();
                    process.WaitForExit();
                    try { errors.Wait(5000); } catch (AggregateException) { }

                    int exitCode = process.ExitCode;
                    string status;
                    string detail;
                    if (TryReadResult(output, out status, out detail))
                    {
                        return new ScriptOutcome(exitCode, status, detail, output);
                    }
                    return new ScriptOutcome(exitCode, "failed",
                        "the script printed no RESULT line (exit code " + exitCode + ")", output);
                }
            }
            catch (Exception ex)
            {
                return new ScriptOutcome(-1, "failed", "could not run the script: " + ex.Message, "");
            }
        }

        public static string BuildArguments(string scriptPath)
        {
            return "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + scriptPath + "\"";
        }

        /// <summary>
        /// Finds the RESULT line. The last one wins, so a script that prints a status earlier
        /// and its final answer at the end is read correctly.
        /// </summary>
        public static bool TryReadResult(string output, out string status, out string detail)
        {
            status = null;
            detail = null;
            if (string.IsNullOrEmpty(output)) return false;
            bool found = false;
            foreach (string raw in output.Split('\n'))
            {
                Match match = ResultLine.Match(raw.TrimEnd('\r', ' ', '\t'));
                if (match.Success)
                {
                    status = match.Groups[1].Value;
                    detail = match.Groups[2].Value.Trim();
                    found = true;
                }
            }
            return found;
        }
    }

    /// <summary>The ports the app needs, read by scripts/get-port.ps1 through the existing common.ps1.</summary>
    public static class JarvisPorts
    {
        public const int DefaultJarvisPort = 8090;

        private static readonly Regex PortLine = new Regex(@"^(jarvis|plex)=(\d{1,5})$");

        /// <summary>Reads "jarvis=N" and "plex=N" lines. Both must be present and in range.</summary>
        public static bool TryParse(string output, out int jarvis, out int plex)
        {
            jarvis = 0;
            plex = 0;
            bool haveJarvis = false;
            bool havePlex = false;
            if (string.IsNullOrEmpty(output)) return false;
            foreach (string raw in output.Split('\n'))
            {
                Match match = PortLine.Match(raw.Trim());
                if (!match.Success) continue;
                int port = int.Parse(match.Groups[2].Value);
                if (port < 1 || port > 65535) continue;
                if (match.Groups[1].Value == "jarvis")
                {
                    jarvis = port;
                    haveJarvis = true;
                }
                else
                {
                    plex = port;
                    havePlex = true;
                }
            }
            return haveJarvis && havePlex;
        }

        /// <summary>Asks the project's own scripts for the ports. False when they do not say.</summary>
        public static bool Read(string root, out int jarvis, out int plex)
        {
            ScriptOutcome outcome = ScriptRunner.Run(root, Script.Ports);
            return TryParse(outcome.Output, out jarvis, out plex);
        }
    }
}
