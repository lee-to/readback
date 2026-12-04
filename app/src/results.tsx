import type { Block, OverheadNote, Review, Revision, Scenario } from "./model";
import { outsideScopeLabel, riskSignal, type Tone } from "./signals";
import { verdicts, verdictTones } from "./discussion";

export type Result = { tone: Tone; label: string };
const rank: Record<Tone, number> = { error: 0, risk: 1, recommendation: 2, unknown: 3, good: 4 };

export function byPriority(a: Tone, b: Tone) { return rank[a] - rank[b]; }

export const unconfirmedCoverage = "Покрытие не подтверждено";

export function scenarioGapSupported(scenario: Scenario, revision: Revision) {
  return Boolean(scenario.gap.trim() && scenario.when.trim() && scenario.then.trim() && scenario.anchors.length && scenario.anchors.every(anchor =>
    revision.sources.some(source => source.verified && source.anchor.path === anchor.path && source.anchor.line === anchor.line)
  ));
}

export function overheadResult(verdict: OverheadNote["verdict"]): Result | undefined {
  if (verdict === "overhead") return { tone: "recommendation", label: "Есть избыточность" };
  if (verdict === "reasonable") return { tone: "good", label: "Сложность оправдана" };
  if (verdict === "uncertain") return { tone: "unknown", label: "Недостаточно данных для оценки сложности" };
  return undefined;
}

export function blockResults(revision: Revision, notes: OverheadNote[], feedback: Review["feedback"]) {
  const {requirements, decisions, steps, scenarios} = revision.report;
  const blocks: Block[] = [...requirements, ...decisions, ...steps, ...scenarios];
  const results = new Map<string, Result[]>(blocks.map(b => [b.id, []]));
  const add = (id: string, tone: Tone, label: string) => {
    const list = results.get(id);
    if (list && !list.some(r => r.label === label)) list.push({tone, label});
  };
  const verified = new Set(revision.sources.filter(s => s.verified).map(s => JSON.stringify([s.anchor.path, s.anchor.line])));
  const backed = (anchors: Block["anchors"]) => anchors.length > 0 && anchors.every(a => verified.has(JSON.stringify([a.path,a.line])));
  const outsideSources = new Set(notes.flatMap(note => {
    if (note.assessment?.scope !== "outside" || !note.block.startsWith("@note/")) return [];
    const feedbackNote = feedback[Number(note.block.slice(6))];
    return feedbackNote?.revision === revision.id && feedbackNote.source_key ? [feedbackNote.source_key] : [];
  }));
  for (const [index, r] of (revision.layers?.risks ?? []).entries()) {
    const { tone, label } = riskSignal(revision, r, index, feedback, notes);
    if (label === outsideScopeLabel) continue;
    add(r.block, tone, label ?? {error:"Ошибка", risk:"Риск", recommendation:"Рекомендация", unknown:"Нужна проверка вывода", good:"Подтверждено"}[tone]);
  }
  for (const [index, q] of (revision.layers?.quality?.findings ?? []).entries()) {
    if (outsideSources.has(`quality/${index}`)) continue;
    add(q.block, q.category === "scope" ? "risk" : "recommendation", q.category === "scope" ? "Выход за рамки ТЗ" : "Рекомендация по качеству");
  }
  revision.layers?.questions.forEach((q,i) => { if (!revision.layers?.answers[i]) add(q.block, "unknown", "Открытый вопрос"); });
  for (const r of requirements) {
    const requiresClarification = results.get(r.id)?.some(result => result.label === "Открытый вопрос");
    if (r.status === "partial" && !requiresClarification) add(r.id, "risk", "Частичная реализация");
    if (r.status === "missing" && backed(r.anchors) && !requiresClarification) add(r.id, "error", "Требование не выполнено");
  }
  for (const d of decisions) {
    const turn = revision.focus?.["decision/" + d.id]?.at(-1);
    if (turn) add(d.id, verdictTones[turn.verdict], verdicts[turn.verdict]);
    if (d.reason_origin === "documented" && backed(d.reason_anchors ?? [])) add(d.id, "good", "Обоснование подтверждено источником");
  }
  for (const s of scenarios) {
    if (outsideSources.has(`gap/${s.id}`)) continue;
    if (scenarioGapSupported(s, revision)) add(s.id, "risk", "Пробел покрытия");
    else if (s.gap.trim() || !backed(s.anchors)) add(s.id, "unknown", unconfirmedCoverage);
    else add(s.id, "good", "Сценарий подтверждён ссылками");
  }
  for (const n of notes) {
    if (n.state !== "done" || outsideSources.has(`overhead/${n.block}`)) continue;
    const result = overheadResult(n.verdict);
    if (result) add(n.block, result.tone, result.label);
  }
  for (const list of results.values()) list.sort((a,b) => byPriority(a.tone,b.tone));
  return results;
}

export type BlockResults = ReturnType<typeof blockResults>;
export function orderedBlocks<T extends Block>(items: T[], results: BlockResults) {
  const tone = (item: T) => results.get(item.id)?.[0]?.tone ?? "unknown";
  return [...items].sort((a,b) => byPriority(tone(a),tone(b)));
}
