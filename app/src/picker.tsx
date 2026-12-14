import { Icon } from "./icons";
import { useEffect, useId, useRef, useState } from "react";

export type PickerOption = { value: string; label: string; hint?: string };

export function ReviewPicker({ label, options, value, kind, disabled = false, placeholder, onChange, onRefresh, refreshing }: {
  label: string; options: PickerOption[]; value: string; kind: "branch" | "version" | "provider" | "model" | "effort" | "speed" | "requirement" | "project";
  disabled?: boolean; placeholder?: string; onChange: (value: string) => void; onRefresh?: () => void; refreshing?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const selected = options.find((option) => option.value === value);
  const term = search.trim().toLowerCase();
  const matches = term ? options.filter((option) => [option.value, option.label, option.hint]
    .some((text) => text?.toLowerCase().includes(term))) : options;
  const show = open && !disabled;

  function openMenu() {
    setSearch("");
    setActive(Math.max(0, options.findIndex((option) => option.value === value)));
    setOpen(true);
  }

  function closeMenu() {
    setOpen(false);
    trigger.current?.focus();
  }

  function choose(ref: string) {
    onChange(ref);
    closeMenu();
  }

  useEffect(() => {
    if (!show) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [show]);

  useEffect(() => {
    if (show) list.current?.children[active]?.scrollIntoView({block: "nearest"});
  }, [active, show, search]);

  return <div className={`branch-picker ${kind}-control`} ref={root} onBlur={(e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }}>
    <label id={id + "-label"} htmlFor={id}>{label}</label>
    <button type="button" id={id} ref={trigger} className="branch-trigger" disabled={disabled}
      aria-haspopup="listbox" aria-expanded={show} aria-controls={show ? id + "-list" : undefined}
      aria-labelledby={id + "-label " + id + "-value"} onClick={() => show ? closeMenu() : openMenu()}
      onKeyDown={(e) => { if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); openMenu(); } }}>
      {(kind === "branch" || kind === "version") && <Icon name={kind === "branch" ? "branch" : "history"} />}
      <span id={id + "-value"} title={selected?.label}>{selected?.label ?? placeholder}</span>
      {selected?.hint === "текущая" && kind === "branch" && <small>текущая</small>}
      <Icon name="chevron" />
    </button>
    {show && <div className="branch-menu">
      <div className="branch-search">
        <Icon name="search" />
        <input autoFocus autoComplete="off" spellCheck={false} role="combobox" aria-label={`Поиск · ${label}`}
          aria-autocomplete="list" aria-expanded="true" aria-controls={id + "-list"}
          aria-activedescendant={matches.length ? id + "-option-" + active : undefined}
          placeholder={{ project: "Найти проект…", requirement: "Найти требование…", branch: "Найти ветку…", version: "Найти версию…", provider: "Найти провайдера…", model: "Найти модель…", effort: "Найти уровень…", speed: "Найти режим…" }[kind]} value={search} onChange={(e) => { setSearch(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(); }
            if (e.key === "Tab") closeMenu();
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setActive(Math.max(0, Math.min(matches.length - 1, active + (e.key === "ArrowDown" ? 1 : -1))));
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (matches[active] !== undefined) choose(matches[active].value);
            }
          }} />
      </div>
      <ul id={id + "-list"} role="listbox" aria-labelledby={id + "-label"} ref={list}>
        {matches.map((option, i) => <li key={option.value} id={id + "-option-" + i} role="option" aria-selected={option.value === value}
          data-active={i === active} title={option.value || option.label} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(option.value)}>
          <span className="branch-check" aria-hidden="true">{option.value === value && <Icon name="check" />}</span>
          <span className="branch-name">{option.label}</span>
          {option.hint && <small>{option.hint}</small>}
        </li>)}
      </ul>
      {!matches.length && <p role="status" className="quiet">{{ project: "Проекты не найдены", requirement: "Требования не найдены", branch: "Локальных совпадений нет", version: "Версии не найдены", provider: "Провайдеры не найдены", model: "Модели не найдены", effort: "Уровни не найдены", speed: "Режимы не найдены" }[kind]}
        {onRefresh && <button type="button" className="button" disabled={refreshing} onMouseDown={(e) => e.preventDefault()} onClick={onRefresh}>
          {refreshing ? "Обновляем…" : "Обновить с сервера"}
        </button>}</p>}
    </div>}
  </div>;
}
