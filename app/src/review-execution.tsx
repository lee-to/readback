import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ReviewPicker } from "./picker";
import { isReviewProvider, reviewProviderNames, type Review, type ReviewModel, type ReviewProfile, type ReviewProvider } from "./model";
import type { ReadbackApi, ReviewProviders } from "./api";

export function useReviewExecution(api: ReadbackApi, project: string, busy: boolean, initial?: ReviewProfile | null, preferredProvider?: string, threadId?: string) {
  const [providerChoice, setProviderChoice] = useState<ReviewProvider>();
  const [providers, setProviders] = useState<ReviewProviders>();
  const defaults = initial ?? providers?.preferred;
  const preferred = preferredProvider ?? defaults?.provider;
  const ids = providers?.ids ?? (api.reviewProviders ? [] : ["codex"] as ReviewProvider[]);
  const provider = providerChoice ?? (isReviewProvider(preferred) && ids.includes(preferred) ? preferred : ids[0]);
  const [catalog, setCatalog] = useState<{ provider: ReviewProvider; models: ReviewModel[]; error: string }>();
  const [modelId, setModelId] = useState("");
  const [effortChoice, setEffortChoice] = useState("");
  const [fastChoice, setFastChoice] = useState<boolean>();
  const [catalogAttempt, retryCatalog] = useState(0);
  const models = catalog?.provider === provider ? catalog?.models ?? [] : [];
  const catalogError = catalog?.provider === provider ? catalog?.error ?? "" : "";
  const importedModel = (!api.reviewProviders || defaults?.provider === provider)
    ? models.find((item) => item.model === defaults?.model) : undefined;
  const model = models.find((item) => item.model === modelId) ?? importedModel ?? models.find((item) => item.isDefault) ?? models[0];
  const tiers = provider === "codex" ? [
    ...(model?.supportedServiceTiers ?? model?.serviceTiers ?? []).map(({ id }) => id),
    ...(model?.additionalSpeedTiers ?? []),
  ] : [];
  const fastTier = tiers.includes("fast") ? "fast" : tiers.find((tier) => tier === "priority");
  const fast = Boolean(fastTier && (fastChoice ?? (importedModel && defaults?.service_tier)));
  const levels = model?.supportedReasoningEfforts.map((item) => item.reasoningEffort) ?? [];
  const requestedEffort = effortChoice || (!modelId && importedModel ? defaults?.effort ?? "" : "");
  const effort = levels.includes(requestedEffort) ? requestedEffort
    : levels.includes("high") ? "high"
    : model && levels.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : levels[0];
  const canUseCodexDefaults = provider === "codex" && !api.reviewProviders;
  const canUseBbDefaults = Boolean(api.reviewProviders && provider && catalog?.provider === provider && !models.length);
  const bbDefaults = canUseBbDefaults && defaults?.provider === provider ? defaults : undefined;
  const profile: ReviewProfile | null | undefined = model
    ? { ...(api.reviewProviders && {provider}), model: model.model, effort: effort ?? null, ...(fast && { service_tier: fastTier }) }
    : canUseBbDefaults ? { provider, model: bbDefaults?.model ?? "", effort: bbDefaults?.effort ?? null }
    : canUseCodexDefaults && catalogError ? null : undefined;

  useEffect(() => {
    if (!api.reviewProviders) return;
    let active = true;
    void api.reviewProviders(project, threadId).then((value) => { if (active) setProviders(value); })
      .catch((problem) => { if (active) setProviders({ids: [], notice: problem instanceof Error ? problem.message : String(problem)}); });
    return () => { active = false; };
  }, [api, project, threadId]);

  useEffect(() => {
    if (!provider) return;
    let active = true;
    setCatalog(undefined);
    void (api.reviewModels?.(project, provider, threadId) ?? api.invoke<ReviewModel[]>("review_models", { project })).then((items) => {
      if (active) setCatalog({provider, models: items, error: items.length ? "" : "Провайдер не вернул список моделей."});
    }).catch((problem) => { if (active) setCatalog({provider, models: [], error: String(problem)}); });
    return () => { active = false; };
  }, [api, project, provider, catalogAttempt, threadId]);

  const fields = <>
      {api.reviewProviders && <>
        <ReviewPicker kind="provider" label="Провайдер ревью" value={provider ?? ""}
          options={ids.length ? ids.map((id) => ({value: id, label: providers?.labels?.[id] ?? reviewProviderNames[id] ?? id}))
            : [{value: "", label: providers ? "Нет доступных провайдеров" : "Загружаем провайдеров…"}]}
          disabled={busy || !ids.length} onChange={(id) => {
            if (isReviewProvider(id)) { setProviderChoice(id); setModelId(""); setEffortChoice(""); setFastChoice(false); }
          }} />
        {providers?.notice && <small className="quiet" role="status">{providers.notice}</small>}
        {preferred && providers && !ids.some((id) => id === preferred) &&
          <small className="quiet">Выбранный провайдер ({preferred}) пока недоступен для ревью.</small>}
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
        {fastTier && <ReviewPicker kind="speed" label="Скорость Codex" value={fast ? "fast" : ""}
          options={[{ value: "", label: "Из настроек Codex" }, { value: "fast", label: "Fast · 1,5×", hint: "Повышенный расход лимита" }]}
          disabled={busy} onChange={(value) => setFastChoice(value === "fast")} />}
      </div>
      {api.reviewProviders && defaults?.model && defaults.provider === provider && !modelId && models.length > 0 && !importedModel &&
        <small className="quiet">Модели {defaults.model} нет среди доступных в bb. Выберите доступную модель.</small>}
      {catalogError && <div className="form-actions"><small className="quiet" role="status">{canUseCodexDefaults ? "Список моделей недоступен. Можно использовать настройки Codex." : canUseBbDefaults ? `${catalogError} Можно использовать настройки bb.` : catalogError}</small>
        <button type="button" className="button" title={catalogError} onClick={() => {
          setCatalog(undefined);
          retryCatalog((value) => value + 1);
        }}>Загрузить модели ещё раз</button></div>}
  </>;
  return { fields, profile, usesCodexDefaults: profile === null };
}

export function ReviewExecutionDialog({ api, review, onClose }: { api: ReadbackApi; review: Review; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [initial, setInitial] = useState<ReviewProfile | null>();
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    let active = true;
    void api.invoke<ReviewProfile | null>("review_execution", { id: review.id })
      .then(profile => { if (active) setInitial(profile); })
      .catch(problem => { if (active) setError(problem instanceof Error ? problem.message : String(problem)); });
    return () => { active = false; };
  }, [api, review.id]);
  return <dialog className="review-execution" ref={dialog} aria-labelledby="review-execution-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h2 id="review-execution-title">{api.reviewProviders ? "Провайдер и модель" : "Модель ревью"}</h2>
    <p className="quiet">Настройки применятся при следующем запуске или перепроверке.</p>
    {initial !== undefined ? <ExecutionForm api={api} review={review} initial={initial} onClose={onClose} />
      : <><p className={error ? "alert" : "quiet"} role={error ? "alert" : "status"}>{error || "Загружаем настройки…"}</p>
        <button className="button" type="button" onClick={onClose}>Закрыть</button></>}
  </dialog>;
}

function ExecutionForm({ api, review, initial, onClose }: { api: ReadbackApi; review: Review; initial: ReviewProfile | null; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const { fields, profile } = useReviewExecution(api, review.repository, saving, initial, undefined, review.bb_thread_id);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (profile === undefined || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.invoke("update_review_execution", { id: review.id, profile });
      onClose();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      setSaving(false);
    }
  }
  return <form onSubmit={event => void save(event)}>
    {fields}
    {error && <p className="alert" role="alert">{error}</p>}
    <div className="form-actions">
      <button className="button primary" type="submit" disabled={saving || profile === undefined}>{saving ? "Сохраняем…" : "Сохранить"}</button>
      <button className="button" type="button" disabled={saving} onClick={onClose}>Отмена</button>
    </div>
  </form>;
}
