import { byPriority, scenarioGapSupported, unconfirmedCoverage } from "./results";
import { blockTitle } from "./block";
import { Discussion, type AskReviewer } from "./discussion";
import { ReadingText, Signal, blockName, clarificationLabel, findingSignal, lastClarification, outsideScopeLabel, unclearScopeLabel, type Tone } from "./signals";
import { DisclosureSummary, Icon } from "./icons";
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Anchor, Block, FindingDecision, OverheadNote, Review, Revision, Scenario } from "./model";
import { Sources } from "./sources";
import { taskPrompt, type ReviewTask } from "./task";

const scopeLabels = { within: "В рамках ТЗ", outside: "За рамками ТЗ", unclear: "Границы неясны" };
const costLabels = { proportionate: "Затраты оправданы", excessive: "Есть избыточность", unclear: "Недостаточно данных" };
const recheckLabels = { fixed: "Исправление подтверждено", open: "Проблема осталась", unverified: "Недостаточно доказательств" };
const findingStatuses = {
  fixed: "Исправлено", skipped: "Пропущено", accepted: "Подтверждено",
  outside: "Вне задания", unclear: "Ждёт уточнения", pending: "Без решения",
};

export type FindingListView = { filter: "pending" | "selected" | "skipped" | "fixed" | "all"; query: string; lastIndex?: number };

function TaskText({ task }: { task: () => ReviewTask }) {
  const [open, setOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const text = open ? taskPrompt(task()) : "";
  return <details className="task-preview" onToggle={e => setOpen(e.currentTarget.open)}>
    <DisclosureSummary>Текст для передачи</DisclosureSummary>
    {open && <>
      <div className="form-actions">
        <button type="button" className="button" onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopyStatus("Скопировано в буфер обмена");
          } catch {
            setCopyStatus("Не удалось скопировать. Выделите текст вручную.");
          }
        }}>Скопировать</button>
        <small role="status">{copyStatus}</small>
      </div>
      <pre tabIndex={0} aria-label="Текст задания">{text}</pre>
    </>}
  </details>;
}

export function reviewIssues(review: Review, revision: Revision) {
  const version = review.revisions.findIndex((item) => item.id === revision.id);
  const results = new Map(revision.report.rechecks?.map((item) => [item.note, item]));
  const saved = review.feedback.map((note, index) => {
    const origin = review.revisions.findIndex((item) => item.id === note.revision);
    const latestDecision = review.revisions.slice(origin, version + 1).reverse().find((r) => r.decisions?.[index])?.decisions?.[index];
    const choice = revision.decisions?.[index] ?? (latestDecision?.status === "rejected" ? latestDecision : undefined);
    const check = revision.focus?.["note/" + index]?.filter(turn => turn.recheck).at(-1);
    const result = check ? { note: index + 1, status: check.verdict === "fixed" ? "fixed" as const : check.verdict === "keep" ? "open" as const : "unverified" as const, explanation: check.reasoning, anchors: [] } : results.get(index + 1);
    return { note, index, origin, decision: choice?.status, comment: choice?.comment ?? "", result, check };
  }).filter((item) => item.origin >= 0 && item.origin <= version);
  return { saved };
}

