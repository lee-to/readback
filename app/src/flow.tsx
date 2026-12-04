import { useId, useRef, useState } from "react";
import type { BlockResults } from "./results";
import { Signal } from "./signals";
import { Icon } from "./icons";
import { Background, BaseEdge, Controls, EdgeLabelRenderer, Panel, Position, ReactFlow, getBezierPath, type EdgeProps, type Edge, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { Step } from "./model";

function placeSteps(steps: Step[], results: BlockResults, selected: string, onSelect: (id: string) => void): Node[] {
  const incoming = new Set(steps.flatMap((step) => step.next.map(({ to }) => to)));
  const byId = new Map(steps.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const roots = [...steps.filter((step) => !incoming.has(step.id)), ...steps];

  for (const root of roots) {
    const queue = [{ id: root.id, level: 0 }];
    for (const { id, level } of queue) {
      if (depth.has(id)) continue;
      depth.set(id, level);
      for (const edge of byId.get(id)?.next ?? []) queue.push({ id: edge.to, level: level + 1 });
    }
  }

  const rows = new Map<number, number>();
  return steps.map((step) => {
    const level = depth.get(step.id) ?? 0;
    const row = rows.get(level) ?? 0;
    rows.set(level, row + 1);
    const result = results.get(step.id)?.[0];
    return {
      id: step.id,
      data: { label: <button className="flow-label" type="button" aria-pressed={step.id === selected}
        onClick={() => onSelect(step.id)}>{step.title}{result && <Signal tone={result.tone}>{result.label}</Signal>}</button> },
      position: { x: level * 380, y: row * 132 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      selected: step.id === selected,
      ariaLabel: step.title,
    };
  });
}

function Transition({ label, ...edge }: EdgeProps) {
  const [path, x, y] = getBezierPath(edge);
  return <>
    <BaseEdge id={edge.id} path={path} />
    {typeof label === "string" && label.trim() && <EdgeLabelRenderer>
      <span className="flow-transition" title={label}
        style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}>{label}</span>
    </EdgeLabelRenderer>}
  </>;
}

const edgeTypes = { transition: Transition };

export function Behavior({ steps, allSteps, selected, onSelect, results }: {
  steps: Step[];
  allSteps: Step[];
  results: BlockResults;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const graphId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!steps.length) return <p className="empty-note">Агент не выделил шаги для этого требования.</p>;

  const localIds = new Set(steps.map((s) => s.id));
  const outgoing = new Set(steps.flatMap((s) => s.next.map((edge) => edge.to)));
  const adjacent = allSteps.filter((s) => !localIds.has(s.id) && (outgoing.has(s.id) || s.next.some((edge) => localIds.has(edge.to))));
  const visible = [...steps, ...adjacent.map((s) => ({
    ...s, title: `${s.requirement} · ${s.title}`, next: s.next.filter((edge) => localIds.has(edge.to)),
  }))];
  const edges: Edge[] = visible.flatMap((step) => step.next.map((edge, index) => ({
    id: `${step.id}-${index}`,
    source: step.id,
    target: edge.to,
    label: edge.label,
    type: "transition",
  })));

  const nodes = placeSteps(visible, results, selected, onSelect);
  function graph(full: boolean) {
    const id = `readback-flow-${graphId}-${full ? "full" : "inline"}`;
    return <div className="flow-frame" aria-label="Схема поведения">
      <ReactFlow
        key={steps[0].requirement}
        id={id}
        colorMode="dark"
        nodes={nodes}
        edgeTypes={edgeTypes}
        edges={edges}
        onNodeClick={(_, node) => onSelect(node.id)}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        zoomOnScroll={full}
        preventScrolling={full}
        fitView
        fitViewOptions={{ padding: 0.10, minZoom: 0.85, maxZoom: 1.25 }}
        minZoom={0.16}
        ariaLabelConfig={{ "node.a11yDescription.default": "Выберите шаг, чтобы открыть его в инспекторе." }}
      >
        <Panel position="top-right">
          <button type="button" className="button flow-size" onClick={() => {
            if (full) dialog.current?.close();
            else { dialog.current?.showModal(); setExpanded(true); }
          }}><Icon name={full ? "collapse" : "expand"} />{full ? "Свернуть" : "Развернуть"}</button>
        </Panel>
        <Background id={id} gap={24} size={1.25} color="var(--rb-grid, #303848)" />
        <Controls position="bottom-right" showInteractive={false} />
      </ReactFlow>
    </div>;
  }
  return <>
    {graph(false)}
    <dialog ref={dialog} className="flow-dialog" aria-label="Схема поведения на весь экран" onClose={() => setExpanded(false)}>
      {expanded && graph(true)}
    </dialog>
  </>;
}
