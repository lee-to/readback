import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Markdown, definePluginApp, experimental_NewThreadComposer as NewThreadComposer, experimental_useAppPanel, useBbNavigate, useComposers, useRpc, useSdk, type ExperimentalThreadActionTabProps, type ExperimentalThreadHeaderRowProps, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { BridgeRequest, rpcContract } from "./server";
import { App } from "../app/src/app";
import { Icon } from "../app/src/icons";
import { basename } from "../app/src/projects";
import type { ReviewHandoff } from "../app/src/task";
import type { ProjectFolder, ReadbackApi } from "../app/src/api";
import { isReviewProvider, type ReviewModel } from "../app/src/model";
import "../app/src/style.css";
import "./theme.css";
import { captureThreadSelection, ThreadReview } from "./thread-review";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Reply = Awaited<ReturnType<Rpc["call"]>>;
type OriginalDraft = { handoff: ReviewHandoff; threadId: string; threadTitle: string };
type Draft = { handoff: ReviewHandoff; projectId: string; composer: Omit<ComponentProps<typeof NewThreadComposer>, "onSubmit"> };
const threadReviewTab = { id: "thread-review", context: { kind: "thread" }, availability: "action" } as const;
const reviewPanelRequests = new EventTarget();
let pendingReviewPanel: { threadId: string; expiresAt: number } | undefined;

function bbPath(path: string): string {
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) {
    const normalized = path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
      .replace(/\\/g, "/").replace(/^[A-Z]:/, drive => drive.toLowerCase()).replace(/\/+$/, "");
    return /^[a-z]:$/.test(normalized) ? `${normalized}/` : normalized;
  }
  return path.replace(/\/+$/, "") || "/";
}

