import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";
import type { RootContent } from "hast";

const highlighter = createLowlight(common);
const extensions: Record<string, string> = {
  tsx: "typescript", mts: "typescript", cts: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  html: "xml", htm: "xml", vue: "xml", svg: "xml", sh: "bash", zsh: "bash", rs: "rust", h: "c", hpp: "cpp",
};

export const Excerpt = memo(function Excerpt({ path, text, first, marked }: { path: string; text: string; first: number; marked: number }) {
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  const language = extensions[ext] ?? ext;
  const lines: ReactNode[][] = [[]];
  function render(node: RootContent, classes: string) {
    if (node.type === "element") {
      const names = node.properties.className;
      const style = Array.isArray(names) ? [classes, ...names].join(" ").trim() : classes;
      node.children.forEach(child => render(child, style));
    } else if (node.type === "text") {
      node.value.split("\n").forEach((part, index) => {
        if (index) lines.push([]);
        const row = lines[lines.length - 1];
        if (part) row.push(classes ? <span key={row.length} className={classes}>{part}</span> : part);
      });
    }
  }
  if (highlighter.registered(language)) {
    for (const node of highlighter.highlight(language, text).children) render(node, "");
  } else render({ type: "text", value: text }, "");
  return <pre className="code" tabIndex={0} aria-label="Фрагмент исходного кода, только чтение">{lines.map((row, i) =>
    <code className={first + i === marked ? "marked" : undefined} key={i}><span className="line-number" aria-hidden="true">{first + i}</span>{row}{"\n"}</code>
  )}</pre>;
});
