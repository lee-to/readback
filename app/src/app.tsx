import { useDraft } from "./drafts";
import { BlockDetails, blockTitle } from "./block";
import { Discussion, type AskReviewer } from "./discussion";
import { ReviewLegend, ReadingText, Signal, blockName } from "./signals";
import { QualityLinks, QualityReview } from "./quality";
import { DisclosureSummary, Icon } from "./icons";
import { ReviewPanel } from "./panel";
import { ReviewPicker } from "./picker";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { blockResults, overheadResult, scenarioGapSupported, type BlockResults } from "./results";
import { Trace, traceRows, type DetailTab } from "./trace";
import { DecisionMap, LayerLinks, type LayerActions } from "./layers";
import { Behavior } from "./flow";
import { reviewProviderNames } from "./model";
import type { Block, Desktop, ReviewActivity, Feedback, FindingDecision, OverheadNote, Review, ReviewInput, ReviewProfile } from "./model";
import type { ReadbackApi } from "./api";
import { discussionHandoff, taskPrompt, type ReviewHandoff, type ReviewTask } from "./task";
import { Sources } from "./sources";
import { ReviewGuide } from "./guide";
import { ReviewExecutionDialog } from "./review-execution";
import { findingPending, findingsTask, findingRows, FindingStatus, FindingTransfer, ReviewIssues, reviewIssues, sourceFinding, testFindingNotes, type FindingListView, type FindingPreparation, type FindingRow } from "./issues";
import { basename, branchName, EditReviewTask, Projects, ReviewSetup } from "./projects";

const tabs = { trace: "По ТЗ", behavior: "Поведение", decisions: "Решения", tests: "Тесты", quality: "Качество", issues: "Все замечания" };
type Tab = keyof typeof tabs;
const immersionTabs: Tab[] = ["trace", "behavior", "decisions"];

type IncomingReview = { threadId: string; path: string; title: string; task: string; targetBranch: string | null; providerId?: string; profile?: ReviewProfile; returnToThread: () => void };
type Route = { view: "projects" | "create-project" | "project"; project?: string; review?: string; createReview?: boolean; incoming?: IncomingReview };

function sessionSource(review: Review) {
  if (review.source_branch) return branchName(review.source_branch);
  if (review.source_head) return `HEAD · ${review.source_head.slice(0, 7)}`;
  return "Ветка не сохранена";
}

function reviewTask(review: Review) {
  return review.task || review.task_instruction || "";
}

function executionLabel(profile?: ReviewProfile | null) {
  if (!profile) return "Настройки по умолчанию";
  const provider = profile.provider && (reviewProviderNames[profile.provider] ?? profile.provider);
  return [provider, profile.model, profile.effort, profile.service_tier && "Fast"].filter(Boolean).join(" · ");
}

function preparationFailure(error: string, inBb: boolean, immersion: boolean) {
  if (error.startsWith("Получение ТЗ · ")) {
    return { title: immersion ? "Не удалось загрузить задачи" : "Не удалось получить ТЗ", detail: error.slice("Получение ТЗ · ".length) };
  }
  if (error.startsWith("1/3")) {
    return { title: "Ревью остановилось на разборе ТЗ", detail: error.replace(/^1\/3 · /, "") };
  }
  if (error.startsWith("1/2")) {
    return { title: "Не удалось разобрать контекст", detail: error.replace(/^1\/2 · /, "") };
  }
  if (error.startsWith("2/2") || error.startsWith("2/3") || error.startsWith("3/3")) {
    const stage = error.startsWith("3/3") ? "критической проверке" : "разборе изменений";
    const detail = error.includes("403 Forbidden") ? inBb
      ? "Провайдер ревью отклонил запрос (HTTP 403). Проверьте доступ к выбранному провайдеру в bb и продолжите ревью."
      : "Сервис Codex отклонил запрос (HTTP 403). Проверьте доступ к Codex и продолжите ревью."
      : error.replace(/^[23]\/[23] · [^.·]+(?: · |\. )/, "");
    return { title: `${error.startsWith("2/2") ? "Погружение остановилось" : "Ревью остановилось"} на ${stage}`, detail, resume: true };
  }
  if (error.startsWith("Подготовка рабочей папки · ")) {
    return { title: "Не удалось открыть рабочую папку", detail: error.slice("Подготовка рабочей папки · ".length) };
  }
}

function stateOf(review: Review) {
  if (review.error) return "Нужно внимание";
  if (review.revisions.length) return review.review_mode === "immersion" ? "Погружение готово" : "На ревью";
  return "Черновик";
}

function selectedReview(project: string, reviews: Review[], activity: ReviewActivity) {
  const sessions = reviews.filter((review) => review.repository === project);
  let previous: string | null = null;
  try { previous = sessionStorage.getItem("readback.review:" + project); } catch { /* Storage is optional. */ }
  return (sessions.find(({ id }) => id === previous) ?? sessions.find(({ id }) => activity[id]) ?? sessions[0])?.id;
}

const reviewStages = ["Разбор требований", "Разбор изменений", "Критическая проверка"];
const immersionStages = ["Разбор контекста", "Разбор изменений"];
const additionalStages = ["Подготовка контекста", "Поиск замечаний", "Сверка ссылок"];
const additionalPhases: Record<string, number> = {
  "Ищем дополнительные проблемы": 0, "Запускаем отдельную проверку Codex": 1, "Запускаем отдельную проверку агента": 1,
  "Агент выполняет команду": 1, "Сверяем ссылки со снимком": 2,
};

function progressStage(message: string, immersion: boolean) {
  const stages = immersion ? immersionStages : reviewStages;
  const layer = /^([1-3])\/[23] · /.exec(message);
  if (layer) {
    const stage = Number(layer[1]) - 1;
    const detail = message.includes("Исправляем ответ агента") ? "Исправляем ответ агента"
      : message.endsWith("Агент выполняет команду") ? "Агент выполняет команду" : undefined;
    return { title: stages[stage], detail, stage, stages };
  }
  const additional = additionalPhases[message];
  if (additional !== undefined) return { title: additionalStages[additional], detail: "Дополнительная проверка", stage: additional, stages: additionalStages };
  if (message.startsWith("Проверяем ссылки") || message === "Сохраняем отчёт ревью") {
    const [title, detail] = message.split(" · ");
    return { title, detail, stage: stages.length, stages };
  }
  if (["Подготавливаем ревью", "Готовим снимок изменений", "Получаем ТЗ по инструкции", "Проверяем после правок"].includes(message)) {
    const title = immersion ? ({
      "Подготавливаем ревью": "Подготавливаем погружение",
      "Получаем ТЗ по инструкции": "Загружаем задачи",
    } as Record<string, string>)[message] ?? message : message;
    return { title, stage: -1, stages };
  }
  return { title: message };
}

