import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { DesktopChatCreator, DesktopToolRejectedError, NativeAppToolsClient, orderDesktopPipeNames } from "../src/codex-desktop-chats";

function stopFixture() {
  const thread = { id: "chosen", hostId: "local", kind: "codex", status: { type: "active" } };
  const active = { thread, turns: [{ status: "inProgress", id: "turn1" }] };
  const idle = { thread: { ...thread, status: { type: "idle" } } };
  const replies: unknown[] = [];
  const sends: Record<string, unknown>[] = [];
  const creator = new DesktopChatCreator({ connect: async () => ({
    catalog: { projects: [] },
    call: async (tool, args) => {
      assert.equal(args.threadId, "chosen");
      assert.equal(args.hostId, "local");
      if (tool === "read_thread") {
        assert.equal(args.itemLimit, 1);
        assert.equal(args.maxOutputCharsPerItem, 0);
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next;
      }
      assert.equal(tool, "send_message_to_thread");
      sends.push(args);
    }
  }) });
  return { active, idle, sends, replies, stop: (current = true) => creator.requestStop("chosen", "ru", async () => current) };
}

test("Desktop stop never starts an idle chat or steers an unrelated thread", async () => {
  const f = stopFixture();
  f.replies.push(f.idle, { ...f.active, thread: { ...f.active.thread, id: "different" } },
    { ...f.active, thread: { ...f.active.thread, hostId: "remote" } }, { ...f.active, turns: [] }, f.active);
  assert.equal(await f.stop(), "idle");
  for (let i = 0; i < 3; i++) assert.equal(await f.stop(), "unavailable");
  assert.equal(await f.stop(false), "changed");
  assert.deepEqual(f.sends, []);
});

test("Desktop stop reads back idle, never resends after a lost confirmation or a new turn", async () => {
  const f = stopFixture();
  f.replies.push(f.active, f.idle, f.active, new Error("closed"), f.active,
    { ...f.active, turns: [{ status: "inProgress", id: "turn2" }] });
  assert.equal(await f.stop(), "stopped");
  assert.equal(await f.stop(), "pending");
  assert.equal(await f.stop(), "changed");
  assert.equal(f.sends.length, 3);
  assert.match(String(f.sends[0].prompt), /^Стоп/);
});

test("a blocked turn is not steered and a lost thread is not confirmation", async () => {
  const f = stopFixture();
  f.replies.push({ ...f.active, thread: { ...f.active.thread, status: { type: "active", activeFlags: ["waitingOnApproval"] } } },
    f.active, { thread: { ...f.active.thread, status: { type: "notLoaded" } } });
  assert.equal(await f.stop(), "unavailable");
  assert.equal(await f.stop(), "pending");
  assert.equal(f.sends.length, 1);
});

test("Desktop creation resolves the saved local project, keeps attachments and never retries a write", async () => {
  const calls: any[] = [];
  const creator = new DesktopChatCreator({
    connect: async callers => {
      calls.push(["list_projects", {}, callers[0]]);
      return {
        catalog: { projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: "D:\\Project" }] },
        call: async (tool, args) => {
          calls.push([tool, args, callers[0]]);
          return { threadId: "desktop-thread", hostId: "local" };
        }
      };
    }
  });
  assert.equal(await creator.createChat({ cwd: "D:\\Project", prompt: "Look", callerThreadId: "caller", images: ["D:\\photo.png"], profileId: "deep" }), "desktop-thread");
  assert.equal(calls[0][0], "list_projects");
  assert.equal(calls[1][0], "create_thread");
  assert.deepEqual(calls[1][1].target, { type: "project", projectId: "project", environment: { type: "local" } });
  assert.ok(calls[1][1].prompt.startsWith("Look"));
  assert.ok(calls[1][1].prompt.includes("D:\\photo.png"));
  assert.equal(calls[1][1].thinking, "xhigh");
  assert.equal(calls[1][1].model, undefined);
});

test("unregistered projects and uncertain creation fail without another create request", async () => {
  let creates = 0;
  let projects: any[] = [];
  const creator = new DesktopChatCreator({ connect: async () => {
    return { catalog: { projects }, call: async () => { creates++; throw new Error("timeout"); } };
  } });
  const options = { cwd: "D:\\Project", callerThreadId: "caller", prompt: "Hello", images: [] };
  await assert.rejects(creator.createChat(options), /проект|project/i);
  assert.equal(creates, 0);
  projects = [{ path: "D:\\Project", hostId: "local", projectKind: "local", projectId: "saved" }];
  await assert.rejects(creator.createChat(options), /timeout/);
  assert.equal(creates, 1);
});

test("Desktop sends model and reasoning overrides on its existing native tool call", async () => {
  const calls: unknown[][] = [];
  const desktop = new DesktopChatCreator({ connect: async () => ({
    catalog: { projects: [] },
    call: async (...args) => { calls.push(args); }
  }) });
  await desktop.sendMessage("thread", "hello", [], "voice-turn", { model: "gpt-6.2-sol", thinking: "high" });
  await desktop.sendMessage("thread", "normal", []);
  assert.deepEqual(calls[0], ["send_message_to_thread", {
    threadId: "thread", hostId: "local", prompt: "hello", model: "gpt-6.2-sol", thinking: "high"
  }, "voice-turn"]);
  assert.deepEqual(calls[1], ["send_message_to_thread", { threadId: "thread", hostId: "local", prompt: "normal" }, undefined]);
});