function ReadbackPage({ initialReview, initialReviewId, initialBbThreadId, onLinkedReviewMissing, sidePanel = false }: Pick<ComponentProps<typeof App>, "initialReview" | "initialReviewId" | "initialBbThreadId" | "onLinkedReviewMissing"> & { sidePanel?: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [draft, setDraft] = useState<Draft>();
  const [originalDraft, setOriginalDraft] = useState<OriginalDraft>();
  const [projectDraft, setProjectDraft] = useState<ReviewHandoff>();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const current = useRef({ rpc, sdk });
  current.current = { rpc, sdk };

  const [api] = useState<ReadbackApi>(() => {
    async function wait<T>(reply: Reply): Promise<T> {
      while (reply.status === "pending") {
        const { ticket } = reply;
        await new Promise<void>((resolve) => setTimeout(resolve, 900));
        reply = await current.current.rpc.call("result", { ticket });
      }
      if (reply.status === "error") throw new Error(reply.error);
      return reply.data as T;
    }

    return {
      invoke: async (command, args = {}) => wait(await current.current.rpc.call("invoke", { command, args } as BridgeRequest)),
      reviewProviders: async (project, threadId) => {
        const { providers, preferred } = await wait<{
          providers: { id: string; displayName: string }[];
          preferred?: { providerId: string; model: string; reasoningLevel?: string | null } | null;
        }>(await current.current.rpc.call("invoke", { command: "bb_review_catalog", args: { project, ...(threadId && { threadId }) } }));
        return {
          ids: providers.map(({ id }) => id).filter(isReviewProvider),
          labels: Object.fromEntries(providers.map(({ id, displayName }) => [id, displayName])),
          preferred: preferred && isReviewProvider(preferred.providerId)
            ? { provider: preferred.providerId, model: preferred.model, effort: preferred.reasoningLevel || null } : undefined,
        };
      },
      reviewModels: async (project, provider, threadId) => wait<ReviewModel[]>(
        await current.current.rpc.call("invoke", { command: "bb_review_models", args: { project, provider, ...(threadId && { threadId }) } }),
      ),
      listProjectFolders: async () => {
        const { sdk } = current.current;
        const [projects, { primaryHostId }] = await Promise.all([sdk.projects.list(), sdk.system.config()]);
        const byPath = new Map<string, ProjectFolder>();
        for (const project of projects) {
          for (const source of project.sources) {
            if (source.hostId === primaryHostId && source.path && !byPath.has(bbPath(source.path))) {
              byPath.set(bbPath(source.path), { path: source.path, name: project.name });
            }
          }
        }
        return Array.from(byPath.values());
      },
      chooseFolder: async () => wait<string | null>(await current.current.rpc.call("choose_folder")),
      confirmDelete: async (message) => window.confirm(message),
    };
  });

  async function originalThread(review: ReviewHandoff["review"], threadId: string) {
    const [thread, config] = await Promise.all([
      sdk.threads.get({ threadId, include: "environment" }), sdk.system.config(),
    ]);
    const environment = "environment" in thread ? thread.environment : undefined;
    if (thread.archivedAt || thread.deletedAt || !environment?.path || environment.status !== "ready"
        || environment.lifecycle.phase !== "active" || environment.hostId !== config.primaryHostId
        || ![review.repository, review.worktree].map(bbPath).includes(bbPath(environment.path))) {
      throw new Error("Исходная сессия недоступна или использует другую рабочую папку. Проверьте её состояние.");
    }
    return thread;
  }

  async function openHandoff(handoff: ReviewHandoff, createProject = false) {
    const { review, revision, prompt } = handoff;
    if (review.bb_thread_id) {
      const thread = await originalThread(review, review.bb_thread_id);
      setSendError("");
      setOriginalDraft({ handoff, threadId: thread.id, threadTitle: thread.title ?? thread.titleFallback ?? "Исходная сессия" });
      return;
    }
    const [projects, { primaryHostId }] = await Promise.all([sdk.projects.list(), sdk.system.config()]);
    const matchingProjects = (list: typeof projects) => list.filter(project => project.sources.some(source =>
      source.hostId === primaryHostId && source.path && bbPath(source.path) === bbPath(review.repository)));
    const matches = matchingProjects(projects);
    const project = matches.length === 1 ? matches[0] : undefined;
    const environments = primaryHostId && review.mode !== "commits"
      ? await sdk.environments.list({ projectId: project?.id, hostId: primaryHostId, path: bbPath(review.worktree), status: "ready" }).catch(() => [])
      : [];
    const workspaces = environments.filter((item) => item.path && bbPath(item.path) === bbPath(review.worktree)
      && item.hostId === primaryHostId && item.lifecycle.phase === "active" && projects.some((entry) => entry.id === item.projectId)
      && (!matches.length || matches.some((entry) => entry.id === item.projectId)));
    const environment = workspaces.length === 1 ? workspaces[0] : undefined;
    let projectId = environment?.projectId ?? project?.id;
    if (!projectId) {
      if (matches.length > 1) throw new Error("Не удалось однозначно определить проект для этой рабочей папки.");
      if (!primaryHostId) throw new Error("Локальная машина недоступна. Подключите её, чтобы открыть проект.");
      if (!createProject) {
        setSendError("");
        setProjectDraft(handoff);
        return;
      }
      try {
        const created = await sdk.projects.create({ name: basename(review.repository),
          source: { type: "local_path", hostId: primaryHostId, path: bbPath(review.repository) } });
        projectId = created.id;
      } catch (error) {
        const matches = matchingProjects(await sdk.projects.list().catch(() => []));
        if (matches.length !== 1) throw error;
        projectId = matches[0].id;
      }
    }

    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prompt));
    const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const profile = revision.profile ?? review.profile;
    const defaultEnvironment: Draft["composer"]["defaultEnvironment"] = environment
      ? { type: "reuse", environmentId: environment.id }
      : primaryHostId && review.mode === "local"
        ? { type: "host", hostId: primaryHostId, workspace: { type: "unmanaged", path: null } }
        : undefined;
    setDraft({ handoff, projectId, composer: {
      draftKey: `readback:${review.id}:${revision.id}:${handoff.kind}:${hash}`,
      initialPrompt: prompt,
      defaultProjectId: projectId,
      defaultProviderId: profile?.provider,
      defaultModel: profile?.model || undefined,
      defaultReasoningLevel: profile?.effort ?? undefined,
      defaultEnvironment,
      layout: "document",
      focusRequest: 1,
    } });
    setProjectDraft(undefined);
  }

  async function createProjectForHandoff() {
    if (!projectDraft || sending) return;
    setSending(true);
    setSendError("");
    try {
      await openHandoff(projectDraft, true);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  async function sendToOriginal() {
    if (!originalDraft || sending) return;
    setSending(true);
    setSendError("");
    try {
      const { handoff, threadId } = originalDraft;
      await originalThread(handoff.review, threadId);
      await handoff.validate?.();
      await sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text: handoff.prompt, mentions: [] }] });
      handoff.onSent?.();
      setOriginalDraft(undefined);
      navigate.toThread(threadId);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  function returnToThread(threadId: string) {
    // Only the destination thread can open its right panel.
    pendingReviewPanel = { threadId, expiresAt: Date.now() + 30_000 };
    navigate.toThread(threadId);
    reviewPanelRequests.dispatchEvent(new Event("open"));
  }

  return <div className="readback-bb">
    <div hidden={Boolean(draft || originalDraft || projectDraft)}><App markSrc="/api/v1/plugins/readback/assets/logo" api={api} TaskMarkdown={Markdown}
      onHandoff={openHandoff} onReturnToBb={sidePanel ? undefined : returnToThread} initialReview={initialReview}
      initialReviewId={initialReviewId} initialBbThreadId={initialBbThreadId} onLinkedReviewMissing={onLinkedReviewMissing} /></div>
    {projectDraft && <div className="readback-frame">
      <main className="main-panel project-home readback-handoff">
        <section className="create-form" aria-label="Проект для новой сессии">
          <div><h1>Создать проект {basename(projectDraft.review.repository)}?</h1>
            <p className="quiet">Откроем черновик сессии в проекте для этой папки.</p>
          </div>
          <code className="path">{projectDraft.review.repository}</code>
          {sendError && <p role="alert">{sendError}</p>}
          <div className="form-actions">
            <button type="button" className="button primary" disabled={sending} onClick={() => void createProjectForHandoff()}>
              {sending ? "Создаём проект…" : "Создать проект и открыть черновик"}
            </button>
            <button type="button" className="button" disabled={sending} onClick={() => setProjectDraft(undefined)}>К ревью</button>
          </div>
        </section>
      </main>
    </div>}
    {originalDraft && <div className="readback-frame">
      <main className="main-panel project-home readback-handoff">
        <section className="create-form" aria-label="Черновик сообщения">
          <div><h1>{originalDraft.handoff.kind === "discussion" ? "Обсудить в исходной сессии" : "Передать в исходную сессию"}</h1><p className="quiet">{originalDraft.threadTitle}</p></div>
          <textarea readOnly aria-label="Текст сообщения" rows={14} value={originalDraft.handoff.prompt} />
          {sendError && <p role="alert">{sendError}</p>}
          <div className="form-actions">
            <button type="button" className="button primary" disabled={sending} onClick={() => void sendToOriginal()}>
              {sending ? "Отправляем…" : "Отправить в эту сессию"}
            </button>
            <button type="button" className="button" disabled={sending} onClick={() => setOriginalDraft(undefined)}>К ревью</button>
          </div>
        </section>
      </main>
    </div>}
    {draft && <main className="readback-draft">
      <div className="readback-frame">
      <header className="toolbar">
        <button type="button" className="button" onClick={() => setDraft(undefined)}>К ревью</button>
        <strong>Readback · {draft.handoff.title}</strong>
      </header>
      </div>
      <section className="readback-composer" aria-label="Черновик новой сессии">
        <NewThreadComposer key={draft.composer.draftKey} {...draft.composer} onSubmit={async (request) => {
          if (request.projectId !== draft.projectId) throw new Error("Выберите проект этого ревью.");
          await draft.handoff.validate?.();
          const thread = await sdk.threads.spawn({ ...request, title: `Readback · ${draft.handoff.title}`.slice(0, 100),
            pluginMetadata: { reviewId: draft.handoff.review.id } });
          draft.handoff.onSent?.();
          setDraft(undefined);
          navigate.toThread(thread.id);
        }} />
      </section>
    </main>}
  </div>;
}

