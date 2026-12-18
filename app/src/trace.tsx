import { ReadingText, Signal, clarificationLabel, riskSignal, type Tone } from "./signals";
import { Icon } from "./icons";
import { byPriority, orderedBlocks, unconfirmedCoverage, type BlockResults } from "./results";
import type { Anchor, Block, Revision } from "./model";
import { LayerQuestions, type LayerActions } from "./layers";
import { FindingStatus, sourceFinding, type FindingRow } from "./issues";

export type DetailTab = "behavior" | "decisions" | "tests";

export function traceRows(revision: Revision, results: BlockResults) {
  const { requirements, scenarios, decisions, steps } = revision.report;
  const verified = new Set(revision.sources.filter((source) => source.verified)
    .map(({ anchor }) => JSON.stringify([anchor.path, anchor.line])));
  const isVerified = (anchor: Anchor) => verified.has(JSON.stringify([anchor.path, anchor.line]));
  const rows = requirements.map((item) => {
    const tests = orderedBlocks(scenarios.filter(s => s.requirement === item.id), results);
    const links = item.anchors.filter(isVerified).length;
    const implementationLinked = item.status === "implemented" && links > 0 && links === item.anchors.length;
    const relatedDecisions = orderedBlocks(decisions.filter(d => d.requirement === item.id || d.related_requirements?.includes(item.id)), results);
    const relatedSteps = steps.filter((step) => step.requirement === item.id);
    const blocks = new Set([item.id, ...[...relatedDecisions, ...relatedSteps, ...tests].map((b) => b.id)]);
    const layers = revision.layers;
    const unresolved = layers?.questions.some((q, i) => blocks.has(q.block) && !layers.answers[i]);
    const outcomes = [...blocks].flatMap(id => results.get(id) ?? []);
    const risks = outcomes.map(o => o.tone);
    let tone: Tone = "unknown";
    let label = "Реализация требует проверки";
    if (risks.includes("error")) {
      tone = "error"; label = outcomes.some(o => o.label === "Требование не выполнено") ? "Требование не выполнено" : "Ошибка в реализации";
    } else if (outcomes.some(o => o.label === clarificationLabel) || unresolved) {
      tone = "risk"; label = outcomes.some(o => o.label === clarificationLabel) ? clarificationLabel : "Нужно уточнить";
    } else if (risks.includes("risk")) {
      tone = "risk"; label = outcomes.find(o => o.tone === "risk")!.label;
    } else if (risks.includes("recommendation")) {
      tone = "recommendation"; label = "Есть рекомендация";
    } else if (!links || links < item.anchors.length) {
      label = "Нужны доказательства";
    } else if (!tests.length || outcomes.some(o => o.label === unconfirmedCoverage)) {
      label = unconfirmedCoverage;
    } else if (risks.includes("unknown")) {
      label = "Нужна проверка вывода";
    } else if (implementationLinked) {
      tone = "good"; label = "Соответствует ТЗ";
    }
    return { item, tests, needsAttention: tone !== "good", relatedDecisions, relatedSteps, blocks, tone, label };
  });
  return rows.sort((a,b) => byPriority(a.tone,b.tone));
}

