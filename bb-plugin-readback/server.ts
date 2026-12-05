import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cliCommand, defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { bbReview } from "./bb-review";

const request = z.object({
  command: z.enum([
    "desktop", "linked_review", "review_activity", "bb_review_catalog", "bb_review_models", "engine_version", "add_project", "select_project", "project_branches",
    "create_review", "review_execution", "update_review_execution", "run_review", "find_more_issues", "focus_review", "prepare_findings", "decide_finding", "check_selection", "save_feedback", "answer_question", "update_review_task", "review_action", "delete_review", "overhead", "retry_overhead", "set_overhead_paused",
  ]),
  args: z.record(z.string(), z.unknown()),
}).strict();

const reply = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), data: z.json() }),
  z.object({ status: z.literal("error"), error: z.string() }),
  z.object({ status: z.literal("pending"), ticket: z.uuid() }),
]);

export const rpcContract = defineRpcContract({
  invoke: { input: request, output: reply },
  result: { input: z.object({ ticket: z.uuid() }).strict(), output: reply },
  choose_folder: { input: z.null(), output: reply },
});

export type BridgeRequest = z.infer<typeof request>;
type NativeRequest = BridgeRequest | { command: "read_review_findings"; args: { id: string; offset: number } };
type Reply = z.infer<typeof reply>;
type Finished = Exclude<Reply, { status: "pending" }>;

const backgroundCommands = new Set<BridgeRequest["command"]>(["create_review", "update_review_execution", "run_review", "find_more_issues", "focus_review", "review_action", "delete_review"]);
const maxFindingsOffset = 100_000;

function nativePath() {
  const { platform, arch } = process;
  const executable = platform === "win32" ? "readback.exe" : "readback";
  return [`./engine/${platform}-${arch}/${executable}`, `../engine/${platform}-${arch}/${executable}`,
    `./engine/${executable}`, `../engine/${executable}`]
    .map((path) => fileURLToPath(new URL(path, import.meta.url)))
    .find((path) => existsSync(path));
}

