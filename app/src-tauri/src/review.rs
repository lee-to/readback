use crate::agent::Result;
use rusqlite::{Connection, OptionalExtension, params};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    time::Duration,
};

pub const FINDING_SCOPE: &str = "Сначала установи скоуп, потом оцени серьёзность. Для каждой находки докажи одно из двух: она нарушает конкретное требование текущего ТЗ или явное уточнение инженера, либо конкретное изменение в diff создаёт или ухудшает достижимую регрессию существующего контракта. Во втором случае назови контракт, затронутый вход, поведение на base и snapshot и причинный фрагмент diff. Проверь ограничения выше по цепочке. Соседство, общий путь вызова, тот же файл и наличие реального дефекта сами по себе не доказывают связь с текущей задачей. Если для правки нужна отдельная задача, исключи её из ошибок, рисков, рекомендаций, пробелов тестов и итогов приёмки. Не предлагай попутные исправления, рефакторинг, косметику или расширение требований. Минимальная правка касается только причины в рамках задачи, даже если читать пришлось соседний код. Если конкретная неоднозначность меняет приёмку текущего ТЗ, задай вопрос; при недостатке доказательств не повышай кандидата до ошибки. Выход за рамки ТЗ отмечай только по уже внесённому лишнему изменению в diff, предложи убрать только его.";

pub const REVIEW_EVIDENCE: &str = "Различай дефект реализации, пробел автоматизированных тестов и ограничение источника. Пробел тестов — отдельное значимое достижимое поведение из ТЗ или затронутого контракта, для которого в коде отсутствует проверка ожидаемого результата. Назови вход, действие, результат и приведи строки реализации или неполного теста. Проверка того же алгоритма через другой вход нужна только при отдельном контракте или отличающемся поведении. Недоступные результаты ручной приёмки, наблюдения на production, воспроизведения на QA или история запросов — ограничение источника. Отсутствие этих материалов в Git-снимке ничего не доказывает о выполнении приёмки, качестве реализации или покрытии. Требование провести проверку не подразумевает хранение её артефактов в репозитории. Оформи такое ограничение один раз в сводке, если оно влияет на вывод. Для обозначений и требований с несколькими трактовками используй вопросы инженеру.";

