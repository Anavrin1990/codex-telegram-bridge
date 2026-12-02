import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CodexSessionStore } from "../src/codex-sessions";

test("project lists hide internal and archived sessions, preserving ordinary desktop and CLI chats", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-visible-chats-"));
  const project = path.join(home, "project");
  await fs.mkdir(path.join(home, "sessions"));
  const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
  database.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, archived INTEGER, name TEXT, title TEXT, thread_source TEXT)");
  const cases = [
    { source: "vscode", archived: 0, kind: "user", name: "Desktop chat", visible: true },
    { source: "exec", archived: 0, kind: "user", name: "CLI chat", visible: true },
    { source: { subagent: { other: "guardian" } }, archived: 0, kind: "guardian_review", name: "Guardian review", visible: false },
    { source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } }, archived: 0, kind: "subagent", name: "Worker", visible: false },
    { source: "vscode", archived: 1, kind: "user", name: "Archived", visible: false },
    { source: "vscode", archived: 0, kind: "guardian_review", name: "Internal review", visible: false }
  ];
  const ids: string[] = [];
  for (const [i, item] of cases.entries()) {
    const id = `11111111-2222-3333-4444-${String(i).padStart(12, "0")}`;
    ids.push(id);
    database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id, project, typeof item.source === "string" ? item.source : JSON.stringify(item.source), item.archived, item.name, "# AGENTS.md instructions", item.kind
    );
    await fs.writeFile(path.join(home, "sessions", `rollout-${id}.jsonl`), JSON.stringify({
      type: "session_meta", payload: { cwd: project, source: item.source }
    }) + "\n");
  }
  database.close();
  // Index entries do not establish visibility: even archived/internal chats can be indexed.
  await fs.writeFile(path.join(home, "session_index.jsonl"), cases.map((item, i) => JSON.stringify({
    id: ids[i], thread_name: "Stale title", updated_at: "2026-10-10T10:00:00Z"
  })).join("\n"));
  try {
    const threads = await new CodexSessionStore(home).getThreadsForProject(project);
    assert.deepEqual(threads.map(x => x.id).sort(), ids.filter((_, i) => cases[i].visible).sort());
    assert.equal(threads.find(x => x.id === ids[0])?.title, "Desktop chat");
    assert.equal(threads.find(x => x.id === ids[1])?.transportKind, "cli");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("legacy homes without a thread database still hide structured subagent sources", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-legacy-visible-"));
  await fs.mkdir(path.join(home, "sessions"));
  const sources = ["vscode", "cli", "exec", { subagent: "review" }, '{"subagent":{"other":"guardian"}}'];
  for (const [i, source] of sources.entries()) {
    await fs.writeFile(path.join(home, "sessions", `rollout-11111111-2222-3333-4444-${String(i).padStart(12, "0")}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { cwd: home, source } }) + "\n");
  }
  try {
    const threads = await new CodexSessionStore(home).listThreads();
    assert.equal(threads.length, 3);
    assert.equal(threads.find(thread => thread.source === "vscode")?.transportKind, "ipc");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("large Codex sessions are scanned without reading the whole file into a string", async (context) => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-sessions-"));
  const sessionsDir = path.join(codexHome, "sessions", "2026", "09", "19");
  const threadId = "11111111-2222-3333-4444-555555555555";
  const sessionPath = path.join(sessionsDir, `rollout-test-${threadId}.jsonl`);
  const projectPath = path.join(codexHome, "project");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.mkdir(projectPath);

  const head = [
    JSON.stringify({ type: "session_meta", timestamp: "2026-09-19T10:00:00.000Z", payload: { cwd: projectPath, source: "exec" } }),
    JSON.stringify({ type: "response_item", timestamp: "2026-09-19T10:01:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "First prompt" }] } })
  ].join("\n");
  const filler = JSON.stringify({ type: "tool_output", payload: "x".repeat(10 * 1024 * 1024) });
  const tail = JSON.stringify({ type: "response_item", timestamp: "2026-09-19T10:02:00.000Z", payload: { type: "message", role: "assistant", phase: "final", content: [{ type: "output_text", text: "Final answer" }] } });
  await fs.writeFile(sessionPath, `${head}\n${filler}\n${tail}\n`, "utf8");

  const originalReadFile = fs.readFile.bind(fs);
  context.mock.method(fs, "readFile", async (filePath: Parameters<typeof fs.readFile>[0], ...args: any[]) => {
    if (path.resolve(String(filePath)) === path.resolve(sessionPath)) {
      throw new Error("session file must not be read as one string");
    }
    return originalReadFile(filePath, ...args as any);
  });

  try {
    const threads = await new CodexSessionStore(codexHome).listThreads();
    assert.equal(threads.length, 1);
    assert.equal(threads[0].cwd, projectPath);
    assert.equal(threads[0].title, "First prompt");
    assert.equal(threads[0].lastAssistantMessage?.text, "Final answer");
  } finally {
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});

test("saved Codex projects outside PROJECTS_ROOT keep their configured names", async () => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-saved-projects-"));
  const projectsRoot = path.join(codexHome, "projects-root");
  const externalProject = path.join(codexHome, "external", "Machines");
  await fs.mkdir(projectsRoot, { recursive: true });
  await fs.mkdir(externalProject, { recursive: true });

  const database = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  database.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0)");
  database.exec("CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL, path TEXT NOT NULL)");
  database.prepare("INSERT INTO projects (id, name) VALUES (?, ?)").run("project-1", "Machine Mind Code");
  database.prepare("INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)").run("project-1", 0, externalProject);
  database.close();

  try {
    const projects = await new CodexSessionStore(codexHome).listProjects(projectsRoot);
    assert.ok(projects.some((project) => project.name === "Machine Mind Code" && project.path === externalProject));
  } finally {
    await fs.rm(codexHome, { recursive: true, force: true });
  }
});