export function Trace({ revision, rows, results, findings, onOpen, onFinding, actions, immersion, attentionOnly, onFilter }: {
  revision: Revision;
  rows: ReturnType<typeof traceRows>;
  results: BlockResults;
  findings: FindingRow[];
  actions: LayerActions;
  immersion: boolean;
  attentionOnly: boolean;
  onFilter: (value: boolean) => void;
  onOpen: (requirement: string, tab: DetailTab, block: string, focusInspector?: boolean) => void;
  onFinding: (index: number) => void;
}) {
  if (immersion) return <section className="trace-panel" aria-label="Устройство изменений">
    {rows.map(({ item, relatedSteps, relatedDecisions }) => <article className="trace-row" data-requirement={item.id} key={item.id} tabIndex={-1}>
      <div className="trace-title"><h3>{item.text}</h3></div>
      <ReadingText text={item.implementation} />
      <div className="trace-actions">
        {relatedSteps.length > 0 && <button type="button" onClick={() => onOpen(item.id, "behavior", relatedSteps[0].id)}>
          <span>Схема поведения</span><Icon name="navigate" />
        </button>}
        {relatedDecisions.length > 0 && <button type="button" onClick={() => onOpen(item.id, "decisions", relatedDecisions[0].id)}>
          <span>Решения</span><Icon name="navigate" />
        </button>}
        {item.anchors.length > 0 && <button type="button" onClick={() => onOpen(item.id, "behavior", item.id, true)}>
          <span>Код и связи</span><Icon name="navigate" />
        </button>}
      </div>
    </article>)}
  </section>;
  const attention = rows.filter((row) => row.needsAttention);
  return <section className="trace-panel" aria-label="Соответствие ТЗ">
    <header className="issue-heading">
      <h2>Соответствие ТЗ</h2>
      <div className="issue-filter" role="group" aria-label="Фильтр требований">
        <button type="button" aria-pressed={!attentionOnly} onClick={() => onFilter(false)}>Все · {rows.length}</button>
        <button type="button" aria-pressed={attentionOnly} onClick={() => onFilter(true)}>Требуют внимания · {attention.length}</button>
      </div>
    </header>
    {(attentionOnly ? attention : rows).map(({ item, tests, relatedDecisions, relatedSteps, blocks, tone, label }) => {
      const criterion = revision.layers?.intent.find((r) => r.id === item.id)?.criterion;
      const problems = revision.layers?.risks.map((risk, index) => ({ risk, index })).filter(({ risk }) => blocks.has(risk.block))
        .map(({ risk, index }) => ({
          risk, signal: riskSignal(revision, risk, index, actions.feedback, actions.notes),
          finding: sourceFinding(findings, revision, `risk/${index}`),
        }))
        .filter(({ signal }) => signal.tone === "error" || signal.label === clarificationLabel) ?? [];
      const uniqueProblems = [...new Map(problems.map((problem, i) => [
        problem.finding?.duplicateOf ?? problem.finding?.index ?? `risk/${i}`, problem,
      ])).values()];
      const sections: { tab: DetailTab; title: string; items: Block[] }[] = [
        { tab: "behavior", title: "Поведение", items: relatedSteps },
        { tab: "decisions", title: "Решения", items: relatedDecisions },
        { tab: "tests", title: "Тесты", items: tests },
      ];
      return <article className="trace-row" data-requirement={item.id} key={item.id} tabIndex={-1} aria-label={`Требование ${item.id} · ${item.text}`}>
        <div className="trace-title"><small>Требование {item.id}</small><Signal tone={tone}>{label}</Signal><h3>{item.text}</h3></div>
        {criterion && <div className="trace-criterion">
          <h4>Критерий приёмки</h4><p>{criterion}</p>
        </div>}
        {uniqueProblems.length > 0 && <section className="trace-problem"><h4>В чём проблема</h4>
          <ul>{uniqueProblems.map(({ risk, signal, finding }, i) => {
            const tab = sections.find(section => section.items.some(block => block.id === risk.block))?.tab ?? "behavior";
            return <li key={i}><button type="button" className="trace-problem-link" onClick={() => {
              if (finding) onFinding(finding.index);
              else onOpen(item.id, tab, risk.block);
            }}><span>{signal.reasoning ?? risk.condition}</span> <Icon name="navigate" /></button><FindingStatus row={finding} /></li>;
          })}</ul>
        </section>}
        {uniqueProblems.length === 0 && (tone === "error" || label === "Частичная реализация") && <section className="trace-problem">
          <h4>В чём проблема</h4><button type="button" className="trace-problem-link" onClick={() => onOpen(item.id, "behavior", item.id)}>
            <span>{item.implementation}</span> <Icon name="navigate" />
          </button>
        </section>}
        <LayerQuestions revision={revision} blocks={new Set([item.id])} actions={actions} />
        <div className="trace-actions">
          {sections.map(({ tab, title, items }) => {
            const entries = items.flatMap(block => results.get(block.id) ?? []).sort((a,b) => byPriority(a.tone,b.tone));
            const problem = entries.find(result => result.tone !== "good");
            const target = problem && items.find(block => results.get(block.id)?.includes(problem));
            const status = !items.length ? "Нет данных" : problem?.tone === "unknown" ? "Нужна проверка" : problem ? "Есть замечания" : "Без замечаний";
            return <button key={tab} type="button" onClick={() => onOpen(item.id, tab, (target || items[0])?.id ?? (tab === "behavior" ? item.id : ""))}>
              <span>{title}</span> <Signal tone={items.length ? problem?.tone ?? "good" : "unknown"}>{status}</Signal> <Icon name="navigate" />
            </button>;
          })}
        </div>
      </article>;
    })}
    {attentionOnly && !attention.length && <p className="empty-note">Для этой версии нет требований с отмеченными рисками, вопросами или пробелами.</p>}
  </section>;
}
