using System.Drawing;

namespace BridgeTray;

internal static class TrayIconFactory
{
    private const string IconRelativePath = "Assets\\bridge-tray.ico";

    public static Icon CreateIcon()
    {
        var iconPath = Path.Combine(AppContext.BaseDirectory, IconRelativePath);
        return File.Exists(iconPath) ? new Icon(iconPath) : (Icon)SystemIcons.Application.Clone();
    }
}
