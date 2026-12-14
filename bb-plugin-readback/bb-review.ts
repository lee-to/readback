import { randomUUID, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, normalize, relative, sep } from "node:path";
import { createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const execution = z.object({
  provider: z.string().min(1).max(128).regex(/^\S+$/).nullable(),
  model: z.string().trim().max(256).nullable(),
  effort: z.string().trim().min(1).max(100).nullable(),
  serviceTier: z.enum(["fast", "priority"]).nullish(),
});
const engineRequest = execution.extend({
  key: z.string(), repository: z.string().min(1).max(4096), worktree: z.string().min(1).max(4096),
  threadId: z.string().min(1).max(128).nullable(), sessionPath: z.string().min(1).max(4096).nullish(),
  prompt: z.string().min(1).max(500_000),
});
const maxBytes = 1024 * 1024;

function pathKey(path: string) {
  const normalized = normalize(path).replace(/[\\/]$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function bbReview(bb: BbPluginApi) {
  const key = randomUUID();
  const sockets = new Set<Socket>();
  const active = new Set<Promise<void>>();
  const creatingProjects = new Map<string, Promise<string>>();
  const { sdk } = bb;

  async function localProject(repository: string, threadId?: string | null, signal?: AbortSignal, sessionPath?: string | null) {
    const [path, { primaryHostId: hostId }, projects] = await Promise.all([
      realpath(repository), sdk.system.config({ signal }), sdk.projects.list({ signal }),
    ]);
    if (!hostId) throw new Error("Машина bb недоступна.");
    const matchesPath = async (value: string) => pathKey(await realpath(value).catch(() => value)) === pathKey(path);
    if (threadId) {
      const thread = await sdk.threads.get({ threadId, include: "environment", signal }).catch(() => null);
      if (thread && "environment" in thread && thread.environment?.hostId === hostId && thread.environment.path &&
          projects.some((project) => project.id === thread.projectId && project.kind !== "personal")) {
        const environmentPath = thread.environment.path;
        const originPath = pathKey(await realpath(environmentPath).catch(() => environmentPath));
        const child = relative(pathKey(path), originPath);
        const insideRepository = child !== ".." && !child.startsWith(".." + sep) && !isAbsolute(child);
        if (insideRepository && (!sessionPath || originPath === pathKey(sessionPath))) {
          return { hostId, path, projectId: thread.projectId, originThreadId: thread.id, originProviderId: thread.providerId };
        }
      }
    }
    const matches = (await Promise.all(projects.map(async (project) => {
      if (project.kind === "personal") return null;
      for (const source of project.sources) {
        if (source.hostId === hostId && source.path && await matchesPath(source.path)) return project.id;
      }
      return null;
    }))).filter((id) => id !== null);
    if (matches.length > 1) throw new Error("Эта папка добавлена в несколько проектов bb. Откройте Readback из сессии нужного проекта.");
    return { hostId, path, projectId: matches[0], originThreadId: undefined, originProviderId: undefined };
  }

  async function catalog(repository: string, threadId?: string) {
    const { hostId, projectId } = await localProject(repository, threadId);
    const [providers, preferred] = await Promise.all([
      sdk.providers.list({ hostId }),
      projectId ? sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null) : null,
    ]);
    return { providers: providers.filter((provider) => provider.available).map(({ id, displayName }) => ({ id, displayName })), preferred };
  }

  async function models(repository: string, providerId: string, threadId?: string) {
    const { hostId, projectId } = await localProject(repository, threadId);
    const { models, modelLoadError } = await sdk.providers.models({ providerId, hostId, projectId });
    if (modelLoadError) throw new Error(modelLoadError.detail || "Провайдер недоступен в bb.");
    return models;
  }

  async function review(request: z.infer<typeof engineRequest>, signal: AbortSignal) {
    const [{ hostId, path, projectId: existing, originThreadId, originProviderId }, worktree] = await Promise.all([
      localProject(request.repository, request.threadId, signal, request.sessionPath), realpath(request.worktree),
    ]);
    signal.throwIfAborted();
    let projectId = existing;
    if (!projectId) {
      const id = pathKey(path);
      let pending = creatingProjects.get(id);
      if (!pending) {
        pending = sdk.projects.create({ name: basename(path), source: { type: "local_path", hostId, path } })
          .then((project) => project.id).finally(() => creatingProjects.delete(id));
        creatingProjects.set(id, pending);
      }
      projectId = await pending;
    }
    const defaults = !request.provider && originThreadId
      ? await sdk.threads.defaultExecutionOptions({ threadId: originThreadId, signal }).catch(() => null)
      : null;
    signal.throwIfAborted();
    const thread = await sdk.threads.spawn({
      projectId,
      environment: { type: "host", hostId, workspace: { type: "unmanaged", path: worktree } },
      providerId: request.provider ?? originProviderId ?? undefined, model: request.model || defaults?.model || undefined,
      reasoningLevel: request.effort ?? defaults?.reasoningLevel ?? undefined,
      serviceTier: request.serviceTier ?? undefined,
      visibility: "hidden", title: "Проверка Readback", prompt: request.prompt,
    });
    const threadId = thread.id;
    try {
      while (true) {
        signal.throwIfAborted();
        const [event] = await sdk.threads.events.list({ threadId, types: ["turn/completed"], order: "desc", limit: "1", signal });
        if (event) {
          if (event.type !== "turn/completed" || event.data.status !== "completed") throw new Error("Фоновая проверка bb прервалась. Проверьте провайдера и повторите ревью.");
          const { output } = await sdk.threads.output({ threadId, signal });
          if (!output) throw new Error("Провайдер bb завершил работу без отчёта.");
          return output;
        }
        const state = await sdk.threads.get({ threadId, signal });
        if (state.status === "error") throw new Error("Провайдер bb завершился с ошибкой. Проверьте модель и авторизацию в bb.");
        await delay(800, undefined, { signal });
      }
    } finally {
      await sdk.threads.stop({ threadId }).catch(() => undefined);
      await sdk.threads.delete({ threadId, childThreadsConfirmed: true }).catch(() => sdk.threads.archive({ threadId }).catch(() => undefined));
    }
  }

  const listener = createServer((socket) => {
    sockets.add(socket);
    const request = new AbortController();
    socket.on("error", () => socket.destroy());
    socket.on("close", () => { sockets.delete(socket); request.abort(); });
    socket.setTimeout(5000, () => socket.destroy());
    let input = Buffer.alloc(0);
    socket.on("data", (part) => {
      if (input.length + part.length > maxBytes) { socket.destroy(); return; }
      input = Buffer.concat([input, part]);
      if (input.at(-1) !== 10) return;
      socket.removeAllListeners("data");
      socket.setTimeout(0);
      const task = (async () => {
        let response: { output: string } | { error: string };
        try {
          const parsed = engineRequest.parse(JSON.parse(input.toString("utf8")));
          const supplied = Buffer.from(parsed.key);
          if (supplied.length !== key.length || !timingSafeEqual(supplied, Buffer.from(key))) { socket.destroy(); return; }
          const output = await review(parsed, AbortSignal.any([request.signal, AbortSignal.timeout(600_000)]));
          if (Buffer.byteLength(output) > 160_000) throw new Error("Провайдер bb вернул слишком большой отчёт.");
          response = { output };
        } catch (error) {
          response = { error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) };
        }
        if (!socket.destroyed) socket.end(JSON.stringify(response) + "\n");
      })();
      active.add(task);
      void task.finally(() => active.delete(task));
    });
  });
  const port = new Promise<number | undefined>((resolve) => {
    listener.on("error", () => resolve(undefined));
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      resolve(typeof address === "object" && address ? address.port : undefined);
    });
  });
  listener.unref();

  async function dispose() {
    listener.close();
    for (const socket of sockets) socket.destroy();
    await Promise.allSettled(active);
  }

  return { catalog, models, port, key, dispose };
}
