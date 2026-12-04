import type { ReactNode } from "react";
import { byPriority } from "./results";
import { ReadingText, Signal, blockName, type Tone } from "./signals";
import { blockTitle } from "./block";
import type { Block, QualityCategory, Revision } from "./model";
import { DisclosureSummary, Icon } from "./icons";
import { Sources } from "./sources";
import { FindingStatus, sourceFinding, type FindingRow } from "./issues";

const checks: [QualityCategory, string][] = [
  ["scope", "Границы ТЗ"],
  ["smell", "Запахи кода"],
  ["dry", "DRY · Дублирование правил"],
  ["yagni", "YAGNI · Возможности без текущей задачи"],
  ["kiss", "KISS · Избыточная сложность"],
];

export function QualityReview({ revision, rows, onOpen, renderTransfer }: {
  revision: Revision; rows: FindingRow[]; onOpen: (block: Block) => void; renderTransfer: (index: number) => ReactNode;
}) {
  const quality = revision.layers?.quality;
  if (!quality) return <p className="empty-note">В этой версии отдельная проверка качества не записана. Она появится при следующем ревью.</p>;
  const report = revision.report;
  const blocks = new Map<string, Block>([...report.requirements, ...report.steps, ...report.decisions, ...report.scenarios].map(b => [b.id, b]));
  const findingsByIndex = quality.findings.map((finding, index) => ({finding, index}));
  const categories = checks.map(([key, label]) => {
      const findings = findingsByIndex.filter(({finding}) => finding.category === key);
      const limits = quality.limits.filter((limit) => limit.category === key);
      const tone: Tone = findings.length ? (key === "scope" ? "risk" : "recommendation") : limits.length ? "unknown" : "good";
      return {key, label, findings, limits, tone};
  }).sort((a,b) => byPriority(a.tone,b.tone));
  return <section className="issue-panel" aria-label="Качество реализации">
    {categories.map(({key, label, findings, limits}) => <article className="issue-card quality-check" key={key}>
        <h3>{label}</h3>
        {findings.map(({finding, index}) => {
          const block = blocks.get(finding.block);
          const row = sourceFinding(rows, revision, `quality/${index}`);
          const verified = finding.anchors.filter(a => revision.sources.some(s => s.verified && s.anchor.path === a.path && s.anchor.line === a.line)).length;
          return <section className="quality-finding" key={index} data-quality-index={index} tabIndex={-1} aria-label={finding.observation}>
            <div className="form-actions">{!row?.outsideScope && <Signal tone={key === "scope" ? "risk" : "recommendation"} />}
              <FindingStatus row={row} /></div>
            <div className="issue-heading finding-heading"><h4>{finding.observation}</h4>{renderTransfer(index)}</div>
            <div className="quality-consequence"><small>Последствие</small><ReadingText text={finding.consequence} /></div>
            {block ? <button className="quality-link" type="button" onClick={() => onOpen(block)}>
              <span><small>{blockName(block)} {block.id}</small>{blockTitle(block)}</span><Icon name="navigate" />
            </button> : <small className="quiet">{finding.block ? `Блок ${finding.block} отсутствует в этой версии` : "Изменение вне карты требований"}</small>}
            {finding.anchors.length ? <details className="trace-links"><DisclosureSummary>Строки в снимке · {verified} из {finding.anchors.length}</DisclosureSummary>
              <Sources revision={revision} anchors={finding.anchors} /></details> : <small className="quiet">В отчёте нет ссылок на строки.</small>}
          </section>;
        })}
        {limits.map((limit, index) => <p className="quiet" key={index}><Signal tone="unknown">Недостаточно данных</Signal> {limit.reason}</p>)}
        {!limits.length && !findings.length && <Signal tone="good">Замечаний нет</Signal>}
      </article>)}
  </section>;
}

export function QualityLinks({revision, block, rows, onOpen}: {revision: Revision; block: string; rows: FindingRow[]; onOpen: (index?: number) => void}) {
  const quality = revision.layers?.quality;
  if (!quality) return null;
  const links = quality.findings.map((finding, index) => ({finding, index})).filter(({finding}) => finding.block === block);
  if (!links.length) return <div className="trace-actions"><button type="button" onClick={() => onOpen()}>Открыть качество и границы ТЗ</button></div>;
  return <section className="quality-links"><h4>Качество блока · {links.length}</h4>
    {links.sort((a,b) => Number(b.finding.category === "scope") - Number(a.finding.category === "scope")).map(({finding, index}) => <button key={index} className="quality-link" type="button" onClick={() => onOpen(index)}>
      <span><small>{checks.find(([key]) => key === finding.category)?.[1]}</small>{finding.observation}
        <FindingStatus row={sourceFinding(rows, revision, `quality/${index}`)} /></span><Icon name="navigate" />
    </button>)}
  </section>;
}
