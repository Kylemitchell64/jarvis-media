using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace JarvisTray
{
    /// <summary>What the control center's buttons and the menu can ask the tray to do.</summary>
    internal interface ITrayActions
    {
        void OpenJarvis();
        void OpenPlex();
        void OpenJellyfin();
        void OpenLogs();
        void RestartJarvis();
        void UpdateJarvis();
        void Refresh();
    }

    /// <summary>Everything the window shows, gathered on the UI thread.</summary>
    internal sealed class CenterView
    {
        public List<ServiceStatus> Board { get; set; }
        public bool Busy { get; set; }
        public bool HasRoot { get; set; }
        public bool JarvisPortKnown { get; set; }
        public bool PlexPortKnown { get; set; }
        public string Message { get; set; }
    }

    /// <summary>
    /// The control center: one card per service with its state in words and the actions that
    /// make sense for it. Closing it hides it; the tray app keeps running.
    /// </summary>
    internal sealed class ControlCenter : Form
    {
        private readonly ITrayActions _actions;
        private readonly Dictionary<string, Card> _cards = new Dictionary<string, Card>();
        private readonly Label _message;
        private readonly Button _openJarvis;
        private readonly Button _restart;
        private readonly Button _update;
        private readonly Button _openLogs;
        private readonly Button _openPlex;

        private sealed class Card
        {
            public GroupBox Box;
            public Label State;
            public Label Detail;
        }

        public ControlCenter(ITrayActions actions)
        {
            _actions = actions;
            Text = "Jarvis Media control center";
            AutoScaleMode = AutoScaleMode.Dpi;
            KeyPreview = true;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = true;
            // Two columns of three cards, with room for the scroll bar.
            ClientSize = new Size(800, 620);
            MinimumSize = new Size(440, 360);
            Icon = TrayIcons.ForWindow();

            _openJarvis = MakeButton("&Open Jarvis", (s, e) => _actions.OpenJarvis());
            _restart = MakeButton("&Restart Jarvis", (s, e) => _actions.RestartJarvis());
            _update = MakeButton("&Update now", (s, e) => _actions.UpdateJarvis());
            _openLogs = MakeButton("Open &logs", (s, e) => _actions.OpenLogs());
            _openPlex = MakeButton("Open &Plex", (s, e) => _actions.OpenPlex());
            Button openJellyfin = MakeButton("Open &Jellyfin", (s, e) => _actions.OpenJellyfin());

            var cards = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoScroll = true, Padding = new Padding(8) };
            cards.Controls.Add(MakeCard(StatusBoard.JarvisKey, "Jarvis Media", _openJarvis, _restart, _update, _openLogs));
            cards.Controls.Add(MakeCard(StatusBoard.PlexKey, "Plex", _openPlex));
            cards.Controls.Add(MakeCard(StatusBoard.JellyfinKey, "Jellyfin", openJellyfin));
            cards.Controls.Add(MakeCard(StatusBoard.QbtKey, "qBittorrent"));
            cards.Controls.Add(MakeCard(StatusBoard.TailscaleKey, "Tailscale"));
            cards.Controls.Add(MakeCard(StatusBoard.GoLinksKey, "Go links"));

            _message = new Label
            {
                Dock = DockStyle.Fill,
                AutoSize = true,
                TextAlign = ContentAlignment.MiddleLeft,
                Padding = new Padding(8, 0, 0, 0),
                AccessibleName = "Status",
            };
            var refresh = MakeButton("&Refresh", (s, e) => _actions.Refresh());
            var bottom = new TableLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, ColumnCount = 2, RowCount = 1, Padding = new Padding(8) };
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            bottom.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            bottom.Controls.Add(_message, 0, 0);
            bottom.Controls.Add(refresh, 1, 0);

            Controls.Add(cards);
            Controls.Add(bottom);
        }

        /// <summary>Shows the latest state. Called on the UI thread only.</summary>
        public void Render(CenterView view)
        {
            foreach (ServiceStatus status in view.Board)
            {
                Card card;
                if (!_cards.TryGetValue(status.Key, out card)) continue;
                card.State.Text = status.Words;
                card.Detail.Text = status.Detail;
            }
            _openJarvis.Enabled = view.JarvisPortKnown;
            _openPlex.Enabled = view.PlexPortKnown;
            _restart.Enabled = view.HasRoot && !view.Busy;
            _update.Enabled = view.HasRoot && !view.Busy;
            _openLogs.Enabled = view.HasRoot;
            _message.Text = view.Message ?? "";
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape)
            {
                Hide();
                e.Handled = true;
            }
            base.OnKeyDown(e);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            // The X button hides the window; only the tray menu's Quit ends the app.
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            base.OnFormClosing(e);
        }

        private GroupBox MakeCard(string key, string name, params Button[] buttons)
        {
            var card = new Card();
            card.Box = new GroupBox { Text = name, Size = new Size(366, 172), Margin = new Padding(8) };
            card.State = new Label
            {
                AutoSize = true,
                Location = new Point(12, 24),
                Font = new Font(Font, FontStyle.Bold),
                Text = StatusBoard.Checking,
                AccessibleName = name + " state",
            };
            card.Detail = new Label
            {
                AutoSize = false,
                Location = new Point(12, 48),
                Size = new Size(342, 52),
                Text = "",
                AccessibleName = name + " details",
            };
            var row = new FlowLayoutPanel
            {
                Dock = DockStyle.Bottom,
                AutoSize = true, // buttons that do not fit wrap to a second line
                FlowDirection = FlowDirection.LeftToRight,
                Padding = new Padding(6, 4, 0, 4),
            };
            foreach (Button button in buttons) row.Controls.Add(button);
            card.Box.Controls.Add(card.State);
            card.Box.Controls.Add(card.Detail);
            card.Box.Controls.Add(row);
            _cards[key] = card;
            return card.Box;
        }

        private static Button MakeButton(string text, EventHandler onClick)
        {
            var button = new Button { Text = text, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, Padding = new Padding(3, 0, 3, 0), Margin = new Padding(3) };
            button.Click += onClick;
            return button;
        }
    }
}
