namespace BridgeTray;

internal sealed record TrayStatusSnapshot(
    bool AutostartEnabled,
    bool BridgeRunning,
    int BridgeProcessCount,
    bool CodexRunning,
    int CodexUiProcessCount,
    int CodexAppServerProcessCount);
