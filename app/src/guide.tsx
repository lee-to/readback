import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { BlockDetails } from "./block";
import { Behavior } from "./flow";
import { DisclosureSummary, Icon } from "./icons";
import { findingPending, findingsTask, FindingStatus, FindingTransfer, sourceFinding, testFindingNotes, type FindingPreparation, type FindingRow } from "./issues";
import type { Block, FindingDecision, Review, Revision } from "./model";
import { byPriority, scenarioGapSupported, type BlockResults } from "./results";
import { ReviewPicker } from "./picker";
import { blockName, ReadingText, Signal } from "./signals";
import { Sources } from "./sources";
import type { ReviewTask } from "./task";
import { QualityReview } from "./quality";

type Props = {
  review: Review; revision: Revision; results: BlockResults; rows: FindingRow[];
  historical: boolean; prepared: boolean; busy: boolean; error: string; prepareError: string;
  preparation: FindingPreparation; progress: ReactNode;
  onPrepare: () => void; onRetry: (block: string) => void;
  onDecide: (index: number, decision: FindingDecision, comment: string) => Promise<boolean>;
  renderTransfer: (row?: FindingRow) => ReactNode; onOpenBlock: (block: Block) => void; onOpenFinding: (index: number) => void;
  taskLabel: string; handoffStatus: string; onTask: (task: ReviewTask, accept?: boolean) => void; onClose: () => void;
};

const chapters = {
  overview: "Обзор", decisions: "Решения", behavior: "Поведение", tests: "Тесты", quality: "Качество", notes: "Замечания", finish: "Итог",
};