#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Anchor {
    pub path: String,
    pub line: u32,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ImplementationStatus { Implemented, Partial, Missing, #[default] Unknown }

#[derive(Clone, Copy, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FindingKind { Error, Risk, Recommendation, Clarification }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Requirement {
    #[serde(default)]
    pub status: ImplementationStatus,
    pub id: String,
    pub text: String,
    pub implementation: String,
    pub anchors: Vec<Anchor>,
    #[serde(default)]
    pub source_explanations: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReasonOrigin { Documented, Inferred, #[default] Unknown }

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    #[serde(default)]
    pub related_requirements: Vec<String>,
    #[serde(default)]
    pub reason_origin: ReasonOrigin,
    #[serde(default)]
    pub reason_anchors: Vec<Anchor>,
    pub id: String,
    pub requirement: String,
    pub title: String,
    pub reason: String,
    pub tradeoff: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Transition {
    pub to: String,
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Step {
    pub id: String,
    pub requirement: String,
    pub title: String,
    pub effect: String,
    pub next: Vec<Transition>,
    pub anchors: Vec<Anchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    #[serde(default)]
    pub decisions: Vec<String>,
    pub id: String,
    pub requirement: String,
    pub title: String,
    pub given: String,
    pub when: String,
    pub then: String,
    pub gap: String,
    pub anchors: Vec<Anchor>,
}

impl Scenario {
    pub fn gap_supported(&self, sources: &[Source]) -> bool {
        !self.gap.trim().is_empty()
            && !self.when.trim().is_empty()
            && !self.then.trim().is_empty()
            && !self.anchors.is_empty()
            && self.anchors.iter().all(|anchor| sources.iter().any(|source| source.verified && source.anchor == *anchor))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RecheckStatus {
    Fixed,
    Open,
    Unverified,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Recheck {
    pub note: usize,
    pub status: RecheckStatus,
    pub explanation: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub summary: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub acceptance_limit: String,
    pub requirements: Vec<Requirement>,
    pub decisions: Vec<Decision>,
    pub steps: Vec<Step>,
    pub scenarios: Vec<Scenario>,
    #[serde(default)]
    pub rechecks: Vec<Recheck>,
}

impl Report {
    #[cfg(test)]
    pub fn schema() -> Value {
        review_schema(schemars::schema_for!(Report).to_value())
    }

    #[cfg(test)]
    pub fn parse(text: &str) -> Result<Self> {
        if text.len() > 100_000 {
            return Err("Отчёт агента слишком большой.".into());
        }
        let report: Self = serde_json::from_str(text)
            .map_err(|error| format!("Отчёт агента нельзя открыть: {error}"))?;
        report.validate()?;
        Ok(report)
    }

    pub fn validate(&self) -> Result<()> {
        let report = self;
        if report.requirements.is_empty()
            || report.ids().count() > 60
            || report.anchors().len() > 80
        {
            return Err("В отчёте должно быть от 1 до 60 блоков и до 80 ссылок.".into());
        }
        if report.acceptance_limit.chars().count() > 600 {
            return Err("Сформулируй ограничение приёмки в пределах 600 символов.".into());
        }
        let mut ids = HashSet::new();
        for id in report.ids() {
            if !valid_id(id) {
                let preview: String = id.chars().take(40).collect();
                return Err(format!("Некорректный ID {preview:?}. Допустимы 1–40 латинских букв, цифр, дефисов или подчёркиваний."));
            }
            if !ids.insert(id) {
                return Err(format!("Повторяющийся ID {id:?}. У каждого блока отчёта должен быть свой ID."));
            }
        }
        let requirements: HashSet<_> = report.requirements.iter().map(|item| &item.id).collect();
        if report
            .decisions
            .iter()
            .map(|item| &item.requirement)
            .chain(report.steps.iter().map(|item| &item.requirement))
            .chain(report.scenarios.iter().map(|item| &item.requirement))
            .any(|id| !requirements.contains(id))
            || report.steps.iter().any(|step| {
                step.next.iter().any(|edge| {
                    !report.steps.iter().any(|target| target.id == edge.to)
                })
            })
        {
            return Err("В отчёте есть связь с отсутствующим требованием или шагом.".into());
        }
        Ok(())
    }

    pub fn ids(&self) -> impl Iterator<Item = &str> {
        self.requirements
            .iter()
            .map(|item| item.id.as_str())
            .chain(self.decisions.iter().map(|item| item.id.as_str()))
            .chain(self.steps.iter().map(|item| item.id.as_str()))
            .chain(self.scenarios.iter().map(|item| item.id.as_str()))
    }

    pub fn anchors(&self) -> HashSet<&Anchor> {
        self.requirements
            .iter()
            .flat_map(|item| &item.anchors)
            .chain(self.decisions.iter().flat_map(|item| &item.anchors))
            .chain(self.decisions.iter().flat_map(|item| &item.reason_anchors))
            .chain(self.steps.iter().flat_map(|item| &item.anchors))
            .chain(self.scenarios.iter().flat_map(|item| &item.anchors))
            .chain(self.rechecks.iter().flat_map(|item| &item.anchors))
            .collect()
    }

    pub fn validate_recheck_ids(&self, notes: &[usize]) -> Result<()> {
        let mut seen = HashSet::new();
        for check in &self.rechecks {
            if !notes.contains(&check.note) {
                return Err(format!("В rechecks указан неизвестный номер замечания {}. Используй номера из saved_notes.", check.note));
            }
            if !seen.insert(check.note) {
                return Err(format!("В rechecks дважды указано замечание {}. Верни одну проверку на замечание.", check.note));
            }
        }
        Ok(())
    }

    pub fn verify_rechecks(&mut self, notes: &[usize], sources: &[Source]) -> Result<()> {
        self.validate_recheck_ids(notes)?;
        let mut checks: HashMap<_, _> = self.rechecks.drain(..).map(|check| (check.note, check)).collect();
        for &note in notes {
            let mut check = checks.remove(&note).unwrap_or_else(|| Recheck {
                note,
                status: RecheckStatus::Unverified,
                explanation: "Результат проверки по этому замечанию не получен.".into(),
                anchors: Vec::new(),
            });
            check.anchors.retain(|anchor| sources.iter().any(|source| source.verified && &source.anchor == anchor));
            if check.status == RecheckStatus::Fixed && (check.anchors.is_empty() || check.explanation.trim().is_empty()) {
                check.status = RecheckStatus::Unverified;
                check.explanation = "Исправление пока не подтверждено ссылкой на текущий снимок и объяснением.".into();
            }
            self.rechecks.push(check);
        }
        Ok(())
    }
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn review_schema(mut schema: Value) -> Value {
    fn strip_metadata(value: &mut Value) {
        if let Some(object) = value.as_object_mut() {
            for key in ["$schema", "format", "minimum", "maximum", "default"] {
                object.remove(key);
            }
            let object_type = object.get("type").is_some_and(|kind| {
                kind == "object" || kind.as_array().is_some_and(|kinds| kinds.iter().any(|kind| kind == "object"))
            });
            if object_type || object.contains_key("properties") {
                object.entry("properties").or_insert_with(|| Value::Object(Default::default()));
                let required = object.get("properties").and_then(Value::as_object)
                    .map(|properties| properties.keys().cloned().map(Value::String).collect())
                    .unwrap_or_default();
                object.insert("required".into(), Value::Array(required));
                object.insert("additionalProperties".into(), Value::Bool(false));
            }
            for (key, child) in object {
                if matches!(key.as_str(), "properties" | "$defs") {
                    if let Some(schemas) = child.as_object_mut() {
                        for schema in schemas.values_mut() {
                            strip_metadata(schema);
                        }
                    }
                } else {
                    strip_metadata(child);
                }
            }
        } else if let Some(array) = value.as_array_mut() {
            for child in array {
                strip_metadata(child);
            }
        }
    }
    strip_metadata(&mut schema);
    schema
}

impl Anchor {
    pub fn is_safe(&self) -> bool {
        let path = Path::new(&self.path);
        self.line > 0
            && !self.path.is_empty()
            && self.path.len() <= 1000
            && !self.path.contains(['\0', '\\', '\n', '\r', ':'])
            && path.components().all(|part| match part {
                Component::Normal(name) => !name.to_string_lossy().eq_ignore_ascii_case(".git"),
                _ => false,
            })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub anchor: Anchor,
    pub first_line: u32,
    pub excerpt: String,
    pub verified: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AdditionalFinding {
    #[serde(default)]
    pub kind: Option<FindingKind>,
    pub title: String,
    pub explanation: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AdditionalFindings {
    pub findings: Vec<AdditionalFinding>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AdditionalReview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<ReviewProfile>,
    pub findings: Vec<AdditionalFinding>,
    pub added: usize,
    pub unverified: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Check {
    pub command: String,
    #[serde(default)]
    pub local: bool,
    pub exit_code: i64,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub model: String,
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Revision {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub focus: std::collections::BTreeMap<String, Vec<crate::focus::Turn>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<ReviewProfile>,
    #[serde(default)]
    pub decisions: std::collections::BTreeMap<usize, crate::triage::Choice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layers: Option<crate::layers::Layers>,
    pub id: String,
    pub tree: String,
    pub report: Report,
    pub files: Vec<String>,
    #[serde(default)]
    pub changes_since_previous: Option<Vec<String>>,
    #[serde(default)]
    pub additional_review: Option<AdditionalReview>,
    pub sources: Vec<Source>,
    pub check: Option<Check>,
    #[serde(default)]
    pub has_working_changes: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Feedback {
    #[serde(default)]
    pub anchors: Vec<Anchor>,
    pub revision: String,
    pub block: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finding: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_key: Option<String>,
    pub addressed_in: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceMode {
    Local,
    Commits,
    #[default]
    Worktree,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewMode {
    #[default]
    Full,
    Immersion,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Review {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<ReviewProfile>,
    pub id: String,
    pub repository: PathBuf,
    pub worktree: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<PathBuf>,
    pub base: String,
    #[serde(default)]
    pub source_head: Option<String>,
    #[serde(default)]
    pub source_branch: Option<String>,
    #[serde(default)]
    pub target_branch: Option<String>,
    #[serde(default)]
    pub mode: WorkspaceMode,
    #[serde(default)]
    pub review_mode: ReviewMode,
    pub task: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_instruction: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bb_thread_id: Option<String>,
    pub check_command: String,
    pub thread: Option<String>,
    pub revisions: Vec<Revision>,
    pub feedback: Vec<Feedback>,
    // Older desktop builds require this field when reading the shared history.
    #[serde(default, rename = "pushed")]
    pub(crate) legacy_pushed: bool,
    pub error: Option<String>,
}

impl Review {
    pub fn require_full_review(&self) -> Result<()> {
        match self.review_mode {
            ReviewMode::Full => Ok(()),
            ReviewMode::Immersion => Err("Это действие доступно в режиме «Полное ревью».".into()),
        }
    }

    pub fn session_path(&self, root: &Path) -> PathBuf {
        root.join(self.scope.as_deref().unwrap_or(Path::new("")))
    }

    pub fn head(&self) -> &str {
        self.source_head.as_deref().unwrap_or(&self.base)
    }

    pub fn current(&self) -> Result<&Revision> {
        self.revisions
            .last()
            .ok_or_else(|| "Сначала подготовьте ревью.".into())
    }


}

pub fn open(data: &Path) -> Result<Connection> {
    fs::create_dir_all(data).map_err(|error| error.to_string())?;
    let mut db =
        Connection::open(data.join("readback.sqlite3")).map_err(|error| error.to_string())?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS reviews (
           id TEXT PRIMARY KEY, updated INTEGER NOT NULL, document TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS projects (repository TEXT PRIMARY KEY);
         CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS review_runs (
           review TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE, message TEXT NOT NULL, started INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS review_checkpoints (
           review TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE, context TEXT NOT NULL, document TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS overhead_control (
           review TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE,
           paused INTEGER NOT NULL,
           generation INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS overhead (
           review TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
           revision TEXT NOT NULL,
           block TEXT NOT NULL,
           state TEXT NOT NULL DEFAULT 'queued',
           verdict TEXT,
           comment TEXT,
           thread TEXT,
           PRIMARY KEY (review, revision, block)
         );",
    )
    .map_err(|error| error.to_string())?;
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| error.to_string())?;
    if version < 1 {
        let migration = db.transaction().map_err(|error| error.to_string())?;
        migration
            .execute_batch(
                "INSERT OR IGNORE INTO projects
               SELECT json_extract(document, '$.repository') FROM reviews
               WHERE json_type(document, '$.repository') = 'text';
             INSERT OR IGNORE INTO preferences
               SELECT 'last_project', json_extract(document, '$.repository') FROM reviews
               WHERE json_type(document, '$.repository') = 'text'
               ORDER BY updated DESC, rowid DESC LIMIT 1;
             PRAGMA user_version = 1;",
            )
            .map_err(|error| error.to_string())?;
        migration.commit().map_err(|error| error.to_string())?;
    }
    Ok(db)
}

#[derive(Debug, Serialize)]
pub struct Desktop {
    pub projects: Vec<String>,
    pub last_project: Option<String>,
    pub reviews: Vec<Review>,
}

pub fn desktop(db: &Connection) -> Result<Desktop> {
    let mut statement = db
        .prepare("SELECT repository FROM projects ORDER BY repository COLLATE NOCASE")
        .map_err(|error| error.to_string())?;
    let projects = statement
        .query_map([], |row| row.get(0))
        .map_err(|error| error.to_string())?
        .collect::<rusqlite::Result<Vec<String>>>()
        .map_err(|error| error.to_string())?;
    let last_project = db
        .query_row(
            "SELECT value FROM preferences WHERE key = 'last_project'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    Ok(Desktop {
        projects,
        last_project,
        reviews: list(db)?,
    })
}

pub fn find_project(db: &Connection, repository: &str) -> Result<PathBuf> {
    let project: String = db
        .query_row(
            "SELECT repository FROM projects WHERE repository = ?1",
            [repository],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or("Проект не найден.")?;
    Ok(PathBuf::from(project))
}

pub fn select_project(db: &Connection, repository: &str) -> Result<()> {
    find_project(db, repository)?;
    db.execute(
        "INSERT INTO preferences VALUES ('last_project', ?1)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [repository],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn add_project(db: &Connection, repository: &str) -> Result<()> {
    let transaction = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    transaction
        .execute("INSERT OR IGNORE INTO projects VALUES (?1)", [repository])
        .map_err(|error| error.to_string())?;
    select_project(&transaction, repository)?;
    transaction.commit().map_err(|error| error.to_string())
}

pub fn linked_review(db: &Connection, thread_id: &str, session_path: Option<&Path>) -> Result<Option<String>> {
    let mut statement = db.prepare(
        "SELECT id, json_extract(document, '$.repository'), json_extract(document, '$.scope')
         FROM reviews WHERE json_extract(document, '$.bb_thread_id') = ?1 ORDER BY rowid DESC",
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map([thread_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
    }).map_err(|error| error.to_string())?;
    for row in rows {
        let (id, repository, scope) = row.map_err(|error| error.to_string())?;
        if session_path.is_none_or(|path| path == Path::new(&repository).join(scope.as_deref().unwrap_or(""))) {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

pub fn save(db: &Connection, review: &Review) -> Result<()> {
    let value = serde_json::to_string(review).map_err(|error| error.to_string())?;
    db.execute(
        "INSERT INTO reviews VALUES (?1, unixepoch(), ?2)
         ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, document = excluded.document",
        params![review.id, value],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn load(db: &Connection, id: &str) -> Result<Review> {
    let value: String = db
        .query_row("SELECT document FROM reviews WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| error.to_string())?
        .ok_or("Сессия ревью не найдена.")?;
    decode(db, &value)
}

fn decode(db: &Connection, value: &str) -> Result<Review> {
    let mut review = serde_json::from_str(value).map_err(|error| error.to_string())?;
    crate::triage::restore_legacy_sources(&mut review, db)?;
    Ok(review)
}

fn execution_key(id: &str, in_bb: bool) -> String {
    let mode = if in_bb { "bb" } else { "desktop" };
    format!("review_execution:{mode}:{id}")
}

pub fn execution_profile(db: &Connection, review: &Review, fallback: Option<&ReviewProfile>) -> Result<Option<ReviewProfile>> {
    let in_bb = std::env::var_os("READBACK_BB_REVIEW").is_some();
    let value: Option<String> = db.query_row("SELECT value FROM preferences WHERE key=?1",
        [execution_key(&review.id, in_bb)], |row| row.get(0)).optional().map_err(|error| error.to_string())?;
    match value {
        Some(value) => serde_json::from_str(&value).map_err(|error| error.to_string()),
        None => Ok(fallback.or(review.profile.as_ref()).cloned()),
    }
}

pub fn set_execution_profile(db: &Connection, id: &str, profile: &Option<ReviewProfile>) -> Result<()> {
    let key = execution_key(id, std::env::var_os("READBACK_BB_REVIEW").is_some());
    let value = serde_json::to_string(profile).map_err(|error| error.to_string())?;
    let changed = db.execute(
        "INSERT INTO preferences SELECT ?2, ?3 FROM reviews WHERE id=?1
         ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![id, key, value],
    ).map_err(|error| error.to_string())?;
    if changed == 0 { return Err("Сессия ревью не найдена.".into()); }
    Ok(())
}

pub fn delete(db: &Connection, id: &str) -> Result<()> {
    let tx = db.unchecked_transaction().map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM reviews WHERE id=?1", [id]).map_err(|error| error.to_string())?;
    tx.execute("DELETE FROM preferences WHERE key IN (?1, ?2)", params![execution_key(id, true), execution_key(id, false)])
        .map_err(|error| error.to_string())?;
    tx.commit().map_err(|error| error.to_string())
}

pub fn list(db: &Connection) -> Result<Vec<Review>> {
    let mut statement = db
        .prepare("SELECT document FROM reviews ORDER BY updated DESC, rowid DESC")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    rows.map(|row| decode(db, &row.map_err(|error| error.to_string())?))
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchors_reject_metadata_and_path_traversal() {
        for path in [
            "../secret",
            "/etc/passwd",
            ".git/config",
            "nested/.GIT/worktree",
            "a/../../b",
            "a\0b",
        ] {
            assert!(
                !Anchor {
                    path: path.into(),
                    line: 1
                }
                .is_safe(),
                "{path}"
            );
        }
        assert!(
            Anchor {
                path: "src/rules.ts".into(),
                line: 17
            }
            .is_safe()
        );
    }

    #[test]
    fn report_rejects_dangling_relations() {
        let report = r#"{
          "summary":"Change",
          "requirements":[{"id":"R1","text":"One use","implementation":"New rule","anchors":[]}],
          "decisions":[],
          "steps":[{"id":"S1","requirement":"R1","title":"Validate","effect":"Record","next":[{"to":"S2","label":"Yes"}],"anchors":[]}],
          "scenarios":[]
        }"#;
        assert!(Report::parse(report).is_err());
        assert!(Report::parse(&report.replace("\"S2\"", "\"S1\"")).is_ok());
    }

    #[test]
    fn coverage_gap_requires_a_checkable_scenario_and_verified_code() {
        let mut scenario: Scenario = serde_json::from_value(serde_json::json!({
            "id":"T1", "requirement":"R1", "title":"Переход между группами",
            "given":"Две группы по девять", "when":"Заказ добавляет три позиции",
            "then":"Две группы закрываются и открывается третья",
            "gap":"Нет теста на заполнение двух групп одним заказом",
            "anchors":[{"path":"promo.ts","line":2}]
        })).unwrap();
        assert!(!scenario.gap_supported(&[]));
        let mut source = Source { anchor: scenario.anchors[0].clone(), first_line: 2, excerpt: String::new(), verified: false };
        assert!(!scenario.gap_supported(std::slice::from_ref(&source)));
        source.verified = true;
        assert!(scenario.gap_supported(std::slice::from_ref(&source)));
        scenario.then.clear();
        assert!(!scenario.gap_supported(&[source]));
    }

    #[test]
    fn rechecks_require_evidence_and_preserve_unanswered_notes() {
        let mut report = Report::parse(r#"{
            "summary":"Review",
            "requirements":[{"id":"R1","text":"Rule","implementation":"Changed","anchors":[]}],
            "decisions":[],"steps":[],"scenarios":[],
            "rechecks":[
                {"note":1,"status":"fixed","explanation":"Verified","anchors":[{"path":"promo.ts","line":2}]},
                {"note":2,"status":"fixed","explanation":"Claim only","anchors":[{"path":"promo.ts","line":99}]},
                {"note":3,"status":"open","explanation":"Issue remains","anchors":[]}
            ]
        }"#).unwrap();
        let source = Source {
            anchor: Anchor { path: "promo.ts".into(), line: 2 },
            first_line: 1,
            excerpt: "new implementation".into(),
            verified: true,
        };
        assert!(report.clone().verify_rechecks(&[1, 2], &[]).is_err());
        report.verify_rechecks(&[1, 2, 3, 4], &[source]).unwrap();
        assert_eq!(report.rechecks.iter().map(|item| item.status).collect::<Vec<_>>(), [
            RecheckStatus::Fixed, RecheckStatus::Unverified, RecheckStatus::Open, RecheckStatus::Unverified,
        ]);
        assert!(report.rechecks[1].anchors.is_empty());
        assert!(Report::schema()["required"].as_array().unwrap().iter().any(|field| field == "rechecks"));
    }

    #[test]
    fn upgrades_legacy_reviews_into_projects_and_remembers_selection() {
        let directory =
            std::env::temp_dir().join(format!("readback-migration-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("readback.sqlite3");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE reviews (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, document TEXT NOT NULL);").unwrap();
        let legacy = serde_json::json!({
            "id":"old-review", "repository":"/legacy/shop", "worktree":"/old/worktree", "base":"abc",
            "task":"Old review", "check_command":"", "thread":null, "revisions":[], "feedback":[],
            "approved":null, "commit":null, "pushed":false, "destination":null, "error":null
        });
        db.execute(
            "INSERT INTO reviews VALUES ('old-review', 1, ?1)",
            [legacy.to_string()],
        )
        .unwrap();
        drop(db);
        let db = open(&directory).unwrap();
        let restored = desktop(&db).unwrap();
        assert_eq!(restored.projects, vec!["/legacy/shop"]);
        assert_eq!(restored.last_project.as_deref(), Some("/legacy/shop"));
        assert_eq!(restored.reviews[0].mode, WorkspaceMode::Worktree);
        assert_eq!(restored.reviews[0].head(), "abc");
        save(&db, &restored.reviews[0]).unwrap();
        let rewritten: String = db.query_row("SELECT document FROM reviews WHERE id = 'old-review'", [], |row| row.get(0)).unwrap();
        let rewritten: serde_json::Value = serde_json::from_str(&rewritten).unwrap();
        assert_eq!(rewritten["pushed"], false);
        for field in ["approved", "commit", "destination"] {
            assert!(rewritten.get(field).is_none());
        }
        add_project(&db, "/current/service").unwrap();
        assert_eq!(
            desktop(&db).unwrap().last_project.as_deref(),
            Some("/current/service")
        );
        select_project(&db, "/legacy/shop").unwrap();
        drop(db);
        let db = open(&directory).unwrap();
        assert_eq!(
            desktop(&db).unwrap().last_project.as_deref(),
            Some("/legacy/shop")
        );
        drop(db);
        fs::remove_dir_all(directory).unwrap();
    }
}
