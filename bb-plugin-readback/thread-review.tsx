import { useEffect, useRef, useState } from "react";
import { useBbNavigate, useComposers, useRpc, useSdk, type ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { ComponentProps, ReactNode } from "react";
import type { rpcContract } from "./server";
import type { App } from "../app/src/app";
import { isReviewProvider, type Desktop } from "../app/src/model";
import { legacyHandoffReview } from "../app/src/task";

type Timeline = Awaited<ReturnType<ReturnType<typeof useSdk>["threads"]["timeline"]>>;
type TimelineRow = Extract<Timeline, { rows: unknown[] }>["rows"][number];
type IncomingReview = NonNullable<ComponentProps<typeof App>["initialReview"]>;
type ThreadSelection = Pick<ComposerSelection, "providerId" | "model" | "reasoningLevel">;
const launchSelections = new Map<string, ThreadSelection>();

function composerSelection(threadId: string, composers: ReturnType<typeof useComposers>) {
  return composers.find(({ scope }) => scope.kind === "thread" && scope.threadId === threadId)?.selection;
}

export function captureThreadSelection(threadId: string, composers: ReturnType<typeof useComposers>) {
  const selection = composerSelection(threadId, composers);
  launchSelections.delete(threadId);
  if (!selection) return;
  const snapshot = { providerId: selection.providerId, model: selection.model, reasoningLevel: selection.reasoningLevel };
  launchSelections.set(threadId, snapshot);
  setTimeout(() => {
    if (launchSelections.get(threadId) === snapshot) launchSelections.delete(threadId);
  }, 30_000);
}

function latestUserText(rows: readonly TimelineRow[]): string {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const text = row.kind === "conversation" && row.role === "user" ? row.text.trim()
      : row.kind === "turn" && row.children ? latestUserText(row.children) : "";
    if (text) return text;
  }
  return "";
}

export function ThreadReview({ threadId, render }: {
  threadId: string;
  render: (target: { draft: IncomingReview } | { reviewId: string }, reopen: () => void) => ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const selection = composerSelection(threadId, useComposers());
  const liveSelection = useRef(selection);
  liveSelection.current = selection;
  const [state, setState] = useState<{ draft?: Omit<IncomingReview, "returnToThread">; reviewId?: string; error?: string }>();
  const [lookup, setLookup] = useState(0);
  const missingReview = useRef<string | undefined>(undefined);
  function reopen() {
    if (state?.reviewId) missingReview.current = state.reviewId;
    setState(undefined);
    setLookup((attempt) => attempt + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    async function readThread() {
      const linked = await rpc.call("invoke", { command: "linked_review", args: { threadId } });
      if (signal.aborted) return;
      const selected = launchSelections.get(threadId) ?? liveSelection.current;
      launchSelections.delete(threadId);
      if (linked.status === "error") throw new Error(linked.error);
      const linkedId = linked.status === "done" && typeof linked.data === "string" && linked.data !== missingReview.current
        ? linked.data : undefined;
      const context = await Promise.all([
        sdk.threads.get({ threadId, include: "environment", signal }),
        sdk.system.config({ signal }),
      ]).catch((error: unknown) => {
        if (linkedId) return null;
        throw error;
      });
      if (signal.aborted) return;
      const environment = context && "environment" in context[0] ? context[0].environment : undefined;
      const sessionPath = environment?.path && environment.isGitRepo && environment.status === "ready" &&
        environment.lifecycle.phase === "active" && environment.hostId === context?.[1].primaryHostId ? environment.path : undefined;
      if (linkedId && !sessionPath) {
        setState({ reviewId: linkedId });
        return;
      }
      if (!context) return;
      const [thread, config] = context;
      if (linkedId && sessionPath) {
        const scoped = await rpc.call("invoke", { command: "linked_review", args: { threadId, sessionPath } });
        if (signal.aborted) return;
        if (scoped.status === "error") throw new Error(scoped.error);
        if (scoped.status === "done" && typeof scoped.data === "string" && scoped.data !== missingReview.current) {
          setState({ reviewId: scoped.data });
          return;
        }
      }
      if (thread.originPluginId === "readback") {
        const metadata = await sdk.threads.getPluginMetadata({ threadId, signal });
        let reviewId = typeof metadata.reviewId === "string" && metadata.reviewId ? metadata.reviewId : undefined;
        if (!reviewId) {
          const [event] = await sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "asc", limit: "1", signal });
          if (event?.type === "client/turn/requested") {
            const prompt = event.data.input.filter(part => part.type === "text").map(part => part.text).join("\n");
            const desktop = await rpc.call("invoke", { command: "desktop", args: {} });
            if (desktop.status === "error") throw new Error(desktop.error);
            if (desktop.status === "done") reviewId = legacyHandoffReview((desktop.data as unknown as Desktop).reviews, prompt);
            if (reviewId && !signal.aborted) await sdk.threads.updatePluginMetadata({ threadId, set: { reviewId }, signal }).catch(() => undefined);
          }
        }
        if (signal.aborted) return;
        if (reviewId && reviewId !== missingReview.current) {
          setState({ reviewId });
          return;
        }
      }
      if (!environment?.path || !environment.isGitRepo || environment.status !== "ready" || environment.lifecycle.phase !== "active") {
        throw new Error("У этой сессии нет доступной рабочей папки с Git-репозиторием.");
      }
      if (environment.hostId !== config.primaryHostId) {
        throw new Error("Рабочая папка этой сессии находится на другом компьютере. Для ревью нужна папка на машине сервера.");
      }
      const chosenProvider = selected?.providerId || thread.providerId;
      const provider = isReviewProvider(chosenProvider) ? chosenProvider : undefined;
      const [timeline, defaults] = await Promise.all([
        sdk.threads.timeline({ threadId, segmentLimit: "8", signal }).catch(() => null),
        provider === thread.providerId && !selected?.model ? sdk.threads.defaultExecutionOptions({ threadId, signal }).catch(() => null) : null,
      ]);
      const model = provider ? selected?.model || defaults?.model : undefined;
      const text = timeline && "rows" in timeline ? latestUserText(timeline.rows) : "";
      if (!signal.aborted) setState({ draft: {
        threadId,
        path: environment.path,
        title: thread.title ?? thread.titleFallback ?? "Исходная сессия",
        task: text.slice(0, 7800).trimEnd(),
        targetBranch: environment.baseBranch,
        providerId: chosenProvider,
        profile: model ? { provider, model, effort: (selected?.model ? selected.reasoningLevel : defaults?.reasoningLevel) || null } : undefined,
      } });
    }
    void readThread().catch((error: unknown) => {
      if (!signal.aborted) setState({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [rpc, sdk, threadId, lookup]);

  const back = () => navigate.toThread(threadId);
  if (state?.reviewId) return render({ reviewId: state.reviewId }, reopen);
  if (state?.draft) return render({ draft: { ...state.draft, returnToThread: back } }, reopen);
  return <div className="readback-frame"><main className="main-panel project-home">
    <div className="create-form">
      <h1>На ревью в Readback</h1>
      {state?.error ? <p role="alert">{state.error}</p> : <p role="status">Открываем рабочую папку сессии…</p>}
      <div className="form-actions">
        <button type="button" className="button" onClick={back}>К сессии</button>
        {state?.error && <button type="button" className="button" onClick={() => navigate.toPluginPanel("readback")}>Открыть список ревью</button>}
      </div>
    </div>
  </main></div>;
}