export function findingRows(review: Review, revision: Revision, issues: ReturnType<typeof reviewIssues>, notes: OverheadNote[]) {
  const jobs = new Map(notes.map((note) => [note.block, note]));
  const canonical = new Map<number, number>();
  const { requirements, decisions, steps, scenarios } = revision.report;
  const currentBlocks = new Map([...requirements, ...decisions, ...steps, ...scenarios].map(block => [block.id, block]));
  const rows = issues.saved.map((row) => {
    const { note, index, origin, result } = row;
    const source = review.revisions[origin];
    const report = source.report;
    const block = [...report.requirements, ...report.decisions, ...report.steps, ...report.scenarios].find(b => b.id === note.block);
    const finding = note.finding === undefined ? undefined : source.additional_review?.findings[note.finding];
    const [kindOfSource, sourceIndex] = note.source_key?.split("/", 2) ?? [];
    const risk = kindOfSource === "risk" ? source.layers?.risks[Number(sourceIndex)] : undefined;
    const quality = kindOfSource === "quality" ? source.layers?.quality?.findings[Number(sourceIndex)] : undefined;
    const requirement = report.requirements.find(item => item.id === (block && ("requirement" in block ? block.requirement : block.id)));
    const criterion = source.layers?.intent.find(item => item.id === requirement?.id)?.criterion;
    const currentRequirement = requirements.find(item => item.id === requirement?.id);
    const relatedBlock = currentBlocks.get(note.block);
    const qualityIndex = quality && source.id === revision.id ? Number(sourceIndex) : -1;
    const title = finding?.title ?? risk?.condition ?? quality?.observation ?? note.text.split("\n")[0];
    const reason = finding?.explanation ?? risk?.consequence ?? quality?.consequence ?? note.text.split("\n").slice(1).join("\n").trim();
    const kind = finding?.kind ?? risk?.kind ?? (risk ? "risk" : undefined);
    const clarification = lastClarification(revision, index);
    const job = jobs.get(`@note/${index}`);
    const signal = findingSignal(kind, finding?.anchors ?? risk?.anchors ?? [], source, clarification, job?.assessment?.scope);
    const needsClarification = signal.label === clarificationLabel || signal.label === unclearScopeLabel;
    const duplicateOf = canonical.get((job?.assessment?.duplicate_of ?? 0) - 1);
    canonical.set(index, duplicateOf ?? index);
    const outsideScope = job?.assessment?.scope === "outside";
    const blockedFromTask = needsClarification || outsideScope || duplicateOf !== undefined;
    let tone: Tone = "unknown";
    let label: string | undefined;
    if (result?.status === "fixed") { tone = "good"; label = "Исправлено"; }
    else if (outsideScope && clarification?.verdict !== "withdraw") label = outsideScopeLabel;
    else if (result?.status === "unverified") label = "Нужна перепроверка";
    else if (finding || risk || clarification || needsClarification) ({tone, label} = signal);
    else if (quality) tone = quality.category === "scope" ? "risk" : "recommendation";
    else if (block && "gap" in block && kindOfSource === "gap") {
      if (scenarioGapSupported(block, source)) { tone = "risk"; label = "Пробел покрытия"; }
      else label = unconfirmedCoverage;
    }
    else if (kindOfSource === "overhead") tone = "recommendation";
    const originalAnchors = note.anchors?.length ? note.anchors : finding?.anchors ?? risk?.anchors ?? block?.anchors ?? [];
    const anchors = result?.anchors.length ? result.anchors : note.revision === revision.id ? originalAnchors : [];
    const taskTitle = finding?.title ?? (block ? ("title" in block ? block.title : block.text) : note.block || title);
    const evidenceInDetails = source.id === revision.id && (qualityIndex >= 0 || (relatedBlock && !finding && !risk
      && (!note.anchors?.length || kindOfSource === "gap")));
    const status: keyof typeof findingStatuses = result?.status === "fixed" ? "fixed" : row.decision === "rejected" ? "skipped"
      : outsideScope ? "outside" : needsClarification ? "unclear" : row.decision === "accepted" ? "accepted" : "pending";
    return { ...row, title, reason, taskTitle, tone, label, block, requirement, criterion, currentRequirement, relatedBlock, qualityIndex,
      evidenceInDetails, anchors, originalAnchors, needsClarification, outsideScope, duplicateOf, status,
      blockedFromTask, canClarify: kind === "error" || needsClarification || outsideScope || Boolean(clarification), job };
  });
  const byIndex = new Map(rows.map(row => [row.index, row]));
  for (const row of rows) {
    if (row.duplicateOf === undefined) continue;
    const original = byIndex.get(row.duplicateOf);
    if (!original) continue;
    row.status = original.status;
    if (original.qualityIndex < 0) original.qualityIndex = row.qualityIndex;
  }
  return rows;
}

export type FindingRow = ReturnType<typeof findingRows>[number];

export function FindingStatus({ row }: { row?: FindingRow }) {
  if (!row) return null;
  return <small className="finding-status" data-status={row.status}>{findingStatuses[row.status]}</small>;
}

export function sourceFinding(rows: FindingRow[], revision: Revision, key: string) {
  return rows.find(row => row.note.revision === revision.id && row.note.source_key === key);
}