export default function plugin(bb: BbPluginApi) {
  const worker = bbReview(bb);
  const children = new Set<ChildProcessWithoutNullStreams>();
  const jobs = new Map<string, { reply?: Finished; finished?: number }>();

  function childOutput(command: string, args: string[], input: string, timeout: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv) {
    return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(command, args, { stdio: "pipe", signal, env });
      children.add(child);
      let size = 0;
      const chunks: Buffer[] = [];
      let stopped = false;
      const timer = setTimeout(() => {
        stopped = true;
        child.kill();
        reject(new Error("Readback не ответил вовремя."));
      }, timeout);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 32 * 1024 * 1024) chunks.push(chunk);
        else if (!stopped) {
          stopped = true;
          child.kill();
          reject(new Error("Ответ Readback слишком большой."));
        }
      });
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.once("error", (error) => { clearTimeout(timer); children.delete(child); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        children.delete(child);
        if (!stopped) resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
      });
      child.stdin.end(input);
    });
  }

  async function call(input: NativeRequest, signal?: AbortSignal): Promise<Finished> {
    if (input.command === "focus_review" && input.args.recheck !== true && input.args.clarify !== true) {
      return { status: "error", error: "Откройте обсуждение в сессии." };
    }
    try {
      if (input.command === "bb_review_catalog" || input.command === "bb_review_models") {
        const { project, threadId } = z.object({ project: z.string(), threadId: z.string().optional() }).parse(input.args);
        const data = input.command === "bb_review_catalog" ? await worker.catalog(project, threadId)
          : await worker.models(project, z.string().parse(input.args.provider), threadId);
        return { status: "done", data };
      }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
    const binary = nativePath();
    if (!binary) return { status: "error", error: `Движок Readback для ${process.platform}/${process.arch} не найден. Установите полный архив плагина.` };
    const payload = JSON.stringify(input);
    if (Buffer.byteLength(payload) > 128 * 1024) return { status: "error", error: "Запрос Readback слишком большой." };
    try {
      const timeout = signal ? 25_000 : (input.command === "run_review" ? 70 : 11) * 60_000;
      const port = await worker.port;
      const { code, stdout } = await childOutput(binary, ["--bb-bridge"], payload, timeout, signal, {
        ...process.env, READBACK_BB_REVIEW: "1", READBACK_BB_WORKER_PORT: port ? String(port) : "", READBACK_BB_WORKER_KEY: worker.key,
      });
      if (code !== 0) return { status: "error", error: "Локальный процесс Readback завершился с ошибкой." };
      const result = z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), data: z.json() }),
        z.object({ ok: z.literal(false), error: z.string() }),
      ]).parse(JSON.parse(stdout));
      return result.ok ? { status: "done", data: result.data } : { status: "error", error: result.error };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function readFindings(threadId: string, projectId: string, offset: number, signal?: AbortSignal) {
    async function read(input: NativeRequest) {
      const reply = await call(input, signal);
      if (reply.status === "error") throw new Error(reply.error);
      return reply.data;
    }
    const thread = await bb.sdk.threads.get({ threadId, signal });
    if (thread.projectId !== projectId || thread.deletedAt) throw new Error("Сессия bb недоступна.");
    const linked = await read({ command: "linked_review", args: { threadId } });
    let reviewId = typeof linked === "string" ? linked : undefined;
    if (!reviewId && thread.originPluginId === "readback") {
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId, signal });
      reviewId = typeof metadata.reviewId === "string" && metadata.reviewId ? metadata.reviewId : undefined;
    }
    if (!reviewId) throw new Error("К текущей сессии bb пока не привязано ревью. Откройте Readback из шапки этой сессии или продолжите в чате, связанном с нужным ревью.");
    return JSON.stringify(await read({ command: "read_review_findings", args: { id: reviewId, offset } }));
  }

  bb.agents.registerTool({
    name: "readback_findings",
    description: "Read the latest completed Readback review linked to the current BB thread. Use for ‘look at all Readback findings’, «глянь все замечания в Readback», or «что нашёл Readback?». Returns findings with statuses, evidence links and next_offset.",
    presentation: { label: { pending: "Открываем замечания Readback", completed: "Замечания Readback открыты" } },
    parameters: z.object({ offset: z.number().int().min(0).max(maxFindingsOffset).optional() }).strict(),
    async execute({ offset = 0 }, { threadId, projectId, signal }) {
      try {
        return await readFindings(threadId, projectId, offset, signal);
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    },
  });
  bb.cli.register(defineCli({
    name: "readback",
    summary: "Read findings from the Readback review linked to the current BB chat",
    commands: {
      findings: cliCommand({
        summary: "Read the linked Readback review findings as JSON in the current BB chat",
        options: {
          offset: { type: "integer", min: 0, max: maxFindingsOffset, default: 0, description: "Page offset from next_offset" },
        },
        async run({ options }, { threadId, projectId, signal }) {
          if (!threadId || !projectId) {
            return { exitCode: 1, stderr: "Запустите команду из чата bb, связанного с ревью Readback." };
          }
          try {
            return { exitCode: 0, stdout: await readFindings(threadId, projectId, options.offset, signal) };
          } catch (error) {
            return { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
          }
        },
      }),
    },
  }));
  bb.agents.configure(() => ({
    tools: ["readback_findings"],
    skills: ["readback-review"],
    instructions: "Если пользователь просит посмотреть замечания или итоги Readback, прочитай отчёт текущего чата через readback_findings. Если инструмент недоступен, используй `bb readback findings`. Для полного списка читай до next_offset=null. Исходники и файлы плагина для этого не нужны. При отсутствии привязки скажи об этом пользователю.",
  }));

  function start(work: () => Promise<Finished>): Reply {
    for (const [ticket, job] of jobs) {
      if (job.finished && Date.now() - job.finished > 5 * 60_000) jobs.delete(ticket);
    }
    if (jobs.size >= 64) return { status: "error", error: "Слишком много открытых операций Readback." };
    const ticket = randomUUID();
    const job: { reply?: Finished; finished?: number } = {};
    jobs.set(ticket, job);
    void work().then((result) => { job.reply = result; }, (error: unknown) => {
      job.reply = { status: "error", error: String(error) };
    }).finally(() => { job.finished = Date.now(); });
    return { status: "pending", ticket };
  }

  bb.rpc.register(rpcContract, {
    invoke: (input) => (backgroundCommands.has(input.command) || (input.command === "project_branches" && input.args.refresh === true)) ? start(() => call(input)) : call(input),
    result: ({ ticket }): Reply => {
      const job = jobs.get(ticket);
      if (!job) return { status: "error", error: "Операция Readback больше недоступна." };
      return job.reply ?? { status: "pending", ticket };
    },
    choose_folder: (): Reply => {
      if (process.platform !== "darwin") {
        return { status: "error", error: "Введите абсолютный путь к репозиторию на сервере." };
      }
      return start(async () => {
        const { code, stdout } = await childOutput("/usr/bin/osascript", [
          "-e", 'try',
          "-e", 'return POSIX path of (choose folder with prompt "Папка проекта Readback")',
          "-e", 'on error number -128',
          "-e", 'return ""',
          "-e", 'end try',
        ], "", 5 * 60_000);
        if (code !== 0) return { status: "error", error: "Не удалось открыть выбор папки на Mac. Введите путь вручную." };
        return { status: "done", data: stdout.trim() || null };
      });
    },
  });
  bb.onDispose(async () => {
    for (const child of children) child.kill();
    jobs.clear();
    await worker.dispose();
  });
}
