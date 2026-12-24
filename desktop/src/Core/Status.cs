using System;
using System.Collections.Generic;

namespace JarvisTray
{
    /// <summary>What this app can tell about one service.</summary>
    public enum ServiceLevel
    {
        /// <summary>Checked, and working.</summary>
        Ok,
        /// <summary>Checked, and not working. Turns the tray amber, or red for Jarvis itself.</summary>
        Down,
        /// <summary>Not set up on this PC (no token, no settings, not installed). Does not count against the colour.</summary>
        NotSet,
        /// <summary>Could not be checked. Shown as "Not checked" and counts as amber: never shown as working.</summary>
        Unknown
    }

    /// <summary>The tray colour.</summary>
    public enum Light
    {
        Green,
        Amber,
        Red
    }

    /// <summary>One service as shown on its card and in the tray tooltip.</summary>
    public sealed class ServiceStatus
    {
        public ServiceStatus(string key, string name, ServiceLevel level, string words, string detail)
        {
            Key = key;
            Name = name;
            Level = level;
            Words = words;
            Detail = detail;
        }

        /// <summary>Stable id: jarvis, plex, jellyfin, qbt, tailscale or golinks.</summary>
        public string Key { get; private set; }

        /// <summary>The name a person reads, e.g. "qBittorrent".</summary>
        public string Name { get; private set; }

        public ServiceLevel Level { get; private set; }

        /// <summary>The state in words, e.g. "Running" or "Not answering".</summary>
        public string Words { get; private set; }

        /// <summary>One or two plain sentences saying where the state came from.</summary>
        public string Detail { get; private set; }
    }

    /// <summary>Builds the list of services from what was read, without doing any I/O.</summary>
    public static class StatusBoard
    {
        public const string JarvisKey = "jarvis";
        public const string PlexKey = "plex";
        public const string JellyfinKey = "jellyfin";
        public const string QbtKey = "qbt";
        public const string TailscaleKey = "tailscale";
        public const string GoLinksKey = "golinks";

        /// <summary>The words shown before the first check has finished.</summary>
        public const string Checking = "Checking...";

        /// <summary>Jarvis itself. portProblem is null when the port is known; otherwise it says why it is not.</summary>
        public static ServiceStatus Jarvis(string portProblem, HealthReading health)
        {
            if (portProblem != null)
            {
                return NotChecked(JarvisKey, "Jarvis Media", portProblem);
            }
            if (health == null || health.Kind == HealthKind.NoAnswer)
            {
                return new ServiceStatus(JarvisKey, "Jarvis Media", ServiceLevel.Down, "Not answering",
                    "Nothing answers the health check on this PC. Restart Jarvis Media, or read the logs folder.");
            }
            if (health.Kind == HealthKind.Unexpected)
            {
                return new ServiceStatus(JarvisKey, "Jarvis Media", ServiceLevel.Down, "Not answering",
                    "Something answers on Jarvis Media's port, but not with Jarvis Media's health reply.");
            }
            return new ServiceStatus(JarvisKey, "Jarvis Media", ServiceLevel.Ok, "Running",
                "Version " + Text(health.Version) + ", commit " + Text(health.Commit) + ".");
        }

        /// <summary>The six cards in display order.</summary>
        public static List<ServiceStatus> Build(ServiceStatus jarvis, HealthReading health, ServiceStatus tailscale, ServiceStatus golinks)
        {
            var board = new List<ServiceStatus>();
            board.Add(jarvis);
            board.Add(FromHealth(PlexKey, "Plex", health, health == null ? null : health.Plex));
            board.Add(FromHealth(JellyfinKey, "Jellyfin", health, health == null ? null : health.Jellyfin));
            board.Add(FromHealth(QbtKey, "qBittorrent", health, health == null ? null : health.Qbt));
            board.Add(tailscale);
            board.Add(golinks);
            return board;
        }

