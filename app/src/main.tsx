import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { App } from "./app";
import type { ReadbackApi } from "./api";
import "./style.css";

const api: ReadbackApi = {
  invoke: (command, args = {}) => invoke("readback", { request: { command, args } }),
  chooseFolder: () => open({ directory: true, multiple: false, title: "Папка проекта" }),
  listenProgress: (onMessage) => listen<{ id: string; message: string }>("readback-progress", (event) => onMessage(event.payload.id, event.payload.message)),
  confirmDelete: (message) => ask(message, { title: "Удалить сессию ревью", kind: "warning", okLabel: "Удалить", cancelLabel: "Отмена" }),
};

function DesktopMarkdown({ content, className }: { content: string; className?: string }) {
  return <div className={className}><Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
    a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>,
    img: ({ alt }) => alt ?? null,
    table: ({ children }) => <div className="task-markdown-table"><table>{children}</table></div>,
  }}>{content}</Markdown></div>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App api={api} TaskMarkdown={DesktopMarkdown} /></StrictMode>);
