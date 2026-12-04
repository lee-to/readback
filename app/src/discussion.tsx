import { useDraft } from "./drafts";
import { DisclosureSummary } from "./icons";
import type { Revision, ReviewTurn } from "./model";
import { ReadingText, Signal, type Tone } from "./signals";
import { Sources } from "./sources";

export type AskReviewer = (target: string, message: string, recheck?: boolean, onSent?: () => void, clarify?: boolean) => Promise<boolean>;
export const verdicts = { keep: "Вывод остаётся в силе", withdraw: "Вывод снят", fixed: "Исправление подтверждено", unknown: "Нужно уточнить" };
export const verdictTones: Record<ReviewTurn["verdict"], Tone> = { keep: "unknown", withdraw: "unknown", fixed: "good", unknown: "unknown" };

export function Discussion({ reviewId, revision, target, historical, busy, chat, ask, clarify, mode }: {
  reviewId: string; revision: Revision; target: string; historical: boolean; busy: boolean; chat: boolean; ask: AskReviewer;
  clarify?: boolean; mode?: "discussion" | "clarification";
}) {
  const argument = useDraft(reviewId, revision.id, "discussion/" + target);
  const history = revision.focus?.[target] ?? [];
  const last = history.at(-1);
  const label = (mode ?? (clarify ? "clarification" : "discussion")) === "clarification" ? "Уточнить у агента" : "Обсудить с агентом";
  const verdictLabel = (turn: NonNullable<typeof last>) => turn.clarify && turn.verdict === "keep" ? "Ошибка подтверждена" : verdicts[turn.verdict];
  if (historical && !last && !argument.text) return null;
  return <div className="focus-discussion">
    {last && !last.recheck && <div role="status" className="verdict-summary"><div><small>Вердикт агента</small> <Signal tone={last.clarify && last.verdict === "keep" ? "error" : verdictTones[last.verdict]}>{verdictLabel(last)}</Signal></div><ReadingText text={last.reasoning} /></div>}
    <details><DisclosureSummary primary={mode === "clarification"}>{historical ? "История обсуждения" : label}{history.length ? " · " + history.length : ""}{argument.text && <small className="draft-caption">Черновик</small>}</DisclosureSummary>
      {history.map((turn, i) => <section className="discussion-turn" key={i}><div className="discussion-argument"><strong>{turn.recheck ? "Проверка исправления" : "Ваш аргумент"}</strong>
        {turn.message && <p>{turn.message}</p>}</div><div className="discussion-answer"><small>{verdictLabel(turn)} · снимок {turn.snapshot.slice(0, 8)}</small>
        <p>{turn.reasoning}</p>{turn.sources.length > 0 && <Sources revision={{...revision, sources:turn.sources}} anchors={turn.sources.map(s=>s.anchor)} />}</div></section>)}
      {historical && argument.text && <div className="feedback"><small>Черновик аргумента</small><p>{argument.text}</p></div>}
      {!historical && <form className="comment-form" onSubmit={async event => { event.preventDefault();
        if (argument.text.trim() && !busy && await ask(target, argument.text.trim(), false, argument.clearSubmitted)) argument.clearSubmitted();
      }}><label>Что агенту стоит учесть?<textarea rows={2} maxLength={4000} value={argument.text}
        placeholder="Например, какое поведение вы согласовали с командой?" onChange={e => argument.set(e.target.value)} /></label>
      <div className="form-actions">
        {clarify && <button type="button" className="button primary" disabled={busy} onClick={async () => {
          const message = argument.text.trim() || "Сверь трактовку ТЗ с кодом и скажи, подтверждается ли ошибка или чего не хватает для вердикта.";
          if (await ask(target, message, false, undefined, true)) argument.clearSubmitted();
        }}>Проверить вердикт</button>}
        {(!clarify || chat) && <button className="button" disabled={busy || !argument.text.trim()}>{chat ? "Подготовить обсуждение" : "Пересмотреть вывод"}</button>}
      </div></form>}
    </details>
  </div>;
}
