use crate::{
    agent::{self, Result, TurnMode},
    review::{
        Anchor, Decision, Recheck, Report, Requirement, Review, ReviewMode, ReviewProfile, Scenario, Step,
    },
};
use schemars::JsonSchema;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct IntentItem {
    pub id: String,
    pub title: String,
    pub quote: String,
    pub criterion: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Question {
    pub block: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Relation {
    pub from: String,
    pub relation: String,
    pub to: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Dependency {
    pub block: String,
    #[serde(flatten)]
    pub edge: Relation,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Risk {
    #[serde(default)]
    pub kind: Option<crate::review::FindingKind>,
    pub block: String,
    pub condition: String,
    pub consequence: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Intent {
    items: Vec<IntentItem>,
    #[serde(default)]
    questions: Vec<Question>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Mapped<T> {
    block: T,
    dependencies: Vec<Relation>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Implementation {
    #[serde(default)]
    summary: String,
    requirements: Vec<Mapped<Requirement>>,
    decisions: Vec<Mapped<Decision>>,
    steps: Vec<Mapped<Step>>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Critique {
    quality: crate::quality::Quality,
    summary: String,
    acceptance_limit: String,
    scenarios: Vec<Scenario>,
    risks: Vec<Risk>,
    questions: Vec<Question>,
    #[serde(default)]
    carried_answers: Vec<CarriedAnswer>,
    rechecks: Vec<Recheck>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CarriedAnswer {
    id: String,
    block: String,
}

#[derive(Deserialize)]
struct Checkpoint {
    profile: Option<ReviewProfile>,
    stage_profiles: Option<[Option<ReviewProfile>; 2]>,
    first: String,
    intent: Intent,
    mapped: Option<(String, (Report, Vec<Dependency>))>,
}

fn save_checkpoint(db: &Connection, review: &str, context: &str, checkpoint: Value) -> Result<()> {
    db.execute(
        "INSERT INTO review_checkpoints (review, context, document) VALUES (?1, ?2, ?3)
         ON CONFLICT(review) DO UPDATE SET context=excluded.context, document=excluded.document",
        params![review, context, checkpoint.to_string()],
    ).map_err(|error| format!("Не удалось сохранить завершённый этап ревью. {error}"))?;
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Layers {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<crate::quality::Quality>,
    pub threads: [String; 3],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_profiles: Option<[Option<ReviewProfile>; 3]>,
    pub intent: Vec<IntentItem>,
    pub dependencies: Vec<Dependency>,
    pub risks: Vec<Risk>,
    pub questions: Vec<Question>,
    pub answers: BTreeMap<usize, String>,
    #[serde(default)]
    pub answer_ids: BTreeMap<usize, String>,
}

impl Layers {
    pub fn anchors(&self) -> impl Iterator<Item = &Anchor> {
        self.dependencies
            .iter()
            .flat_map(|item| &item.edge.anchors)
            .chain(self.risks.iter().flat_map(|item| &item.anchors))
            .chain(self.quality.iter().flat_map(|q| &q.findings).flat_map(|f| &f.anchors))
    }
}

struct SavedAnswer<'a> {
    question: &'a Question,
    answer: &'a str,
    revision: usize,
}

fn saved_answers(revisions: &[crate::review::Revision]) -> BTreeMap<String, SavedAnswer<'_>> {
    let mut latest = BTreeMap::new();
    let mut legacy_blocks = HashSet::new();
    for (version, revision) in revisions.iter().enumerate().rev() {
        let Some(layers) = &revision.layers else { continue };
        let mut copied_blocks = HashSet::new();
        for (index, answer) in &layers.answers {
            if let Some(question) = layers.questions.get(*index) {
                let id = if let Some(id) = layers.answer_ids.get(index) {
                    id.clone()
                } else {
                    // Legacy reports copied all answers for a surviving block at each revision.
                    if legacy_blocks.contains(question.block.as_str()) { continue; }
                    copied_blocks.insert(question.block.as_str());
                    format!("{}:{index}", revision.id)
                };
                latest.entry(id).or_insert(SavedAnswer { question, answer, revision: version + 1 });
            }
        }
        legacy_blocks.extend(copied_blocks);
    }
    latest
}

pub fn answers(review: &Review) -> Vec<Value> {
    answer_context(&saved_answers(&review.revisions))
}

fn answer_context(saved: &BTreeMap<String, SavedAnswer<'_>>) -> Vec<Value> {
    saved.iter().map(|(id, saved)| {
        json!({"id":id, "block":saved.question.block, "question":saved.question.text, "answer":saved.answer, "revision":saved.revision})
    }).collect()
}

fn set_questions(
    layers: &mut Layers,
    open: Vec<Question>,
    carry: Vec<CarriedAnswer>,
    saved: &BTreeMap<String, SavedAnswer<'_>>,
    blocks: &HashSet<&str>,
) -> Result<()> {
    let mut questions = open;
    let mut answers = BTreeMap::new();
    let mut answer_ids = BTreeMap::new();
    let mut seen = HashSet::new();
    for (index, question) in questions.iter().enumerate() {
        if !blocks.contains(question.block.as_str()) || question.text.trim().is_empty() {
            return Err(format!("Вопрос №{} пуст или ссылается на неизвестный блок.", index + 1));
        }
    }
    for entry in &carry {
        let Some(saved) = saved.get(&entry.id) else {
            return Err(format!("В carried_answers указан неизвестный ID ответа {:?}.", entry.id));
        };
        if !blocks.contains(entry.block.as_str()) || !seen.insert(&entry.id) {
            return Err(format!("Ответ {:?} повторяется или ссылается на неизвестный блок.", entry.id));
        }
        answers.insert(questions.len(), saved.answer.to_owned());
        answer_ids.insert(questions.len(), entry.id.clone());
        questions.push(Question { block: entry.block.clone(), text: saved.question.text.clone() });
    }
    layers.questions = questions;
    layers.answers = answers;
    layers.answer_ids = answer_ids;
    Ok(())
}

fn unpack<T>(
    items: Vec<Mapped<T>>,
    id: fn(&T) -> &str,
    dependencies: &mut Vec<Dependency>,
) -> Vec<T> {
    items
        .into_iter()
        .map(|item| {
            dependencies.extend(item.dependencies.into_iter().map(|edge| Dependency {
                block: id(&item.block).into(),
                edge,
            }));
            item.block
        })
        .collect()
}

fn schema<T: JsonSchema>() -> Value {
    schemars::schema_for!(T).to_value()
}

fn pass<T: DeserializeOwned, U>(
    profile: &mut Option<crate::review::ReviewProfile>,
    cwd: &Path,
    review: &Review,
    label: &str,
    prompt: String,
    mode: TurnMode,
    shape: Value,
    progress: &impl Fn(&str),
    validate: impl FnMut(T) -> Result<U>,
) -> Result<(String, U)> {
    progress(label);
    let stage = label.split_once(" · ").map_or(label, |(stage, _)| stage);
    let error_at_stage = |error: String| format!("{label} · {error}");
    let (mut agent, thread) = (|| {
        let mut agent = agent::connect(cwd, review, profile.as_ref(), None)?;
        let thread = agent.open_thread(cwd, mode)?;
        Ok((agent, thread))
    })().map_err(error_at_stage)?;
    let mut validate = validate;
    let mut attempt = |prompt, activity: &str| -> Result<Result<U>> {
        // Transport errors end the stage; a rejected response gets one correction turn.
        let output = agent.review(cwd, &thread, prompt, shape.clone(), mode, &|message| {
            progress(&format!("{activity} · {message}"))
        }).map_err(error_at_stage)?;
        if output.len() > 100_000 {
            return Ok(Err("Ответ превышает 100 000 байт. Сократи пояснения и повторяющиеся детали.".into()));
        }
        Ok(serde_json::from_str(&output)
            .map_err(|e| format!("Ответ не соответствует формату: {e}"))
            .and_then(&mut validate))
    };
    let data = match attempt(prompt, label)? {
        Ok(data) => data,
        Err(error) => {
            let activity = format!("{stage} · Исправляем ответ агента");
            progress(&activity);
            let prompt = format!("Предыдущий ответ не прошёл проверку. Причина: {error}\nИсправь предыдущий ответ на этом этапе. Сохрани исходное ТЗ, снимок и проверенные данные предыдущих этапов. Меняй только необходимое. Верни полный исправленный ответ по той же схеме.");
            attempt(prompt, &activity)?.map_err(|error| format!("{label} · Ответ не прошёл проверку после повторной попытки. {error}"))?
        }
    };
    *profile = agent.profile().cloned();
    Ok((thread, data))
}

fn quote_from_task<'a>(task: &'a str, quote: &str) -> Option<&'a str> {
    let quote = quote.trim();
    if quote.is_empty() {
        return None;
    }
    if let Some(start) = task.find(quote) {
        return Some(&task[start..start + quote.len()]);
    }
    // Formatting can turn a line break in the task into a space in the answer.
    let first = quote.chars().next()?;
    for (start, _) in task.match_indices(first) {
        let mut words = quote.split_whitespace().peekable();
        let mut remaining = &task[start..];
        while let Some(word) = words.next() {
            let Some(after_word) = remaining.strip_prefix(word) else {
                break;
            };
            if words.peek().is_none() {
                return Some(&task[start..task.len() - after_word.len()]);
            }
            remaining = after_word.trim_start();
            if remaining.len() == after_word.len() {
                break;
            }
        }
    }
    None
}

fn validate_intent(intent: &mut Intent, task: &str) -> Result<()> {
    if intent.items.is_empty() || intent.items.len() > 60 {
        return Err("Агент должен выделить от 1 до 60 требований.".into());
    }
    let mut ids = HashSet::new();
    for (index, item) in intent.items.iter_mut().enumerate() {
        let number = index + 1;
        if !crate::review::valid_id(&item.id) || !ids.insert(item.id.as_str()) {
            return Err(format!("У требования №{number} неверный или повторяющийся ID."));
        }
        if item.title.trim().is_empty() || item.criterion.trim().is_empty() {
            return Err(format!("У требования №{number} нет заголовка или критерия проверки."));
        }
        let quote = quote_from_task(task, &item.quote)
            .ok_or_else(|| format!("Цитата требования №{number} не найдена в тексте ТЗ."))?;
        item.quote = quote.to_owned();
    }
    for (index, question) in intent.questions.iter().enumerate() {
        if !ids.contains(question.block.as_str()) || question.text.trim().is_empty() {
            return Err(format!("Вопрос №{} пуст или ссылается на неизвестное требование.", index + 1));
        }
    }
    Ok(())
}

#[cfg(test)]
mod intent_tests {
    use super::{CarriedAnswer, Layers, Question, SavedAnswer, quote_from_task, set_questions};
    use std::collections::{BTreeMap, HashSet};

    #[test]
    fn quote_restores_original_whitespace_without_accepting_paraphrases() {
        let task = "Условие:\r\n  Один    код на заказ.\nКод действует сутки.";
        assert_eq!(quote_from_task(task, "Один код на заказ."), Some("Один    код на заказ."));
        assert_eq!(quote_from_task(task, "Условие: Один код"), Some("Условие:\r\n  Один    код"));
        assert_eq!(quote_from_task(task, "Один промокод на заказ."), None);
        assert_eq!(quote_from_task(task, "Один код на заказ"), Some("Один    код на заказ"));
        assert_eq!(quote_from_task(task, "кодна заказ"), None);
        assert_eq!(quote_from_task("ааа  в", "аа в"), Some("аа  в"));
    }

    #[test]
    fn carries_the_original_answer_by_id_to_a_new_requirement() {
        let answered = Question { block: "R1".into(), text: "Как сортировать заказы?".into() };
        let mut layers: Layers = serde_json::from_value(serde_json::json!({
            "threads": ["", "", ""], "intent": [], "dependencies": [], "risks": [], "questions": [], "answers": {},
        })).unwrap();
        let saved = BTreeMap::from([("first:0".into(), SavedAnswer {
            question: &answered, answer: "От новых к старым.", revision: 1,
        })]);
        let followup = Question { block: "R2".into(), text: "Что делать при одинаковых датах?".into() };
        set_questions(&mut layers, vec![followup], vec![CarriedAnswer { id: "first:0".into(), block: "R2".into() }],
            &saved, &HashSet::from(["R2"])).unwrap();
        assert_eq!(layers.questions.len(), 2);
        assert_eq!(layers.questions[1].block, "R2");
        assert_eq!(layers.questions[1].text, answered.text);
        assert_eq!(layers.answers, BTreeMap::from([(1, "От новых к старым.".into())]));
        assert_eq!(layers.answer_ids[&1], "first:0");
    }
}

pub fn run(
    data: &Path,
    db: &Connection,
    review: &Review,
    tree: &str,
    notes: Value,
    note_ids: &[usize],
    progress: &impl Fn(&str),
) -> Result<(Report, Layers, Option<crate::review::ReviewProfile>)> {
    let immersion = review.review_mode == ReviewMode::Immersion;
    let prior = review.revisions.last();
    let saved = saved_answers(&review.revisions);
    let answers = answer_context(&saved);
    let discussions: Vec<_> = prior.into_iter().flat_map(|r| &r.focus).filter_map(|(target, turns)| {
        turns.last().map(|t| json!({"target":target,"argument":t.message,"previous_verdict":t.verdict,
            "reasoning":t.reasoning,"snapshot":t.snapshot,"clarify":t.clarify}))
    }).collect();
    let prior_ids: Vec<_> = prior
        .into_iter()
        .flat_map(|r| &r.report.requirements)
        .map(|r| json!({"id":r.id,"title":r.text}))
        .collect();
    let intent_dir = data.join("intent-context");
    std::fs::create_dir_all(&intent_dir).map_err(|e| e.to_string())?;
    let mut brief =
        json!({"task":review.task,"prior_requirement_ids":prior_ids,"engineer_answers":answers});
    if immersion && let Some(instruction) = &review.task_instruction {
        brief["source_instruction"] = json!(instruction);
    }
    let mut checkpoint_context = json!({"engine":env!("CARGO_PKG_VERSION"),"brief":brief,"snapshot":tree,
        "base":review.base,"worktree":review.worktree,
        "previous_revision":prior.map(|r| &r.id),"discussions":discussions});
    if immersion { checkpoint_context["review_mode"] = json!(review.review_mode); }
    let checkpoint_context = checkpoint_context.to_string();
    let checkpoint: Option<String> = db.query_row(
        "SELECT document FROM review_checkpoints WHERE review=?1 AND json_remove(context, '$.requested_profile')=?2",
        params![review.id, checkpoint_context], |row| row.get(0),
    ).optional().map_err(|error| format!("Не удалось прочитать сохранённый этап ревью. {error}"))?;
    let mut profile = review.profile.clone();
    let (first, intent, mapped, [first_profile, mut second_profile]) = if let Some(saved) = checkpoint.and_then(|document| serde_json::from_str::<Checkpoint>(&document).ok()) {
        let profiles = saved.stage_profiles.unwrap_or_else(|| [saved.profile.clone(), saved.profile]);
        (saved.first, saved.intent, saved.mapped, profiles)
    } else {
        let mut shape = schema::<Intent>();
        let prompt = if immersion {
            shape["properties"].as_object_mut().unwrap().remove("questions");
            format!(
                "Выдели на русском отдельную тему для каждой задачи, которую пользователь хочет изучить. Сохрани номера задач в title, если они указаны. \
                 Учитывай source_instruction, если задачи были загружены: выделяй запрошенные задачи и конкретные вопросы пользователя. Если контекст общий, достаточно одной темы. \
                 У каждой темы короткий title, дословная непрерывная цитата quote из task и нейтральное описание того, что нужно объяснить, в criterion. \
                 Не оценивай выполнение, не ищи проблем, не открывай файлы. Сохраняй ID тем при совпадении смысла. \
                 ID должны быть уникальными и короткими, из латинских букв, цифр, дефиса или подчёркивания.\n\n{brief}"
            )
        } else {
            format!(
                "Разбери только переданное ТЗ и явные ответы инженера. Не открывай файлы. На русском выдели требования с кратким title, дословным непрерывным фрагментом quote из task и наблюдаемым критерием приёмки criterion. Копируй короткий фрагмент без добавления кавычек, многоточий или Markdown. Не додумывай правила. Когда термин или граница состояния допускают несколько трактовок (например, «начатое» может означать текущее или любое ранее начатое), зафиксируй только общее для них ожидание и задай вопрос о различии, которое меняет приёмку. Если задача задаёт только область ревью, создай один блок с её дословным фрагментом и явно укажи в criterion, что ожидаемое поведение не задано. Сохраняй ID прежних требований с тем же смыслом. У каждого требования уникальный короткий ID из латинских букв, цифр, дефиса или подчёркивания. Сверь возможные вопросы с engineer_answers по смыслу. Если ответ уже прояснил выбор, уточни criterion с учётом ответа. В questions верни только оставшиеся вопросы, ответы на которые меняют приёмку сформулированного требования. Одно лишь отсутствие описания произвольного сценария вопроса не требует. block — ID требования. До 60 блоков во всём ревью.\n\n{brief}"
            )
        };
        let (first, intent) = pass(
            &mut profile,
            &intent_dir,
            review,
            if immersion { "1/2 · Контекст изменений" } else { "1/3 · Намерение" },
            prompt,
            TurnMode::Intent,
            shape,
            progress,
            |mut intent: Intent| {
                validate_intent(&mut intent, &review.task)?;
                Ok(intent)
            },
        )?;
        save_checkpoint(db, &review.id, &checkpoint_context, json!({"first":first,"intent":intent,"stage_profiles":[profile,null]}))?;
        (first, intent, None, [profile.clone(), None])
    };
    let ids: HashSet<_> = intent.items.iter().map(|item| item.id.as_str()).collect();
    let history: Vec<_> = prior
        .into_iter()
        .flat_map(|r| {
            r.report
                .decisions
                .iter()
                .map(|d| (&d.id, &d.title))
                .chain(r.report.steps.iter().map(|s| (&s.id, &s.title)))
                .chain(r.report.scenarios.iter().map(|s| (&s.id, &s.title)))
        })
        .collect();
    let context = json!({"task":review.task,"intent":intent,"base":review.base,"snapshot":tree,"previous_snapshot":prior.map(|r| &r.tree),"prior_block_ids":history,"engineer_answers":answers,"previous_discussions":discussions});
    let mut map_schema = schema::<Implementation>();
    if immersion {
        map_schema["$defs"]["Requirement"]["properties"].as_object_mut().unwrap().remove("status");
    } else {
        map_schema["properties"].as_object_mut().unwrap().remove("summary");
    }
    let req_ids = json!(intent.items.iter().map(|i| &i.id).collect::<Vec<_>>());
    for pointer in [
        "/$defs/Requirement/properties/id",
        "/$defs/Decision/properties/requirement",
        "/$defs/Step/properties/requirement",
        "/$defs/Decision/properties/related_requirements/items",
    ] {
        map_schema
            .pointer_mut(pointer)
            .expect("implementation reference field")["enum"] = req_ids.clone();
    }
    let (second, (mut report, dependencies)) = if let Some(mapped) = mapped { mapped } else {
        let prompt = if immersion {
            format!(
                "По git diff <base> <snapshot> и git show <snapshot>:<path> объясни на русском, как в выбранной ветке устроены запрошенные задачи. \
                 Свяжи каждую тему с конкретными изменениями. Читай соседний код для объяснения вызовов и потока данных, не включай посторонние изменения. \
                 Если по выбранному diff нельзя связать задачу с изменениями, прямо укажи это в её описании, не выдумывай связи. \
                 В summary кратко опиши назначение изменений, основные компоненты и путь данных или управления. \
                 По каждому ID темы из intent.items объясни фактическое поведение в requirements, не оценивая соответствие ТЗ. Для каждой ссылки anchors дай пояснение в source_explanations в том же порядке. \
                 В decisions опиши ключевые решения и компромиссы. Укажи reason_origin: documented с точными reason_anchors, если причина указана в источнике, inferred для предположения и unknown, если мотив неизвестен. \
                 В steps опиши входы, переходы, развилки и результаты; next должен ссылаться на существующие ID шагов. \
                 В dependencies укажи значимые связи между компонентами как from, relation, to и приложи точные ссылки на снимок. \
                 Используй только ID тем из intent.items для requirement и related_requirements. ID всех блоков уникальны, сохраняй прежние ID по смыслу. \
                 Только чтение. Не ищи дефекты, риски, улучшения или пробелы в тестах.\n\n{context}"
            )
        } else {
            format!(
            "Работай с git diff <base> <snapshot> и git show <snapshot>:<path>. По каждому ID из intent.items объясни реализацию, включая отсутствующую. В source_explanations требования дай по одному короткому пояснению для каждой строки из anchors в том же порядке: какое наблюдаемое действие или ограничение эта строка связывает с требованием. Не повторяй путь или название требования; при отсутствии anchors верни пустой список. Для требования status: implemented только если вся реализация подтверждена ссылками на снимок, partial если покрыта часть, missing если подтверждено отсутствие нужного поведения, unknown если данных недостаточно или ожидаемое поведение не задано либо выбор между возможными трактовками меняет вердикт. Ссылки на код подтверждают фактическое поведение, но не определяют смысл неоднозначного ТЗ. На русском опиши наблюдаемое поведение, решения и компромиссы. Для решения укажи reason_origin: documented — причина явно зафиксирована в документе/комментарии, укажи точные строки именно основания в reason_anchors, inferred — твоя гипотеза, unknown — мотив неизвестен. В related_requirements только дополнительные ID требований. В steps.next указывай только существующие ID шагов даже для перехода между требованиями. В dependencies каждого блока укажи субъект, глагол и объект (кто вызывает, читает, записывает, зависит от чего), и точные строки. Укажи только затронутые связи. Проверь ограничения на входе и фактические переходы состояний. Описывай крайний случай только если он достижим по этим связям или прямо требуется ТЗ. Сохраняй прежние ID при совпадении смысла. Все ID блоков уникальны и короткие ASCII. Не присваивай прежний ID другому по смыслу блоку. Только чтение. Исследуй через git show и git diff, не запускай тесты и не приписывай их успешный запуск. Выводы на русском.\n\n{context}"
            )
        };
        let mapped = pass(
        &mut profile,
        &review.worktree,
        review,
        if immersion { "2/2 · Устройство изменений" } else { "2/3 · Устройство изменений" },
        prompt,
        TurnMode::Read,
        map_schema,
        progress,
        |map: Implementation| {
            let mut dependencies = Vec::new();
            if immersion && map.summary.trim().is_empty() {
                return Err("В summary кратко опиши, как устроены изменения.".into());
            }
            let mut report = Report {
                summary: map.summary,
                acceptance_limit: String::new(),
                requirements: unpack(map.requirements, |r| &r.id, &mut dependencies),
                decisions: unpack(map.decisions, |d| &d.id, &mut dependencies),
                steps: unpack(map.steps, |s| &s.id, &mut dependencies),
                scenarios: vec![],
                rechecks: vec![],
            };
            report.validate()?;
            for item in &intent.items {
                let requirement = report.requirements.iter_mut().find(|r| r.id == item.id)
                    .ok_or_else(|| format!("В requirements отсутствует блок {:?} из исходного ТЗ.", item.id))?;
                requirement.text = item.title.clone();
            }
            if let Some(extra) = report.requirements.iter().find(|r| !ids.contains(r.id.as_str())) {
                return Err(format!("В requirements есть блок {:?}, которого нет в исходном ТЗ.", extra.id));
            }
            for decision in &report.decisions {
                if let Some(id) = decision.related_requirements.iter().find(|id| !ids.contains(id.as_str())) {
                    return Err(format!("В related_requirements решения {:?} указан неизвестный ID {id:?}.", decision.id));
                }
            }
            if let Some(item) = dependencies.iter().find(|d| [&d.edge.from, &d.edge.to, &d.edge.relation].iter().any(|s| s.trim().is_empty())) {
                return Err(format!("У зависимости блока {:?} пустое поле from, to или relation.", item.block));
            }
            if dependencies.iter().map(|d| d.edge.anchors.len()).sum::<usize>() > 160 {
                return Err("В зависимостях больше 160 ссылок. Оставь только необходимые.".into());
            }
            Ok((report, dependencies))
        },
        )?;
        second_profile = profile.clone();
        save_checkpoint(db, &review.id, &checkpoint_context,
            json!({"first":first,"intent":intent,"mapped":mapped,"stage_profiles":[first_profile,second_profile]}))?;
        mapped
    };
    let mut layers = Layers {
        quality: None,
        threads: [first, second, String::new()],
        stage_profiles: None,
        intent: intent.items.clone(),
        dependencies,
        risks: vec![],
        questions: vec![],
        answers: BTreeMap::new(),
        answer_ids: BTreeMap::new(),
    };
    if immersion {
        if first_profile != second_profile {
            layers.stage_profiles = Some([first_profile, second_profile.clone(), None]);
        }
        return Ok((report, layers, second_profile));
    }
    let context = json!({"task":review.task,"intent":intent,"base":review.base,"snapshot":tree,"previous_snapshot":prior.map(|r| &r.tree),
        "map":{"requirements": report.requirements,"steps":report.steps,"decisions":report.decisions,"dependencies":layers.dependencies},"saved_notes":notes,"engineer_answers":answers,"prior_block_ids":history,
        "previous_discussions":discussions,"previous_rechecks":prior.map(|r| &r.report.rechecks), "skipped_findings":crate::triage::skipped_findings(review)});
    let mut critique_schema = schema::<Critique>();
    let block_ids = json!(report.ids().collect::<Vec<_>>());
    for name in ["Risk", "Question", "CarriedAnswer"] {
        critique_schema["$defs"][name]["properties"]["block"]["enum"] = block_ids.clone();
    }
    if saved.is_empty() {
        critique_schema["properties"]["carried_answers"]["maxItems"] = json!(0);
    } else {
        critique_schema["$defs"]["CarriedAnswer"]["properties"]["id"]["enum"] =
            json!(saved.keys().collect::<Vec<_>>());
    }
    critique_schema["$defs"]["Scenario"]["properties"]["requirement"]["enum"] = req_ids;
    let decision_field = &mut critique_schema["$defs"]["Scenario"]["properties"]["decisions"];
    if report.decisions.is_empty() {
        decision_field["maxItems"] = json!(0);
    } else {
        decision_field["items"]["enum"] =
            json!(report.decisions.iter().map(|d| &d.id).collect::<Vec<_>>());
    }
    let (third, ()) = pass(
        &mut profile,
        &review.worktree,
        review,
        "3/3 · Критическая проверка",
        format!(
            "Независимо перепроверь утверждения карты по git diff <base> <snapshot> и git show <snapshot>:<path>. При повторном ревью сравни previous_snapshot со snapshot. На русском дай summary и тестовые сценарии со связанным требованием и ID проверяемых решений в decisions. Заполняй gap только для доказанного пробела в автоматизированных тестах. Для такого пробела заполни действие when, ожидаемый результат then и anchors на код затронутого сценария или существующего теста. Дай пустой gap для остальных сценариев. {scope} {evidence} Короткое ограничение ручной приёмки запиши только в acceptance_limit. Если ограничения нет или оно не влияет на вывод, верни пустую строку. summary посвяти выводам по изменениям. Не утверждай, что запускал тесты. Каждый риск начинай со связи с ТЗ или прямой регрессией diff. Укажи условие, последствие и строки снимка. kind=error только для доказанного расхождения с требованием ТЗ, явным уточнением или контрактом, который нарушил данный diff. Уже внесённый выход за скоуп укажи только в quality.findings с category=scope. Если реальная неоднозначность меняет приёмку, помести вопрос в questions. Используй clarification только для подтверждённого кодом поведения, которое нарушает одну из допустимых трактовок требования. Укажи обе трактовки и что нужно уточнить. risk — возможный ущерб на достижимом пути при известном требовании или контракте, recommendation — минимальное улучшение внесённого изменения с конкретной пользой для этой задачи. При несогласии с картой перепроверь её по коду и применяй те же правила. {duplicates} Сверь risks, quality.findings и gap между собой и с saved_notes. Если замечание из saved_notes описывает ту же проблему, дай ему recheck. Отдельно прочитай skipped_findings. {skipped_rule} Номера из skipped_findings не включай в rechecks. questions — итоговый список нерешённых вопросов инженеру. Проверь предложенные intent.questions и свои вопросы по task и engineer_answers. Сохрани каждый по-прежнему открытый вопрос, если ответ влияет на приёмку, по одному на смысл. Если ответ уже прояснил вопрос, используй его при проверке и убери вопрос из списка, даже если изменились формулировка или блок. При частичном ответе спрашивай только о неясной части. Если новое ТЗ прямо противоречит сохранённому ответу, задай вопрос о конкретном противоречии. В carried_answers перенеси применимые ответы из engineer_answers: копируй их id и укажи block из текущей карты, к которому относится исходный вопрос. Сверяй смысл даже при смене ID блока. Переноси каждый подходящий ответ один раз; если старые записи относятся к одному вопросу, оставь ответ из самой новой версии. Readback сам покажет исходный вопрос и сохранённый ответ; их не нужно переписывать в questions. Для рисков и вопросов block — ID существующего требования, решения или шага карты. Для каждой saved_notes верни recheck с исходным номером note: fixed только с объяснением и точной ссылкой, open только если проблема осталась в рамках текущей задачи, unverified если для связи с задачей или вывода не хватает доказательств. Сохрани ID старых сценариев по смыслу. {criteria} В quality.findings верни только конкретные проблемы, по одной основной категории на причину, без повторов в risks. Укажи observation, практическое consequence и 1–3 точные ссылки на снимок, включая изменённый файл. block — существующий ID либо пустая строка для изменения вне карты. В quality.limits укажи категорию и причину, если для оценки не хватает данных. Пустые списки допустимы. Только чтение.\n\n{context}", criteria = crate::quality::CRITERIA, scope = crate::review::FINDING_SCOPE, evidence = crate::review::REVIEW_EVIDENCE, duplicates = crate::triage::DUPLICATE_RULE, skipped_rule = crate::triage::SKIPPED_FINDING_RULE
        ),
        TurnMode::Read,
        critique_schema,
        progress,
        |critique: Critique| {
            report.summary = critique.summary;
            report.acceptance_limit = critique.acceptance_limit.trim().to_owned();
            report.scenarios = critique.scenarios;
            report.rechecks = critique.rechecks;
            report.validate()?;
            report.validate_recheck_ids(note_ids)?;
            let blocks: HashSet<_> = report.ids().collect();
            if let Some(scenario) = report.scenarios.iter().find(|s| {
                s.decisions.iter().any(|id| !report.decisions.iter().any(|d| d.id == *id))
            }) {
                return Err(format!("Сценарий {:?} ссылается в decisions на неизвестное решение. Используй ID из карты.", scenario.id));
            }
            if let Some((index, _)) = critique.risks.iter().enumerate().find(|(_, r)| {
                !blocks.contains(r.block.as_str()) || r.condition.trim().is_empty() || r.consequence.trim().is_empty()
            }) {
                return Err(format!("Риск №{} ссылается на неизвестный блок или не содержит условия и последствия.", index + 1));
            }
            if critique.quality.findings.len() > 30 {
                return Err("В quality.findings больше 30 находок. Оставь самые существенные.".into());
            }
            if let Some((index, _)) = critique.quality.findings.iter().enumerate().find(|(_, f)| {
                (!f.block.is_empty() && !blocks.contains(f.block.as_str())) || f.observation.trim().is_empty()
                    || f.consequence.trim().is_empty() || f.anchors.len() > 3
            }) {
                return Err(format!("Проверь находку качества №{}: block, observation, consequence и не более трёх anchors.", index + 1));
            }
            set_questions(&mut layers, critique.questions, critique.carried_answers, &saved, &blocks)?;
            layers.quality = Some(critique.quality);
            layers.risks = critique.risks;
            if layers.anchors().count() > 160 || layers.questions.len() > 60 {
                return Err("В слоях ревью больше 60 вопросов или 160 ссылок. Сократи новые вопросы и ссылки.".into());
            }
            Ok(())
        },
    )?;
    layers.threads[2] = third;
    if first_profile != profile || second_profile != profile {
        layers.stage_profiles = Some([first_profile, second_profile, profile.clone()]);
    }
    Ok((report, layers, profile))
}
