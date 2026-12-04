import { ReviewPicker, type PickerOption } from "./picker";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { isReviewProvider, reviewProviderNames } from "./model";
import type { Branches, ReviewModel, ReviewInput, ReviewProfile, ReviewProvider, WorkspaceMode } from "./model";
import type { ProjectFolder, ReadbackApi, ReviewProviders } from "./api";

export function basename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function branchName(ref: string) {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

type ProjectProps = {
  projects: string[];
  creating: boolean;
  disabled: boolean;
  onAdd: (path: string) => void;
  onOpen: (path: string) => void;
  onCreate: () => void;
  onBack: () => void;
  onError: (error: string) => void;
  chooseFolder?: ReadbackApi["chooseFolder"];
  listProjectFolders?: ReadbackApi["listProjectFolders"];
};

export function Projects({ projects, creating, disabled, onAdd, onOpen, onCreate, onBack, onError, chooseFolder, listProjectFolders }: ProjectProps) {
  const [path, setPath] = useState("");
  const pathInput = useId();
  const [folders, setFolders] = useState<ProjectFolder[]>();
  const [folderError, setFolderError] = useState(false);
  const [folderAttempt, setFolderAttempt] = useState(0);

  useEffect(() => {
    if (!listProjectFolders) return;
    let active = true;
    setFolders(undefined);
    setFolderError(false);
    void listProjectFolders().then((items) => {
      if (active) setFolders(items);
    }, () => {
      if (active) setFolderError(true);
    });
    return () => { active = false; };
  }, [listProjectFolders, folderAttempt]);

  async function chooseDirectory() {
    try {
      const selected = await chooseFolder?.();
      if (typeof selected === "string") setPath(selected);
    } catch (error) { onError(String(error)); }
  }

  const catalogStatus = listProjectFolders && (folderError
    ? <div className="form-actions"><span role="status">Не удалось загрузить список проектов.</span>
      <button className="button" type="button" onClick={() => setFolderAttempt((attempt) => attempt + 1)}>Повторить</button>
    </div>
    : !folders ? <p className="quiet" role="status">Загружаем проекты…</p> : null);

  if (creating) return (
    <form className="create-form" onSubmit={(event) => { event.preventDefault(); onAdd(path.trim()); }}>
      <div><h1>Создать проект</h1><p className="quiet">Укажите путь к локальному Git-репозиторию.</p></div>
      {folders?.length ? <ReviewPicker label="Существующий проект" kind="project" placeholder="Выбрать проект"
        value={path} options={folders.map(({ path, name }) => ({ value: path, label: name, hint: path }))}
        onChange={setPath} disabled={disabled} /> : catalogStatus}
      <div className="project-path">
        <label htmlFor={pathInput}>Папка проекта</label>
        <div className="field-row">
          <input id={pathInput} value={path} onChange={(event) => setPath(event.target.value)} required placeholder="/путь/к/репозиторию"
            spellCheck={false} disabled={disabled} />
          {chooseFolder && <button className="button" type="button" onClick={() => void chooseDirectory()} disabled={disabled}>Выбрать папку</button>}
        </div>
      </div>
      <div className="form-actions">
        <button className="button primary" type="submit" disabled={disabled || !path.trim()}>Создать проект</button>
        {(projects.length > 0 || listProjectFolders) && <button className="button" type="button" onClick={onBack} disabled={disabled}>Назад к проектам</button>}
      </div>
    </form>
  );

  const pathKey = (path: string) => path.replace(/\/+$/, "") || path;
  const entries = new Map(projects.map(path => [pathKey(path), { path, name: basename(path), saved: true }]));
  for (const folder of folders ?? []) {
    const key = pathKey(folder.path);
    const existing = entries.get(key);
    entries.set(key, { path: existing?.path ?? key, name: folder.name, saved: existing?.saved ?? false });
  }

  return (
    <section className="create-form project-picker">
      <div className="section-line"><h1>Проекты</h1>
        <button className="button primary" type="button" onClick={onCreate} disabled={disabled}>Создать проект</button>
      </div>
      {catalogStatus}
      {entries.size === 0 && !catalogStatus && <p className="quiet">Пока нет проектов. Добавьте папку Git-репозитория.</p>}
      <ul className="card-list">
        {Array.from(entries.values(), ({ path, name, saved }) => <li key={path}>
          <button type="button" aria-label={`Открыть проект ${name}`} onClick={() => saved ? onOpen(path) : onAdd(path)} disabled={disabled}>
            <strong>{name}</strong><span>{path}</span>
          </button>
        </li>)}
      </ul>
    </section>
  );
}

function targetFor(branches: Branches, source: string): string {
  const target = branches.default_target;
  if (!target || target === source) return "";
  const label = branchName(source);
  return source.startsWith("refs/heads/") && branchName(target) === `origin/${label}` ? "" : target;
}

function ReviewTaskFields({ task, instruction, disabled, onTask, onInstruction }: {
  task: string; instruction: boolean; disabled: boolean;
  onTask: (value: string) => void; onInstruction: (value: boolean) => void;
}) {
  return <div className="review-task-fields">
    <label className="task-instruction"><input type="checkbox" checked={instruction}
      onChange={(event) => onInstruction(event.target.checked)} disabled={disabled} />
      Инструкция получения ТЗ
    </label>
    <label>{instruction ? "Где получить ТЗ" : "ТЗ или что нужно проверить"}
      <textarea rows={5} required value={task} onChange={(event) => onTask(event.target.value)} maxLength={8000}
        placeholder={instruction ? "Укажите источник и нужную задачу или документ." : "Вставьте требования или поясните, какие изменения проверяем."}
        disabled={disabled} />
    </label>
    {instruction && <small className="quiet">Readback получит ТЗ по этой инструкции перед ревью.</small>}
  </div>;
}

export function EditReviewTask({ initial, instruction, disabled, onCancel, onSave }: {
  initial: string; instruction: boolean; disabled: boolean; onCancel: () => void;
  onSave: (task: string, instruction: boolean) => void;
}) {
  const [task, setTask] = useState(initial);
  const [isInstruction, setInstruction] = useState(instruction);
  return <form className="review-task-edit" onSubmit={(event) => {
    event.preventDefault();
    if (task.trim()) onSave(task.trim(), isInstruction);
  }}>
    <ReviewTaskFields task={task} instruction={isInstruction} disabled={disabled} onTask={setTask} onInstruction={setInstruction} />
    <div className="form-actions">
      <button className="button primary" disabled={disabled || !task.trim()}>Сохранить</button>
      <button className="button" type="button" onClick={onCancel}>Отмена</button>
    </div>
  </form>;
}

export function ReviewSetup({ api, project, busy, incoming, onCreate, onCancel }: {
  api: ReadbackApi; project: string; busy: boolean;
  incoming?: { threadId: string; title: string; task: string; targetBranch: string | null; providerId?: string; profile?: ReviewProfile; returnToThread: () => void };
  onCreate: (input: ReviewInput) => void;
  onCancel: () => void;
}) {
  const [branches, setBranches] = useState<Branches>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [source, setSource] = useState("");
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState<WorkspaceMode>("local");
  const [task, setTask] = useState(incoming?.task ?? "");
  const [taskIsInstruction, setTaskIsInstruction] = useState(false);
  const [checkCommand, setCheckCommand] = useState("");

  const [providerChoice, setProviderChoice] = useState<ReviewProvider>();
  const [providers, setProviders] = useState<ReviewProviders>();
  const defaults = incoming ? incoming.profile : providers?.preferred;
  const preferred = incoming?.providerId ?? defaults?.provider ?? "codex";
  const ids = providers?.ids ?? (api.reviewProviders ? [] : ["codex"] as ReviewProvider[]);
  const provider = providerChoice ?? (isReviewProvider(preferred) && ids.includes(preferred) ? preferred : ids[0]);
  const [catalog, setCatalog] = useState<{ provider: ReviewProvider; models: ReviewModel[]; error: string }>();
  const [modelId, setModelId] = useState("");
  const [effortChoice, setEffortChoice] = useState("");
  const [catalogAttempt, retryCatalog] = useState(0);
  const models = catalog?.provider === provider ? catalog?.models ?? [] : [];
  const catalogError = catalog?.provider === provider ? catalog?.error ?? "" : "";
  const importedModel = (defaults?.provider ?? "codex") === provider
    ? models.find((item) => item.model === defaults?.model) : undefined;
  const model = models.find((item) => item.model === modelId) ?? importedModel ?? models.find((item) => item.isDefault) ?? models[0];
  const levels = model?.supportedReasoningEfforts.map((item) => item.reasoningEffort) ?? [];
  const requestedEffort = effortChoice || (!modelId && importedModel ? defaults?.effort ?? "" : "");
  const effort = levels.includes(requestedEffort) ? requestedEffort
    : levels.includes("high") ? "high"
    : model && levels.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : levels[0];
  const canUseCodexDefaults = provider === "codex" && !api.reviewProviders;
  const canUseBbDefaults = Boolean(api.reviewProviders && provider && catalog?.provider === provider && !models.length);
  const bbDefaults = canUseBbDefaults && defaults?.provider === provider ? defaults : undefined;
  const canCreate = !busy && Boolean(branches && task.trim() && (model || canUseBbDefaults || (canUseCodexDefaults && catalogError)));

  useEffect(() => {
    if (!api.reviewProviders) return;
    let active = true;
    void api.reviewProviders(project, incoming?.threadId).then((value) => { if (active) setProviders(value); })
      .catch((problem) => { if (active) setProviders({ids: [], notice: problem instanceof Error ? problem.message : String(problem)}); });
    return () => { active = false; };
  }, [api, project, incoming?.threadId]);

  useEffect(() => {
    if (!provider) return;
    let active = true;
    setCatalog(undefined);
    void (api.reviewModels?.(project, provider, incoming?.threadId) ?? api.invoke<ReviewModel[]>("review_models", { project })).then((items) => {
      if (active) setCatalog({provider, models: items, error: items.length ? "" : "Провайдер не вернул список моделей."});
    }).catch((problem) => { if (active) setCatalog({provider, models: [], error: String(problem)}); });
    return () => { active = false; };
  }, [api, project, provider, catalogAttempt, incoming?.threadId]);

  const selection = useRef({ source, target });
  selection.current = { source, target };

  useEffect(() => {
    let active = true;
    void api.invoke<Branches>("project_branches", { project }).then((data) => {
      if (!active) return;
      const selection = data.current ?? "";
      setBranches(data);
      setSource(selection);
      const target = incoming?.targetBranch;
      const matched = target && [
        target, "refs/heads/" + target, "refs/remotes/" + target, "refs/remotes/origin/" + target,
      ].find((ref) => ref !== selection && data.refs.includes(ref));
      setTarget(matched || targetFor(data, selection));
      setMode("local");
    }).catch((problem) => { if (active) setError(String(problem)); });
    return () => { active = false; };
  }, [api, project, incoming?.targetBranch]);

  async function refreshBranches() {
    setRefreshing(true);
    setError("");
    try {
      const data = await api.invoke<Branches>("project_branches", { project, refresh: true });
      const { source, target } = selection.current;
      const next = !branches || source === (branches.current ?? "") || !data.refs.includes(source)
        ? data.current ?? "" : source;
      setBranches(data);
      setSource(next);
      setTarget(branches && (!target || (data.refs.includes(target) && target !== next)) ? target : targetFor(data, next));
      if (next !== (data.current ?? "")) setMode((old) => old === "local" ? "commits" : old);
      setError(data.warning ?? "");
    } catch (problem) { setError(String(problem)); }
    finally { setRefreshing(false); }
  }

  const options: PickerOption[] = (branches?.refs ?? []).map((ref) => ({
    value: ref, label: branchName(ref), hint: ref === branches?.current ? "текущая" : ref.startsWith("refs/remotes/") ? "удалённая" : "локальная",
  }));

  function chooseBranch(next: string) {
    if (!branches) return;
    setSource(next);
    if (next !== (branches.current ?? "")) setMode((old) => old === "local" ? "commits" : old);
    if (!target || target === next) setTarget(targetFor(branches, next));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canCreate) onCreate({
      profile: model ? { ...(api.reviewProviders && {provider}), model: model.model, effort: effort ?? null }
        : canUseBbDefaults ? { provider, model: bbDefaults?.model ?? "", effort: bbDefaults?.effort ?? null } : null,
      project, task: task.trim(), taskIsInstruction, checkCommand: mode === "commits" ? "" : checkCommand.trim(), mode,
      sourceBranch: source || null, targetBranch: target || null,
      ...(incoming && { bbThreadId: incoming.threadId }),
    });
  }

  return (
    <form className="create-form session-setup" onSubmit={submit}>
      <h1>Новая сессия ревью</h1>
      {incoming && <p className="quiet">Исходная сессия · {incoming.title}</p>}
      {error ? <div className="alert" role="alert">{error}</div> : !branches && <p role="status" className="quiet">Загружаем ветки…</p>}
      <div className="branch-fields">
        <ReviewPicker kind="branch" label="Ветка PR" value={source} options={branches?.current ? options : [
          { value: "", label: branches ? "Текущий HEAD без ветки" : "Загрузка…" }, ...options]}
          disabled={busy || !branches} onChange={chooseBranch} onRefresh={refreshBranches} refreshing={refreshing} />
        <ReviewPicker kind="branch" label="Целевая ветка" value={target} options={[
          { value: "", label: "Без целевой ветки" }, ...options.filter((option) => option.value !== source)]}
          disabled={busy || !branches} onChange={setTarget} onRefresh={refreshBranches} refreshing={refreshing} />
      </div>
      <fieldset className="workspace-mode" disabled={busy || !branches}>
        <legend>Что проверяем</legend>
        <label className="mode-option">
          <input type="radio" name="workspace" value="commits" checked={mode === "commits"} onChange={() => setMode("commits")} />
          <span><strong>Коммиты ветки</strong><small>Локально, без переключения ветки. {target ? "Изменения относительно целевой ветки." : "Без целевой ветки — изменения последнего коммита."}</small></span>
        </label>
        <label className="mode-option">
          <input type="radio" name="workspace" value="local" checked={mode === "local"}
            disabled={Boolean(branches && source !== (branches.current ?? ""))} onChange={() => setMode("local")} />
          <span><strong>Рабочая папка</strong><small>Текущая папка, включая незакоммиченные правки.</small></span>
        </label>
        <label className="mode-option">
          <input type="radio" name="workspace" value="worktree" checked={mode === "worktree"} onChange={() => setMode("worktree")} />
          <span><strong>Worktree</strong><small>Отдельная копия из коммита выбранной ветки.</small></span>
        </label>
      </fieldset>
      {api.reviewProviders && <>
        <ReviewPicker kind="provider" label="Провайдер ревью" value={provider ?? ""}
          options={ids.length ? ids.map((id) => ({value: id, label: providers?.labels?.[id] ?? reviewProviderNames[id] ?? id}))
            : [{value: "", label: providers ? "Нет доступных провайдеров" : "Загружаем провайдеров…"}]}
          disabled={busy || !ids.length} onChange={(id) => {
            if (isReviewProvider(id)) { setProviderChoice(id); setModelId(""); setEffortChoice(""); }
          }} />
        {providers?.notice && <small className="quiet" role="status">{providers.notice}</small>}
        {incoming?.providerId && providers && !ids.some((id) => id === incoming.providerId) &&
          <small className="quiet">Провайдер исходной сессии ({incoming.providerId}) пока недоступен для ревью.</small>}
      </>}
      <div className="branch-fields">
        <ReviewPicker kind="model" label={api.reviewProviders ? "Модель" : "Модель Codex"} value={model?.model ?? ""}
          options={models.length ? models.map((item) => ({ value: item.model, label: item.displayName || item.model }))
            : [{ value: "", label: canUseBbDefaults ? bbDefaults?.model || "Из настроек bb" : catalogError ? canUseCodexDefaults ? "Из настроек Codex" : "Модели недоступны" : "Загружаем модели…" }]}
          disabled={busy || !model} onChange={(id) => { setModelId(id); setEffortChoice(""); }} />
        <ReviewPicker kind="effort" label="Уровень рассуждения" value={effort ?? ""}
          options={levels.length ? levels.map((value) => ({ value, label: value }))
            : [{ value: "", label: model ? "Задаёт модель" : canUseBbDefaults ? bbDefaults?.effort || "Из настроек bb" : catalogError ? canUseCodexDefaults ? "Из настроек Codex" : "Уровни недоступны" : "Загружаем уровни…" }]}
          disabled={busy || !levels.length} onChange={setEffortChoice} />
      </div>
      {api.reviewProviders && defaults?.model && (defaults.provider ?? "codex") === provider && !modelId && models.length > 0 && !importedModel &&
        <small className="quiet">Модели {defaults.model} нет среди доступных в bb. Выберите доступную модель.</small>}
      {catalogError && <div className="form-actions"><small className="quiet" role="status">{canUseCodexDefaults ? "Список моделей недоступен. Можно создать сессию с настройками Codex." : canUseBbDefaults ? `${catalogError} Можно создать сессию с настройками bb.` : catalogError}</small>
        <button type="button" className="button" title={catalogError} onClick={() => {
          setCatalog(undefined);
          retryCatalog((value) => value + 1);
        }}>Загрузить модели ещё раз</button></div>}
      <ReviewTaskFields task={task} instruction={taskIsInstruction} disabled={busy} onTask={setTask} onInstruction={setTaskIsInstruction} />
      {api.reviewProviders && taskIsInstruction && <small className="quiet">ТЗ по инструкции получает Codex. Если Codex недоступен, вставьте текст ТЗ.</small>}
      {mode !== "commits" && <label><span className="field-caption">Команда проверки <small>необязательно</small></span>
        <input value={checkCommand} onChange={(event) => setCheckCommand(event.target.value)} maxLength={800}
          placeholder="Например, npm test" spellCheck={false} disabled={busy} />
      </label>}
      <div className="form-actions">
        <button className="button primary" type="submit" disabled={!canCreate}>{catalogError && canUseCodexDefaults ? "Создать с настройками Codex" : "Создать сессию ревью"}</button>
        <button className="button" type="button" disabled={busy || refreshing || (!branches && !error)} onClick={() => void refreshBranches()}>{refreshing ? "Обновляем ветки…" : "Обновить ветки с сервера"}</button>
        <button className="button" type="button" onClick={onCancel}>Отмена</button>
      </div>
    </form>
  );
}
