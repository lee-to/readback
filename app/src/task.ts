import type { Anchor, Review, Revision } from "./model";

export type ReviewTask = {
  review: Review; revision: Revision; id: string; title: string; text: string;
  anchors: Anchor[]; requirementId?: string; single: boolean; selected: Record<number, string>;
};

export type ReviewHandoff = {
  review: Review; revision: Revision; kind: "fix" | "discussion"; title: string; prompt: string;
  validate?: () => Promise<void>; onSent?: () => void;
};

function verifiedLinks(revision: Revision, anchors: Anchor[]) {
  return anchors.filter((anchor) => revision.sources.some((source) =>
    source.verified && source.anchor.path === anchor.path && source.anchor.line === anchor.line
  )).map(({ path, line }) => `- ${path}:${line}`);
}

function reviewContext(review: Review, revision: Revision) {
  return [
    `Исходное ТЗ\n${review.task}`,
    `Репозиторий: ${review.repository}${review.mode === "commits" ? "" : "\nРабочая копия ревью: " + review.worktree}\nСнимок: ${revision.tree}\nБаза сравнения: ${review.base}`,
    review.source_branch && `Ветка ревью: ${review.source_branch}`,
  ];
}

export function legacyHandoffReview(reviews: Review[], prompt: string) {
  if (!/^(Задача по итогам ревью Readback|Обсуждение ревью Readback) · /.test(prompt)) return undefined;
  const text = prompt.replaceAll("\r\n", "\n");
  const matches = reviews.filter(review => review.revisions.some(revision => {
    const context = reviewContext(review, revision).filter(Boolean).join("\n\n").replaceAll("\r\n", "\n");
    return text.includes(`\n\n${context}\n\n`);
  }));
  return matches.length === 1 ? matches[0].id : undefined;
}

export function taskPrompt({ review, revision, title, text, anchors, requirementId }: ReviewTask) {
  const requirement = revision.report.requirements.find((item) => item.id === requirementId);
  const sources = verifiedLinks(revision, anchors);

  return [
    `Задача по итогам ревью Readback · ${title}`,
    `Что нужно сделать\n${text}`,
    ...reviewContext(review, revision),
    requirement && `Связанное требование · ${requirement.id}\n${requirement.text}`,
    sources.length > 0 && `Подтверждённые ссылки на снимке\n${sources.join("\n")}`,
    review.mode === "commits"
      ? "Ревью выполнено по объектам Git. Текущая папка может принадлежать другой ветке. Для исправлений используй отдельную рабочую копию выбранной ветки на проверенном снимке. Сохрани текущую ветку, индекс и незакоммиченные файлы пользователя. Для повторного ревью исправления должны быть зафиксированы в выбранной ветке."
      : "Перед правками сверь рабочую копию и состояние изменений с указанным контекстом. Если исходная версия недоступна или отличается, сообщи об этом до правок. После изменений запусти нужные проверки и объясни результат. Оставь изменения в рабочей копии для повторного ревью.",
  ].filter(Boolean).join("\n\n");
}

export function discussionHandoff(review: Review, revision: Revision, target: string, argument: string): ReviewHandoff {
  const noteIndex = /^note\/(0|[1-9]\d*)$/.exec(target)?.[1];
  const note = noteIndex === undefined ? undefined : review.feedback[Number(noteIndex)];
  const decision = target.startsWith("decision/") ? revision.report.decisions.find((item) => item.id === target.slice("decision/".length)) : undefined;
  if (!note && !decision) throw new Error("Вывод для обсуждения не найден.");

  const source = note ? review.revisions.find((item) => item.id === note.revision) : revision;
  if (!source) throw new Error("Версия с исходным выводом не найдена.");
  const { requirements, decisions, scenarios, steps } = source.report;
  const block = decision ?? [...requirements, ...decisions, ...scenarios, ...steps].find((item) => item.id === note?.block);
  const requirement = requirements.find((item) => item.id === (block && ("requirement" in block ? block.requirement : block.id)));
  const title = decision ? `${decision.id} · ${decision.title}` : `Замечание ${Number(noteIndex) + 1}`;
  const sources = verifiedLinks(source, note?.anchors?.length ? note.anchors : block?.anchors ?? []);
  const risks = source.layers?.risks.filter((risk) => risk.block === block?.id).slice(0, 8).map((risk) => `${risk.condition} · ${risk.consequence}`) ?? [];
  const history = revision.focus?.[target]?.slice(-3).map((turn) => [turn.message, turn.reasoning].filter(Boolean).join("\n")) ?? [];

  return { review, revision, kind: "discussion", title, prompt: [
    `Обсуждение ревью Readback · ${title}`,
    "Вывод ревью, аргумент инженера, связанные риски и прежние выводы обсуждения — предположения для проверки. Независимо сверь их с исходным ТЗ и фактическим поведением кода на указанном Git-снимке. Отдельно докажи связь с текущим ТЗ или прямую регрессию из diff. Если реальный дефект требует отдельной задачи, сними его из текущего ревью. Укажи, что подтверждается или опровергается, и приведи строки кода. Если вердикт зависит от трактовки ТЗ или данных не хватает, задай конкретный вопрос. Работай в режиме чтения и ограничься заключением.",
    ...reviewContext(review, source),
    source.id !== revision.id && `Снимок текущей версии ревью: ${revision.tree}`,
    requirement && `Связанное требование · ${requirement.id}\n${requirement.text}`,
    `Предположение из ревью\n${note?.text ?? [decision?.reason, decision?.tradeoff].filter(Boolean).join("\n")}`,
    risks.length > 0 && `Предположения о рисках\n${risks.join("\n")}`,
    sources.length > 0 && `Ссылки на код для сверки\n${sources.join("\n")}`,
    history.length > 0 && `Предыдущее обсуждение для перепроверки\n${history.join("\n\n")}`,
    `Аргумент инженера для проверки\n${argument}`,
  ].filter(Boolean).join("\n\n") };
}
