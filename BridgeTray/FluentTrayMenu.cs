using System.Drawing.Drawing2D;
using Microsoft.Win32;

namespace BridgeTray;

internal static class FluentTrayMenu
{
    internal const int MenuRadius = 8;
    internal const int SelectionRadius = 4;

    internal static void Apply(ToolStripDropDownMenu menu)
    {
        if (SystemInformation.HighContrast) return;
        menu.ShowImageMargin = false;
        menu.ShowCheckMargin = menu.OwnerItem is not null;
        menu.Renderer = new FluentMenuRenderer(ReadDarkMode());
        menu.Opening += (_, _) =>
        {
            menu.Renderer = new FluentMenuRenderer(ReadDarkMode());
            var gap = Scale(6, menu.DeviceDpi);
            menu.Padding = new Padding(gap);
            foreach (ToolStripItem item in menu.Items)
                if (item is ToolStripMenuItem) item.Padding = new Padding(2, Scale(4, menu.DeviceDpi), 2, Scale(4, menu.DeviceDpi));
            RoundWindow(menu);
        };
        menu.SizeChanged += (_, _) => RoundWindow(menu);
        menu.Disposed += (_, _) => menu.Region?.Dispose();
        foreach (var item in menu.Items.OfType<ToolStripMenuItem>())
            if (item.HasDropDownItems && item.DropDown is ToolStripDropDownMenu child) Apply(child);
    }

    private static void RoundWindow(ToolStripDropDownMenu menu)
    {
        if (menu.Width < 12 || menu.Height < 12) return;
        using var path = Rounded(new Rectangle(Point.Empty, menu.Size), Scale(MenuRadius, menu.DeviceDpi));
        var previous = menu.Region;
        menu.Region = new Region(path);
        previous?.Dispose();
    }

    internal static int Scale(int dip, int dpi) => (dip * dpi + 48) / 96;

    internal static GraphicsPath Rounded(Rectangle rect, int radius)
    {
        var path = new GraphicsPath();
        var diameter = Math.Min(radius * 2, Math.Min(rect.Width, rect.Height));
        if (diameter <= 1)
        {
            path.AddRectangle(rect);
            return path;
        }
        path.AddArc(rect.Left, rect.Top, diameter, diameter, 180, 90);
        path.AddArc(rect.Right - diameter, rect.Top, diameter, diameter, 270, 90);
        path.AddArc(rect.Right - diameter, rect.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(rect.Left, rect.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }

    private static bool ReadDarkMode()
    {
        try
        {
            return Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                "AppsUseLightTheme", 1) is 0;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }
}

internal sealed class FluentMenuRenderer(bool dark) : ToolStripProfessionalRenderer
{
    private Color Background => dark ? Color.FromArgb(39, 39, 42) : Color.FromArgb(250, 250, 251);
    private Color Border => dark ? Color.FromArgb(76, 76, 80) : Color.FromArgb(211, 213, 219);
    private Color Foreground => dark ? Color.FromArgb(245, 245, 247) : Color.FromArgb(31, 34, 40);
    private Color Muted => dark ? Color.FromArgb(176, 177, 185) : Color.FromArgb(94, 101, 113);
    private Color Selection => dark ? Color.FromArgb(60, 62, 69) : Color.FromArgb(231, 235, 242);
    private Color Accent => dark ? Color.FromArgb(153, 200, 255) : Color.FromArgb(21, 82, 157);

    protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
        => e.Graphics.Clear(Background);

    protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) { }

    protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
    {
        var bounds = new Rectangle(0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
        if (bounds.Width < 2 || bounds.Height < 2) return;
        using var path = FluentTrayMenu.Rounded(bounds, FluentTrayMenu.Scale(FluentTrayMenu.MenuRadius, e.ToolStrip.DeviceDpi));
        using var pen = new Pen(Border);
        var previous = e.Graphics.SmoothingMode;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.DrawPath(pen, path);
        e.Graphics.SmoothingMode = previous;
    }

    protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
    {
        if (!e.Item.Enabled || (!e.Item.Selected && !e.Item.Pressed)) return;
        var bounds = new Rectangle(1, 1, e.Item.Width - 2, e.Item.Height - 2);
        if (bounds.Width < 2 || bounds.Height < 2) return;
        using var path = FluentTrayMenu.Rounded(bounds, FluentTrayMenu.Scale(FluentTrayMenu.SelectionRadius, e.ToolStrip?.DeviceDpi ?? 96));
        using var brush = new SolidBrush(Selection);
        var previous = e.Graphics.SmoothingMode;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.FillPath(brush, path);
        e.Graphics.SmoothingMode = previous;
    }

    protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
    {
        if (e.Vertical) { base.OnRenderSeparator(e); return; }
        using var pen = new Pen(Border);
        var inset = FluentTrayMenu.Scale(7, e.ToolStrip?.DeviceDpi ?? 96);
        var center = e.Item.Height / 2;
        e.Graphics.DrawLine(pen, inset, center, e.Item.Width - inset, center);
    }

    protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
    {
        e.TextColor = !e.Item.Enabled ? Muted : e.Item.Tag as string == "update-available" ? Accent : Foreground;
        base.OnRenderItemText(e);
    }

    protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e)
    {
        e.ArrowColor = Muted;
        base.OnRenderArrow(e);
    }

    protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
    {
        if (e.Item is not ToolStripMenuItem { Checked: true }) return;
        var rect = e.ImageRectangle;
        using var pen = new Pen(Accent, Math.Max(1, FluentTrayMenu.Scale(2, e.ToolStrip?.DeviceDpi ?? 96)));
        var previous = e.Graphics.SmoothingMode;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        var x = rect.Left + rect.Width / 2;
        var y = rect.Top + rect.Height / 2;
        var d = FluentTrayMenu.Scale(4, e.ToolStrip?.DeviceDpi ?? 96);
        e.Graphics.DrawLines(pen, [new Point(x - d, y), new Point(x - 1, y + d - 1), new Point(x + d, y - d + 1)]);
        e.Graphics.SmoothingMode = previous;
    }
}
