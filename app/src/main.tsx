import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import type { ReadbackApi } from "./api";
import "./style.css";

const api: ReadbackApi = {
  invoke: (command, args = {}) => invoke("readback", { request: { command, args } }),
  chooseFolder: () => open({ directory: true, multiple: false, title: "Папка проекта" }),
  listenProgress: (onMessage) => listen<{ id: string; message: string }>("readback-progress", (event) => onMessage(event.payload.id, event.payload.message)),
  confirmDelete: (message) => ask(message, { title: "Удалить сессию ревью", kind: "warning", okLabel: "Удалить", cancelLabel: "Отмена" }),
};

createRoot(document.getElementById("root")!).render(<StrictMode><App api={api} /></StrictMode>);