        /// <summary>The board before the first check finishes.</summary>
        public static List<ServiceStatus> Pending()
        {
            var board = new List<ServiceStatus>();
            board.Add(Pending(JarvisKey, "Jarvis Media"));
            board.Add(Pending(PlexKey, "Plex"));
            board.Add(Pending(JellyfinKey, "Jellyfin"));
            board.Add(Pending(QbtKey, "qBittorrent"));
            board.Add(Pending(TailscaleKey, "Tailscale"));
            board.Add(Pending(GoLinksKey, "Go links"));
            return board;
        }

        private static ServiceStatus Pending(string key, string name)
        {
            return new ServiceStatus(key, name, ServiceLevel.Unknown, Checking, "The first check has not finished yet.");
        }

        /// <summary>A service whose state could not be read. Never a guess.</summary>
        public static ServiceStatus NotChecked(string key, string name, string detail)
        {
            return new ServiceStatus(key, name, ServiceLevel.Unknown, "Not checked", detail);
        }

        /// <summary>The services Jarvis reports on in /api/health. Other values are not checked.</summary>
        private static ServiceStatus FromHealth(string key, string name, HealthReading health, string value)
        {
            if (health == null || health.Kind != HealthKind.Ok)
            {
                return NotChecked(key, name, "Jarvis Media does not answer, so this is not checked.");
            }
            switch (value)
            {
                case "ok":
                    return new ServiceStatus(key, name, ServiceLevel.Ok, "Running", "Checked by Jarvis Media.");
                case "down":
                    return new ServiceStatus(key, name, ServiceLevel.Down, "Not answering", "Jarvis Media could not reach it.");
                case "unconfigured":
                    return new ServiceStatus(key, name, ServiceLevel.NotSet, "Not set up", "Jarvis Media has no settings for it on this PC.");
                default:
                    return NotChecked(key, name, "Jarvis Media did not report on this service.");
            }
        }

        private static string Text(string value)
        {
            return string.IsNullOrEmpty(value) ? "unknown" : value;
        }
    }

    /// <summary>The tray colour and tooltip, worked out from the board.</summary>
    public static class Overall
    {
        /// <summary>NotifyIcon.Text holds at most 63 characters in .NET Framework.</summary>
        public const int TooltipMax = 63;

        /// <summary>Red when Jarvis does not answer; amber when any service is down or not checked; green otherwise.</summary>
        public static Light LightFor(IList<ServiceStatus> board)
        {
            foreach (ServiceStatus s in board)
            {
                if (s.Key == StatusBoard.JarvisKey && s.Level == ServiceLevel.Down) return Light.Red;
            }
            foreach (ServiceStatus s in board)
            {
                if (s.Level == ServiceLevel.Down || s.Level == ServiceLevel.Unknown) return Light.Amber;
            }
            return Light.Green;
        }

        /// <summary>The tooltip, in words, so the colour is never the only signal.</summary>
        public static string Tooltip(IList<ServiceStatus> board)
        {
            string text;
            if (board.Count == 0 || board[0].Words == StatusBoard.Checking)
            {
                text = "Jarvis Media: checking...";
            }
            else if (LightFor(board) == Light.Red)
            {
                text = "Jarvis Media: Jarvis is not answering";
            }
            else
            {
                var problems = new List<ServiceStatus>();
                foreach (ServiceStatus s in board)
                {
                    if (s.Level == ServiceLevel.Down || s.Level == ServiceLevel.Unknown) problems.Add(s);
                }
                if (problems.Count == 0)
                {
                    text = "Jarvis Media: all checked services are fine";
                }
                else
                {
                    // The window is already called Jarvis Media, so the line names the service as "Jarvis".
                    string label = problems[0].Key == StatusBoard.JarvisKey ? "Jarvis" : problems[0].Name;
                    text = "Jarvis Media: " + label + " " + LowerFirst(problems[0].Words);
                    if (problems.Count > 1) text += " (+" + (problems.Count - 1) + " more)";
                }
            }
            return text.Length > TooltipMax ? text.Substring(0, TooltipMax) : text;
        }

        private static string LowerFirst(string words)
        {
            if (string.IsNullOrEmpty(words)) return words;
            return char.ToLowerInvariant(words[0]) + words.Substring(1);
        }
    }
}
