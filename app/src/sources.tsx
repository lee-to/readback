import { lazy, Suspense, useState } from "react";
import { DisclosureSummary } from "./icons";
import type { Anchor, Requirement, Revision } from "./model";

const Excerpt = lazy(() => import("./excerpt").then(module => ({ default: module.Excerpt })));

function SourceLink({ anchor, source, caption }: { anchor: Anchor; source?: Revision["sources"][number]; caption?: string }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <DisclosureSummary>
      {caption && <span className="source-caption">{caption}</span>}
      <span className="source-path">{anchor.path}:{anchor.line}</span>
      <span className={source?.verified ? "quiet" : "warning"}>{source?.verified ? "Строка найдена в проверенной версии" : "Строку не удалось проверить"}</span>
    </DisclosureSummary>
    {open && (source?.verified ? <Suspense fallback={<p className="quiet">Открываем код…</p>}><Excerpt path={anchor.path} text={source.excerpt} first={source.first_line} marked={anchor.line} /></Suspense>
      : <p className="quiet">Путь или строка отсутствует в сохранённой версии либо файл нельзя показать как текст.</p>)}
  </details>;
}

export function Sources({ revision, anchors, requirement }: { revision: Revision; anchors: Anchor[]; requirement?: Requirement }) {
  function captionFor(anchor: Anchor, index: number) {
    if (!requirement) return;
    if (requirement.source_explanations?.length === requirement.anchors.length && requirement.anchors[index]?.path === anchor.path && requirement.anchors[index]?.line === anchor.line) {
      const text = requirement.source_explanations[index]?.trim();
      if (text) return text;
    }
    const matches = (a: Anchor) => a.path === anchor.path && a.line === anchor.line;
    const relation = revision.layers?.dependencies.find(d => d.block === requirement.id && d.anchors.some(matches));
    if (relation) return [relation.from, relation.relation, relation.to].join(" ");
    const {steps, decisions, scenarios} = revision.report;
    const related = [...steps, ...decisions, ...scenarios].find(b =>
      (b.requirement === requirement.id || ("related_requirements" in b && b.related_requirements?.includes(requirement.id))) && b.anchors.some(matches));
    return related ? related.id + " · " + related.title : "Источник " + requirement.id + " · отдельного пояснения к строке нет";
  }

  if (!anchors.length) return <p className="quiet">К блоку не привязаны исходники.</p>;
  return <ul className="sources">{anchors.map((anchor, index) => <li key={`${anchor.path}:${anchor.line}:${index}`}>
    <SourceLink anchor={anchor} caption={captionFor(anchor, index)} source={revision.sources.find(s => s.anchor.path === anchor.path && s.anchor.line === anchor.line)} />
  </li>)}</ul>;
}
