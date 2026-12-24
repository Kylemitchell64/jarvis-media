using System;
using System.Threading;
using System.Windows.Forms;

namespace JarvisTray
{
    internal static class Program
    {
        /// <summary>One copy per Windows session.</summary>
        private const string MutexName = @"Local\JarvisMedia.Tray";

        [STAThread]
        private static void Main()
        {
            bool first;
            using (var mutex = new Mutex(true, MutexName, out first))
            {
                if (!first)
                {
                    AskRunningCopyToShow();
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayApp());
            }
        }

        private static void AskRunningCopyToShow()
        {
            try
            {
                using (EventWaitHandle showEvent = EventWaitHandle.OpenExisting(TrayApp.ShowEventName))
                {
                    showEvent.Set();
                }
            }
            catch (WaitHandleCannotBeOpenedException)
            {
                // The first copy is only just starting; a second start simply exits.
            }
        }
    }
}
