mod activity;
mod focus;
mod agent;
mod bb_worker;
mod brief;
mod layers;
mod overhead;
mod quality;
mod review;
mod triage;
mod workspace;

use agent::{Result, TurnMode, absolute_directory};
use review::{AdditionalFindings, Feedback, Review, Revision, WorkspaceMode};
#[cfg(test)]
use review::Report;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    fs::OpenOptions,
    io::{self, Read},
    path::{Path, PathBuf},
};
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;
use workspace::Workspace;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewInput {
    profile: Option<review::ReviewProfile>,
    project: String,
    task: String,
    #[serde(default)]
    task_is_instruction: bool,
    bb_thread_id: Option<String>,
    session_path: Option<String>,
    check_command: String,
    source_branch: Option<String>,
    target_branch: Option<String>,
    mode: WorkspaceMode,
    #[serde(default)]
    review_mode: review::ReviewMode,
}

#[derive(Deserialize)]
struct FeedbackInput {
    revision: String,
    #[serde(default)]
    block: String,
    #[serde(default)]
    text: String,
    finding: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Check,
    CheckLocal,
}

#[derive(Deserialize)]
#[serde(tag = "command", content = "args", rename_all = "snake_case")]
enum Request {
    Desktop {},
    LinkedReview {
        #[serde(rename = "threadId")]
        thread_id: String,
        #[serde(rename = "sessionPath")]
        session_path: Option<String>,
    },
    ReadReviewFindings { id: String, #[serde(default)] offset: usize },
    ReviewActivity { #[serde(default)] watching: Vec<String> },
    AgentStatus {},
    EngineVersion {},
    ReviewModels { project: String },
    AddProject {
        path: String,
    },
    SelectProject {
        project: String,
    },
    ProjectBranches {
        project: String,
        #[serde(default)]
        refresh: bool,
    },
    CreateReview {
        input: ReviewInput,
    },
    RunReview {
        id: String,
    },
    ReviewExecution { id: String },
    UpdateReviewExecution { id: String, profile: Option<review::ReviewProfile> },
    UpdateReviewTask { id: String, task: String, #[serde(default, rename = "taskIsInstruction")] task_is_instruction: bool },
    FindMoreIssues {
        id: String,
        revision: String,
    },
    FocusReview { id: String, revision: String, target: String, #[serde(default)] message: String, #[serde(default)] recheck: bool, #[serde(default)] clarify: bool },
    CheckSelection { id: String, revision: String, #[serde(default)] single: bool, selected: std::collections::BTreeMap<String, String> },
    PrepareFindings { id: String, revision: String },
    DecideFinding { id: String, revision: String, index: usize, decision: triage::Decision, #[serde(default)] comment: String },
    SaveFeedback {
        id: String,
        feedback: FeedbackInput,
    },
    AnswerQuestion { id: String, revision: String, question: usize, answer: String },
    OpenCodexTask {
        id: String,
        revision: String,
        prompt: String,
    },
    ReviewAction {
        id: String,
        revision: String,
        action: Action,
    },
    DeleteReview {
        id: String,
    },
    Overhead {
        id: String,
        revision: String,
        ensure: bool,
    },
    RetryOverhead {
        id: String,
        revision: String,
        block: String,
    },
    SetOverheadPaused { id: String, revision: String, paused: bool },
}

fn dispatch(data: &Path, request: Request, progress: impl Fn(&str, &str)) -> Result<Value> {
    fn output(value: impl Serialize) -> Result<Value> {
        serde_json::to_value(value).map_err(|error| error.to_string())
    }

    if env::var_os("READBACK_BB_REVIEW").is_some()
        && matches!(request, Request::AgentStatus {} | Request::ReviewModels { .. } | Request::OpenCodexTask { .. }) {
        return Err("Это действие доступно в автономном Readback. В bb используйте каталог провайдеров и сессии bb.".into());
    }
    if matches!(request, Request::AgentStatus {}) {
        return output(agent::codex_available());
    }
    if matches!(request, Request::EngineVersion {}) {
        return output(env!("CARGO_PKG_VERSION"));
    }
    let db = review::open(data)?;
    let operation_id = match &request {
        Request::RunReview { id } | Request::FindMoreIssues { id, .. } | Request::SaveFeedback { id, .. }
        | Request::UpdateReviewTask { id, .. } | Request::FocusReview { id, .. } | Request::PrepareFindings { id, .. } | Request::DecideFinding { id, .. } | Request::AnswerQuestion { id, .. }
        | Request::ReviewAction { id, .. } | Request::DeleteReview { id } => Some(id.as_str()),
        _ => None,
    };
    // Older desktop processes still take this lock exclusively.
    let _compatibility = if operation_id.is_some() || matches!(request, Request::CreateReview { .. }) {
        let file = OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(data.join("operations.lock")).map_err(|e| e.to_string())?;
        file.try_lock_shared().map_err(|_| "Дождитесь завершения операции предыдущей версии Readback.")?;
        Some(file)
    } else { None };
    let _session_lock = operation_id.map(|id| activity::lock(data, id)).transpose()?;
    match request {
        Request::Desktop {} => {
            let active = activity::list(&db, data)?;
            let mut state = output(review::desktop(&db)?)?;
            state["activity"] = output(active)?;
            Ok(state)
        }
        Request::LinkedReview { thread_id, session_path } => {
            let path = session_path.as_deref().map(absolute_directory).transpose()?;
            output(review::linked_review(&db, &thread_id, path.as_deref())?)
        }
        Request::ReadReviewFindings { id, offset } => triage::read_findings(&db, &review::load(&db, &id)?, offset),
        Request::ReviewActivity { watching } => {
            let active = activity::list(&db, data)?;
            let mut finished = Vec::new();
            for id in watching.iter().filter(|id| !active.contains_key(*id)) {
                if let Ok(r) = review::load(&db, id) { finished.push(r); }
            }
            Ok(json!({"active":active,"finished":finished}))
        }
        Request::AgentStatus {} | Request::EngineVersion {} => unreachable!(),
        Request::ReviewModels { project } => output(agent::models(&review::find_project(&db, &project)?)?),
        Request::AddProject { path } => {
            let chosen = absolute_directory(&path)?;
            let root = Workspace::open(&chosen, data)?.repository(&chosen)?;
            let repository = root.to_str().ok_or("Путь к проекту должен быть UTF-8.")?;
            review::add_project(&db, repository)?;
            output(repository)
        }
        Request::SelectProject { project } => output(review::select_project(&db, &project)?),
        Request::ProjectBranches { project, refresh } => {
            let repository = review::find_project(&db, &project)?;
            let mut workspace = Workspace::open(&repository, data)?;
            output(if refresh { workspace.refresh_branches(&repository)? } else { workspace.branches(&repository)? })
        }
        Request::CreateReview { input } => output(create_review(data, &db, input)?),
        Request::UpdateReviewTask { id, task, task_is_instruction } => {
            let mut review = review::load(&db, &id)?;
            if !review.revisions.is_empty() {
                return Err("У этой сессии уже есть отчёт. Для другого ТЗ создайте новую сессию.".into());
            }
            let (task, instruction) = review_brief(&task, task_is_instruction, review.review_mode)?;
            review.task = task;
            review.task_instruction = instruction;
            review.error = None;
            review::save(&db, &review)?;
            output(review)
        }
        Request::RunReview { id } => activity::track(&db, &id, "Подготавливаем ревью", |stage| {
            output(run_review(data, &db, &id, |message| { stage(message); progress(&id, message); })?)
        }),
        Request::ReviewExecution { id } => {
            let review = review::load(&db, &id)?;
            output(review::execution_profile(&db, &review, None)?)
        }
        Request::UpdateReviewExecution { id, profile } => {
            let review = review::load(&db, &id)?;
            if let Some(profile) = &profile { validate_profile(&review.repository, profile)?; }
            review::set_execution_profile(&db, &id, &profile)?;
            output(profile)
        }
        Request::FindMoreIssues { id, revision } => activity::track(&db, &id, "Ищем дополнительные проблемы", |stage| {
            let mut review = review::load(&db, &id)?;
            review.require_full_review()?;
            find_more_issues(data, &db, &mut review, &revision, |message| { stage(message); progress(&id, message); })?;
            triage::collect(&mut review, &db)?;
            review.error = None;
            review::save(&db, &review)?;
            output(review)
        }),
        Request::FocusReview { id, revision, target, message, recheck, clarify } => {
            let label = if clarify { "Уточняем вердикт" } else if recheck { "Проверяем исправление замечания" } else { "Пересматриваем вывод" };
            activity::track(&db, &id, label, |_| {
                let mut review = review::load(&db, &id)?;
                review.require_full_review()?;
                focus::run(data, &db, &mut review, &revision, &target, &message, recheck, clarify)?;
                review::save(&db, &review)?;
                if clarify && review.current()?.focus.get(&target).and_then(|turns| turns.last())
                    .is_some_and(|turn| turn.verdict == focus::Verdict::Keep)
                    && let Some(finding) = target.strip_prefix("note/")
                    && overhead::requeue_scope_assessment(&db, &id, &revision, finding)? {
                    overhead::kick(data, &db)?;
                }
                output(review)
            })
        }
        Request::CheckSelection { id, revision, single, selected } => {
            let review = review::load(&db, &id)?;
            let current = review.current()?;
            let assessments: std::collections::HashMap<_, _> = overhead::list(&db, &id, &current.id)?.into_iter()
                .filter_map(|note| Some((note.block.strip_prefix("@note/")?.to_owned(), note.assessment?))).collect();
            let accepted: std::collections::BTreeMap<_, _> = current.decisions.iter().filter(|(index, choice)| {
                choice.status == triage::Decision::Accepted && triage::eligible(current, **index)
                    && !triage::clarification_pending(&review, current, **index)
                    && !assessments.get(&index.to_string()).is_some_and(|assessment| !assessment.within_scope() || assessment.duplicate_of().is_some())
            }).map(|(index, choice)| (index.to_string(), choice.comment.clone())).collect();
            let matches = if single {
                selected.len() == 1 && selected.iter().all(|(index, comment)| accepted.get(index) == Some(comment))
            } else {
                !selected.is_empty() && selected == accepted
            };
            if revision != current.id || !matches || !selected.keys().all(|index| assessments.get(index).is_some_and(triage::Assessment::within_scope)) {
                return Err("Состав задания изменился. Откройте вкладку «Замечания» заново.".into());
            }
            output(())
        }
        Request::PrepareFindings { id, revision } => {
            let mut review = review::load(&db, &id)?;
            review.require_full_review()?;
            if review.current()?.id != revision { return Err("Выберите текущую версию.".into()); }
            if triage::collect(&mut review, &db)? { review::save(&db, &review)?; }
            overhead::enqueue(&db, &review, review.current()?)?;
            overhead::kick(data, &db)?;
            output(review)
        }
        Request::DecideFinding { id, revision, index, decision, comment } => {
            let mut review = review::load(&db, &id)?;
            let current = review.current()?;
            if current.id != revision || index >= review.feedback.len() || comment.len() > 8000 || !triage::eligible(current, index) {
                return Err("Выберите актуальную находку.".into());
            }
            if decision == triage::Decision::Accepted {
                let assessment = overhead::list(&db, &id, &revision)?.into_iter()
                    .find(|note| note.block == format!("@note/{index}")).and_then(|note| note.assessment)
                    .ok_or("Дождитесь проверки находки перед принятием.")?;
                if let Some(number) = assessment.duplicate_of() {
                    return Err(format!("Эта находка повторяет замечание №{number}. Откройте исходное замечание."));
                }
                if assessment.outside_scope() {
                    return Err("Предлагаемая правка за рамками ТЗ. Уточните вердикт по замечанию.".into());
                }
                if !assessment.within_scope() {
                    return Err("Сначала подтвердите связь замечания с текущим ТЗ или регрессией из diff.".into());
                }
                if triage::clarification_pending(&review, current, index) {
                    return Err("Сначала уточните вердикт по замечанию.".into());
                }
            }
            review.revisions.last_mut().unwrap().decisions.insert(index, triage::Choice { agent: false, status: decision, comment: comment.trim().into() });
            review::save(&db, &review)?;
            output(review)
        }
        Request::SaveFeedback { id, feedback } => {
            let mut review = review::load(&db, &id)?;
            review.require_full_review()?;
            if save_feedback(&mut review, feedback)? {
                review::save(&db, &review)?;
            }
            output(review)
        }
        Request::AnswerQuestion { id, revision, question, answer } => {
            let mut review = review::load(&db, &id)?;
            let layers = review.revisions.last_mut().filter(|r| r.id == revision)
                .and_then(|r| r.layers.as_mut()).ok_or("Выберите текущую версию ревью.")?;
            let answer = answer.trim();
            if question >= layers.questions.len() || answer.is_empty() || answer.len() > 16000 {
                return Err("Проверьте вопрос и текст ответа.".into());
            }
            layers.answers.insert(question, answer.to_owned());
            layers.answer_ids.entry(question).or_insert_with(|| format!("{revision}:{question}"));
            review::save(&db, &review)?;
            output(review)
        }
        Request::OpenCodexTask { id, revision, prompt } => {
            let review = review::load(&db, &id)?;
            if review.current()?.id != revision || prompt.trim().is_empty()
                || prompt.len() > 80_000 || prompt.contains('\0') {
                return Err("Проверьте версию ревью и текст задачи.".into());
            }
            let mut workspace = Workspace::open(&review.repository, data)?;
            if workspace.snapshot(&review)? != review.current()?.tree {
                return Err("Рабочая копия изменилась. Обновите ревью перед передачей задачи.".into());
            }
            agent::open_external_task(&review.worktree, &prompt)?;
            output(())
        }
        Request::ReviewAction {
            id,
            revision,
            action,
        } => {
            let mut review = review::load(&db, &id)?;
            review.require_full_review()?;
            review.error = apply_action(data, &mut review, &revision, action).err();
            review::save(&db, &review)?;
            output(review)
        }
        Request::DeleteReview { id } => {
            let review = review::load(&db, &id)?;
            Workspace::open(&review.repository, data)?.discard(&review)?;
            output(review::delete(&db, &id)?)
        }
        Request::Overhead {
            id,
            revision,
            ensure,
        } => {
            if ensure {
                let review = review::load(&db, &id)?;
                review.require_full_review()?;
                if let Some(current) = review.revisions.last().filter(|item| item.id == revision) {
                    overhead::enqueue(&db, &review, current)?;
                    overhead::kick(data, &db)?;
                }
            }
            output(overhead::list(&db, &id, &revision)?)
        }
        Request::RetryOverhead {
            id,
            revision,
            block,
        } => {
            overhead::retry(&db, &id, &revision, &block)?;
            overhead::kick(data, &db)?;
            output(overhead::list(&db, &id, &revision)?)
        }
        Request::SetOverheadPaused { id, revision, paused } => {
            let review = review::load(&db, &id)?;
            review.require_full_review()?;
            let current = review.current()?;
            if current.id != revision { return Err("Выберите текущую версию ревью.".into()); }
            overhead::set_paused(&db, &id, paused)?;
            if !paused {
                overhead::enqueue(&db, &review, current)?;
                overhead::kick(data, &db)?;
            }
            output(overhead::list(&db, &id, &revision)?)
        }
    }
}

fn save_feedback(review: &mut Review, feedback: FeedbackInput) -> Result<bool> {
    let current = review.current()?;
    if current.id != feedback.revision {
        return Err("Выберите текущую версию ревью.".into());
    }
    let (block, text) = if let Some(index) = feedback.finding {
        let finding = current.additional_review.as_ref().and_then(|review| review.findings.get(index))
            .ok_or("Находка отсутствует в этом снимке.")?;
        (String::new(), format!("{}\n\n{}", finding.title, finding.explanation))
    } else {
        let text = feedback.text.trim();
        if !current.report.ids().any(|id| id == feedback.block) || text.is_empty() || text.len() > 16_000 {
            return Err("Проверьте блок и текст замечания.".into());
        }
        (feedback.block, text.to_owned())
    };
    if review.feedback.iter().any(|item| item.revision == feedback.revision && match feedback.finding {
        Some(_) => item.finding == feedback.finding,
        None => item.finding.is_none() && item.source_key.as_deref().is_none_or(|key| key == "manual")
            && item.block == block && item.text == text,
    }) {
        return Ok(false);
    }
    review.feedback.push(Feedback {
        anchors: Vec::new(), revision: feedback.revision, block, text, finding: feedback.finding,
        source_key: Some(feedback.finding.map_or_else(|| "manual".into(), |index| format!("extra/{index}"))),
        addressed_in: None,
    });
    Ok(true)
}

fn validate_profile(repository: &Path, profile: &review::ReviewProfile) -> Result<()> {
    if profile.service_tier.as_deref().is_some_and(|tier| !matches!(tier, "fast" | "priority")
        || profile.provider.as_deref().is_some_and(|provider| provider != "codex")) {
        return Err("Fast доступен только для поддерживаемых моделей Codex.".into());
    }
    if env::var_os("READBACK_BB_REVIEW").is_some() {
        let invalid_provider = profile.provider.as_deref().is_some_and(|id| {
            id.is_empty() || id.len() > 128 || id.chars().any(|character| character.is_whitespace() || character.is_control())
        });
        if invalid_provider || profile.model.len() > 256 || profile.effort.as_deref().is_some_and(|level| level.is_empty() || level.len() > 100) {
            return Err("Проверьте провайдера, модель и уровень рассуждения.".into());
        }
        return Ok(());
    }
    if profile.provider.is_some() {
        return Err("Этот провайдер доступен при запуске ревью из bb.".into());
    }
    let catalog = agent::models(repository)?;
    let model = catalog.iter().find(|m| m.model == profile.model).ok_or("Модель больше недоступна в Codex.")?;
    let supported = &model.supported_reasoning_efforts;
    let valid_effort = match &profile.effort {
        Some(level) => supported.iter().any(|e| e.reasoning_effort == *level),
        None => supported.is_empty(),
    };
    if !valid_effort { return Err("Уровень рассуждения недоступен для выбранной модели.".into()); }
    if profile.service_tier.as_deref().is_some_and(|tier| !model.supports_fast(tier)) {
        return Err("Fast недоступен для выбранной модели Codex.".into());
    }
    Ok(())
}

fn review_brief(task: &str, is_instruction: bool, mode: review::ReviewMode) -> Result<(String, Option<String>)> {
    let context = if mode == review::ReviewMode::Immersion && !is_instruction && task.trim().is_empty() {
        "Как устроены изменения в выбранном снимке"
    } else {
        task
    };
    brief::input(context, is_instruction)
}

fn create_review(data: &Path, db: &Connection, input: ReviewInput) -> Result<Review> {
    let (task, task_instruction) = review_brief(&input.task, input.task_is_instruction, input.review_mode)?;
    let session_path = input.session_path.as_deref().map(absolute_directory).transpose()?;
    if input.bb_thread_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128 ||
        !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')) {
        return Err("Некорректный идентификатор исходной сессии.".into());
    }
    let _bb_link = if let Some(thread_id) = &input.bb_thread_id {
        let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(data.join(format!("bb-review-{thread_id}.lock"))).map_err(|error| error.to_string())?;
        lock.try_lock().map_err(|_| "Ревью этой сессии уже создаётся. Повторите попытку после завершения.")?;
        if let Some(id) = review::linked_review(db, thread_id, session_path.as_deref())? {
            return review::load(db, &id);
        }
        Some(lock)
    } else { None };
    let check_command = if input.review_mode == review::ReviewMode::Immersion {
        String::new()
    } else {
        input.check_command.trim().to_owned()
    };
    if check_command.len() > 1500 {
        return Err("Укажите команду проверки длиной до 1500 байт.".into());
    }
    if input.mode == WorkspaceMode::Commits && !check_command.is_empty() {
        return Err("Для запуска команды выберите рабочую папку или Worktree.".into());
    }
    if !check_command.is_empty()
        && shell_words::split(&check_command).map_or(true, |args| args.is_empty())
    {
        return Err("Команда проверки не читается. Проверьте кавычки.".into());
    }
    let repository = review::find_project(db, &input.project)?;
    let scope = session_path.as_ref().map(|path| {
        path.strip_prefix(&repository)
            .map(Path::to_owned)
            .map_err(|_| "Рабочая папка сессии находится вне выбранного Git-репозитория.")
    }).transpose()?.filter(|path| !path.as_os_str().is_empty());
    if let Some(profile) = &input.profile { validate_profile(&repository, profile)?; }
    let id = Uuid::new_v4().to_string();
    let mut agent = Workspace::open(&repository, data)?;
    let workspace = agent.setup(
        &repository,
        &id,
        input.mode,
        input.source_branch.as_deref(),
        input.target_branch.as_deref(),
    )?;
    let base = agent.scoped_tree(&repository, &workspace.base, scope.as_deref())?;
    let review = Review {
        profile: input.profile,
        id,
        repository,
        worktree: workspace.worktree,
        scope,
        base,
        source_head: Some(workspace.head),
        source_branch: input.source_branch,
        target_branch: input.target_branch,
        mode: input.mode,
        review_mode: input.review_mode,
        task,
        task_instruction,
        bb_thread_id: input.bb_thread_id,
        check_command,
        thread: None,
        revisions: Vec::new(),
        feedback: Vec::new(),
        legacy_pushed: false,
        error: None,
    };
    let save = if review.scope.is_some() {
        agent.retain(&review, "base", &review.base).and_then(|_| review::save(db, &review))
    } else {
        review::save(db, &review)
    };
    if let Err(error) = save {
        let _ = agent.discard(&review);
        return Err(error);
    }
    Ok(review)
}

fn run_review(
    data: &Path,
    db: &Connection,
    id: &str,
    progress: impl Fn(&str),
) -> Result<Review> {
    let mut review = review::load(db, id)?;
    review.profile = review::execution_profile(db, &review, None)?;
    review.error = None;
    review::save(db, &review)?;
    let result = (|| {
        if review.task.is_empty() {
            if let Some(instruction) = &review.task_instruction {
                progress("Получаем ТЗ по инструкции");
                review.task = brief::fetch(data, &review, instruction)
                    .map_err(|error| format!("Получение ТЗ · {error}"))?;
                review::save(db, &review)?;
            }
        }
        progress("Готовим снимок изменений");
        run_agent(data, db, &mut review, progress)
    })();
    if let Err(error) = result {
        review.error = Some(error);
    }
    let full_review = review.review_mode == review::ReviewMode::Full;
    if review.error.is_none() && full_review { triage::collect(&mut review, db)?; }
    review::save(db, &review)?;
    if review.error.is_none() {
        let _ = db.execute("DELETE FROM review_checkpoints WHERE review=?1", [&review.id]);
        if full_review && overhead::enqueue(db, &review, review.current()?).is_ok() {
            let _ = overhead::kick(data, db);
        }
    }
    Ok(review)
}

fn run_agent(
    data: &Path,
    db: &Connection,
    review: &mut Review,
    progress: impl Fn(&str),
) -> Result<()> {
    let duplicate_notes: std::collections::HashSet<_> = match review.revisions.last() {
        Some(previous) => overhead::list(db, &review.id, &previous.id)?.into_iter().filter_map(|note| {
            let index = note.block.strip_prefix("@note/")?.parse::<usize>().ok()?;
            note.assessment?.duplicate_of().map(|_| index)
        }).collect(),
        None => Default::default(),
    };
    let note_ids: Vec<_> = (0..review.feedback.len()).filter(|index| {
        !duplicate_notes.contains(index)
            && triage::latest_choice(&review.revisions, *index).map(|(_, choice)| choice.status) != Some(triage::Decision::Rejected)
    }).map(|index| index + 1).collect();
    let notes: Vec<_> = review
        .feedback
        .iter()
        .enumerate()
        .filter(|(index, _)| note_ids.binary_search(&(index+1)).is_ok())
        .map(|(index, item)| json!({
            "note":index + 1, "block":item.block, "text":item.text,
            "finding":item.finding,
            "tree":review.revisions.iter().find(|revision| revision.id == item.revision).map(|revision| &revision.tree),
        }))
        .collect();
    let mut workspace = Workspace::open(&review.repository, data)
        .map_err(|error| format!("Подготовка рабочей папки · {error}"))?;
    let before = workspace.snapshot(review)
        .map_err(|error| format!("Подготовка рабочей папки · {error}"))?;
    let (mut report, mut layers, profile) = layers::run(data, db, review, &before, json!(notes), &note_ids, &progress)?;
    progress("Проверяем ссылки и сохраняем снимок");
    let tree = workspace.snapshot(review)?;
    if before != tree {
        return Err("Файлы изменились во время ревью. Повторите анализ текущей версии.".into());
    }
    let files = workspace.files(&review.worktree, &review.base, &tree)?;
    let changes_since_previous = review.revisions.last().map(|previous| {
        workspace.files(&review.worktree, &previous.tree, &tree)
    }).transpose()?;
    let has_working_changes = Some(workspace.has_working_changes(review, &tree)?);
    let id = Uuid::new_v4().to_string();
    let mut anchors: Vec<_> = report.anchors().into_iter().chain(layers.anchors()).collect();
    anchors.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
    anchors.dedup();
    let total = anchors.len();
    let sources: Vec<_> = anchors.into_iter().enumerate()
        .map(|(i, anchor)| {
            if i % 10 == 0 { progress(&format!("Проверяем ссылки на снимке · {i}/{total}")); }
            workspace.verify(&review.worktree, &tree, anchor)
        })
        .collect();
    if let Some(check) = &mut layers.quality { check.verify(&sources, &files); }
    for decision in &mut report.decisions {
        if matches!(decision.reason_origin, review::ReasonOrigin::Documented)
            && !decision.reason_anchors.iter().any(|a| sources.iter().any(|s| s.verified && s.anchor == *a)) {
            decision.reason_origin = review::ReasonOrigin::Inferred;
        }
    }
    report.verify_rechecks(&note_ids, &sources)?;
    progress("Сохраняем отчёт ревью");
    workspace.retain(review, &id, &tree)?;
    review.thread = layers.threads.iter().rev().find(|thread| !thread.is_empty()).cloned();
    review.profile = profile.clone();
    review.revisions.push(Revision {
        focus: Default::default(),
        profile,
        decisions: Default::default(),
        layers: Some(layers),
        id: id.clone(),
        tree,
        report,
        files,
        changes_since_previous,
        additional_review: None,
        sources,
        check: None,
        has_working_changes,
    });
    Ok(())
}

fn find_more_issues(
    data: &Path,
    db: &Connection,
    review: &mut Review,
    id: &str,
    progress: impl Fn(&str),
) -> Result<()> {
    let answers = layers::answers(review);
    let skipped = triage::skipped_findings(review);
    let mut workspace = Workspace::open(&review.repository, data)?;
    let revision = review.revisions.last().filter(|revision| revision.id == id)
        .ok_or("Выберите текущую версию ревью.")?;
    let overhead: Vec<_> = overhead::list(db, &review.id, id)?.into_iter()
        .filter(|note| note.verdict.as_deref() == Some("overhead")).collect();
    let context = json!({
        "task":review.task, "base":review.base, "snapshot":revision.tree,
        "report":revision.report, "layers":revision.layers, "engineer_answers":answers, "review_notes":review.feedback, "overhead_findings":overhead,
        "additional_review":revision.additional_review, "skipped_findings":skipped,
    });
    let prompt = format!(
        "Сделай независимый дополнительный проход инженерного ревью в режиме чтения. Сначала изучи изменения через git diff <base> <snapshot>. Для чтения файлов используй git show <snapshot>:<path>. Проверь изменённое поведение и затронутых вызывающих: крайние случаи, несовместимые изменения, неподтверждённые сценарии тестов и выход за рамки ТЗ. {scope} {evidence} {criteria} Используй ограничение приёмки из report.acceptance_limit как контекст. {duplicates} Перед выдачей сравни кандидатов между собой, с report, layers, review_notes и additional_review. Повторы исключи из findings, даже если изменились заголовок, формулировка или ссылка на соседнюю строку. Отдельно прочитай skipped_findings. {skipped_rule} Проверяй выводы по коду.\n\nВерни до восьми новых конкретных выводов на русском языке. Для каждого выбери kind: error только для доказанного расхождения с требованием ТЗ, явным уточнением или контрактом, который нарушил данный diff, clarification если подтверждённое кодом поведение нарушает одну из допустимых трактовок требования, risk при условном последствии на достижимом пути с известным требованием или контрактом, recommendation для минимального улучшения внесённого изменения с конкретной пользой для этой задачи. Для clarification опиши в explanation неоднозначность и один конкретный вопрос, который изменит вердикт. Укажи краткий заголовок, условие возникновения и практическое последствие в explanation, а также от одной до трёх ссылок на точные строки текущего снимка в anchors. Для пробела тестов укажи строку непроверенного поведения или существующей проверки. Если новых проблем с доказательствами нет, верни пустой findings. Не меняй файлы, не запускай тесты и не выдавай предположения за находки.\n\n{context}",
        criteria = quality::CRITERIA, scope = review::FINDING_SCOPE, evidence = review::REVIEW_EVIDENCE, duplicates = triage::DUPLICATE_RULE, skipped_rule = triage::SKIPPED_FINDING_RULE
    );
    progress("Запускаем отдельную проверку агента");
    let profile = review::execution_profile(db, review, None)?;
    let mut agent = agent::connect(&review.repository, review, profile.as_ref(), None)?;
    let thread = agent.open_thread(&review.repository, TurnMode::Read)?;
    let response = agent.review(
        &review.repository, &thread, prompt,
        schemars::schema_for!(AdditionalFindings).to_value(),
        TurnMode::Read, &progress,
    )?;
    if response.len() > 64_000 {
        return Err("Ответ дополнительной проверки слишком большой.".into());
    }
    let result: AdditionalFindings = serde_json::from_str(&response)
        .map_err(|error| format!("Дополнительный отчёт нельзя открыть: {error}"))?;
    if result.findings.len() > 8 || result.findings.iter().any(|finding| {
        finding.title.trim().is_empty() || finding.explanation.trim().is_empty() || finding.anchors.len() > 3
    }) {
        return Err("Дополнительный отчёт содержит некорректные выводы.".into());
    }

    progress("Сверяем ссылки со снимком");
    let revision = review.revisions.last_mut().expect("validated current revision");
    let additional = revision.additional_review.get_or_insert_with(Default::default);
    additional.profile = agent.profile().cloned();
    additional.added = 0;
    additional.unverified = 0;
    for mut finding in result.findings {
        finding.title = finding.title.trim().to_owned();
        finding.anchors.retain(|anchor| {
            if let Some(stored) = revision.sources.iter_mut().find(|source| &source.anchor == anchor) {
                if !stored.verified {
                    *stored = workspace.verify(&review.repository, &revision.tree, anchor);
                }
                return stored.verified;
            }
            let source = workspace.verify(&review.repository, &revision.tree, anchor);
            if source.verified {
                revision.sources.push(source);
                true
            } else {
                false
            }
        });
        if finding.anchors.is_empty() {
            additional.unverified += 1;
        } else {
            additional.findings.push(finding);
            additional.added += 1;
        }
    }
    Ok(())
}

fn apply_action(data: &Path, review: &mut Review, requested: &str, action: Action) -> Result<()> {
    let current = review.current()?;
    if requested != current.id {
        return Err("Вы открыли предыдущую версию ревью.".into());
    }
    let mut workspace = Workspace::open(&review.repository, data)?;
    let tree = workspace.snapshot(review)?;
    if tree != current.tree {
        return Err("Исходный код изменился. Запустите повторное ревью.".into());
    }
    let result = workspace.check(review, matches!(action, Action::CheckLocal))?;
    if workspace.snapshot(review)? != tree {
        return Err("Проверка изменила файлы. Запустите повторное ревью.".into());
    }
    review
        .revisions
        .last_mut()
        .ok_or("Версия ревью не найдена.")?
        .check = Some(result);
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
async fn readback(app: AppHandle, request: Request) -> Result<Value> {
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        dispatch(&data, request, |id, message| {
            let _ = app.emit("readback-progress", json!({"id":id,"message":message}));
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn cli_request() -> Result<Value> {
    let data = env::var_os("READBACK_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            if cfg!(windows) {
                return env::var_os("LOCALAPPDATA")
                    .map(PathBuf::from)
                    .filter(|path| path.is_absolute())
                    .map(|path| path.join("dev.readback.desktop"));
            }
            let home = env::var_os("HOME").map(PathBuf::from);
            if cfg!(target_os = "macos") {
                return home.map(|path| path.join("Library/Application Support/dev.readback.desktop"));
            }
            env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .or_else(|| home.map(|path| path.join(".local/share")))
                .map(|path| path.join("readback"))
        })
        .ok_or("Не найден каталог данных Readback.")?;
    let mut input = Vec::new();
    io::stdin()
        .take(128 * 1024 + 1)
        .read_to_end(&mut input)
        .map_err(|error| error.to_string())?;
    if input.len() > 128 * 1024 {
        return Err("Запрос Readback слишком большой.".into());
    }
    let request = serde_json::from_slice(&input)
        .map_err(|error| format!("Некорректный запрос Readback: {error}"))?;
    dispatch(&data, request, |_, _| {})
}

fn main() {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|value| value.to_str()) {
        Some("--bb-bridge") => {
            let result = match cli_request() {
                Ok(data) => json!({"ok":true,"data":data}),
                Err(error) => json!({"ok":false,"error":error}),
            };
            println!("{result}");
            return;
        }
        Some("--overhead-worker") => {
            if let Some(path) = args.next() {
                if let Err(error) = overhead::worker(Path::new(&path)) {
                    eprintln!("{error}");
                }
            }
            return;
        }
        _ => {}
    }
    #[cfg(feature = "desktop")]
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![readback])
        .run(tauri::generate_context!())
        .expect("Readback failed to start");
    #[cfg(not(feature = "desktop"))]
    {
        eprintln!("Для вызова движка Readback используйте --bb-bridge.");
        std::process::exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_decodes_selection_when_args_precede_command() {
        for (single, selected) in [(true, json!({"0":"First"})), (false, json!({"0":"First","12":"Another"}))] {
            let request = json!({"args":{"id":"r","revision":"v","single":single,"selected":selected}, "command":"check_selection"});
            let request: Request = Deserialize::deserialize(&request).unwrap();
            assert!(matches!(request, Request::CheckSelection { selected: actual, .. } if json!(actual) == selected));
        }
    }
    use std::{fs, path::PathBuf, process::Command};

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("readback-test-{}", Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    #[test]
    #[ignore = "run with READBACK_BB_REVIEW=1 to use local Git without Codex"]
    fn bb_review_keeps_only_the_session_folder_in_its_snapshots() {
        let temporary = TestDir::new();
        let repo = temporary.0.join("mono");
        let service = repo.join("services/a");
        let neighbor = repo.join("services/aa");
        fs::create_dir_all(&service).unwrap();
        fs::create_dir_all(&neighbor).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Readback Test"]);
        git(&repo, &["config", "user.email", "readback@example.invalid"]);
        git(&repo, &["config", "commit.gpgSign", "false"]);
        git(&repo, &["config", "core.hooksPath", "/dev/null"]);
        for path in [&service, &neighbor] {
            fs::write(path.join("tracked.txt"), "base\n").unwrap();
        }
        git(&repo, &["add", "--all"]);
        git(&repo, &["commit", "-qm", "Base"]);
        git(&repo, &["switch", "-qc", "feature"]);
        for path in [&service, &neighbor] {
            fs::write(path.join("tracked.txt"), "changed\n").unwrap();
        }
        git(&repo, &["commit", "-qam", "Changes in both services"]);
        let data = temporary.0.join("state");
        let db = review::open(&data).unwrap();
        let project = dispatch(&data, Request::AddProject {
            path: service.to_string_lossy().into_owned(),
        }, |_, _| {}).unwrap();
        let repository = fs::canonicalize(&repo).unwrap();
        assert_eq!(project, json!(repository));
        let input = |mode, session_path, thread: &str| ReviewInput {
            review_mode: review::ReviewMode::Full,
            profile: None,
            project: repository.to_string_lossy().into_owned(),
            task: "Проверь изменения сервиса.".into(),
            task_is_instruction: false,
            bb_thread_id: Some(thread.into()),
            session_path,
            check_command: String::new(),
            source_branch: Some("refs/heads/feature".into()),
            target_branch: Some("refs/heads/main".into()),
            mode,
        };
        let path = Some(service.to_string_lossy().into_owned());
        let thread = "fixture_bb_review";
        let old = create_review(&data, &db, input(WorkspaceMode::Commits, None, thread)).unwrap();
        let scoped = create_review(&data, &db, input(WorkspaceMode::Commits, path.clone(), thread)).unwrap();
        assert_ne!(old.id, scoped.id);
        assert_eq!(scoped.scope.as_deref(), Some(Path::new("services/a")));
        assert_eq!(
            review::linked_review(&db, thread, Some(&fs::canonicalize(&service).unwrap())).unwrap(),
            Some(scoped.id.clone())
        );
        assert_eq!(create_review(&data, &db, input(WorkspaceMode::Commits, path.clone(), thread)).unwrap().id, scoped.id);
        assert!(review::load(&db, &old.id).is_ok());

        let mut workspace = Workspace::open(&repository, &data).unwrap();
        let tree = workspace.snapshot(&scoped).unwrap();
        assert_eq!(workspace.files(&repository, &scoped.base, &tree).unwrap(), ["services/a/tracked.txt"]);
        assert_eq!(git(&repository, &["ls-tree", "-r", "--name-only", &tree]), "services/a/tracked.txt");

        let local = create_review(&data, &db, input(WorkspaceMode::Local, path.clone(), "fixture_local")).unwrap();
        fs::write(neighbor.join("untracked.txt"), "outside\n").unwrap();
        assert_eq!(workspace.snapshot(&local).unwrap(), tree);
        assert!(!workspace.has_working_changes(&local, &tree).unwrap());
        fs::remove_dir_all(&service).unwrap();
        let deleted = workspace.snapshot(&local).unwrap();
        assert_eq!(workspace.files(&repository, &tree, &deleted).unwrap(), ["services/a/tracked.txt"]);

        fs::create_dir_all(&service).unwrap();
        let worktree = create_review(&data, &db, input(WorkspaceMode::Worktree, path, "fixture_worktree")).unwrap();
        fs::write(worktree.worktree.join("services/a/new.txt"), "inside\n").unwrap();
        let edited = workspace.snapshot(&worktree).unwrap();
        assert_eq!(workspace.files(&repository, &tree, &edited).unwrap(), ["services/a/new.txt"]);
    }

    #[test]
    #[ignore = "starts independent local Codex reviews on a disposable repository"]
    fn independent_overhead_and_delete() {
        let temporary = TestDir::new();
        let repo = temporary.0.join("repo");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Readback Test"]);
        git(&repo, &["config", "user.email", "readback@example.invalid"]);
        fs::write(
            repo.join("discount.py"),
            "def apply(value):\n    return value // 10\n",
        )
        .unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "Original discount"]);
        let repo = fs::canonicalize(&repo).unwrap();
        let data = temporary.0.join("readback");
        let db = review::open(&data).unwrap();
        review::add_project(&db, repo.to_str().unwrap()).unwrap();
        let input = |mode| ReviewInput {
            review_mode: review::ReviewMode::Full,
            profile: None,
            project: repo.to_str().unwrap().into(),
            task: "Одна процентная скидка для цены.".into(),
            task_is_instruction: false,
            bb_thread_id: None,
            session_path: None,
            check_command: String::new(),
            source_branch: Some("refs/heads/main".into()),
            target_branch: None,
            mode,
        };
        let mut session = create_review(&data, &db, input(WorkspaceMode::Worktree)).unwrap();
        fs::write(session.worktree.join("discount.py"),
            "def apply(value):\n    return stage(value)\n\ndef stage(value):\n    return value // 10\n").unwrap();
        let report = Report::parse(r#"{
          "summary":"Две функции для одного расчёта.",
          "requirements":[{"id":"R1","text":"Одна процентная скидка","implementation":"Деление на 10","anchors":[{"path":"discount.py","line":1}]}],
          "decisions":[{"id":"D1","requirement":"R1","title":"Промежуточная функция stage","reason":"Этап отдельной функцией","tradeoff":"Дополнительный вызов","anchors":[{"path":"discount.py","line":4}]}],
          "steps":[{"id":"B1","requirement":"R1","title":"Рассчитать скидку","effect":"Деление на 10","next":[],"anchors":[{"path":"discount.py","line":5}]}],
          "scenarios":[{"id":"T1","requirement":"R1","title":"Цена 100","given":"Цена 100","when":"Вызов apply","then":"Скидка 10","gap":"Теста в коде нет","anchors":[]}]
        }"#).unwrap();
        let mut workspace = Workspace::open(&repo, &data).unwrap();
        let tree = workspace.snapshot(&session).unwrap();
        let revision = "fixture-revision";
        workspace.retain(&session, revision, &tree).unwrap();
        let sources = report
            .anchors()
            .into_iter()
            .map(|anchor| workspace.verify(&session.worktree, &tree, anchor))
            .collect();
        session.revisions.push(Revision {
        focus: Default::default(),
            profile: None,
        decisions: Default::default(),
            layers: None,
            id: revision.into(),
            tree: tree.clone(),
            report,
            files: vec!["discount.py".into()],
            changes_since_previous: None,
            additional_review: None,
            sources,
            check: None,
            has_working_changes: Some(true),
        });
        review::save(&db, &session).unwrap();
        overhead::enqueue(&db, &session, session.current().unwrap()).unwrap();
        overhead::enqueue(&db, &session, session.current().unwrap()).unwrap();
        assert_eq!(overhead::list(&db, &session.id, revision).unwrap().len(), 4);
        overhead::worker(&data).unwrap();
        let notes = overhead::list(&db, &session.id, revision).unwrap();
        assert!(
            notes.iter().all(|note| note.state == "done"
                && note
                    .comment
                    .as_ref()
                    .is_some_and(|comment| !comment.is_empty())),
            "{notes:?}"
        );
        let distinct: std::collections::HashSet<_> = notes
            .iter()
            .filter_map(|note| note.thread.as_ref())
            .collect();
        assert_eq!(
            distinct.len(),
            notes.len(),
            "Each block needs a fresh Codex thread"
        );
        eprintln!("Отдельные комментарии Codex к требованию, решению, шагу и тесту получены");

        git(&session.worktree, &["switch", "-qc", "external-fix"]);
        git(&session.worktree, &["commit", "-qam", "External change"]);
        let commit = git(&session.worktree, &["rev-parse", "HEAD"]);
        fs::write(
            session.worktree.join("local-draft.txt"),
            "Uncommitted worktree file",
        )
        .unwrap();
        dispatch(
            &data,
            Request::DeleteReview {
                id: session.id.clone(),
            },
            |_, _| {},
        )
        .unwrap();
        assert!(!session.worktree.exists());
        assert!(review::load(&db, &session.id).is_err());
        assert!(
            overhead::list(&db, &session.id, revision)
                .unwrap()
                .is_empty()
        );
        assert!(
            git(
                &repo,
                &[
                    "for-each-ref",
                    &format!("refs/readback/reviews/{}/", session.id)
                ]
            )
            .is_empty()
        );
        assert_eq!(git(&repo, &["rev-parse", "refs/heads/external-fix"]), commit);

        let local = create_review(&data, &db, input(WorkspaceMode::Local)).unwrap();
        fs::write(repo.join("local-draft.txt"), "Keep local file").unwrap();
        dispatch(
            &data,
            Request::DeleteReview {
                id: local.id.clone(),
            },
            |_, _| {},
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(repo.join("local-draft.txt")).unwrap(),
            "Keep local file"
        );
        assert!(review::load(&db, &local.id).is_err());
    }

    #[test]
    #[ignore = "uses a signed-in local Codex and a disposable Git repository"]
    fn live_workflow() {
        let temporary = TestDir::new();
        let repo = temporary.0.join("shop");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Readback Test"]);
        git(&repo, &["config", "user.email", "readback@example.invalid"]);
        fs::write(repo.join(".gitignore"), "__pycache__/\n").unwrap();
        fs::write(
            repo.join("discount.py"),
            "def discount(amount, already_used):\n    return amount // 10\n",
        )
        .unwrap();
        fs::write(repo.join("test_discount.py"),
            "import unittest\nfrom discount import discount\n\nclass DiscountTest(unittest.TestCase):\n    def test_first_use(self):\n        self.assertEqual(discount(100, False), 10)\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "Initial shop fixture"]);
        let original_head = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["switch", "-qc", "promo"]);
        fs::write(
            repo.join("discount.py"),
            "def discount(amount, already_used):\n    return 0 if already_used else amount // 10\n",
        )
        .unwrap();
        fs::write(repo.join("test_discount.py"),
            "import unittest\nfrom discount import discount\n\nclass DiscountTest(unittest.TestCase):\n    def test_first_use(self):\n        self.assertEqual(discount(100, False), 10)\n\n    def test_repeat_use(self):\n        self.assertEqual(discount(100, True), 0)\n").unwrap();
        git(&repo, &["commit", "-qam", "Existing promotion changes"]);
        let feature_head = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["switch", "-q", "main"]);
        let data = temporary.0.join("readback");
        let db = review::open(&data).unwrap();
        let mut workspace = Workspace::open(&repo, &data).unwrap();
        let repo = workspace.repository(&repo).unwrap();
        review::add_project(&db, repo.to_str().unwrap()).unwrap();
        let branches = workspace.branches(&repo).unwrap();
        assert_eq!(branches.current.as_deref(), Some("refs/heads/main"));
        assert_eq!(branches.default_target.as_deref(), Some("refs/heads/main"));
        assert!(
            workspace
                .setup(
                    &repo,
                    "wrong-local",
                    WorkspaceMode::Local,
                    Some("refs/heads/promo"),
                    None
                )
                .is_err()
        );
        let id = Uuid::new_v4().to_string();
        let work = workspace
            .setup(
                &repo,
                &id,
                WorkspaceMode::Worktree,
                Some("refs/heads/promo"),
                Some("refs/heads/main"),
            )
            .unwrap();
        assert_eq!(work.head, feature_head);
        assert_eq!(work.base, original_head);
        let mut session = Review {
            review_mode: review::ReviewMode::Full,
            profile: None,
            id, repository: repo.clone(), worktree: work.worktree, base: work.base,
            scope: None,
            source_head: Some(work.head), source_branch: Some("refs/heads/promo".into()),
            target_branch: Some("refs/heads/main".into()), mode: WorkspaceMode::Worktree,
            task_instruction: None,
            bb_thread_id: None,
            task: "Проверь существующий PR. Повторное применение должно возвращать 0, а первое — сохранить скидку в 10%. Проверь наличие теста для обоих случаев.".into(),
            check_command: "python3 -B -m unittest -q".into(),
            thread: None, revisions: Vec::new(), feedback: Vec::new(), legacy_pushed: false, error: None,
        };
        review::save(&db, &session).unwrap();

        let local_work = workspace
            .setup(
                &repo,
                "local",
                WorkspaceMode::Local,
                Some("refs/heads/main"),
                None,
            )
            .unwrap();
        assert_eq!(local_work.worktree, repo);
        let local = Review {
            id: "local".into(),
            worktree: local_work.worktree,
            base: local_work.base,
            source_head: Some(local_work.head),
            source_branch: Some("refs/heads/main".into()),
            target_branch: None,
            mode: WorkspaceMode::Local,
            ..session.clone()
        };
        fs::write(repo.join("LOCAL.md"), "Uncommitted local note\n").unwrap();
        let local_tree = workspace.snapshot(&local).unwrap();
        assert_eq!(
            workspace.files(&local.worktree, &local.base, &local_tree).unwrap(),
            vec!["LOCAL.md"]
        );
        git(&repo, &["switch", "-qc", "same-commit"]);
        assert!(
            workspace
                .snapshot(&local)
                .unwrap_err()
                .contains("ветка переключена")
        );
        git(&repo, &["switch", "-q", "main"]);
        fs::remove_file(repo.join("LOCAL.md")).unwrap();

        run_agent(&data, &db, &mut session, |phase| eprintln!("{phase}")).unwrap();
        let first = session.current().unwrap().clone();
        assert!(!first.files.is_empty());
        assert!(first.sources.iter().any(|source| source.verified));
        assert_eq!(first.has_working_changes, Some(false));
        apply_action(&data, &mut session, &first.id, Action::Check).unwrap();
        assert_eq!(
            session.current().unwrap().check.as_ref().unwrap().exit_code,
            0
        );
        review::save(&db, &session).unwrap();
        let feedback = FeedbackInput {
            revision: first.id.clone(),
            block: first.report.requirements[0].id.clone(),
            text: "Добавь правило о повторном применении в README.md.".into(),
            finding: None,
        };
        dispatch(&data, Request::SaveFeedback { id: session.id.clone(), feedback }, |_, _| {}).unwrap();
        session = review::load(&db, &session.id).unwrap();
        run_agent(&data, &db, &mut session, |phase| eprintln!("{phase}")).unwrap();
        assert_eq!(session.current().unwrap().tree, first.tree);
        assert!(!session.worktree.join("README.md").exists());
        assert!(session.feedback[0].addressed_in.is_none());

        fs::write(session.worktree.join("README.md"), "Повторное применение не даёт скидку.\n").unwrap();
        git(&session.worktree, &["add", "README.md"]);
        git(&session.worktree, &["commit", "-qm", "External README change"]);
        run_agent(&data, &db, &mut session, |phase| eprintln!("{phase}")).unwrap();
        let latest = session.current().unwrap();
        assert_ne!(latest.tree, first.tree);
        assert_eq!(latest.has_working_changes, Some(false));
        assert!(latest.files.contains(&"README.md".into()));
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), original_head);
        assert!(git(&repo, &["status", "--porcelain"]).is_empty());
    }
}