function ReviewProgress({ title, detail, stage, stages, started, active = true, action }: {
  title: string; detail?: string; stage?: number; stages?: string[]; started?: number; active?: boolean; action?: ReactNode;
}) {
  const elapsed = started === undefined ? undefined : Math.max(0, Math.floor(Date.now() / 1000) - started);
  const step = stage !== undefined && stages && stage >= 0 && stage < stages.length ? `${stage + 1} из ${stages.length}` : undefined;
  return <section className="review-progress" aria-label="Ход ревью">
    <div className="progress-title">{active ? <i className="spinner" aria-hidden="true" /> : <Icon name="pause" />}
      <div className="progress-copy" role="status"><strong>{title}</strong>{detail && <span>{detail}</span>}</div>
      {(step || elapsed !== undefined || action) && <div className="progress-meta">
        {step && <span aria-label={`Этап ${step}`}>{step}</span>}
        {elapsed !== undefined && <time aria-label={`Прошло секунд: ${elapsed}`}>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</time>}
        {action}
      </div>}
    </div>
    {stages && stage !== undefined && <ol aria-label="Этапы ревью">{stages.map((name, index) =>
      <li key={name} title={name} className={index < stage ? "done" : ""} aria-current={index === stage ? "step" : undefined}><span className="sr-only">{name}</span></li>)}</ol>}
  </section>;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const emptyNotes: OverheadNote[] = [];

function useOverhead(api: ReadbackApi, id?: string, revision?: string, noteCount = 0) {
  const key = `${id}:${revision}`;
  const [state, setState] = useState<{ key: string; notes: OverheadNote[]; error?: string }>();
  const [generation, refresh] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [controlError, setControlError] = useState<{ key: string; message: string }>();
  const changing = useRef<string | null>(null);
  const queueEpoch = useRef(0);

  useEffect(() => {
    if (!id || !revision) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load(ensure: boolean) {
      if (changing.current === key) return;
      const epoch = queueEpoch.current;
      try {
        const notes = await api.invoke<OverheadNote[]>("overhead", { id, revision, ensure });
        if (!active || queueEpoch.current !== epoch) return;
        setState({ key, notes });
        if (notes.some((note) => note.state === "queued" || note.state === "running")) {
          timer = setTimeout(() => void load(false), 1600);
        }
      } catch (error) {
        if (active && queueEpoch.current === epoch) setState({ key, notes: [], error: errorText(error) });
      }
    }
    void load(true);
    return () => { active = false; clearTimeout(timer); };
  }, [api, id, revision, key, generation, noteCount]);

  async function retry(block: string) {
    const epoch = queueEpoch.current;
    try {
      const notes = await api.invoke<OverheadNote[]>("retry_overhead", { id, revision, block });
      if (queueEpoch.current !== epoch) return;
      setState({ key, notes });
      refresh((current) => current + 1);
    } catch (error) {
      if (queueEpoch.current === epoch) setState((previous) => ({ key, notes: previous?.key === key ? previous.notes : [], error: errorText(error) }));
    }
  }

  async function setPaused(paused: boolean) {
    if (!id || !revision || changing.current) return;
    changing.current = key;
    queueEpoch.current++;
    setQueueBusy(true);
    setControlError(undefined);
    try {
      const notes = await api.invoke<OverheadNote[]>("set_overhead_paused", { id, revision, paused });
      setState({ key, notes });
    } catch (error) {
      setControlError({ key, message: errorText(error) });
    } finally {
      changing.current = null;
      setQueueBusy(false);
      refresh(current => current + 1);
    }
  }

  return { notes: state?.key === key ? state.notes : emptyNotes, error: state?.key === key ? state.error : undefined,
    loading: Boolean(id && revision && state?.key !== key), retry, setPaused, queueBusy,
    controlError: controlError?.key === key ? controlError.message : undefined, refresh: () => refresh((n) => n+1) };
}

function OverheadComment({ note, onRetry }: {
  note?: OverheadNote; onRetry?: () => void;
}) {
  const result = overheadResult(note?.verdict ?? null);
  return <div className="overhead-note" aria-live="polite">
    {note?.state === "done" ? <>
      <Signal tone={result?.tone ?? "unknown"}>{result?.label ?? "Недостаточно данных"}</Signal>
      {note.comment && <ReadingText text={note.comment} />}
    </> : note?.state === "failed" ? <>
      <p className="warning">{note.comment}</p>
      {onRetry && <button className="button" type="button" onClick={onRetry}>Повторить проверку</button>}
    </> : <p className="quiet">{note?.state === "paused" ? "Проверка остановлена" : note?.state === "running" ? "Агент проверяет блок…" : note ? "В очереди на проверку" : "Комментария пока нет"}</p>}
  </div>;
}

export function App({ api, TaskMarkdown, onHandoff, onReturnToBb, initialReview, initialReviewId, initialBbThreadId, onLinkedReviewMissing, markSrc = "/readback-mark.png" }: {
  markSrc?: string; api: ReadbackApi; initialReview?: IncomingReview; initialReviewId?: string; initialBbThreadId?: string;
  TaskMarkdown: ComponentType<{ content: string; className?: string }>;
  onHandoff?: (handoff: ReviewHandoff) => Promise<void>;
  onReturnToBb?: (threadId: string) => void;
  onLinkedReviewMissing?: () => void;
}) {
  const openingReview = useRef(initialReview);
  const openingReviewId = useRef(initialReviewId);
  const [projects, setProjects] = useState<string[]>([]);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [route, setRoute] = useState<Route>({ view: "create-project" });
  const [connecting, setConnecting] = useState(true);
  const [connected, setConnected] = useState<boolean>();
  const [projectBusy, setProjectBusy] = useState(false);
  const [guideKey, setGuideKey] = useState("");
  const [version, setVersion] = useState("");
  const [editingTask, setEditingTask] = useState<string>();
  const [editingExecution, setEditingExecution] = useState<string>();
  const [sessionQuery, setSessionQuery] = useState<string | null>(null);
  const sessionSwitch = useRef<HTMLButtonElement>(null);
  const [requirementId, setRequirementId] = useState("");
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [blockId, setBlockId] = useState("");
  const [selectedTab, setTab] = useState<Tab>("trace");
  const workspaceRef = useRef<HTMLDivElement>(null);
  const tabsBar = useRef<HTMLDivElement>(null);
  const findingViews = useRef(new Map<string, FindingListView>());
  const [pending, setPending] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<ReviewActivity>({});
  const watching = useRef<string[]>([]);
  const [operationErrors, setOperationErrors] = useState<Record<string, string>>({});
  const createKey = "create:" + route.project;
  const scope = route.createReview ? createKey : route.review ?? "";
  useEffect(() => setSessionQuery(null), [scope]);
  const busy = activity[scope]?.message || pending[scope] || "";
  const [localRuns, setLocalRuns] = useState<string[]>([]);
  const running = Boolean(activity[scope]) || localRuns.includes(scope);
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    const subscription = api.listenProgress?.((id, message) => {
      if (mounted) setPending((old) => old[id] ? { ...old, [id]: message } : old);
    });
    void api.invoke<Desktop>("desktop").then(async (state) => {
      if (mounted) {
        watching.current = Object.keys(state.activity ?? {});
        setActivity(state.activity ?? {});
        setProjects(state.projects);
        setReviews(state.reviews);
        const linked = state.reviews.find((item) => item.id === openingReviewId.current);
        if (linked) {
          setRoute({ view: "project", project: linked.repository, review: linked.id });
        } else if (openingReviewId.current && onLinkedReviewMissing) {
          onLinkedReviewMissing();
          return;
        } else if (state.last_project && state.projects.includes(state.last_project)) {
          setRoute({ view: "project", project: state.last_project,
            review: selectedReview(state.last_project, state.reviews, state.activity ?? {}) });
        } else {
          setRoute({ view: state.projects.length || api.listProjectFolders ? "projects" : "create-project" });
        }
      }
      const incoming = openingReview.current;
      if (!mounted || !incoming) return;
      const project = state.projects.includes(incoming.path) ? incoming.path
        : await api.invoke<string>("add_project", { path: incoming.path });
      if (!mounted) return;
      setProjects((items) => items.includes(project) ? items : [...items, project]);
      setRoute({ view: "project", project, review: selectedReview(project, state.reviews, state.activity ?? {}),
        createReview: true, incoming });
    }).catch((problem) => { if (mounted) setError(errorText(problem)); })
      .finally(() => { if (mounted) setConnecting(false); });
    if (!api.reviewProviders) void api.invoke<boolean>("agent_status").then((status) => { if (mounted) setConnected(status); })
      .catch(() => { if (mounted) setConnected(false); });
    return () => {
      mounted = false;
      void subscription?.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [api]);

  useEffect(() => {
    if (route.view === "project" && route.project && route.review && !route.createReview) {
      try { sessionStorage.setItem("readback.review:" + route.project, route.review); } catch { /* Storage is optional. */ }
    }
  }, [route]);

  const hasRuns = localRuns.length > 0 || Object.keys(activity).length > 0;
  useEffect(() => {
    if (connecting) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    let initialChecks = 2;
    async function sync() {
      if (loading) return;
      clearTimeout(timer);
      loading = true;
      try {
        const { active, finished } = await api.invoke<{ active: ReviewActivity; finished: Review[] }>(
          "review_activity", { watching: watching.current });
        if (!mounted) return;
        watching.current = Object.keys(active);
        for (const result of finished) refresh(result);
        setActivity(active);
      } catch (problem) {
        if (mounted) setError(errorText(problem));
      } finally {
        loading = false;
        if (mounted && !document.hidden) {
          const interval = hasRuns || watching.current.length || initialChecks > 0 ? 1500 : 30000;
          if (initialChecks > 0) initialChecks--;
          timer = setTimeout(sync, interval);
        }
      }
    }
    void sync();
    window.addEventListener("focus", sync);
    const onVisible = () => { if (!document.hidden) void sync(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted = false;
      clearTimeout(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [api, connecting, hasRuns, route.review]);

  const projectReviews = reviews.filter((item) => item.repository === route.project);
  const review = projectReviews.find((entry) => entry.id === route.review);
  const immersion = review?.review_mode === "immersion";
  const visibleTabs = immersion ? immersionTabs : Object.keys(tabs) as Tab[];
  const tab = visibleTabs.includes(selectedTab) ? selectedTab : "trace";
  const stageNames = immersion ? immersionStages : reviewStages;
  const latest = review?.revisions.at(-1);
  const revision = review?.revisions.find((item) => item.id === version) ?? latest;
  const profile = revision ? revision.profile : review?.profile;
  const stageProfiles = revision?.layers?.stage_profiles;
  const issues = !immersion && review && revision ? reviewIssues(review, revision) : undefined;
  const overhead = useOverhead(api, !immersion && !route.createReview && route.view === "project" ? review?.id : undefined, revision?.id, review?.feedback.length);
  const rows = review && revision && issues ? findingRows(review, revision, issues, overhead.notes) : [];
  const pendingFindings = rows.filter(findingPending).length;
  const results = useMemo<BlockResults>(() => !immersion && revision && review ? blockResults(revision, overhead.notes, review.feedback) : new Map(), [immersion, revision, overhead.notes, review]);
  const requirements = useMemo(() => revision ? traceRows(revision, results) : [], [revision, results]);
  const selectedRow = requirements.find(({item}) => item.id === requirementId) ?? requirements[0];
  const requirement = selectedRow?.item;
  const steps = selectedRow?.relatedSteps ?? [];
  const decisions = selectedRow?.relatedDecisions ?? [];
  const scenarios = selectedRow?.tests ?? [];
  const candidates = tab === "decisions" ? decisions : tab === "tests" ? scenarios : steps;
  const block = candidates.find(item => item.id === blockId)
    ?? (tab === "tests" ? undefined : tab === "decisions" ? candidates[0] ?? requirement : requirement);
  const comment = useDraft(review?.id ?? "", revision?.id ?? "", "comment/" + (block?.id ?? ""));
  const blockNotes = rows.filter(({ note }) => note.block === block?.id);
  const linkedNotes = new Set(blockNotes.flatMap(({ note }) => note.revision === revision?.id && note.source_key ? [note.source_key] : []));
  const inspectorNotes = [...new Map(blockNotes.filter(row => row.qualityIndex < 0 && (
    !block || !("gap" in block) || (row.result?.status === "fixed"
      && (row.note.revision !== revision?.id || row.note.source_key !== `gap/${block.id}`))
  )).map(row => [row.duplicateOf ?? row.index, row])).values()];
  const overheadNote = overhead.notes.find((note) => note.block === block?.id);
  const overview = tab === "issues" || tab === "trace" || tab === "quality";
  const historical = Boolean(revision && revision.id !== latest?.id);
  const formVisible = Boolean(route.createReview);
  const bbThreadId = formVisible ? undefined : (review?.id === initialReviewId ? initialBbThreadId : undefined) ?? review?.bb_thread_id;
  const prepFailure = review?.error && !formVisible && !running && preparationFailure(review.error, Boolean(api.reviewProviders), immersion);
  useLayoutEffect(() => {
    if (workspaceRef.current) workspaceRef.current.scrollTop = 0;
  }, [route.project, route.review, formVisible, revision?.id]);

  // Keep the bottom of a shorter column visible as the other column continues.
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workspace || overview || !revision || formVisible) return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        element.style.setProperty("--column-height", element.getBoundingClientRect().height + "px");
      }
    });
    workspace.querySelectorAll(":scope > main, :scope > .inspector").forEach(column => observer.observe(column));
    return () => observer.disconnect();
  }, [overview, Boolean(block), revision?.id, formVisible, route.view]);

  const choosingSession = sessionQuery !== null || !review || formVisible;
  const sessionTerm = sessionQuery?.trim().toLowerCase();
  const matchingSessions = sessionTerm ? projectReviews.filter(item =>
    reviewTask(item).toLowerCase().includes(sessionTerm) || sessionSource(item).toLowerCase().includes(sessionTerm)) : projectReviews;
  function closeSessionList() {
    setSessionQuery(null);
    sessionSwitch.current?.focus();
  }
  const taskLabel = onHandoff
    ? review?.bb_thread_id ? "Передать в исходную сессию" : "Передать в новую сессию"
    : "Открыть новую сессию Codex";

  const revisionKey = JSON.stringify([review?.id, revision?.id]);
  const guiding = !immersion && guideKey === revisionKey;
  const findingTab = tab === "issues" || tab === "quality" || tab === "tests";
  const needsFindings = guiding || tab === "issues" || (tab === "quality" && Boolean(revision?.layers?.quality?.findings.length))
    || (tab === "tests" && revision && scenarios.some(scenario => scenarioGapSupported(scenario, revision)));
  const prepareId = needsFindings && !historical && !formVisible && route.view === "project" ? review?.id : undefined;
  const prepareVersion = revision?.id;
  const foundCount = revision?.additional_review?.findings.length ?? 0;
  const overheadCount = overhead.notes.filter((n) => n.verdict === "overhead").length;
  const [prepareRetry, setPrepareRetry] = useState(0);
  const [handoffStatus, setHandoffStatus] = useState("");
  const [preparedKey, setPreparedKey] = useState("");
  const [prepareError, setPrepareError] = useState("");
  const preparation: FindingPreparation = {
    error: (prepareId && prepareError) || overhead.error,
    pending: !historical && (overhead.loading || Boolean(prepareId && !prepareError && !busy && preparedKey !== revisionKey)),
    retry: () => { if (prepareId) setPrepareRetry(n => n + 1); else overhead.refresh(); },
  };
  const assessmentJobs = overhead.notes.filter(note => note.block.startsWith("@note/"));
  const checksFinding = assessmentJobs.some(note => note.state === "queued" || note.state === "running" || note.state === "paused");
  const backgroundJobs = checksFinding ? assessmentJobs : overhead.notes.filter(note => !note.block.startsWith("@note/"));
  const assessing = backgroundJobs.some(note => note.state === "running" || note.state === "queued");
  const paused = overhead.notes.some(note => note.queue_paused);
  const assessed = backgroundJobs.filter(note => note.state === "done").length;
  const failedAssessments = backgroundJobs.filter(note => note.state === "failed").length;
  const progress = busy || running ? <ReviewProgress {...progressStage(busy || "Подготавливаем ревью", immersion)} started={activity[scope]?.started} />
    : historical ? null : paused || assessing || overhead.controlError ? <ReviewProgress active={!paused && assessing}
      title={paused ? "Фоновые проверки остановлены" : checksFinding ? "Фоновая оценка замечаний" : "Фоновая проверка блоков"}
      detail={overhead.controlError || (backgroundJobs.length ? `${assessed} из ${backgroundJobs.length} оценено${failedAssessments ? ` · ошибок: ${failedAssessments}` : ""}` : undefined)}
      action={<button className="button" type="button" disabled={overhead.queueBusy}
        onClick={() => void overhead.setPaused(!paused)}>{paused ? "Продолжить" : "Остановить"}</button>} />
    : needsFindings && preparation.pending ? <ReviewProgress title="Подготавливаем проверку замечаний" /> : null;
  useEffect(() => {
    if (!prepareId || !prepareVersion || busy) return;
    let active = true;
    setPreparedKey("");
    setPrepareError("");
    void api.invoke<Review>("prepare_findings", { id: prepareId, revision: prepareVersion })
      .then((updated) => { if (active) { refresh(updated); overhead.refresh(); setPreparedKey(JSON.stringify([prepareId, prepareVersion])); } })
      .catch((e) => { if (active) setPrepareError(errorText(e)); });
    return () => { active = false; };
  }, [api, prepareId, prepareVersion, foundCount, overheadCount, prepareRetry, busy]);

  function resetReviewSelection() {
    setGuideKey("");
    setEditingTask(undefined);
    setEditingExecution(undefined);
    setSessionQuery(null);
    setVersion("");
    setRequirementId("");
    setAttentionOnly(false);
    setBlockId("");

    setTab("trace");
    setHandoffStatus("");
    setError("");
  }

  function openTab(name: Tab) {
    if (tab === name) return;
    if (requirement) setRequirementId(requirement.id);
    setTab(name);
    setBlockId(name === "tests" ? "" : (name === "decisions" ? decisions[0]?.id : requirement?.id) ?? requirement?.id ?? "");

    requestAnimationFrame(() => tabsBar.current?.scrollIntoView({ block: "start" }));
  }

  function showRequirement(id: string) {
    const row = requirements.find(({item}) => item.id === id);
    if (!row) return;
    setRequirementId(id);
    if (!row.needsAttention) setAttentionOnly(false);
    setTab("trace");

    requestAnimationFrame(() => {
      const card = workspaceRef.current?.querySelector<HTMLElement>(`.trace-row[data-requirement="${CSS.escape(id)}"]`);
      card?.focus({preventScroll: true});
      card?.scrollIntoView({block: "start"});
    });
  }

  function revealInspector(focus = false) {
    requestAnimationFrame(() => {
      const workspace = workspaceRef.current;
      const heading = workspace?.querySelector<HTMLElement>(".inspector-intro");
      if (!workspace || !heading || workspace.querySelector("dialog[open]")) return;
      if (focus) heading.focus({preventScroll: true});
      const bounds = workspace.getBoundingClientRect();
      const top = heading.getBoundingClientRect().top;
      if (top < bounds.top || top >= bounds.bottom) heading.scrollIntoView({block: "start"});
    });
  }

  function openBlockComment(id: string) {
    setBlockId(id);
    requestAnimationFrame(() => {
      const field = workspaceRef.current?.querySelector<HTMLTextAreaElement>(".inspector textarea#comment");
      field?.focus();
    });
  }

  function openDetail(requirement: string, tab: DetailTab, block: string, focusInspector = false) {
    setRequirementId(requirement);
    setTab(tab);
    setBlockId(block);

    if (tab === "behavior") {
      revealInspector(focusInspector);
      return;
    }
    requestAnimationFrame(() => {
      const card = workspaceRef.current?.querySelector<HTMLButtonElement>(`.card-list button[data-report-block="${CSS.escape(block)}"]`);
      card?.focus({preventScroll: true});
      (card ?? tabsBar.current)?.scrollIntoView({block: "start", inline: "nearest"});
    });
  }

  function openFinding(index: number) {
    const canonical = rows.find(row => row.index === index)?.duplicateOf ?? index;
    findingViews.current.set(revisionKey, { filter: "all", query: "", lastIndex: canonical });
    setGuideKey("");
    setTab("issues");
    requestAnimationFrame(() => {
      const card = workspaceRef.current?.querySelector<HTMLElement>(`[data-finding-index="${canonical}"]`);
      card?.focus({preventScroll: true});
      card?.scrollIntoView({block: "start"});
    });
  }

  function openQuality(index?: number) {
    openTab("quality");
    if (index === undefined) return;
    requestAnimationFrame(() => {
      const finding = workspaceRef.current?.querySelector<HTMLElement>(`[data-quality-index="${index}"]`);
      finding?.focus({preventScroll: true});
      finding?.scrollIntoView({block: "start"});
    });
  }

  function openReportBlock(item: Block) {
    const parent = "requirement" in item ? item.requirement : item.id;
    const owner = "reason" in item && requirement && item.related_requirements?.includes(requirement.id) ? requirement.id : parent;
    openDetail(owner, "reason" in item ? "decisions" : "gap" in item ? "tests" : "behavior", item.id, true);
  }

  function focusReview(id: string) {
    resetReviewSelection();
    setRoute((previous) => ({ ...previous, review: id, createReview: false }));
  }

  function enterProject(project: string) {
    resetReviewSelection();
    setRoute({ view: "project", project, review: selectedReview(project, reviews, activity) });
  }

  async function openProject(project: string) {
    setProjectBusy(true);
    setError("");
    try {
      await api.invoke("select_project", { project });
      enterProject(project);
    } catch (problem) { setError(errorText(problem)); }
    finally { setProjectBusy(false); }
  }

  async function addProject(path: string) {
    if (!path) return;
    setProjectBusy(true);
    setError("");
    try {
      const project = await api.invoke<string>("add_project", { path });
      setProjects((items) => items.includes(project) ? items : [...items, project]);
      enterProject(project);
    } catch (problem) { setError(errorText(problem)); }
    finally { setProjectBusy(false); }
  }

  function refresh(updated: Review) {
    setReviews((items) => [updated, ...items.filter(({ id }) => id !== updated.id)]);
  }

  async function perform(label: string, action: () => Promise<void>, id?: string) {
    const key = id ?? createKey;
    setPending((old) => ({ ...old, [key]: label }));
    setOperationErrors((old) => ({ ...old, [key]: "" }));
    setError("");
    try { await action(); return true; }
    catch (problem) { setOperationErrors((old) => ({ ...old, [key]: errorText(problem) })); return false; }
    finally { setPending((old) => { const next = { ...old }; delete next[key]; return next; }); }

  }

  async function create(input: ReviewInput) {
    await perform("Создаём сессию ревью", async () => {
      const created = await api.invoke<Review>("create_review", { input });
      refresh(created);
      setRoute((previous) => previous.view === "project" && previous.project === input.project && previous.createReview
        ? { ...previous, review: created.id, createReview: false, incoming: undefined } : previous);
    });
  }

  async function askAgent() {
    if (!review) return;
    if (!immersion && latest && review.feedback.length) setTab("issues");
    setLocalRuns((ids) => [...ids, review.id]);
    await perform(latest && !immersion ? "Проверяем после правок" : review.task_instruction && !review.task ? "Получаем ТЗ по инструкции" : "Готовим снимок изменений", async () => {
      const updated = await api.invoke<Review>("run_review", { id: review.id });
      refresh(updated);
      setVersion((value) => value === latest?.id ? "" : value);
    }, review.id);
    setLocalRuns((ids) => ids.filter((id) => id !== review.id));
  }

  async function updateReviewTask(task: string, taskIsInstruction: boolean) {
    if (!review || busy) return;
    if (await perform("Сохраняем ТЗ", async () => {
      refresh(await api.invoke<Review>("update_review_task", { id: review.id, task, taskIsInstruction }));
    }, review.id)) setEditingTask(undefined);
  }

  async function findMoreIssues() {
    if (!review || !revision) return;
    setTab("issues");
    setLocalRuns((ids) => [...ids, review.id]);
    await perform("Ищем дополнительные проблемы", async () => {
      refresh(await api.invoke<Review>("find_more_issues", { id: review.id, revision: revision.id }));
    }, review.id);
    setLocalRuns((ids) => ids.filter((id) => id !== review.id));
  }

  async function saveFeedback(feedback: Feedback, onSaved?: () => void) {
    if (!review) return;
    await perform("Сохраняем замечание", async () => {
      refresh(await api.invoke<Review>("save_feedback", { id: review.id, feedback }));
      onSaved?.();
    }, review.id);
  }

  const layerActions: LayerActions = {
    historical, busy: Boolean(busy), feedback: review?.feedback ?? [], notes: overhead.notes, findings: rows,
    onAnswer: async (question, answer) => {
      if (!review || !revision || historical || busy) return false;
      return perform("Сохраняем ответ", async () => {
        refresh(await api.invoke<Review>("answer_question", { id: review.id, revision: revision.id, question, answer }));
      }, review.id);
    },
  };

  const askReviewer: AskReviewer = async (target, message, recheck = false, onSent, clarify = false) => {
    if (!review || !revision || historical || busy) return false;
    if (onHandoff && !recheck && !clarify) {
      await perform("Готовим обсуждение", async () => {
        await onHandoff({ ...discussionHandoff(review, revision, target, message), onSent });
      }, review.id);
      return false;
    }
    let saved = false;
    await perform(clarify ? "Уточняем вердикт" : recheck ? "Проверяем исправление" : "Пересматриваем вывод", async () => {
      refresh(await api.invoke<Review>("focus_review", { id: review.id, revision: revision.id, target, message, recheck, clarify }));
      if (clarify) overhead.refresh();
      saved = true;
    }, review.id);
    return saved;
  };

  function decideFinding(index: number, decision: FindingDecision, comment: string) {
    if (!review || !revision || historical || busy) return Promise.resolve(false);
    return perform("Сохраняем решение", async () => {
      setHandoffStatus("");
      refresh(await api.invoke<Review>("decide_finding", { id: review.id, revision: revision.id, index, decision, comment }));
    }, review.id);
  }

  async function openTask(task: ReviewTask, copy = false, acceptSingle = false) {
    const { review, revision } = task;
    const validate = () => api.invoke<void>("check_selection", { id: review.id, revision: revision.id, selected: task.selected, single: task.single });
    const confirmSelection = async () => {
      if (acceptSingle && task.single) {
        const [index, comment] = Object.entries(task.selected)[0];
        refresh(await api.invoke<Review>("decide_finding", { id:review.id, revision:revision.id, index:Number(index), decision:"accepted", comment }));
      }
      await validate();
    };
    setHandoffStatus("");
    await perform("Готовим задачу", async () => {
      if (copy) {
        await validate();
        try { await navigator.clipboard.writeText(taskPrompt(task)); setHandoffStatus("Задание скопировано"); }
        catch { throw new Error("Раскройте итоговый контекст и скопируйте текст вручную."); }
      } else if (onHandoff) {
        if (!acceptSingle) await validate();
        await onHandoff({ review, revision, kind: "fix", title: task.title, prompt: taskPrompt(task), validate: confirmSelection });
        setGuideKey("");
      } else {
        await confirmSelection();
        await api.invoke<void>("open_codex_task", { id: review.id, revision: revision.id, prompt: taskPrompt(task) });
        setHandoffStatus("Задание открыто в новой сессии Codex в Terminal.");
      }
    }, review.id);
  }

  function findingTransfer(row?: FindingRow) {
    if (!review || !revision || historical) return null;
    if (row?.status === "fixed" || row?.status === "skipped") return null;
    if (row?.duplicateOf !== undefined) return <button type="button" className="button" onClick={() => openFinding(row.index)}>Уже учтено <Icon name="navigate" /></button>;
    return <FindingTransfer row={row} busy={Boolean(busy)} preparation={preparation} onRetry={key => void overhead.retry(key)}
      onSend={item => void openTask(findingsTask(review, revision, [item], true), false, item.decision !== "accepted")} />;
  }

  async function runCheck(local: boolean) {
    if (!review || !revision) return;
    await perform(local ? "Запускаем проверку локально" : "Запускаем проверку в песочнице", async () => {
      refresh(await api.invoke<Review>("review_action", { id: review.id, revision: revision.id, action: local ? "checkLocal" : "check" }));
    }, review.id);
  }

  function newReview() {
    resetReviewSelection();
    setRoute((previous) => ({ ...previous, createReview: true, incoming: undefined }));
  }

  async function deleteReview() {
    if (!review || busy) return;
    const removal = review.mode === "worktree"
      ? "Вместе с историей ревью будет удалён Worktree и его незакоммиченные правки."
      : "Будет удалена история ревью. Локальная папка проекта сохранится.";
    try {
      if (!await api.confirmDelete(`Удалить «${reviewTask(review).split("\n")[0].replace(/^ {0,3}#{1,6}\s+/, "")}»? ${removal}`)) return;
      resetReviewSelection();
      await perform("Удаляем сессию ревью", async () => {
        await api.invoke("delete_review", { id: review.id });
        if (onLinkedReviewMissing && (openingReviewId.current === review.id ||
            (openingReview.current && openingReview.current.threadId === review.bb_thread_id))) {
          onLinkedReviewMissing();
          return;
        }
        setReviews((items) => items.filter((item) => item.id !== review.id));
        setRoute((previous) => previous.review !== review.id ? previous : {
          ...previous, review: projectReviews.find((item) => item.id !== review.id)?.id,
        });
      }, review.id);
    } catch (problem) { setError(errorText(problem)); }
  }

  return (
    <div className="readback-frame app-shell">
      <div className="app-top">
      <header className="toolbar">
        <div className="brand" title={api.reviewProviders ? "Readback" : connected === undefined ? "Проверяем Codex" : connected ? "Codex подключён" : "Codex недоступен"}><img className="mark" src={markSrc} alt="" width="30" height="30" /><strong>Readback</strong></div>
        <span className="toolbar-repo" title={route.project}>{route.view === "project" && route.project ? basename(route.project) : "Проекты"}</span>
        <div className="toolbar-actions">
          {!api.reviewProviders && connected === false && <span className="agent-status" role="status">Codex недоступен</span>}
          {onReturnToBb && bbThreadId && <button className="button bb-open-side" type="button"
            aria-label="Readback" title="Открыть ревью справа в сессии"
            aria-description="Открыть ревью справа в сессии"
            onClick={() => onReturnToBb(bbThreadId)}><Icon name="panel-right" /></button>}
          {route.view === "project" && <>
            <button className="button" type="button" onClick={() => { setError(""); setRoute({ view: "projects" }); }}>Проекты</button>
            <button className="button" type="button" disabled={Boolean(pending[createKey]) || formVisible} onClick={newReview}>Новая сессия ревью</button>
          </>}
        </div>
      </header>
      {route.view === "project" && !guiding && progress}
      </div>

      {connecting || route.view !== "project" ? (
        <main className="main-panel project-home">
          {error && <div role="alert" className="alert">{error}</div>}
          {connecting ? <p role="status" className="quiet">Загружаем проекты…</p> : (
            <Projects projects={projects} creating={route.view === "create-project"} disabled={projectBusy} chooseFolder={api.chooseFolder} listProjectFolders={api.listProjectFolders}
              onAdd={(path) => void addProject(path)} onOpen={(path) => void openProject(path)} onError={setError}
              onCreate={() => { setError(""); setRoute({ view: "create-project" }); }}
              onBack={() => { setError(""); setRoute({ view: "projects" }); }} />
          )}
        </main>
      ) : <div ref={workspaceRef} tabIndex={0} role="region" aria-label="Рабочая область ревью" className={revision && !formVisible ? `workspace${overview ? " with-overview" : block ? " with-inspector" : ""}` : "workspace"}>
        <ReviewPanel side="sidebar">
          <header className="session-nav-head">
            {review && !formVisible ? <>
              <button className="session-switch" type="button" ref={sessionSwitch} aria-expanded={choosingSession}
                onClick={() => setSessionQuery(choosingSession ? null : "")}>
                <Icon name="history" />Все сессии <small>{projectReviews.length}</small><Icon name="chevron" />
              </button>
              {!choosingSession && <div className="current-session">
                <small>Текущая сессия</small><strong title={reviewTask(review).split("\n")[0].replace(/^ {0,3}#{1,6}\s+/, "")}>{reviewTask(review).split("\n")[0].replace(/^ {0,3}#{1,6}\s+/, "")}</strong>
                <small className="current-branch" title={sessionSource(review)}><Icon name="branch" />{sessionSource(review)}</small>
                {running ? <small className="session-running"><i className="spinner" aria-hidden="true" />Идёт ревью</small> : <small>{pending[review.id] || stateOf(review)}</small>}
              </div>}
            </> : <h2>Сессии ревью · {projectReviews.length}</h2>}
            {choosingSession && projectReviews.length > 0 && <label className="branch-search session-search">
              <Icon name="search" /><input type="search" aria-label="Поиск сессий по задаче или ветке" placeholder="Задача или ветка…"
                autoFocus={Boolean(review && !formVisible)} value={sessionQuery ?? ""} onChange={e => setSessionQuery(e.target.value)}
                onKeyDown={e => { if (e.key === "Escape" && review && !formVisible) { e.preventDefault(); closeSessionList(); } }} />
            </label>}
          </header>
          {choosingSession && <section className="session-results" aria-label="Сессии проекта">
            {matchingSessions.length ? <ul className="side-list">{matchingSessions.map((item) => (
              <li key={item.id}><button className={item.id === route.review && !formVisible ? "selected" : ""} type="button"
                aria-current={item.id === route.review && !formVisible ? "true" : undefined}
                onClick={() => { if (item.id !== route.review || formVisible) focusReview(item.id); closeSessionList(); }}>
                <span>{reviewTask(item).split("\n")[0]}</span>
                <small className="session-source" title={item.source_branch ? branchName(item.source_branch) : item.source_head ?? undefined}>
                  {sessionSource(item)}
                </small>
                {activity[item.id] || localRuns.includes(item.id)
                  ? <small className="session-running"><i className="spinner" aria-hidden="true" />{item.review_mode === "immersion" ? "Идёт погружение" : "Идёт ревью"}</small>
                  : <small>{pending[item.id] || stateOf(item)}</small>}
              </button></li>
            ))}</ul> : <p className="quiet" role="status">{projectReviews.length ? "Сессии не найдены" : "Сессий ревью пока нет"}</p>}
          </section>}
          {revision && !choosingSession && <section className="requirements">
            <h2>{immersion ? "Темы" : "Требования"}</h2>
            <ul className="side-list">
              {requirements.map(row => {
                const current = row.item.id === requirement?.id && (!overview || (tab === "trace" && requirementId === row.item.id && (!attentionOnly || row.needsAttention)));
                return <li key={row.item.id}><button className={current ? "selected" : ""} type="button" aria-current={current || undefined}
                  onClick={() => {
                    if (overview) return showRequirement(row.item.id);
                    setRequirementId(row.item.id);
                    setBlockId("");

                    requestAnimationFrame(() => tabsBar.current?.scrollIntoView({block: "start"}));
                  }}>
                  {!immersion && <small className="requirement-meta">Требование {row.item.id}<Signal tone={row.tone} compact>{row.label}</Signal></small>}<span>{row.item.text}</span>
                </button></li>;
              })}
            </ul>
          </section>}
        </ReviewPanel>

        <main className="main-panel" aria-label="Содержимое ревью">
          {(error || operationErrors[scope] || (review?.error && !formVisible && !running && !prepFailure)) && <div role="alert" className="alert">{error || operationErrors[scope] || review?.error}</div>}
          {formVisible && route.project ? (
            <ReviewSetup api={api} key={route.project} project={route.project} busy={Boolean(busy)} incoming={route.incoming} onCreate={(input) => void create(input)}
              onCancel={() => {
                if (route.incoming) return route.incoming.returnToThread();
                setError(""); setRoute((previous) => ({ ...previous, createReview: false }));
              }} />
          ) : review ? (
            <>
              <section className="review-heading">
                <div className="overview-line"><span className="status">{running ? immersion ? "Идёт погружение" : "На проверке" : stateOf(review)}</span><div className="review-controls">
                  {revision && issues && <button className="button guide-launch" aria-haspopup="dialog" onClick={() => {
                    setHandoffStatus(""); setGuideKey(revisionKey);
                  }}><Icon name="guide" /> Гид</button>}
                  {guiding && revision && issues && <ReviewGuide key={revisionKey} review={review} revision={revision} results={results}
                    rows={rows} historical={historical} prepared={historical || preparedKey === revisionKey}
                    busy={Boolean(busy)} error={operationErrors[scope] || overhead.error || ""} prepareError={prepareError} onPrepare={preparation.retry}
                    preparation={preparation} progress={progress}
                    onRetry={key => void overhead.retry(key)} onDecide={decideFinding} taskLabel={taskLabel} handoffStatus={handoffStatus}
                    renderTransfer={findingTransfer} onOpenBlock={item => { setGuideKey(""); openReportBlock(item); }} onOpenFinding={openFinding}
                    onTask={(task, accept) => void openTask(task, false, accept)} onClose={() => setGuideKey("")} />}
                  {revision && <ReviewPicker kind="version" label="Версия ревью" value={revision.id}
                    options={review.revisions.map((item, index) => ({ value: item.id, label: `${index + 1} · ${item.tree.slice(0, 7)}`,
                      hint: item.id === latest?.id ? "последняя" : undefined })).reverse()}
                    onChange={(id) => { setVersion(id); setBlockId(""); }} />}
                  <details className="session-menu" key={review.id}>
                    <summary className="button" aria-label="Действия с сессией"><Icon name="more" /></summary>
                    <div><button className="button danger" type="button" disabled={Boolean(busy)} onClick={(event) => {
                      const menu = event.currentTarget.closest("details");
                      if (menu) menu.open = false;
                      void deleteReview();
                    }}>Удалить сессию</button></div>
                  </details>
                  {!immersion && revision && <ReviewLegend key={revision.id} revision={revision} />}
                </div>
                </div>
                <h1>{reviewTask(review).split("\n")[0].replace(/^ {0,3}#{1,6}\s+/, "")}</h1>
                <p className="review-context">
                  {immersion && <span>Только погружение</span>}
                  <span>{{ local: "Рабочая папка", commits: "Коммиты ветки", worktree: "Worktree" }[review.mode]}</span>
                  <code>{sessionSource(review)}</code>
                  {review.target_branch && <span>Цель <code>{branchName(review.target_branch)}</code></span>}
                </p>
                <div className="review-context review-execution-line">
                  <button type="button" className="button" aria-haspopup="dialog" onClick={() => setEditingExecution(review.id)}>
                    {api.reviewProviders ? "Провайдер и модель" : "Модель ревью"}
                  </button>
                  {editingExecution === review.id && <ReviewExecutionDialog key={review.id} api={api} review={review} onClose={() => setEditingExecution(undefined)} />}
                  {profile ? <>
                  {api.reviewProviders && profile.provider && <span>{stageProfiles ? stageNames.at(-1) : "Провайдер"} <code>{reviewProviderNames[profile.provider] ?? profile.provider}</code></span>}
                  <span>Модель <code>{profile.model || "по умолчанию в bb"}</code></span>
                  <span>Уровень рассуждения <code>{profile.effort ?? "задаёт модель"}</code></span>
                  {profile.service_tier && <span>Скорость <code>Fast</code></span>}
                </> : revision ? "Модель и уровень рассуждения для этой версии не записаны." : api.reviewProviders ? "Модель и уровень рассуждения будут указаны в отчёте ревью." : "Модель и уровень рассуждения из настроек Codex."}
                </div>
                {stageProfiles && <details className="task-details review-stage-profiles"><DisclosureSummary>Модели по этапам</DisclosureSummary>
                  <ul>{stageNames.map((name, index) => <li key={name}>{name} · {executionLabel(stageProfiles[index])}</li>)}</ul>
                </details>}
                {revision?.additional_review?.profile && <p className="review-context">Последний поиск замечаний · {executionLabel(revision.additional_review.profile)}</p>}
                {prepFailure && <section className="review-failure alert" role="alert">
                  <div><strong>{prepFailure.title}</strong><p>{prepFailure.detail}</p></div>
                  <div className="form-actions">
                    <button className="button primary" type="button" disabled={Boolean(busy)} onClick={() => void askAgent()}>{immersion ? "Продолжить погружение" : prepFailure.resume ? "Продолжить ревью" : "Повторить ревью"}</button>
                    <button className="button" type="button" aria-haspopup="dialog" onClick={() => setEditingExecution(review.id)}>
                      {api.reviewProviders ? "Сменить провайдера" : "Сменить модель"}
                    </button>
                    {!revision && <button className="button" type="button" onClick={() => setEditingTask(review.id)}>{immersion ? "Изменить контекст" : "Изменить ТЗ"}</button>}
                  </div>
                </section>}
                {revision?.check && <Signal tone={revision.check.exit_code === 0 ? "good" : "error"}>
                  {revision.check.exit_code === 0 ? "Команда проверки прошла" : "Команда проверки завершилась ошибкой"} · {revision.check.command}
                </Signal>}
                {revision && <details className="reading-text" open={immersion || undefined}>
                  <DisclosureSummary>{immersion ? "Как устроены изменения" : "Сводка ревью"}</DisclosureSummary>
                  <p>{revision.report.summary}</p>
                  {revision.report.acceptance_limit && <p><strong>Ограничение приёмки</strong><br />{revision.report.acceptance_limit}</p>}
                </details>}
                {review.task_instruction && <details className="task-details"><DisclosureSummary>{immersion ? "Запрос к источнику задач" : "Инструкция получения ТЗ"}</DisclosureSummary>
                  <p>{review.task_instruction}</p></details>}
                {review.task && (review.task_instruction || review.task.includes("\n")) && <details className="task-details">
                  <DisclosureSummary>{immersion ? "Задачи для погружения" : review.task_instruction ? "Полученное ТЗ" : "Контекст ревью"}</DisclosureSummary>
                  <TaskMarkdown content={review.task} className="review-task-markdown" />
                </details>}
                {editingTask === review.id && !revision && <EditReviewTask key={review.id} initial={review.task_instruction ?? review.task}
                  instruction={Boolean(review.task_instruction)} immersion={immersion} disabled={Boolean(busy)} onCancel={() => setEditingTask(undefined)}
                  onSave={(task, instruction) => void updateReviewTask(task, instruction)} />}
                {revision && !historical && <div className="form-actions review-actions">
                  {!prepFailure && <button className="button primary" type="button" disabled={Boolean(busy)} onClick={() => void askAgent()}>{immersion ? "Обновить разбор" : "Проверить после правок"}</button>}
                  {!immersion && <button className="button" type="button" disabled={Boolean(busy)} onClick={() => void findMoreIssues()}>Найти ещё проблемы</button>}
                </div>}
              </section>

              {revision && requirement ? (
                <>
                  <div className="view-tabs" aria-label="Представление" ref={tabsBar}>
                    {visibleTabs.map((name) => (
                      <button key={name} type="button" aria-pressed={tab === name} onClick={() => openTab(name)}>
                        {immersion && name === "trace" ? "Обзор" : tabs[name]}{name === "quality" && Boolean(revision.layers?.quality?.findings.length) && <span>{revision.layers?.quality?.findings.length}</span>}{name === "issues" && pendingFindings > 0 && <span>{pendingFindings}</span>}
                      </button>
                    ))}
                  </div>
                  {findingTab && preparation.error && <div className="alert" role="alert">
                    <span>Не удалось загрузить оценки замечаний. {preparation.error}</span> <button className="button" onClick={preparation.retry}>Повторить загрузку</button>
                  </div>}
                  {(tab === "tests" || tab === "quality") && handoffStatus && <small role="status">{handoffStatus}</small>}
                  {tab === "quality" ? <QualityReview revision={revision} rows={rows} onOpen={openReportBlock}
                    renderTransfer={index => {
                      const note = sourceFinding(rows, revision, `quality/${index}`);
                      const transfer = findingTransfer(note);
                      return (note || transfer) && <div className="form-actions">
                        {note && <button className="button" type="button" onClick={() => openFinding(note.index)}>К замечанию <Icon name="navigate" /></button>}
                        {transfer}
                      </div>;
                    }} /> : tab === "trace" ? <Trace rows={requirements} results={results} findings={rows} immersion={immersion} attentionOnly={attentionOnly} onFilter={setAttentionOnly} actions={layerActions} revision={revision} onOpen={openDetail} onFinding={openFinding} /> : tab === "issues" ?
                    <ReviewIssues key={revisionKey} views={findingViews.current} review={review} revision={revision} rows={rows} historical={historical} onLatest={() => { setVersion(""); setBlockId(""); }}
                    busy={Boolean(busy)} preparation={preparation} taskLabel={taskLabel} handoffStatus={handoffStatus} ask={askReviewer} onRetry={(key) => void overhead.retry(key)}
                    onDecide={decideFinding} chatDiscussion={Boolean(onHandoff)} onOpen={(task, copy, accept) => void openTask(task, copy, accept)}
                    onRequirement={showRequirement} onBlock={openReportBlock} onQuality={openQuality} /> : <section className="tab-content" aria-label={tabs[tab]}>
                    <button type="button" className="requirement-context" onClick={() => showRequirement(requirement.id)}>
                      <small>{immersion ? "К обзору темы" : `К требованию ${requirement.id}`} <Icon name="navigate" /></small><strong>{requirement.text}</strong>
                    </button>
                    {tab === "behavior" ? (
                      <Behavior key={revision.id} results={results} steps={steps} allSteps={revision.report.steps} selected={block?.id ?? ""}
                        onSelect={(id) => {
                          const target = revision.report.steps.find((s) => s.id === id);
                          if (target) openDetail(target.requirement, "behavior", id);
                        }} />
                    ) : (
                      <ul className="card-list">
                        {(tab === "decisions" ? decisions : scenarios).map(item => {
                          const badges = results.get(item.id) ?? [];
                          const scenario = "gap" in item ? item : undefined;
                          const linked = scenario?.decisions?.length ? revision.report.decisions.filter(d => scenario.decisions?.includes(d.id)) : [];
                          const showGap = scenario ? scenarioGapSupported(scenario, revision) : false;
                          const gapNote = scenario && showGap ? sourceFinding(rows, revision, `gap/${scenario.id}`) : undefined;
                          const gapAction = showGap ? findingTransfer(gapNote) : null;
                          const testNotes = scenario ? testFindingNotes(rows, revision, scenario) : [];
                          return <li key={item.id} className={scenario ? "scenario-card" : undefined}>
                            <button type="button" data-report-block={item.id} aria-pressed={block?.id === item.id} className={block?.id === item.id ? "selected" : ""}
                              title={scenario ? block?.id === item.id ? "Закрыть инспектор сценария" : "Открыть сценарий в инспекторе" : undefined}
                              onClick={() => {
                                if (scenario && block?.id === item.id) setBlockId("");
                                else { setBlockId(item.id); revealInspector(); }
                              }}>
                              <small>{blockName(item)} {item.id}</small><strong>{item.title}</strong>
                              {!immersion && <span className="block-results">{badges.length ? badges.map(r =>
                                <Signal key={r.label} tone={r.tone}>{r.label}</Signal>) : <Signal tone="unknown">Нет оценки</Signal>}</span>}
                            </button>
                            {scenario && <div className="scenario-body">
                              <BlockDetails block={scenario} showGap={showGap} gapAction={(gapNote || gapAction) && <div className="form-actions"><FindingStatus row={gapNote} />{gapAction}</div>} gapLink={gapNote && <button className="trace-problem-link" type="button" onClick={() => openFinding(gapNote.index)}>
                                <span>{gapNote.title}</span><Icon name="navigate" /></button>} />
                              {testNotes.map(finding => <div key={finding.index} className="issue-heading finding-heading">
                                <button className="trace-problem-link" type="button" onClick={() => openFinding(finding.index)}><span>{finding.title}</span><Icon name="navigate" /></button>
                                <FindingStatus row={finding} />
                                {findingTransfer(finding)}
                              </div>)}
                              {!historical && !gapNote && !gapAction && !testNotes.length && <div className="form-actions">
                                <button type="button" className="button" disabled={Boolean(busy)} onClick={() => openBlockComment(scenario.id)}>Оставить замечание</button>
                              </div>}
                              {scenario.anchors.length > 0 && <details className="trace-links"><DisclosureSummary>Источники сценария · {scenario.anchors.length}</DisclosureSummary>
                                <Sources revision={revision} anchors={scenario.anchors} /></details>}
                              {linked.length > 0 && <div className="scenario-decisions"><small>Связанные решения</small>
                                {linked.map(d => <button key={d.id} type="button" onClick={() => openDetail(decisions.some(other => other.id === d.id) ? requirement.id : d.requirement, "decisions", d.id)}>
                                  <span>{d.id} · {d.title}</span><Icon name="navigate" /></button>)}</div>}
                            </div>}
                          </li>;
                        })}
                        {(tab === "decisions" ? decisions : scenarios).length === 0 && <li className="empty-note">{tab === "decisions" ? "В этой версии к требованию не привязаны решения." : "В этой версии к требованию не привязаны тестовые сценарии."}</li>}
                      </ul>
                    )}
                    {tab === "decisions" && revision.layers && block && "reason" in block &&
                      <DecisionMap results={results} revision={revision} decision={block} actions={layerActions} linkedNotes={linkedNotes} onOpen={openDetail} onRequirement={showRequirement} immersion={immersion} />}
                  </section>}
                  {!immersion && review.mode !== "commits" && <section className="verification">
                    <div className="section-line">
                      <div><h2>Запуск проверки</h2><p className="quiet">
                        {revision.check ? `${revision.check.command} · ${revision.check.local ? "локально" : "в песочнице"} · код выхода ${revision.check.exit_code}`
                          : review.check_command ? `${review.check_command} · ещё не запускалась` : "Команда не задана"}
                      </p></div>
                      {revision.check && <Signal tone={revision.check.exit_code === 0 ? "good" : "error"}>
                        {revision.check.exit_code === 0 ? "Команда прошла" : "Команда завершилась с ошибкой"}
                      </Signal>}
                      {review.check_command && !historical && <div className="form-actions check-actions">
                        {!api.reviewProviders && <button className="button" type="button" disabled={Boolean(busy)} onClick={() => void runCheck(false)}>Запустить в песочнице</button>}
                        <button className="button" type="button" disabled={Boolean(busy)} onClick={() => void runCheck(true)}>Запустить локально</button>
                      </div>}
                    </div>
                    {revision.check && <details><DisclosureSummary>Вывод команды</DisclosureSummary>
                      <pre tabIndex={0} aria-label="Вывод команды проверки">{[revision.check.stdout, revision.check.stderr].filter(Boolean).join("\n") || "Команда не вывела текст."}</pre>
                    </details>}
                  </section>}
                  <section className="delivery">
                    <h2>Изменения</h2>
                    <p className="quiet">{review.mode === "commits" ? "Репозиторий" : "Рабочая копия"}: <span className="path">{review.worktree}</span></p>
                    {revision.files.length ? <details><DisclosureSummary>Изменённые файлы ({revision.files.length})</DisclosureSummary>
                      <ul className="file-list">{revision.files.map((file) => <li key={file}>{file}</li>)}</ul>
                    </details> : <p className="quiet">В снимке нет изменений относительно базы.</p>}
                  </section>
                </>
              ) : !busy && !prepFailure && editingTask !== review.id && <div className="empty-review">
                <p>{immersion ? "Агент объяснит, как работают изменения в выбранном снимке." : review.error ? "Ревью остановилось. Можно повторить проверку в этой сессии." : "Агент проверит существующие изменения по заданному контексту."}</p>
                <div className="form-actions">
                  <button className="button primary" type="button" onClick={() => void askAgent()}>{immersion ? review.error ? "Повторить погружение" : "Начать погружение" : review.error ? "Повторить ревью" : "Начать ревью"}</button>
                  <button className="button" type="button" onClick={() => setEditingTask(review.id)}>{immersion ? "Изменить контекст" : "Изменить ТЗ"}</button>
                </div>
              </div>}
            </>
          ) : <section className="empty-review">
            <h1>Сессии ревью</h1>
            <p>Создайте сессию, чтобы разобрать изменения в проекте.</p>
            <button className="button primary" type="button" disabled={Boolean(busy)} onClick={newReview}>Создать сессию ревью</button>
          </section>}
        </main>

        {block && revision && review && !formVisible && !overview && (
          <ReviewPanel side="inspector">
            <header className="inspector-intro" tabIndex={-1}><h2>Инспектор</h2>
            <small className="quiet">{blockName(block)} {block.id}</small>
            <h3>{blockTitle(block)}</h3></header>
            {!("gap" in block) && <div className="block-description"><BlockDetails block={block} /></div>}
            {!immersion && !historical && <div className="trace-actions"><button type="button"
              disabled={Boolean(busy)} onClick={() => openBlockComment(block.id)}>{comment.text ? "Продолжить черновик" : "Оставить замечание"}</button></div>}
            {!immersion && "reason" in block && <Discussion reviewId={review.id} key={revision.id + block.id} revision={revision} target={"decision/" + block.id}
              historical={historical} busy={Boolean(busy)} chat={Boolean(onHandoff)} ask={askReviewer} />}
            {revision.layers && <>
              {"reason" in block && <p className="quiet">Основание · {{ documented: "указано в источнике", inferred: "предположение агента", unknown: "мотив неизвестен" }[block.reason_origin ?? "unknown"]}</p>}
              {"reason" in block && block.reason_origin === "documented" && block.reason_anchors?.length ? <details className="layer-intent">
                <DisclosureSummary>Источник обоснования</DisclosureSummary><Sources revision={revision} anchors={block.reason_anchors} />
              </details> : null}
              {!("reason" in block) && <div className="layer-neighbors"><LayerLinks revision={revision}
                blocks={new Set([block.id])} actions={layerActions} linkedNotes={linkedNotes} showQuestions={!("implementation" in block)} /></div>}
            </>}
            {!immersion && <section>
              <h4>{revision.focus?.["decision/" + block.id]?.length ? "Первичная проверка избыточности" : "Проверка избыточности"}</h4>
              <FindingStatus row={sourceFinding(rows, revision, `overhead/${block.id}`)} />
              {overhead.error && <p className="warning">{overhead.error}</p>}
              <OverheadComment note={overheadNote} onRetry={() => void overhead.retry(block.id)} />
            </section>}
            {!immersion && <QualityLinks revision={revision} block={block.id} rows={rows} onOpen={openQuality} />}
            {!("gap" in block) && <section><h4>Связи с реализацией</h4><Sources revision={revision} anchors={block.anchors} /></section>}
            {!immersion && <section>
              <h4>Замечания</h4>
              {inspectorNotes.length > 0 && <ul className="block-feedback">
                {inspectorNotes.map(finding => <li key={finding.index}><button type="button" className="trace-problem-link" onClick={() => openFinding(finding.index)}>
                  <span>{finding.title}</span> <Icon name="navigate" /></button><FindingStatus row={finding} /></li>)}
              </ul>}
              {historical && comment.text && <div className="feedback"><small>Черновик замечания · {block.id}</small><p>{comment.text}</p></div>}
              {!historical && <form className="comment-form" onSubmit={(event) => {
                event.preventDefault();
                if (!busy && comment.text.trim()) void saveFeedback({ revision: revision.id, block: block.id, text: comment.text.trim() }, comment.clearSubmitted);
              }}>
                <label htmlFor="comment">{comment.text ? "Черновик замечания" : "Замечание"} · {block.id}</label>
                <textarea id="comment" rows={3} value={comment.text} onChange={(event) => comment.set(event.target.value)}
                  placeholder="Что уточнить или изменить?" maxLength={5000} disabled={Boolean(busy)} />
                <div className="form-actions">
                  <button type="submit" className="button" disabled={Boolean(busy) || !comment.text.trim()}>Сохранить замечание</button>
                  <button type="button" className="button" onClick={() => openTab("issues")}>Разобрать замечания</button>
                </div>
              </form>}
            </section>}
          </ReviewPanel>
        )}
      </div>}
    </div>
  );
}