test("native app tool framing handles fragmented replies and forwards caller context", async () => {
  const seen: any[] = [];
  const server = net.createServer(socket => {
    let data = Buffer.alloc(0);
    socket.on("data", chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 4 || data.length < data.readUInt32LE(0) + 4) return;
      const request = JSON.parse(data.subarray(4).toString());
      seen.push(request);
      const body = Buffer.from(JSON.stringify({ id: request.id, jsonrpc: "2.0", result: {
        success: true, contentItems: [{ type: "inputText", text: '{"projects":[]}' }]
      } }));
      const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
      socket.write(header.subarray(0, 2));
      setImmediate(() => socket.end(Buffer.concat([header.subarray(2), body])));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as net.AddressInfo;
    const diagnostics: any[] = [];
    const client = new NativeAppToolsClient({
      endpoints: async () => [{ host: "127.0.0.1", port: address.port }],
      log: entry => diagnostics.push(entry)
    });
    const context = await client.connect(["caller"]);
    assert.deepEqual(context.catalog, { projects: [] });
    assert.equal(seen[0].method, "tools/call");
    assert.equal(seen[0].params.tool, "list_projects");
    assert.equal(seen[0].params.threadId, "caller");
    assert.equal(seen[0].params.hostId, "local");
    await context.call("send_message_to_thread", { threadId: "test", prompt: "hello" }, "voice-turn");
    assert.equal(seen[1].params.turnId, "voice-turn");
    assert.equal(diagnostics[0].event, "delivery");
    assert.equal(diagnostics[0].outcome, "accepted");
    assert.equal(diagnostics[0].threadId, "test");
    assert.doesNotMatch(JSON.stringify(diagnostics), /hello/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Desktop logs distinguish a rejected context from a timeout without recording raw RPC content", async () => {
  const server = net.createServer(socket => {
    let data = Buffer.alloc(0);
    socket.on("data", chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 4 || data.length < data.readUInt32LE(0) + 4) return;
      const request = JSON.parse(data.subarray(4).toString());
      if (request.params.threadId === "slow") return;
      const body = Buffer.from(JSON.stringify({
        id: request.id, jsonrpc: "2.0", error: { code: -32001, message: "private-rpc-detail" }
      }));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      socket.end(Buffer.concat([header, body]));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as net.AddressInfo;
    const diagnostics: any[] = [];
    const client = new NativeAppToolsClient({
      timeoutMs: 250,
      retryDelayMs: 0,
      endpoints: async () => [{ host: "127.0.0.1", port: address.port }],
      log: entry => diagnostics.push(entry)
    });
    await assert.rejects(client.connect(["rejected", "slow"], "send_message_to_thread", "target"));
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].event, "preflight");
    assert.equal(diagnostics[0].threadId, "target");
    assert.deepEqual(diagnostics[0].attempts.map(({ round, stage, reason, rpcCode }: any) => [round, stage, reason, rpcCode]), [
      [1, "reply", "rpc-rejected", -32001],
      [1, "reply", "timeout", undefined],
      [2, "reply", "rpc-rejected", -32001],
      [2, "reply", "timeout", undefined]
    ]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-rpc-detail/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("preflight recovers after the pipe changes and the caller context is refreshed, with one write", async () => {
  let discoveries = 0;
  let writes = 0;
  let contextRefreshes = 0;
  const diagnostics: any[] = [];
  const client = new NativeAppToolsClient({
    retryDelayMs: 0,
    endpoints: async () => ++discoveries === 1 ? [] : [{ path: "new-pipe" }],
    log: entry => diagnostics.push(entry)
  });
  (client as any).request = async (_endpoint: net.NetConnectOpts, tool: string, _args: unknown, caller: string) => {
    assert.equal(caller, "fresh");
    if (tool === "list_projects") return { projects: [] };
    writes++;
  };
  const context = await client.connect(["stale"], "send_message_to_thread", "target", async () => {
    contextRefreshes++;
    return ["fresh"];
  });
  await context.call("send_message_to_thread", { threadId: "target", prompt: "private-voice-transcript" });
  assert.equal(discoveries, 2);
  assert.equal(contextRefreshes, 1);
  assert.equal(writes, 1);
  assert.deepEqual(diagnostics.map(({ event, outcome }) => [event, outcome]), [
    ["preflight", "recovered"], ["delivery", "accepted"]
  ]);
  assert.deepEqual(diagnostics[0].discoveries.map(({ endpointCount }: any) => endpointCount), [0, 1]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-voice-transcript/);
});

test("account change replaces the caller and pipe without replaying a write", async () => {
  const client = new NativeAppToolsClient();
  let account = "first";
  const calls: string[][] = [];
  const transport = client as any;
  transport.options.endpoints = async () => [{ path: account }];
  transport.request = async ({ path }: { path: string }, tool: string, _args: unknown, caller: string) => {
    calls.push([path, tool, caller]);
    if (caller !== path) throw new DesktopToolRejectedError("Caller unavailable");
    if (tool === "list_projects") return { projects: [] };
    throw new Error("Connection closed after delivery");
  };
  const first = await client.connect(["first"]);
  assert.deepEqual(first.catalog, { projects: [] });
  account = "second";
  const second = await client.connect(["first", "second"]);
  await assert.rejects(second.call("send_message_to_thread", { threadId: "target", prompt: "Test" }), /after delivery/);
  assert.deepEqual(calls, [
    ["first", "list_projects", "first"],
    ["second", "list_projects", "first"],
    ["second", "list_projects", "second"],
    ["second", "send_message_to_thread", "second"]
  ]);
});

test("current app-tools pipes take precedence over legacy browser-use pipes", () => {
  const modern = "codex-app-tools-11111111-2222-3333-4444-555555555555";
  const legacy = "codex-browser-use-11111111-2222-3333-4444-555555555555";
  assert.deepEqual(orderDesktopPipeNames([legacy, "unrelated", modern]), [modern]);
  assert.deepEqual(orderDesktopPipeNames([legacy]), [legacy]);
});
