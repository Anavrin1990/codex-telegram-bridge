using System.Globalization;
using System.Text;

namespace BridgeTray;

internal sealed class UiLanguage
{
    private readonly string _path;
    private readonly bool _windowsRussian;

    public UiLanguage(string dataDirectory, CultureInfo windowsLanguage)
    {
        _path = Path.Combine(dataDirectory, "tray-language");
        _windowsRussian = windowsLanguage.TwoLetterISOLanguageName == "ru";
        try { Mode = Normalize(File.ReadAllText(_path).Trim()); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    public string Mode { get; private set; } = "auto";
    public string Text(string en, string ru) => Mode == "ru" || (Mode == "auto" && _windowsRussian) ? ru : en;

    public void Select(string mode)
    {
        if (mode is not ("auto" or "en" or "ru")) throw new ArgumentOutOfRangeException(nameof(mode));
        if (mode == Mode) return;

        Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        var temporary = _path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, mode, new UTF8Encoding(false));
            File.Move(temporary, _path, true);
            Mode = mode;
        }
        finally { File.Delete(temporary); }
    }

    private static string Normalize(string? mode) => mode is "ru" or "en" ? mode : "auto";
}
