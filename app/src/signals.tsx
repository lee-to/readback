import type { ReactNode } from "react";
import { DisclosureSummary, Icon } from "./icons";
import type { Anchor, Block, FindingKind, OverheadNote, Review, Revision } from "./model";

export type Tone = "good" | "recommendation" | "risk" | "error" | "unknown";
const signals = {
  good: ["check", "Подтверждено"],
  recommendation: ["idea", "Рекомендация"],
  risk: ["warning", "Риск"],
  error: ["failure", "Ошибка"],
  unknown: ["question", "Нужно уточнить"],
} as const;

export function Signal({ tone, children, compact }: { tone: Tone; children?: ReactNode; compact?: boolean }) {
  const [icon, label] = signals[tone];
  return <span className="review-signal" data-tone={tone} title={compact && typeof children === "string" ? children : undefined}><Icon name={icon} /><span className={compact ? "sr-only" : undefined}>{children ?? label}</span></span>;
}

export function blockName(block: Block) {
  if ("implementation" in block) return "Требование";
  if ("reason" in block) return "Решение";
  if ("effect" in block) return "Шаг";
  return "Тестовый сценарий";
}

function evidenceTone(kind: FindingKind | null | undefined, anchors: Anchor[], revision: Revision): Tone {
  if (kind === "clarification") return "risk";
  if (kind !== "error") return kind ?? "unknown";
  return anchors.length && anchors.every(a => revision.sources.some(s => s.verified && s.anchor.path === a.path && s.anchor.line === a.line))
    ? "error" : "unknown";
}

export const clarificationLabel = "Возможная ошибка · нужно уточнить";
export const outsideScopeLabel = "Вне текущей задачи";
export const unclearScopeLabel = "Нужно уточнить скоуп";

export function lastClarification(revision: Revision, index: number) {
  return revision.focus?.[`note/${index}`]?.filter(turn => turn.clarify).at(-1);
}

export function findingSignal(kind: FindingKind | null | undefined, anchors: Anchor[], source: Revision, verdict: ReturnType<typeof lastClarification>, scope?: NonNullable<OverheadNote["assessment"]>["scope"]) {
  if (verdict?.verdict === "withdraw") return { tone: "good" as const, label: "Замечание снято" };
  if (scope === "outside") return { tone: "unknown" as const, label: outsideScopeLabel };
  if (scope === "unclear") return { tone: "unknown" as const, label: unclearScopeLabel };
  if ((kind === "error" || verdict?.verdict === "keep") && scope !== "within") {
    return { tone: "unknown" as const, label: "Скоуп ещё не подтверждён" };
  }
  if (verdict?.verdict === "keep") return { tone: "error" as const, label: "Ошибка подтверждена" };
  if (verdict?.verdict === "unknown" || kind === "clarification") return { tone: "risk" as const, label: clarificationLabel };
  return { tone: evidenceTone(kind, anchors, source), label: undefined };
}

export function riskSignal(revision: Revision, risk: NonNullable<Revision["layers"]>["risks"][number], riskIndex: number, feedback: Review["feedback"], notes: OverheadNote[]) {
  const index = feedback.findIndex(note => note.revision === revision.id && note.source_key === `risk/${riskIndex}`);
  const clarification = lastClarification(revision, index);
  const assessment = notes.find(note => note.block === `@note/${index}`)?.assessment;
  const signal = findingSignal(risk.kind ?? "risk", risk.anchors, revision, clarification, assessment?.scope);
  return { ...signal, reasoning: signal.label === outsideScopeLabel ? assessment?.scope_reason : clarification?.reasoning };
}

export function ReviewLegend({ revision }: { revision: Revision }) {
  const r = revision.report;
  const entries = [[r.requirements[0]?.id ?? "R1", "Требование ТЗ"], [r.decisions[0]?.id ?? "D1", "Инженерное решение"],
    [r.steps[0]?.id ?? "S1", "Шаг поведения"], [r.scenarios[0]?.id ?? "T1", "Тестовый сценарий"]];
  return <details className="review-legend" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
  }} onKeyDown={(event) => {
    if (event.key !== "Escape" || !event.currentTarget.open) return;
    event.preventDefault();
    event.currentTarget.open = false;
    event.currentTarget.querySelector("summary")?.focus();
  }}>
    <summary className="button" aria-label="Обозначения и статусы" title="Обозначения и статусы"><Icon name="question" /></summary>
    <div className="review-legend-content" tabIndex={0}>
      <h2>Обозначения и статусы</h2>
      <dl>{entries.map(([id, label]) => <div key={label}><dt><code>{id}</code></dt><dd>{label}</dd></div>)}</dl>
      <div className="signal-key">{(Object.keys(signals) as Tone[]).map(tone => <Signal key={tone} tone={tone} />)}</div>
      <small className="quiet">«Соответствует ТЗ» — есть ссылки на реализацию и тестовые сценарии, в отчёте нет отмеченных рисков, вопросов и пробелов по требованию.</small>
    </div>
  </details>;
}

export function ReadingText({ text }: { text: string }) {
  if (text.length <= 230) return <p>{text}</p>;
  const excerpt = text.slice(0, 205).replace(/\s+\S*$/, "");
  return <details className="reading-text"><DisclosureSummary><span className="reading-preview">{excerpt}…</span><span className="reading-open-title">Свернуть текст</span></DisclosureSummary><p>{text}</p></details>;
}