export function findingPending(row: FindingRow) {
  return row.duplicateOf === undefined && row.result?.status !== "fixed" && (!row.decision || (row.decision === "accepted" && row.blockedFromTask));
}

export function testFindingNotes(rows: FindingRow[], revision: Revision, scenario: Scenario) {
  const gap = sourceFinding(rows, revision, `gap/${scenario.id}`);
  const gapId = gap?.duplicateOf ?? gap?.index;
  return [...new Map(rows.filter(row => row.note.block === scenario.id && row.result?.status !== "fixed"
    && (row.duplicateOf ?? row.index) !== gapId).map(row => [row.duplicateOf ?? row.index, row])).values()];
}

export type FindingPreparation = { pending: boolean; error?: string; retry: () => void };

function assessmentError(message?: string) {
  return message?.split(/<(!DOCTYPE|html)\b/i)[0].trim();
}

export function FindingTransfer({ row, busy, preparation, onSend, onRetry }: {
  preparation: FindingPreparation;
  row?: FindingRow; busy: boolean; onSend: (row: FindingRow) => void; onRetry: (key: string) => void;
}) {
  const hintId = useId();
  if (row?.outsideScope) return <Signal tone="unknown">{outsideScopeLabel}</Signal>;
  const job = row?.job;
  const failure = job?.state === "failed";
  const paused = job?.state === "paused";
  const pending = !busy && !row?.needsClarification && !job?.assessment && !failure
    && (job?.state === "running" || job?.state === "queued" || preparation.pending);
  const hint = busy ? "" : row?.needsClarification ? "Уточните вердикт у агента." : job?.assessment ? "" : failure ? "Оценка замечания не удалась."
    : paused ? "Оценка остановлена."
    : job?.state === "running" ? "Оцениваем правку…" : job?.state === "queued" ? "Оценка в очереди."
    : preparation.error ? "Не удалось загрузить оценку замечания." : preparation.pending ? "Подготавливаем оценку замечания…" : "Оценка замечания ещё не запущена.";
  const reason = failure && !busy ? assessmentError(job.comment ?? undefined) : undefined;
  const canPrepare = !busy && !job?.assessment && !failure && !paused && !pending && !row?.needsClarification;
  return <div className="finding-transfer">
    <button type="button" className="button" disabled={busy || Boolean(hint)}
      aria-describedby={hint ? hintId : undefined} onClick={() => { if (row) onSend(row); }}>
      <Icon name="navigate" /><span>{row?.decision === "accepted" ? "Передать на исправление" : "Подтвердить и передать"}</span>
    </button>
    {hint && <small className="quiet finding-assessment-status" id={hintId} role="status">
      {pending && <i className="spinner" aria-hidden="true" />}<span>{hint}</span>
    </small>}
    {reason && <small className="quiet">{reason}</small>}
    {failure && !busy && <button type="button" className="button" onClick={() => onRetry(job.block)}>Повторить оценку</button>}
    {canPrepare && <button type="button" className="button" onClick={preparation.retry}>{preparation.error ? "Повторить загрузку" : "Запустить оценку"}</button>}
  </div>;
}