export function ReviewGuide({review, revision, results, rows, historical, prepared, busy, error, prepareError, preparation, progress, onPrepare,
  onRetry, onDecide, renderTransfer, onOpenBlock, onOpenFinding, taskLabel, handoffStatus, onTask, onClose}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [requestedPage, setPage] = useState("overview");
  const lastNote = useRef("");
  const {requirements, decisions, steps, scenarios, summary} = revision.report;
  const [stepId, setStepId] = useState(steps[0]?.id);
  const flows = Array.from(new Set(steps.map(s => s.requirement)), id => ({value:id, label: requirements.find(r => r.id === id)?.text ?? id, hint:id}));
  const step = steps.find(s => s.id === stepId);
  const open = rows.filter(r => r.duplicateOf === undefined && r.result?.status !== "fixed").sort((a,b) => byPriority(a.tone,b.tone));
  const selected = open.filter(r => r.decision === "accepted" && !r.blockedFromTask);
  const pending = open.filter(findingPending);
  const route = ["overview", "decisions", "behavior", "tests", "quality", ...pending.map(r => "note/" + r.index), "finish"];
  const selectedDetail = selected.some(r => requestedPage === "note/" + r.index);
  const page = selectedDetail || route.includes(requestedPage) ? requestedPage : "finish";
  const position = route.indexOf(page);
  const row = open.find(r => page === "note/" + r.index);
  const chapter = selectedDetail ? "finish" : row ? "notes" : page;
  const firstNote = pending[0] && "note/" + pending[0].index;
  const notePage = route.includes(lastNote.current) ? lastNote.current : firstNote;
  const assessment = row?.job?.assessment;
  const notePosition = row && !selectedDetail ? `Замечание ${pending.indexOf(row) + 1} из ${pending.length}` : undefined;
  const title = row?.title ?? ({overview:"Что сделано", decisions:"Почему выбраны эти решения", behavior:"Как это работает", tests:"Что проверяют тесты", quality:"Качество и границы ТЗ", finish:"Итоги ревью"}[page]);
  const next = () => setPage(route[position + 1] ?? "finish");
  async function decide(decision: FindingDecision) {
    if (!row) return;
    const destination = selectedDetail ? "finish" : route[position + 1] ?? "finish";
    if (await onDecide(row.index, decision, row.comment)) setPage(destination);
  }
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (page.startsWith("note/") && !selectedDetail) lastNote.current = page;
    heading.current?.focus({preventScroll:true});
    const body = heading.current?.closest(".guide-body");
    if (body) body.scrollTop = 0;
  }, [page, selectedDetail]);
  const ready = prepared && selected.length > 0 && selected.every(r => r.job?.assessment);
  const handoffButton = !historical && selected.length > 0 && <div className="form-actions">
    <button type="button" className="button primary" disabled={!!busy || !ready}
      onClick={() => onTask(findingsTask(review, revision, selected))}>{taskLabel} · {selected.length}</button>
  </div>;
  const pageHeading = <h2 ref={heading} tabIndex={-1}>{title}</h2>;
  return <dialog className="review-guide" ref={dialog} aria-label="Гид по ревью"
    onCancel={e => { if (e.target === dialog.current) { e.preventDefault(); onClose(); } }}>
    <div className="guide-top">
    <header className="guide-head">
      <div><strong>Гид по ревью</strong><small>{review.task.split("\n")[0]}</small></div>
      <button type="button" className="button" onClick={onClose}>Закрыть</button>
    </header>
    {progress}
    <nav className="guide-progress" aria-label="Этапы гида">{Object.entries(chapters).map(([key,label]) => {
      const target = key === "notes" ? notePage : key;
      const waiting = !prepared && (key === "notes" || key === "finish");
      return <button key={key} type="button" aria-current={chapter === key ? "step" : undefined}
        disabled={!!busy || waiting || !target}
        title={waiting ? "Готовим список замечаний" : !target ? "Нет замечаний без решения" : undefined}
        onClick={() => { if (target) setPage(target); }}>{label}</button>;
    })}</nav>
    </div>
    <section className="guide-body" key={page}>
      {!row && pageHeading}
      {page === "overview" && <>
        <p>{summary || "В этой версии нет общего описания изменений."}</p>
        <p className="quiet">Во вкладке «По ТЗ» у каждого требования есть описание реализации и ссылки на проверенную версию кода.</p>
        {requirements.map(r => <details key={r.id}><DisclosureSummary>{r.id} · {r.text}</DisclosureSummary>
          <section className="requirement-explanation"><h3>Как реализовано</h3><p>{r.implementation || "В отчёте нет описания реализации."}</p></section>
          <section className="requirement-evidence"><h3>Основание для {r.id} в коде</h3>
            <Sources revision={revision} anchors={r.anchors} requirement={r} /></section>
        </details>)}
      </>}
      {page === "decisions" && <>
        <p className="quiet">В «Решениях» можно разобрать мотив и компромисс, а затем обсудить вывод с агентом.</p>
        {decisions.map((d,i) => <details key={d.id} open={i === 0}><DisclosureSummary>{d.id} · {d.title}</DisclosureSummary>
          <BlockDetails block={d} />
          <small className="quiet">{{documented:"Мотив указан в источнике", inferred:"Мотив предполагает агент", unknown:"Источник мотива не указан"}[d.reason_origin ?? "unknown"]}</small>
          <section className="guide-evidence"><h3>{d.reason_anchors?.length ? "Источник обоснования" : "Реализация решения"} · {d.id}</h3>
            <Sources revision={revision} anchors={d.reason_anchors?.length ? d.reason_anchors : d.anchors} /></section>
        </details>)}
        {!decisions.length && <p>Для этой версии решения не описаны.</p>}
      </>}
      {page === "behavior" && <>
        <p className="quiet">«Поведение» показывает последовательность действий. Выберите шаг, чтобы увидеть его результат.</p>
        {step ? <>
          {flows.length > 1 ? <ReviewPicker kind="requirement" label="Схема требования" value={step.requirement} options={flows}
            onChange={id => { const first = steps.find(s => s.requirement === id); if (first) setStepId(first.id); }} />
            : <strong>{flows[0].hint} · {flows[0].label}</strong>}
          <Behavior steps={steps.filter(s => s.requirement === step.requirement)} allSteps={steps} selected={step.id} onSelect={setStepId} results={results} />
          <section className="guide-step"><small>{step.id}</small><h3>{step.title}</h3><BlockDetails block={step} /></section>
        </> : <p>В этой версии агент не выделил шаги поведения.</p>}
      </>}
      {page === "tests" && <>
        <p className="quiet">В «Тестах» каждый сценарий описан через исходные условия, действие и ожидаемый результат. Раскройте его, чтобы сверить проверку с ТЗ.</p>
        {scenarios.map((t,i) => {
          const gap = sourceFinding(rows, revision, `gap/${t.id}`);
          return <details key={t.id} open={i === 0}><DisclosureSummary>{t.id} · {t.title}</DisclosureSummary>
          <BlockDetails block={t} showGap={scenarioGapSupported(t, revision)} gapAction={t.gap.trim() && <div className="form-actions">
            <FindingStatus row={gap} />{renderTransfer(gap)}</div>} />
          {testFindingNotes(rows, revision, t).map(finding => <div key={finding.index} className="issue-heading finding-heading">
            <button type="button" className="trace-problem-link" onClick={() => onOpenFinding(finding.index)}><span>{finding.title}</span><Icon name="navigate" /></button>
            <FindingStatus row={finding} />
            {!historical && renderTransfer(finding)}
          </div>)}
          <section className="guide-evidence"><h3>Код сценария · {t.id}</h3><Sources revision={revision} anchors={t.anchors} /></section>
        </details>})}
        {!scenarios.length && <p>В этой версии нет описанных тестовых сценариев.</p>}
      </>}
      {page === "quality" && <QualityReview revision={revision} rows={rows} onOpen={onOpenBlock}
        renderTransfer={index => {
          const finding = sourceFinding(rows, revision, `quality/${index}`);
          return <div className="form-actions">{finding && <button className="button" type="button" onClick={() => onOpenFinding(finding.index)}>К замечанию <Icon name="navigate" /></button>}
            {renderTransfer(finding)}</div>;
        }} />}
      {row && <>
        <article className="guide-finding">
        {pageHeading}
        <div className="guide-meta"><Signal tone={row.tone}>{row.label}</Signal><small>{notePosition ?? "В задании"}{row.block && " · " + blockName(row.block) + " " + row.block.id}</small></div>
        {!historical && (row.blockedFromTask ? <button className="button" type="button" onClick={() => onOpenFinding(row.index)}>К уточнению <Icon name="navigate" /></button> : <FindingTransfer row={row} busy={busy} preparation={preparation} onRetry={onRetry}
          onSend={item => onTask(findingsTask(review, revision, [item], true), item.decision !== "accepted")} />)}
        {row.reason && <ReadingText text={row.reason} />}
        {row.result && <p>{row.result.explanation}</p>}
        {assessment && <dl className="facts"><div><dt>Границы исправления</dt><dd>{assessment.scope_reason}</dd></div><div><dt>Затраты</dt><dd>{assessment.cost_reason}</dd></div><div><dt>Что предлагает агент</dt><dd>{assessment.next_step}</dd></div></dl>}
        {row.originalAnchors.length > 0 && <details className="guide-evidence"><DisclosureSummary>Основание замечания · версия {row.origin + 1}</DisclosureSummary><Sources revision={review.revisions[row.origin]} anchors={row.originalAnchors} /></details>}
        </article>
        {!historical && <div className="form-actions">
          {!selectedDetail && !row.outsideScope && <button className="button" disabled={!!busy || !assessment || row.needsClarification} onClick={() => void decide("accepted")}>Подтвердить</button>}
          <button className="button" disabled={!!busy} onClick={() => void decide("rejected")}>{selectedDetail ? "Убрать из задания" : "Пропустить"}</button>
        </div>}
      </>}
      {page === "finish" && <>
        <p>{selected.length || pending.length ? `В задании · ${selected.length}. Без решения · ${pending.length}.`
          : open.length ? "Все замечания разобраны." : "В этой версии нет открытых замечаний."}</p>
        {handoffButton}
        {pending.length > 0 && <button type="button" className="guide-note-link" onClick={() => setPage("note/" + pending[0].index)}>
          К первому без решения · {pending.length} <Icon name="navigate" /></button>}
        {selected.length > 0 && <ul>{selected.map(r => <li key={r.index}><button type="button" className="guide-note-link" onClick={() => setPage("note/" + r.index)}>{r.title} <Icon name="navigate" /></button></li>)}</ul>}
        {handoffButton}
        {handoffButton && !ready && <small className="quiet">Для передачи нужна оценка каждого выбранного замечания.</small>}
        {handoffStatus && <p role="status">{handoffStatus}</p>}
      </>}
      {historical && <p className="quiet">Это сохранённая версия. Выбор для исправления доступен в последней версии ревью.</p>}
      {prepareError && <p role="alert">{prepareError} <button className="button" onClick={onPrepare}>Повторить загрузку замечаний</button></p>}
      {error && <p role="alert">{error}</p>}
    </section>
    <footer className="guide-nav">
      <button className="button" disabled={(!selectedDetail && position < 1) || !!busy} onClick={() => setPage(selectedDetail ? "finish" : route[position - 1])}>{selectedDetail ? "К итогу" : "Назад"}</button>
      {!row && <small>Этап {Object.keys(chapters).indexOf(chapter) + 1} из {Object.keys(chapters).length}</small>}
      {page === "finish" ? <button className="button" onClick={onClose}>Завершить</button> :
        !selectedDetail && <button className="button primary" disabled={!!busy || (page === "quality" && !prepared)} onClick={next}>Далее <Icon name="chevron" /></button>}
    </footer>
  </dialog>;
}
