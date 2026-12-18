import { byPriority, orderedBlocks, type BlockResults } from "./results";
import { Signal, blockName, riskSignal } from "./signals";
import { DisclosureSummary, Icon } from "./icons";
import { useId, useState } from "react";
import type { Decision, OverheadNote, Review, Revision } from "./model";
import type { DetailTab } from "./trace";
import { Sources } from "./sources";
import { FindingStatus, sourceFinding, type FindingRow } from "./issues";

export type LayerActions = {
  historical: boolean;
  busy: boolean;
  feedback: Review["feedback"];
  notes: OverheadNote[];
  findings: FindingRow[];
  onAnswer: (index: number, answer: string) => Promise<boolean>;
};

function QuestionAnswer({ block, text, answer, historical, busy, onSubmit }: {
  block: string; text: string; answer?: string; historical: boolean; busy: boolean; onSubmit: (answer: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState("");
  const hintId = useId();
  const trimmed = draft.trim();
  const canSave = !busy && Boolean(trimmed) && trimmed !== answer;
  return <details className="layer-link">
    <DisclosureSummary><small>{answer ? "Ответ инженера" : "Вопрос инженеру"} · {block}</small>{text}</DisclosureSummary>
    {answer && <p>{answer}</p>}
    {!historical && <form onSubmit={async (event) => {
      event.preventDefault();
      if (canSave && await onSubmit(trimmed)) setDraft("");
    }}>
      <label>Ответ для следующего ревью
        <textarea rows={2} value={draft} maxLength={4000} disabled={busy} aria-describedby={hintId} onChange={(e) => setDraft(e.target.value)} />
      </label>
      <small id={hintId}>Агент учтёт ответ при оценке требований, решений и замечаний. Чтобы обновить выводы, нажмите «Проверить после правок».</small>
      <button className="button" disabled={!canSave}>Сохранить ответ</button>
    </form>}
  </details>;
}

export function LayerLinks({ revision, blocks, actions, linkedNotes, showQuestions = true }: { revision: Revision; blocks: Set<string>; actions: LayerActions; linkedNotes: ReadonlySet<string>; showQuestions?: boolean }) {
  const layers = revision.layers;
  if (!layers) return null;
  const {requirements, decisions, steps, scenarios} = revision.report;
  const labels = new Map([...requirements, ...decisions, ...steps, ...scenarios].filter(b => blocks.has(b.id)).map(b => [b.id, blockName(b)]));
  return <>
    {layers.risks.map((r,i) => ({r, i, ...riskSignal(revision, r, i, actions.feedback, actions.notes)}))
      .filter(({r, i}) => blocks.has(r.block) && !linkedNotes.has(`risk/${i}`))
      .sort((a,b) => byPriority(a.tone,b.tone)).map(({r,i,tone,label}) => <details className="layer-link risk" key={'risk'+i}>
      <DisclosureSummary>
        <span className="risk-meta"><Signal tone={tone}>{label}</Signal><small>{labels.get(r.block) ?? "Блок"} {r.block}</small>
          <FindingStatus row={sourceFinding(actions.findings, revision, `risk/${i}`)} /></span>
        <span className="risk-condition">{r.condition}</span>
      </DisclosureSummary>
      <p>{r.consequence}</p>
      <Sources revision={revision} anchors={r.anchors} />
    </details>)}
    {showQuestions && <LayerQuestions revision={revision} blocks={blocks} actions={actions} />}
    {layers.dependencies.filter((d) => blocks.has(d.block)).map((d, i) => <details className="layer-link" key={'dep'+i}>
      <DisclosureSummary><small>Зависимость · {d.block}</small>{d.from} <em>{d.relation}</em> {d.to}</DisclosureSummary>
      <Sources revision={revision} anchors={d.anchors} />
    </details>)}
  </>;
}

export function LayerQuestions({ revision, blocks, actions }: { revision: Revision; blocks: Set<string>; actions: LayerActions }) {
  const layers = revision.layers;
  return layers?.questions.map((q, i) => blocks.has(q.block) && <QuestionAnswer key={revision.id+':'+i}
    block={q.block} text={q.text} answer={layers.answers[i]} historical={actions.historical} busy={actions.busy} onSubmit={(text) => actions.onAnswer(i, text)} />);
}

export function DecisionMap({ revision, decision, actions, linkedNotes, onOpen, onRequirement, results, immersion }: {
  revision: Revision; decision: Decision; actions: LayerActions; results: BlockResults;
  linkedNotes: ReadonlySet<string>;
  immersion: boolean;
  onOpen: (requirement: string, tab: DetailTab, block: string) => void;
  onRequirement: (id: string) => void;
}) {
  const parents = orderedBlocks(revision.report.requirements.filter(r => r.id === decision.requirement || decision.related_requirements?.includes(r.id)), results);
  const tests = orderedBlocks(revision.report.scenarios.filter(s => s.decisions?.includes(decision.id)), results);
  return <section className="decision-map" aria-label="Связи решения">
    <h3>Связи решения</h3>
    <div className="decision-root"><small>Решение · {decision.id}</small><strong>{decision.title}</strong></div>
    <div className="decision-edges">
      {parents.map((r) => <button className="layer-decision" type="button" key={r.id} onClick={() => onRequirement(r.id)}>
        <small>{immersion ? "Тема" : "Реализует требование"} · {r.id}</small>{r.text} <Icon name="navigate" /></button>)}
      <LayerLinks revision={revision} blocks={new Set([decision.id])} actions={actions} linkedNotes={linkedNotes} />
      {tests.map((s) => <button key={s.id} className="layer-decision" type="button" onClick={() => onOpen(s.requirement, "tests", s.id)}>
        <small>Тестовый сценарий · {s.id}</small>{s.title} <Icon name="navigate" /></button>)}
    </div>
  </section>;
}
