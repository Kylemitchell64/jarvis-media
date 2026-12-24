using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace JarvisTray
{
    /// <summary>
    /// The tray icons, drawn in code so no image file is needed. Each state has its own glyph
    /// (tick, exclamation mark, cross) as well as its colour, so it is not read by colour alone.
    /// </summary>
    internal static class TrayIcons
    {
        public static Icon Make(Light light)
        {
            int size = SystemInformation.SmallIconSize.Width;
            Color fill;
            Color glyph;
            switch (light)
            {
                case Light.Green:
                    fill = Color.FromArgb(0x2E, 0x7D, 0x32);
                    glyph = Color.White;
                    break;
                case Light.Amber:
                    fill = Color.FromArgb(0xFF, 0xB3, 0x00);
                    glyph = Color.Black;
                    break;
                default:
                    fill = Color.FromArgb(0xC6, 0x28, 0x28);
                    glyph = Color.White;
                    break;
            }

            return Draw(size, fill, g =>
            {
                using (var pen = new Pen(glyph, Math.Max(2f, size / 8f)))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    DrawGlyph(g, pen, light, size);
                }
            });
        }

        /// <summary>The control center's own icon: a play mark, the same whatever the state.</summary>
        public static Icon ForWindow()
        {
            int size = SystemInformation.IconSize.Width;
            return Draw(size, Color.FromArgb(0x15, 0x65, 0xC0), g =>
            {
                float s = size;
                g.FillPolygon(Brushes.White, new[] { new PointF(s * 0.38f, s * 0.27f), new PointF(s * 0.38f, s * 0.73f), new PointF(s * 0.76f, s * 0.5f) });
            });
        }

        /// <summary>A filled circle with a glyph drawn on it, as an icon.</summary>
        private static Icon Draw(int size, Color fill, Action<Graphics> glyph)
        {
            using (var bitmap = new Bitmap(size, size))
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (Brush brush = new SolidBrush(fill))
                {
                    g.FillEllipse(brush, 0, 0, size - 1, size - 1);
                }
                glyph(g);

                IntPtr handle = bitmap.GetHicon();
                try
                {
                    // The icon from the handle is copied, so the handle can be released straight away.
                    using (Icon borrowed = Icon.FromHandle(handle))
                    {
                        return (Icon)borrowed.Clone();
                    }
                }
                finally
                {
                    NativeMethods.DestroyIcon(handle);
                }
            }
        }

        private static void DrawGlyph(Graphics g, Pen pen, Light light, int size)
        {
            float s = size;
            switch (light)
            {
                case Light.Green:
                    g.DrawLines(pen, new[] { new PointF(s * 0.25f, s * 0.52f), new PointF(s * 0.43f, s * 0.70f), new PointF(s * 0.76f, s * 0.32f) });
                    break;
                case Light.Amber:
                    g.DrawLine(pen, s * 0.5f, s * 0.24f, s * 0.5f, s * 0.58f);
                    g.DrawLine(pen, s * 0.5f, s * 0.72f, s * 0.5f, s * 0.74f);
                    break;
                default:
                    g.DrawLine(pen, s * 0.3f, s * 0.3f, s * 0.7f, s * 0.7f);
                    g.DrawLine(pen, s * 0.7f, s * 0.3f, s * 0.3f, s * 0.7f);
                    break;
            }
        }
    }

    internal static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DestroyIcon(IntPtr handle);
    }
}