function FindingActions({ split, children }: { split?: boolean; children: (close: () => void) => ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const close = () => {
    if (menu.current) menu.current.open = false;
    trigger.current?.focus();
  };
  return <details ref={menu} className={split ? "finding-action-menu split" : "finding-action-menu"} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }} onKeyDown={event => {
    if (event.key === "Escape" && event.currentTarget.open) { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <summary ref={trigger} className={split ? "button primary" : "button"} aria-label={split ? "Способы подтверждения" : "Действия с замечанием"}>
      <Icon name={split ? "chevron" : "more"} />
    </summary>
    <div className="finding-action-options">{children(close)}</div>
  </details>;
}

export function findingsTask(review: Review, revision: Revision, items: ReturnType<typeof findingRows>, single = false): ReviewTask {
  const verified = (a: Anchor) => revision.sources.some((s) => s.verified && s.anchor.path === a.path && s.anchor.line === a.line);
  return {
    review, revision, single, id: single ? `finding-${items[0].index}` : "accepted-" + items.map((r) => r.index).join("-"),
    title: single ? items[0].taskTitle : "Принятые находки",
    selected: Object.fromEntries(items.map((r) => [r.index, r.comment])),
    text: ["Выполни только перечисленные пункты и меняй лишь то, что необходимо для текущего ТЗ или прямой регрессии из diff. Оставь попутные исправления и рефакторинг для отдельной задачи.",
      ...items.map(({ index, note, taskTitle, job, anchors, result, comment }, i) => {
        const a = job!.assessment!;
        return [`${i + 1}. ${taskTitle}`, note.text, result?.explanation,
          ...["decision/" + note.block, "note/" + index].flatMap(key => (revision.focus?.[key] ?? []).slice(-1).map(t =>
            [t.message && "Аргумент инженера: " + t.message, "Заключение проверки: " + t.reasoning].filter(Boolean).join("\n"))),
          comment && `Указание инженера: ${comment}`,
          `${scopeLabels[a.scope]}. ${a.scope_reason}`, `${costLabels[a.cost]}. ${a.cost_reason}`,
          `Рекомендация проверяющего: ${a.next_step}`, ...anchors.filter(verified).map((s) => `${s.path}:${s.line}`)].filter(Boolean).join("\n");
      })].join("\n\n"), anchors: [],
  };
}

export function ReviewIssues({ review, revision, rows: allRows, historical, busy, preparation, taskLabel, handoffStatus, onOpen, chatDiscussion, onDecide, onRetry, onLatest, ask, views, onRequirement, onBlock, onQuality }: {
  views: Map<string, FindingListView>;
  review: Review; revision: Revision; rows: FindingRow[]; historical: boolean; busy: boolean; taskLabel: string; handoffStatus: string;
  preparation: FindingPreparation;
  ask: AskReviewer; onLatest: () => void; onDecide: (index: number, decision: FindingDecision, comment: string) => Promise<boolean>; onRetry: (key: string) => void;
  chatDiscussion: boolean;
  onOpen: (task: ReviewTask, copy?: boolean, acceptSingle?: boolean) => void;
  onRequirement: (id: string) => void;
  onBlock: (block: Block) => void;
  onQuality: (index: number) => void;
}) {
  const rows = allRows.filter(row => row.duplicateOf === undefined);
  const viewKey = JSON.stringify([review.id, revision.id]);
  const previous = views.get(viewKey);
  const [filter, setFilter] = useState<FindingListView["filter"]>(previous?.filter ?? (historical ? "all" : "pending"));
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [editing, setEditing] = useState<number>();
  const [query, setQuery] = useState(previous?.query ?? "");
  const [lastIndex, setLastIndex] = useState(previous?.lastIndex);
  const resumeIndex = useRef(lastIndex);
  const panel = useRef<HTMLElement>(null);
  const [receipt, setReceipt] = useState<{ index: number; position: number; decision: FindingDecision; ok: boolean; unchanged: boolean; filter: FindingListView["filter"]; query: string }>();
  useEffect(() => {
    views.set(viewKey, { filter, query, lastIndex });
  }, [views, viewKey, filter, query, lastIndex]);
  const term = query.trim().toLowerCase();
  const selected = rows.filter(row => row.decision === "accepted" && row.result?.status !== "fixed" && !row.blockedFromTask);
  const skipped = rows.filter(row => row.decision === "rejected" && row.result?.status !== "fixed");
  const assessed = selected.filter(row => row.job?.assessment).length;
  const ready = selected.length > 0 && assessed === selected.length;
  const fixed = rows.filter(row => row.result?.status === "fixed");
  const groups = { selected, skipped, fixed, all: rows, pending: rows.filter(findingPending) };
  const closed = (r: typeof rows[number]) => Number(r.decision === "rejected" || r.result?.status === "fixed");
  const matchesSearch = ({title, note, comment, block, anchors, originalAnchors, result, check}: typeof rows[number]) => {
    if (!term) return true;
    const paths = [...anchors, ...originalAnchors, ...block?.anchors ?? [], ...(check?.sources ?? []).map(s => s.anchor)];
    return [title, note.text, comment, result?.explanation, block && `${blockName(block)} ${block.id} ${blockTitle(block)}`,
      ...paths.map(a => `${a.path}:${a.line}`)].some(value => value?.toLowerCase().includes(term));
  };
  const filtered = groups[filter];
  const visible = filtered.filter(matchesSearch).sort((a,b) => closed(a) - closed(b) || byPriority(a.tone,b.tone));
  const lastFinding = visible.find(row => row.index === resumeIndex.current);
  function focusCard(index: number) {
    const card = panel.current?.querySelector<HTMLElement>(`[data-finding-index="${index}"]`);
    if (!card) return;
    const handoff = panel.current?.querySelector<HTMLElement>(".issue-handoff");
    card.style.scrollMarginBlockStart = handoff && getComputedStyle(handoff).position === "sticky" ? `calc(${handoff.offsetHeight}px + .75rem)` : "";
    card.focus({preventScroll: true});
    card.scrollIntoView({block: "start"});
  }
  function openEditor(index: number) {
    setEditing(index);
    requestAnimationFrame(() => panel.current?.querySelector<HTMLTextAreaElement>(`[data-finding-index="${index}"] .finding-decision > label > textarea`)?.focus());
  }
  function closeEditor(index: number) {
    setEditing(current => current === index ? undefined : current);
    setDrafts(current => {
      const next = { ...current };
      delete next[index];
      return next;
    });
  }
  async function decide(row: typeof rows[number], decision: FindingDecision, position: number) {
    const trigger = document.activeElement;
    const ok = await onDecide(row.index, decision, drafts[row.index] ?? row.comment);
    if (ok) closeEditor(row.index);
    setReceipt({index: row.index, position, decision, ok, unchanged: row.decision === decision, filter, query});
    requestAnimationFrame(() => {
      if (document.activeElement === trigger || document.activeElement === document.body)
        panel.current?.querySelector<HTMLElement>(".decision-receipt")?.focus();
    });
  }
  const receiptRow = receipt && receipt.filter === filter && receipt.query === query && rows.find(r => r.index === receipt.index);
  const notice = receipt && receiptRow && <div className="decision-receipt" tabIndex={-1}>
    <span role="status"><strong>{!receipt.ok ? "Не удалось сохранить выбор" : receipt.unchanged ? "Комментарий сохранён" : receipt.decision === "accepted" ? "Добавлено в задание" : "Замечание пропущено"}</strong>{receiptRow.title}</span>
    {receipt.ok && <button className="button" onClick={() => {
      setFilter(receiptRow.result?.status === "fixed" ? "fixed" : receiptRow.decision === "accepted" ? "selected" : receiptRow.decision === "rejected" ? "skipped" : "all");
      if (!matchesSearch(receiptRow)) setQuery("");
      setReceipt(undefined);
      requestAnimationFrame(() => focusCard(receiptRow.index));
    }}>Открыть карточку</button>}
  </div>;
  function makeTask(row?: typeof rows[number]) {
    return findingsTask(review, revision, row ? [row] : selected, Boolean(row));
  }

  return <section className="issue-panel" aria-label="Замечания к ревью" ref={panel}>
    <header className="triage-heading"><h2>Разбор замечаний</h2>
      {historical ? <div className="form-actions"><span>Это сохранённая версия. Решения принимаются в последней версии.</span>
        <button className="button" onClick={onLatest}>Открыть последнюю версию</button></div>
        : <p className="quiet">Подтвердите замечание, чтобы включить его в задание, или пропустите.</p>}
      <div className="issue-filter" role="group" aria-label="Отбор замечаний">
        <button aria-pressed={filter === "pending"} onClick={() => setFilter("pending")}>Без решения · {groups.pending.length}</button>
        <button aria-pressed={filter === "selected"} onClick={() => setFilter("selected")}>В задании · {selected.length}</button>
        <button aria-pressed={filter === "skipped"} onClick={() => setFilter("skipped")}>Пропущены · {skipped.length}</button>
        {(fixed.length > 0 || filter === "fixed") && <button aria-pressed={filter === "fixed"} onClick={() => setFilter("fixed")}>Исправлены · {fixed.length}</button>}
        <button aria-pressed={filter === "all"} onClick={() => setFilter("all")}>Все · {rows.length}</button>
      </div>
      {rows.length > 0 && <div className="finding-search"><label className="branch-search">
        <Icon name="search" /><input type="search" aria-label="Поиск замечаний по тексту, блоку или файлу"
          placeholder="Текст, блок или файл…" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === "Escape") setQuery(""); }} />
      </label>{term && <small role="status">Найдено · {visible.length} из {filtered.length}</small>}</div>}
      {lastFinding && visible.length > 1 && <button type="button" className="resume-finding"
        onClick={() => focusCard(lastFinding.index)}><Icon name="history" /><span>Вернуться к замечанию</span><strong>{lastFinding.title}</strong></button>}
    </header>
    {!historical && selected.length > 0 && <section className="issue-handoff" aria-label="Передача подтверждённых замечаний">
      <div className="form-actions"><strong>Задание на исправление</strong>
        <button type="button" className="button primary" disabled={busy || !ready} onClick={() => onOpen(makeTask())}>{taskLabel} · {selected.length}</button>
      </div>
      <details className="handoff-contents"><DisclosureSummary>Состав задания · {selected.length}</DisclosureSummary>
        <ol>{selected.map(row => <li key={row.index}>
          <button type="button" className="handoff-link" aria-label={`Открыть замечание: ${row.title}`}
            onClick={e => {
              e.currentTarget.closest<HTMLDetailsElement>(".handoff-contents")!.open = false;
              setFilter("selected");
              if (!matchesSearch(row)) setQuery("");
              requestAnimationFrame(() => focusCard(row.index));
            }}><span>{row.title}</span><Icon name="navigate" /></button>
          {row.comment && <p><span>Указание инженера</span> {row.comment}</p>}
          {!row.job?.assessment && (row.job?.state === "failed" ? <button type="button" className="button" disabled={busy}
            onClick={() => onRetry(`@note/${row.index}`)}>Повторить оценку</button> : <small>{row.job?.state === "paused" ? "Оценка остановлена" : "Ожидает оценки"}</small>)}
        </li>)}</ol>
        {ready && <TaskText task={() => makeTask()} />}
      </details>
      {!ready && <small className="quiet">Оценено для передачи · {assessed} из {selected.length}</small>}
      {filter === "selected" && term && visible.length < selected.length && <small className="quiet">В списке по запросу · {visible.length}. В задании · {selected.length}.</small>}
      {handoffStatus && <small role="status">{handoffStatus}</small>}
    </section>}
    {revision.changes_since_previous != null && <details className="issue-delta"><DisclosureSummary>Изменения с прошлой версии ({revision.changes_since_previous.length})</DisclosureSummary>
      <ul>{revision.changes_since_previous.map((file) => <li key={file}>{file}</li>)}</ul></details>}
    {revision.additional_review?.unverified ? <p className="quiet">Дополнительных выводов без подтверждённой ссылки · {revision.additional_review.unverified}</p> : null}
    {!visible.length && (term ? <div className="finding-empty"><span>В этом списке совпадений нет.</span>
      <button className="button" onClick={() => setQuery("")}>Очистить поиск</button></div>
      : <p className="quiet">{!rows.length ? "Замечаний пока нет." : filter === "pending" ? "Все замечания разобраны." : filter === "fixed" ? "Подтверждённых исправлений пока нет." : filter === "skipped" ? "Пропущенных замечаний пока нет." : "Подтверждённые замечания появятся здесь."}</p>)}
    {visible.map((row, position) => {
      const { index, title, origin, result, check, decision, comment, job, currentRequirement, relatedBlock } = row;
      const canAct = !historical && result?.status !== "fixed";
      const accepted = decision === "accepted";
      const checkedAnchors = check ? check.sources.map(s => s.anchor) : result?.anchors ?? [];
      const evidence = row.evidenceInDetails ? [] : row.originalAnchors;
      const expected = row.criterion?.trim() || row.requirement?.text;
      const target = "note/" + index;
      const needsClarification = canAct && row.needsClarification && (decision !== "rejected" || editing === index);
      const confirmable = Boolean(job?.assessment) && !row.blockedFromTask;
      const editComment = editing === index || !decision;
      const draft = drafts[index] ?? comment;
      const assessmentId = `finding-assessment-${revision.id}-${index}`;
      const askForRow: AskReviewer = async (key, message, recheck, onSent, clarify) => {
        const ok = await ask(key, message, recheck, onSent, clarify);
        if (ok) {
          setFilter("all");
          requestAnimationFrame(() => focusCard(index));
        }
        return ok;
      };
      const discussion = <Discussion reviewId={review.id} revision={revision} target={target} historical={historical}
        busy={busy} chat={chatDiscussion} ask={askForRow} clarify={row.canClarify} mode={needsClarification ? "clarification" : "discussion"} />;
      return <Fragment key={index}>{receipt?.position === position && notice}<article className="issue-card" id={"finding-" + revision.id + "-" + index}
        data-finding-index={index} tabIndex={-1} aria-labelledby={`finding-title-${revision.id}-${index}`}
        onFocusCapture={() => setLastIndex(index)} onClickCapture={() => setLastIndex(index)}>
      <div className="finding-meta"><Signal tone={row.tone}>{row.label}</Signal><small>Версия {origin + 1}</small>
      {row.status !== "fixed" && <FindingStatus row={row} />}</div>
      <div className="finding-context"><small>{row.requirement ? `Что требуется · ${row.requirement.id}` : "Связь с ТЗ не указана"}</small>
        {currentRequirement ? <button type="button" className="trace-problem-link" onClick={() => onRequirement(currentRequirement.id)}>
          <span>{expected}</span> <Icon name="navigate" /></button> : expected && <p>{expected}</p>}
      </div>
      <div className="finding-context"><small>В чём проблема</small><h3 id={`finding-title-${revision.id}-${index}`}>{title}</h3></div>
      {(row.reason || evidence.length > 0) && <section className="finding-reason">
        <h4>{row.needsClarification ? "Что нужно уточнить" : "Обоснование"}</h4>
        {row.reason && <p>{row.reason}</p>}
        {evidence.length > 0 && <details><DisclosureSummary>Доказательства в коде · {evidence.length}</DisclosureSummary>
          <Sources revision={review.revisions[origin]} anchors={evidence} /></details>}
      </section>}
      <div className="finding-assessment" id={assessmentId}>
        {job?.assessment ? <details className="issue-evidence" open={row.outsideScope || undefined}>
          <DisclosureSummary>Оценка правки</DisclosureSummary><div><dl className="facts">
            <div><dt>Исправление · {scopeLabels[job.assessment.scope]}</dt><dd>{job.assessment.scope_reason}</dd></div>
            <div><dt>{costLabels[job.assessment.cost]}</dt><dd>{job.assessment.cost_reason}</dd></div>
            <div><dt>Рекомендация проверяющего</dt><dd>{job.assessment.next_step}</dd></div>
          </dl></div>
        </details> : result?.status !== "fixed" && <div className="form-actions">
          <small className="quiet finding-assessment-status" role="status">
            {!historical && (job?.state === "running" || preparation.pending && !job) && <i className="spinner" aria-hidden="true" />}
            <span>{historical ? "Оценка не сохранена." : job?.state === "failed" ? assessmentError(job.comment ?? undefined) || "Не удалось оценить правку."
              : job?.state === "paused" ? "Оценка остановлена." : preparation.error ? "Не удалось загрузить оценку правки." : job?.state === "queued" ? "Оценка в очереди."
              : job?.state === "running" || preparation.pending ? "Оцениваем правку…" : "Оценка правки ещё не запущена."}</span>
          </small>
          {!historical && (job?.state === "failed" ? <button className="button" type="button" disabled={busy} onClick={() => onRetry(job.block)}>Повторить оценку</button>
            : !job && !preparation.pending && <button className="button" type="button" disabled={busy} onClick={preparation.retry}>{preparation.error ? "Повторить загрузку" : "Запустить оценку"}</button>)}
        </div>}
      </div>
      {(row.qualityIndex >= 0 || relatedBlock) && <div className="form-actions">
        {row.qualityIndex >= 0 && <button className="button" type="button" onClick={() => onQuality(row.qualityIndex)}>Качество <Icon name="navigate" /></button>}
        {relatedBlock && <button className="button" type="button" onClick={() => onBlock(relatedBlock)}>
          {"implementation" in relatedBlock ? "Реализация" : blockName(relatedBlock)} {relatedBlock.id} <Icon name="navigate" /></button>}
      </div>}
      {!needsClarification && discussion}
      {result && <section className="finding-verification" aria-label="Результат перепроверки">
        <div><strong>{recheckLabels[result.status]}</strong><small>{check ? "Точечная проверка" : "Повторное ревью"} · снимок <code>{(check?.snapshot ?? revision.tree).slice(0, 8)}</code></small></div>
        <ReadingText text={result.explanation} />
        {checkedAnchors.length > 0 && <details>
          <DisclosureSummary>Источники перепроверки · {checkedAnchors.length}</DisclosureSummary>
          <Sources revision={check ? {...revision, sources: check.sources} : revision} anchors={checkedAnchors} />
        </details>}
        {!historical && !row.blockedFromTask && result.status === "fixed" && <button type="button" className="button" disabled={busy}
          onClick={() => void askForRow(target, "", true)}><Icon name="history" /> Проверить ещё раз</button>}
      </section>}
      {canAct ? <section className="finding-decision" aria-label="Решение по замечанию">
        <h4>Решение по замечанию</h4>
        {editComment ? <label>Комментарий <small className="quiet">необязательно</small>
          <textarea rows={2} maxLength={1800} disabled={busy} value={draft}
            placeholder={accepted ? "Как ограничить правку" : "Как ограничить правку или почему пропускаем"}
            onChange={event => { const value = event.target.value; setDrafts(current => ({...current, [index]: value})); }} />
        </label> : comment && <p className="saved-comment"><strong>{accepted ? "Указание к правке" : "Причина пропуска"}</strong>{comment}</p>}
        {editComment && !accepted && !draft.trim() && <small className="quiet">Пропуск без комментария действует и в следующих версиях ревью.</small>}
        {needsClarification && discussion}
        <div className="form-actions finding-decision-actions">
          {editComment && accepted ? <button className="button primary" type="button" disabled={busy || !confirmable || draft.trim() === comment}
            onClick={() => void decide(row, "accepted", position)}>Сохранить комментарий</button> : editComment ? <>
            {!row.blockedFromTask && <div className="finding-confirm">
              <button className="button primary" type="button" disabled={busy || !confirmable}
                aria-describedby={!confirmable ? assessmentId : undefined} onClick={() => void decide(row, "accepted", position)}>Подтвердить</button>
              {!busy && confirmable && <FindingActions split>{close => <>
                <button className="button" type="button" onClick={() => { close(); onOpen(makeTask({...row, comment: draft.trim()}), false, true); }}>Подтвердить и передать</button>
                <TaskText task={() => makeTask({...row, comment: draft.trim()})} />
              </>}</FindingActions>}
            </div>}
            <button type="button" className="button finding-secondary" disabled={busy || (decision === "rejected" && draft.trim() === comment)}
              onClick={() => void decide(row, "rejected", position)}>{decision === "rejected" ? "Сохранить причину" : "Пропустить"}</button>
          </> : accepted ? <>
            {!row.blockedFromTask && <button className="button primary" type="button" disabled={busy || !confirmable}
              aria-describedby={!confirmable ? assessmentId : undefined} onClick={() => onOpen(makeTask(row))}><Icon name="navigate" /> Передать</button>}
            {!busy && <FindingActions>{close => <>
              <button type="button" className="button" disabled={!confirmable} onClick={() => { close(); openEditor(index); }}>Изменить комментарий</button>
              {confirmable && <TaskText task={() => makeTask(row)} />}
              <button type="button" className="button" onClick={() => { close(); void decide(row, "rejected", position); }}>Убрать из задания</button>
            </>}</FindingActions>}
          </> : <button type="button" className="button finding-secondary" disabled={busy}
            onClick={() => openEditor(index)}>Изменить решение</button>}
          {editing === index && <button type="button" className="button finding-secondary" disabled={busy} onClick={() => closeEditor(index)}>Отмена</button>}
        </div>
        {accepted && !editComment && !row.blockedFromTask && <button type="button" className="button finding-secondary finding-recheck" disabled={busy}
          onClick={() => void askForRow(target, "", true)}><Icon name="history" /> {result ? "Проверить ещё раз" : "Я исправил · проверить"}</button>}
      </section> : comment && <p className="saved-comment"><strong>Решение инженера</strong>{comment}</p>}
    </article></Fragment>;
    })}
    {receipt && receipt.position >= visible.length && notice}

  </section>;
}
