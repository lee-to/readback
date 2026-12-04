import type { ReactNode } from "react";
import type { Block } from "./model";
import { ReadingText } from "./signals";

export function blockTitle(block: Block) {
  return "title" in block ? block.title : block.text;
}

export function BlockDetails({ block, gapAction, gapLink, showGap = true }: { block: Block; gapAction?: ReactNode; gapLink?: ReactNode; showGap?: boolean }) {
  if ("implementation" in block) return <ReadingText text={block.implementation} />;
  if ("reason" in block) return (
    <dl className="facts">
      <div><dt>Почему так</dt><dd><ReadingText text={block.reason} /></dd></div>
      <div><dt>Компромисс</dt><dd><ReadingText text={block.tradeoff} /></dd></div>
    </dl>
  );
  if ("effect" in block) return <p>{block.effect}</p>;
  return (
    <dl className="facts scenario-facts">
      {showGap && block.gap.trim() && <div className="scenario-gap"><dt>Что осталось без проверки</dt>
        <dd><div className="scenario-gap-text">{gapLink ?? <ReadingText text={block.gap} />}</div>
          {gapAction && <div className="scenario-gap-actions">{gapAction}</div>}</dd></div>}
      {block.given.trim() && <div><dt>Условие</dt><dd><ReadingText text={block.given} /></dd></div>}
      {block.when.trim() && <div><dt>Действие</dt><dd><ReadingText text={block.when} /></dd></div>}
      <div><dt>Что проверяет тест</dt><dd><ReadingText text={block.then.trim() || "В отчёте нет описания ожидаемого результата."} /></dd></div>
    </dl>
  );
}
