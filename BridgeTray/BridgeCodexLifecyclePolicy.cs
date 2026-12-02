namespace BridgeTray;

internal enum BridgeLifecycleDecision
{
    None,
    Start,
    Stop
}

internal static class BridgeCodexLifecyclePolicy
{
    public static BridgeLifecycleDecision Decide(bool codexUiRunning, bool bridgeRunning)
    {
        if (codexUiRunning && !bridgeRunning)
        {
            return BridgeLifecycleDecision.Start;
        }

        if (!codexUiRunning && bridgeRunning)
        {
            return BridgeLifecycleDecision.Stop;
        }

        return BridgeLifecycleDecision.None;
    }
}
