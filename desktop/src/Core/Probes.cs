using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

namespace JarvisTray
{
    /// <summary>Tailscale, read with its own status command. Only the backend state is used.</summary>
    public static class TailscaleCheck
    {
        private static readonly Regex BackendState = new Regex("\"BackendState\"\\s*:\\s*\"([A-Za-z]+)\"");

        public static string DefaultPath()
        {
            string programFiles = Environment.GetEnvironmentVariable("ProgramFiles");
            if (string.IsNullOrEmpty(programFiles)) programFiles = @"C:\Program Files";
            return Path.Combine(programFiles, "Tailscale", "tailscale.exe");
        }

        /// <summary>Reads "tailscale status --json" and maps its BackendState. Blocking: call it off the UI thread.</summary>
        public static ServiceStatus Read(string exePath, int timeoutMs)
        {
            if (!File.Exists(exePath))
            {
                return new ServiceStatus(StatusBoard.TailscaleKey, "Tailscale", ServiceLevel.NotSet,
                    "Not installed", "Tailscale is not installed on this PC.");
            }
            try
            {
                var startInfo = new ProcessStartInfo(exePath, "status --json");
                startInfo.UseShellExecute = false;
                startInfo.CreateNoWindow = true;
                startInfo.RedirectStandardOutput = true;
                startInfo.RedirectStandardError = true;
                using (Process process = Process.Start(startInfo))
                {
                    // The output is read in the background; the process is stopped if it does not finish in time.
                    System.Threading.Tasks.Task<string> output = process.StandardOutput.ReadToEndAsync();
                    System.Threading.Tasks.Task<string> errors = process.StandardError.ReadToEndAsync();
                    if (!process.WaitForExit(timeoutMs))
                    {
                        process.Kill();
                        return StatusBoard.NotChecked(StatusBoard.TailscaleKey, "Tailscale", "tailscale status did not answer in time.");
                    }
                    try { errors.Wait(2000); } catch (AggregateException) { }
                    string state;
                    if (TryParseState(output.Result, out state))
                    {
                        return FromState(state);
                    }
                    return StatusBoard.NotChecked(StatusBoard.TailscaleKey, "Tailscale", "tailscale status gave no state.");
                }
            }
            catch (Exception)
            {
                return StatusBoard.NotChecked(StatusBoard.TailscaleKey, "Tailscale", "Could not run tailscale status.");
            }
        }

        public static bool TryParseState(string json, out string state)
        {
            state = null;
            if (string.IsNullOrEmpty(json)) return false;
            Match match = BackendState.Match(json);
            if (!match.Success) return false;
            state = match.Groups[1].Value;
            return true;
        }

        /// <summary>The card for a BackendState value such as Running, NeedsLogin or Stopped.</summary>
        public static ServiceStatus FromState(string state)
        {
            const string key = StatusBoard.TailscaleKey;
            const string name = "Tailscale";
            switch (state)
            {
                case "Running":
                    return new ServiceStatus(key, name, ServiceLevel.Ok, "Connected", "Tailscale is connected on this PC.");
                case "NeedsLogin":
                    return new ServiceStatus(key, name, ServiceLevel.Down, "Needs sign-in",
                        "Tailscale on this PC is not signed in. Sign-ins are done by the owner.");
                case "Stopped":
                    return new ServiceStatus(key, name, ServiceLevel.Down, "Stopped", "Tailscale is turned off on this PC.");
                case "Starting":
                    return new ServiceStatus(key, name, ServiceLevel.Unknown, "Starting", "Tailscale is starting.");
                default:
                    return new ServiceStatus(key, name, ServiceLevel.Down, "Not connected",
                        "Tailscale reports the state " + state + ".");
            }
        }
    }

    /// <summary>Go links (Tailscale golink) run as golink.exe. Only the process is checked, not the network.</summary>
    public static class GoLinksCheck
    {
        public const string ProcessName = "golink";

        public static ServiceStatus Read()
        {
            try
            {
                Process[] processes = Process.GetProcessesByName(ProcessName);
                bool running = processes.Length > 0;
                foreach (Process process in processes) process.Dispose();
                return FromRunning(running);
            }
            catch (Exception)
            {
                return StatusBoard.NotChecked(StatusBoard.GoLinksKey, "Go links", "Could not list the processes on this PC.");
            }
        }

        public static ServiceStatus FromRunning(bool running)
        {
            if (running)
            {
                return new ServiceStatus(StatusBoard.GoLinksKey, "Go links", ServiceLevel.Ok, "Running",
                    "The go links process is running on this PC. Go links work only over Tailscale, so this is not a network check.");
            }
            return new ServiceStatus(StatusBoard.GoLinksKey, "Go links", ServiceLevel.Down, "Not running",
                "The go links process is not running on this PC.");
        }
    }

    /// <summary>Finds the Jarvis Media project folder: the one that holds server.js and the scripts.</summary>
    public static class ProjectLocator
    {
        /// <summary>How many folders above the program to look.</summary>
        public const int MaxLevelsUp = 4;

        public const string FolderName = "JarvisMedia";

        public static bool IsProject(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            return File.Exists(Path.Combine(dir, "server.js"))
                && File.Exists(Path.Combine(dir, "scripts", "common.ps1"))
                && File.Exists(Path.Combine(dir, "scripts", "get-port.ps1"))
                && File.Exists(Path.Combine(dir, "scripts", "restart.ps1"))
                && File.Exists(Path.Combine(dir, "scripts", "update.ps1"));
        }

        /// <summary>
        /// Looks at startDir and up to MaxLevelsUp folders above it, then at userProfileDir\JarvisMedia,
        /// where the PC's live copy is kept. Returns null when none of them is the project.
        /// </summary>
        public static string Find(string startDir, string userProfileDir)
        {
            string dir = string.IsNullOrEmpty(startDir) ? null : Path.GetFullPath(startDir);
            for (int level = 0; dir != null && level <= MaxLevelsUp; level++)
            {
                if (IsProject(dir)) return dir;
                dir = Path.GetDirectoryName(dir);
            }
            if (!string.IsNullOrEmpty(userProfileDir))
            {
                string candidate = Path.Combine(userProfileDir, FolderName);
                if (IsProject(candidate)) return candidate;
            }
            return null;
        }
    }
}
