import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bbReview } from "./bb-review.ts";

async function fixture(t, { existing = true, duplicate = false, finish = "completed", nested = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "readback-bb-")));
  const repository = join(root, "repo");
  const worktree = join(root, "worktree");
  await Promise.all([mkdir(repository), mkdir(worktree)]);
  const sessionPath = nested ? join(repository, "services", "orders") : repository;
  if (nested) await mkdir(sessionPath, { recursive: true });
  const calls = [];
  const project = { id: "local-project", kind: "project", sources: [{ hostId: "local", path: repository }] };
  let projects = duplicate ? [project, { ...project, id: "second-project" }] : existing ? [project] : [];
  const ids = ["pi", "acp-omp", "example:custom_agent"];
  const server = bbReview({ sdk: {
    system: { config: async () => ({ primaryHostId: "local" }) },
    projects: {
      list: async () => projects,
      defaultExecutionOptions: async () => ({ providerId: "pi", model: "model-1", reasoningLevel: "high" }),
      create: async (input) => { calls.push(["create", input]); projects = [project]; return project; },
    },
    providers: {
      list: async ({ hostId }) => { assert.equal(hostId, "local"); return ids.map((id) => ({ id, displayName: id, available: true })); },
      models: async ({ hostId, projectId, providerId }) => {
        assert.equal(hostId, "local");
        assert.equal(projectId, project.id);
        assert.ok(ids.includes(providerId));
        return { models: [{ model: "model-1" }] };
      },
    },
    threads: {
      get: async ({ threadId }) => threadId === "original-thread" ? { id: threadId, providerId: "acp-omp", projectId: project.id, environment: { hostId: "local", path: sessionPath } } : null,
      defaultExecutionOptions: async () => ({ model: "origin-model", reasoningLevel: "medium" }),
      spawn: async (args) => { calls.push(["spawn", args]); return { id: "worker-thread" }; },
      events: { list: async () => [{ type: "turn/completed", data: { status: finish } }] },
      output: async () => ({ output: '{"summary":"проверено"}' }),
      stop: async ({ threadId }) => { calls.push(["stop", threadId]); },
      delete: async ({ threadId }) => { calls.push(["delete", threadId]); },
    },
  } });
  t.after(async () => { await server.dispose(); await rm(root, { recursive: true, force: true }); });
  const input = { repository, worktree, threadId: null, provider: "pi", model: "model-1", effort: "high", prompt: "Проверь выбранный снимок" };
  return { server, calls, ids, input, sessionPath };
}

async function run(server, payload, key = server.key) {
  const port = await server.port;
  const socket = createConnection({ port, host: "127.0.0.1" });
  return new Promise((resolve, reject) => {
    let body = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ key, ...payload }) + "\n"));
    socket.on("data", (part) => { body += part; });
    socket.on("error", reject);
    socket.on("end", () => resolve(body ? JSON.parse(body) : undefined));
  });
}

test("the local catalog routes each provider to the exact review workspace", async (t) => {
  const { server, calls, ids, input } = await fixture(t);
  const catalog = await server.catalog(input.repository);
  assert.deepEqual(catalog.providers.map(({ id }) => id), ids);
  assert.equal(catalog.preferred.providerId, "pi");
  for (const provider of ids) {
    assert.deepEqual(await server.models(input.repository, provider), [{ model: "model-1" }]);
    assert.deepEqual(await run(server, { ...input, provider }), { output: '{"summary":"проверено"}' });
    const [created, stopped, deleted] = calls.splice(0, 3);
    assert.equal(created[0], "spawn");
    assert.equal(created[1].visibility, "hidden");
    assert.equal(created[1].projectId, "local-project");
    assert.deepEqual(created[1].environment, { type: "host", hostId: "local", workspace: { type: "unmanaged", path: input.worktree } });
    assert.equal(created[1].reasoningLevel, "high");
    assert.deepEqual(stopped, ["stop", "worker-thread"]);
    assert.deepEqual(deleted, ["delete", "worker-thread"]);
  }
});

test("an unregistered checkout gets a regular project when its first review runs", async (t) => {
  const { server, calls, input } = await fixture(t, { existing: false });
  await server.catalog(input.repository);
  assert.equal(calls.length, 0);
  await run(server, { ...input, model: "", effort: null });
  assert.deepEqual(calls[0], ["create", { name: "repo", source: { type: "local_path", hostId: "local", path: input.repository } }]);
  assert.equal(calls[1][1].model, undefined);
  assert.equal(calls[1][1].projectId, "local-project");
});

test("rejects unauthorized calls and cleans up a failed worker", async (t) => {
  const { server, calls, input } = await fixture(t, { finish: "failed" });
  assert.equal(await run(server, input, "invalid-key"), undefined);
  assert.equal(calls.length, 0);
  assert.match((await run(server, input)).error, /прервалась/);
  assert.deepEqual(calls.map(([name]) => name), ["spawn", "stop", "delete"]);
});


test("the originating chat selects its project when two projects share a checkout", async (t) => {
  const { server, calls, input } = await fixture(t, { duplicate: true });
  await assert.rejects(server.catalog(input.repository), /несколько проектов/);
  assert.equal((await server.catalog(input.repository, "original-thread")).preferred.providerId, "pi");
  await run(server, { ...input, threadId: "original-thread" });
  assert.equal(calls[0][1].projectId, "local-project");
});

test("a review scoped to a nested chat folder keeps its bb project and requests Fast", async (t) => {
  const { server, calls, input, sessionPath } = await fixture(t, { duplicate: true, nested: true });
  assert.equal((await server.catalog(input.repository, "original-thread")).preferred.providerId, "pi");
  assert.ok((await run(server, { ...input, threadId: "original-thread", sessionPath, provider: "codex", serviceTier: "fast" })).output);
  assert.equal(calls[0][0], "spawn");
  assert.equal(calls[0][1].projectId, "local-project");
  assert.equal(calls[0][1].providerId, "codex");
  assert.equal(calls[0][1].serviceTier, "fast");
});


test("legacy reviews inherit the originating chat or let bb choose defaults", async (t) => {
  const { server, calls, input } = await fixture(t);
  const legacy = { ...input, provider: null, model: null, effort: null };
  assert.ok((await run(server, { ...legacy, threadId: "original-thread" })).output);
  const [origin] = calls.splice(0, 3);
  assert.equal(origin[1].providerId, "acp-omp");
  assert.equal(origin[1].model, "origin-model");
  assert.equal(origin[1].reasoningLevel, "medium");
  assert.ok((await run(server, legacy)).output);
  assert.equal(calls[0][1].providerId, undefined);
  assert.equal(calls[0][1].model, undefined);
});
