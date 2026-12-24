using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace JarvisTray
{
    /// <summary>The tray icon, its menu, the poll loop and the actions. Window work happens on the UI thread.</summary>
    internal sealed class TrayApp : ApplicationContext, ITrayActions
    {
        /// <summary>A second copy sets this event to ask the first one to show its control center.</summary>
        public const string ShowEventName = @"Local\JarvisMedia.Tray.Show";

        private const int PollIntervalMs = 10000;
        private const int HealthTimeoutMs = 3000;
        private const int TailscaleTimeoutMs = 8000;
        private const int ElapsedTickMs = 1000;
        private const int BalloonMs = 6000;
        private const int JellyfinPort = 8096;
        private const string LocalHost = "127.0.0.1";

        private readonly string _root;
        private readonly Control _ui;
        private readonly Dictionary<Light, Icon> _icons = new Dictionary<Light, Icon>();
        private readonly NotifyIcon _tray;
        private readonly ContextMenuStrip _menu;
        private readonly ToolStripMenuItem _openItem;
        private readonly ToolStripMenuItem _logsItem;
        private readonly ToolStripMenuItem _restartItem;
        private readonly ToolStripMenuItem _updateItem;
        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly System.Windows.Forms.Timer _clockTimer;
        private readonly EventWaitHandle _showEvent;
        private ControlCenter _center;

        private int? _jarvisPort;
        private int? _plexPort;
        private List<ServiceStatus> _board = StatusBoard.Pending();
        private bool _polling;
        private bool _busy;
        private string _busyName = "";
        private DateTime _busyStarted;
        private string _lastResult = "";

        public TrayApp()
        {
            _root = ProjectLocator.Find(AppDomain.CurrentDomain.BaseDirectory,
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));

            // Creating the control makes its handle now, so background threads can marshal to the UI thread.
            _ui = new Control();
            _ui.CreateControl();

            foreach (Light light in Enum.GetValues(typeof(Light)))
            {
                _icons[light] = TrayIcons.Make(light);
            }

            _openItem = new ToolStripMenuItem("&Open Jarvis", null, (s, e) => OpenJarvis());
            _openItem.Font = new Font(SystemFonts.MenuFont, FontStyle.Bold);
            _logsItem = new ToolStripMenuItem("Open &logs folder", null, (s, e) => OpenLogs());
            _restartItem = new ToolStripMenuItem("&Restart Jarvis", null, (s, e) => RestartJarvis());
            _updateItem = new ToolStripMenuItem("&Update now", null, (s, e) => UpdateJarvis());

            _menu = new ContextMenuStrip();
            _menu.Items.Add(_openItem);
            _menu.Items.Add(new ToolStripMenuItem("&Control center", null, (s, e) => ShowCenter()));
            _menu.Items.Add(_restartItem);
            _menu.Items.Add(_logsItem);
            _menu.Items.Add(_updateItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(new ToolStripMenuItem("&Quit", null, (s, e) => Quit()));

            _tray = new NotifyIcon
            {
                ContextMenuStrip = _menu,
                Icon = _icons[Light.Amber],
                Text = Overall.Tooltip(_board),
                Visible = true,
            };
            _tray.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) ShowCenter();
            };

            _pollTimer = new System.Windows.Forms.Timer { Interval = PollIntervalMs };
            _pollTimer.Tick += (s, e) => PollNow();
            _clockTimer = new System.Windows.Forms.Timer { Interval = ElapsedTickMs };
            _clockTimer.Tick += (s, e) => RefreshCenter();

            _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEventName);
            var listener = new Thread(ListenForShowRequests) { IsBackground = true, Name = "show-request" };
            listener.Start();

            UpdateMenu();
            _pollTimer.Start();
            PollNow();
        }

        // --- ITrayActions ---------------------------------------------------------------------

        public void OpenJarvis()
        {
            if (!_jarvisPort.HasValue)
            {
                Notify("Jarvis Media", "The port is not known yet. Try again in a moment.", ToolTipIcon.Warning);
                return;
            }
            OpenUrl("http://" + LocalHost + ":" + _jarvisPort.Value + "/");
        }

        public void OpenPlex()
        {
            if (!_plexPort.HasValue)
            {
                Notify("Plex", "The port is not known yet. Try again in a moment.", ToolTipIcon.Warning);
                return;
            }
            OpenUrl("http://" + LocalHost + ":" + _plexPort.Value + "/web/");
        }

        public void OpenJellyfin()
        {
            OpenUrl("http://" + LocalHost + ":" + JellyfinPort + "/");
        }

        public void OpenLogs()
        {
            if (_root == null) return;
            string folder = Path.Combine(_root, "logs");
            try
            {
                Directory.CreateDirectory(folder);
                Process.Start(folder);
            }
            catch (Exception ex)
            {
                Notify("Jarvis Media", "Could not open the logs folder: " + ex.Message, ToolTipIcon.Error);
            }
        }

        public void RestartJarvis()
        {
            if (!CanAct()) return;
            if (Confirm("Restart Jarvis Media now?",
                "Restart Jarvis Media now?\n\nThe site will be away for about a minute while it restarts.") && CanAct())
            {
                Start(Script.Restart, "Restart");
            }
        }

        public void UpdateJarvis()
        {
            if (!CanAct()) return;
            if (Confirm("Update Jarvis Media now?",
                "Update Jarvis Media now?\n\nThe site will be away for about a minute while the newest version starts. "
                + "If it does not start, the update goes back to the previous version by itself.") && CanAct())
            {
                Start(Script.Update, "Update");
            }
        }

        public void Refresh()
        {
            PollNow();
        }

        // --- Quit and the single-instance hand-off -----------------------------------------------

        /// <summary>Closes the tray app only. A restart or update already running keeps going in its own process.</summary>
        private void Quit()
        {
            _pollTimer.Stop();
            _clockTimer.Stop();
            _tray.Visible = false;
            _tray.Dispose();
            if (_center != null) _center.Dispose();
            foreach (Icon icon in _icons.Values) icon.Dispose();
            ExitThread();
        }

        private void ListenForShowRequests()
        {
            while (true)
            {
                _showEvent.WaitOne();
                try
                {
                    _ui.BeginInvoke(new Action(ShowCenter));
                }
                catch (InvalidOperationException)
                {
                    return;
                }
            }
        }

        // --- Showing the window ------------------------------------------------------------------

        private void ShowCenter()
        {
            if (_center == null)
            {
                _center = new ControlCenter(this);
            }
            if (!_center.Visible) _center.Show();
            _center.Activate();
            RefreshCenter();
        }

        private void RefreshCenter()
        {
            if (_center == null) return;
            _center.Render(View());
            UpdateMenu();
        }

        private CenterView View()
        {
            return new CenterView
            {
                Board = _board,
                Busy = _busy,
                HasRoot = _root != null,
                JarvisPortKnown = _jarvisPort.HasValue,
                PlexPortKnown = _plexPort.HasValue,
                Message = MessageText(),
            };
        }

        private string MessageText()
        {
            if (_root == null)
            {
                return "The Jarvis Media folder was not found next to this program. Restart and update are off.";
            }
            if (_busy)
            {
                int seconds = (int)(DateTime.Now - _busyStarted).TotalSeconds;
                return _busyName + " is running (" + seconds + " s). The site is away until it finishes.";
            }
            return _lastResult;
        }

        private void UpdateMenu()
        {
            bool canAct = _root != null && !_busy;
            _openItem.Enabled = _jarvisPort.HasValue;
            _logsItem.Enabled = _root != null;
            _restartItem.Enabled = canAct;
            _updateItem.Enabled = canAct;
        }

        // --- Polling -----------------------------------------------------------------------------

        /// <summary>Checks every service in the background, then applies the result on the UI thread.</summary>
        private void PollNow()
        {
            if (_polling) return;
            _polling = true;
            string root = _root;
            int? jarvisPort = _jarvisPort;
            int? plexPort = _plexPort;
            Task<PollResult> task = Task.Run(() => Gather(root, jarvisPort, plexPort));
            task.ContinueWith(t => BeginOnUi(() => Applied(t.Result)));
        }

        private static PollResult Gather(string root, int? jarvisPort, int? plexPort)
        {
            try
            {
                int? jarvis = jarvisPort;
                int? plex = plexPort;
                string portProblem = null;
                if (root == null)
                {
                    portProblem = "The Jarvis Media folder was not found.";
                }
                else if (!jarvis.HasValue || !plex.HasValue)
                {
                    int j;
                    int p;
                    if (JarvisPorts.Read(root, out j, out p))
                    {
                        jarvis = j;
                        plex = p;
                    }
                    else
                    {
                        portProblem = "The scripts did not say which port Jarvis uses.";
                    }
                }

                HealthReading health = portProblem == null
                    ? HealthReader.Fetch(jarvis.Value, HealthTimeoutMs)
                    : null;
                ServiceStatus jarvisStatus = StatusBoard.Jarvis(portProblem, health);
                ServiceStatus tailscale = TailscaleCheck.Read(TailscaleCheck.DefaultPath(), TailscaleTimeoutMs);
                ServiceStatus golinks = GoLinksCheck.Read();
                return new PollResult(StatusBoard.Build(jarvisStatus, health, tailscale, golinks), jarvis, plex);
            }
            catch (Exception)
            {
                const string failed = "The check itself failed.";
                return new PollResult(StatusBoard.Build(
                    StatusBoard.NotChecked(StatusBoard.JarvisKey, "Jarvis Media", failed),
                    null,
                    StatusBoard.NotChecked(StatusBoard.TailscaleKey, "Tailscale", failed),
                    StatusBoard.NotChecked(StatusBoard.GoLinksKey, "Go links", failed)), null, null);
            }
        }

        private void Applied(PollResult result)
        {
            _polling = false;
            _board = result.Board;
            if (result.JarvisPort.HasValue) _jarvisPort = result.JarvisPort;
            if (result.PlexPort.HasValue) _plexPort = result.PlexPort;
            _tray.Icon = _icons[Overall.LightFor(_board)];
            _tray.Text = Overall.Tooltip(_board);
            UpdateMenu();
            RefreshCenter();
        }

        // --- Restart and update ------------------------------------------------------------------

        private bool CanAct()
        {
            if (_root != null && !_busy) return true;
            if (_busy) Notify("Jarvis Media", _busyName + " is already running.", ToolTipIcon.Info);
            return false;
        }

        private void Start(Script script, string name)
        {
            _busy = true;
            _busyName = name;
            _busyStarted = DateTime.Now;
            _clockTimer.Start();
            UpdateMenu();
            RefreshCenter();

            string root = _root;
            Task<ScriptOutcome> task = Task.Run(() => ScriptRunner.Run(root, script));
            task.ContinueWith(t => BeginOnUi(() => Finished(name, t.Result)));
        }

        private void Finished(string name, ScriptOutcome outcome)
        {
            _busy = false;
            _clockTimer.Stop();
            _lastResult = name + (outcome.Succeeded ? " finished: " : " failed: ") + outcome.Detail;
            Notify("Jarvis Media", _lastResult, outcome.Succeeded ? ToolTipIcon.Info : ToolTipIcon.Error);
            UpdateMenu();
            RefreshCenter();
            PollNow();
        }

        // --- Helpers -----------------------------------------------------------------------------

        private void BeginOnUi(Action action)
        {
            try
            {
                _ui.BeginInvoke(action);
            }
            catch (InvalidOperationException)
            {
                // The UI is shutting down; nothing to show.
            }
        }

        private bool Confirm(string title, string text)
        {
            return MessageBox.Show(text, title, MessageBoxButtons.YesNo, MessageBoxIcon.Question,
                MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        }

        private void Notify(string title, string text, ToolTipIcon icon)
        {
            _tray.ShowBalloonTip(BalloonMs, title, text, icon);
        }

        private static void OpenUrl(string url)
        {
            try
            {
                Process.Start(url);
            }
            catch (Exception)
            {
                // No default browser to open; the control center still shows the state.
            }
        }

        /// <summary>What a poll found. Built on a background thread and applied on the UI thread.</summary>
        private sealed class PollResult
        {
            public PollResult(List<ServiceStatus> board, int? jarvisPort, int? plexPort)
            {
                Board = board;
                JarvisPort = jarvisPort;
                PlexPort = plexPort;
            }

            public List<ServiceStatus> Board { get; private set; }
            public int? JarvisPort { get; private set; }
            public int? PlexPort { get; private set; }
        }
    }
}
