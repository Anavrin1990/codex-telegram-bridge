using System.Drawing;

namespace BridgeTray;

internal static class TrayIconFactory
{
    private const string IconRelativePath = "Assets\\bridge-tray.ico";

    public static Icon CreateIcon() => Load(IconRelativePath);
    public static Icon CreateUpdateIcon() => Load("Assets\\bridge-update.ico");

    private static Icon Load(string path)
    {
        var iconPath = Path.Combine(AppContext.BaseDirectory, path);
        return File.Exists(iconPath) ? new Icon(iconPath) : (Icon)SystemIcons.Application.Clone();
    }
}