function ReadbackFromThread({ threadId, sidePanel }: { threadId: string; sidePanel?: boolean }) {
  return <ThreadReview key={threadId} threadId={threadId} render={(target, reopen) => "draft" in target
    ? <ReadbackPage initialReview={target.draft} onLinkedReviewMissing={reopen} sidePanel={sidePanel} />
    : <ReadbackPage initialReviewId={target.reviewId} initialBbThreadId={threadId} onLinkedReviewMissing={reopen} sidePanel={sidePanel} />} />;
}

function ReadbackPanel({ subPath }: PluginNavPanelProps) {
  const threadId = /^from-thread\/([a-zA-Z0-9_-]{1,128})$/.exec(subPath)?.[1];
  return threadId ? <ReadbackFromThread threadId={threadId} /> : <ReadbackPage />;
}

function ReadbackSidePanel({ threadId }: ExperimentalThreadActionTabProps) {
  const navigate = useBbNavigate();
  return <div className="readback-bb readback-thread-panel">
    <header className="readback-frame thread-panel-header"><button className="button" type="button"
      onClick={() => navigate.toPluginPanel("readback", { subPath: `from-thread/${threadId}` })}>
      <Icon name="expand" /> Открыть ревью отдельно
    </button></header>
    <div className="thread-panel-content"><ReadbackFromThread threadId={threadId} sidePanel /></div>
  </div>;
}

