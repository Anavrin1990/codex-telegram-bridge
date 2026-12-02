namespace BridgeTray;

internal static class BridgeProcessLifetime
{
    public static bool ShouldAttachToHostJob(bool isTrayHost) => isTrayHost;
}