function OpenReviewOnReturn({ threadId }: ExperimentalThreadHeaderRowProps) {
  const panel = experimental_useAppPanel();
  useEffect(() => {
    function openRequestedReview() {
      if (pendingReviewPanel?.threadId !== threadId) return;
      const { expiresAt } = pendingReviewPanel;
      pendingReviewPanel = undefined;
      if (Date.now() < expiresAt) panel?.openTab({ tab: threadReviewTab });
    }
    reviewPanelRequests.addEventListener("open", openRequestedReview);
    openRequestedReview();
    return () => reviewPanelRequests.removeEventListener("open", openRequestedReview);
  }, [panel, threadId]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "readback", title: "Readback", icon: "readback/mark", path: "readback", component: ReadbackPanel });
  app.slots.experimental_tab({ ...threadReviewTab, title: "Readback", icon: "readback/mark", layout: "flush", component: ReadbackSidePanel });
  app.slots.experimental_threadHeaderRow({ id: "open-review-on-return", component: OpenReviewOnReturn });
  app.slots.experimental_threadAction({
    id: "send-to-review", title: "Readback", icon: "readback/mark", group: "readback", order: 0, placement: "header",
    useData: useComposers,
    item: ({ thread, data, navigate, experimental_panel }) => ({
      label: "Readback",
      icon: "readback/mark",
      run: () => {
        captureThreadSelection(thread.id, data);
        if (!experimental_panel?.openTab({ tab: threadReviewTab })) {
          navigate.toPluginPanel("readback", { subPath: `from-thread/${thread.id}` });
        }
      },
    }),
  });
  app.slots.experimental_threadAction({
    id: "open-review-page", title: "Открыть ревью отдельно", icon: "readback/mark", group: "readback", order: 1, placement: "header",
    useData: useComposers,
    item: ({ thread, data, navigate }) => ({
      label: "Открыть ревью отдельно",
      icon: "readback/mark",
      run: () => {
        captureThreadSelection(thread.id, data);
        navigate.toPluginPanel("readback", { subPath: `from-thread/${thread.id}` });
      },
    }),
  });
});
