use crate::{
    agent::{self, Result, TurnMode},
    review::{self, Review, Revision},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    env,
    fs::OpenOptions,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::Duration,
};

#[derive(Debug, Serialize)]
pub struct Note {
    pub block: String,
    pub assessment: Option<crate::triage::Assessment>,
    pub state: String,
    pub verdict: Option<String>,
    pub comment: Option<String>,
    pub thread: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub queue_paused: bool,
}

struct Job {
    review: String,
    revision: String,
    block: String,
    generation: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Finding {
    verdict: String,
    comment: String,
}

pub fn enqueue(db: &Connection, review: &Review, revision: &Revision) -> Result<()> {
    let tx = db
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let jobs = review.feedback.iter().enumerate()
        .filter(|(i, _)| crate::triage::eligible(revision, *i))
        .map(|(i, _)| format!("@note/{i}"));
    for block in revision.report.ids().map(str::to_owned).chain(jobs) {
        tx.execute(
            "INSERT OR IGNORE INTO overhead(review, revision, block, state)
             VALUES (?1, ?2, ?3, CASE WHEN (SELECT paused FROM overhead_control WHERE review=?1) THEN 'paused' ELSE 'queued' END)",
            params![review.id, revision.id, block],
        )
        .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())
}

pub fn list(db: &Connection, id: &str, revision: &str) -> Result<Vec<Note>> {
    let mut statement = db.prepare(
        "SELECT block, state, verdict, comment, thread, COALESCE((SELECT paused FROM overhead_control WHERE review=?1), 0)
         FROM overhead WHERE review=?1 AND revision=?2 ORDER BY rowid",
    ).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map(params![id, revision], |row| {
            Ok(Note {
                assessment: if row.get::<_, String>(2).ok().as_deref() == Some("assessed") {
                    row.get::<_, String>(3).ok().and_then(|text| serde_json::from_str(&text).ok())
                } else { None },
                block: row.get(0)?,
                state: row.get(1)?,
                verdict: row.get(2)?,
                comment: row.get(3)?,
                thread: row.get(4)?,
                queue_paused: row.get(5)?,
            })
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|error| error.to_string())
}

pub fn set_paused(db: &Connection, id: &str, paused: bool) -> Result<()> {
    let tx = db.unchecked_transaction().map_err(|error| error.to_string())?;
    if paused {
        tx.execute(
            "INSERT INTO overhead_control(review, paused, generation) VALUES (?1, 1, 1)
             ON CONFLICT(review) DO UPDATE SET paused=1, generation=generation+1 WHERE paused=0",
            [id],
        ).map_err(|error| error.to_string())?;
        tx.execute("UPDATE overhead SET state='paused' WHERE review=?1 AND state IN ('queued', 'running')", [id])
            .map_err(|error| error.to_string())?;
    } else {
        tx.execute("UPDATE overhead_control SET paused=0 WHERE review=?1", [id]).map_err(|error| error.to_string())?;
        tx.execute("UPDATE overhead SET state='queued' WHERE review=?1 AND state='paused'", [id])
            .map_err(|error| error.to_string())?;
    }
    tx.commit().map_err(|error| error.to_string())
}

pub fn retry(db: &Connection, id: &str, revision: &str, block: &str) -> Result<()> {
    db.execute(
        "UPDATE overhead SET state=CASE WHEN (SELECT paused FROM overhead_control WHERE review=?1) THEN 'paused' ELSE 'queued' END,
         verdict=NULL, comment=NULL, thread=NULL
         WHERE review=?1 AND revision=?2 AND block=?3 AND state='failed'",
        params![id, revision, block],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn requeue_scope_assessment(db: &Connection, id: &str, revision: &str, finding: &str) -> Result<bool> {
    db.execute(
        "UPDATE overhead SET state=CASE WHEN (SELECT paused FROM overhead_control WHERE review=?1) THEN 'paused' ELSE 'queued' END,
         verdict=NULL, comment=NULL, thread=NULL
         WHERE review=?1 AND revision=?2 AND block=?3 AND state='done' AND verdict='assessed'
           AND json_extract(comment, '$.scope') IN ('outside', 'unclear')",
        params![id, revision, format!("@note/{finding}")],
    ).map(|changed| changed > 0).map_err(|error| error.to_string())
}

fn pending(db: &Connection) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM overhead WHERE state IN ('queued', 'running')
         AND NOT EXISTS (SELECT 1 FROM overhead_control WHERE review=overhead.review AND paused=1)
         AND (?1 OR NOT EXISTS (SELECT 1 FROM reviews WHERE id=overhead.review AND json_extract(document, '$.profile.provider') IS NOT NULL)))",
        [env::var_os("READBACK_BB_REVIEW").is_some()],
        |row| row.get(0),
    )
    .map_err(|error| error.to_string())
}

pub fn kick(data: &Path, db: &Connection) -> Result<()> {
    if pending(db)? {
        let mut worker = Command::new(env::current_exe().map_err(|error| error.to_string())?)
            .arg("--overhead-worker")
            .arg(data)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Не удалось запустить проверку оверхеда: {error}"))?;
        thread::spawn(move || {
            let _ = worker.wait();
        });
    }
    Ok(())
}

pub fn worker(data: &Path) -> Result<()> {
    let db = review::open(data)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data.join("overhead.lock"))
        .map_err(|error| error.to_string())?;
    // A launcher may arrive just as the previous worker drains the queue.
    let mut acquired = false;
    for _ in 0..16 {
        if lock.try_lock().is_ok() {
            acquired = true;
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    if !acquired {
        return Ok(());
    }
    db.execute(
        "UPDATE overhead SET state='queued' WHERE state='running'",
        [],
    )
    .map_err(|error| error.to_string())?;
    thread::scope(|scope| {
        let workers: Vec<_> = (0..3).map(|_| scope.spawn(|| drain(data))).collect();
        for worker in workers {
            worker
                .join()
                .map_err(|_| "Проверка оверхеда завершилась неожиданно.")??;
        }
        Ok(())
    })
}

fn claim(db: &Connection) -> Result<Option<Job>> {
    db.query_row(
        "UPDATE overhead SET state='running' WHERE rowid=(
           SELECT rowid FROM overhead WHERE state='queued'
           AND NOT EXISTS (SELECT 1 FROM overhead_control WHERE review=overhead.review AND paused=1)
           AND (?1 OR NOT EXISTS (SELECT 1 FROM reviews WHERE id=overhead.review AND json_extract(document, '$.profile.provider') IS NOT NULL))
           ORDER BY (block GLOB '@note/*') DESC, rowid LIMIT 1)
         RETURNING review, revision, block, COALESCE((SELECT generation FROM overhead_control WHERE review=overhead.review), 0)",
        [env::var_os("READBACK_BB_REVIEW").is_some()],
        |row| {
            Ok(Job {
                review: row.get(0)?,
                revision: row.get(1)?,
                block: row.get(2)?,
                generation: row.get(3)?,
            })
        },
    )
    .optional()
    .map_err(|error| error.to_string())
}

#[cfg(test)]
#[test]
fn claims_findings_before_block_reviews_in_queue_order() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE overhead (review TEXT, revision TEXT, block TEXT, state TEXT);
         CREATE TABLE overhead_control (review TEXT PRIMARY KEY, paused INTEGER, generation INTEGER);
         CREATE TABLE reviews (id TEXT PRIMARY KEY, document TEXT);
         INSERT INTO overhead VALUES ('r', 'v', 'R1', 'queued'), ('r', 'v', '@note/0', 'done'),
           ('r', 'v', '@note/1', 'queued'), ('r', 'v', '@note/2', 'queued'), ('r', 'v', 'T1', 'queued');",
    ).unwrap();
    for block in ["@note/1", "@note/2", "R1", "T1"] {
        assert_eq!(claim(&db).unwrap().unwrap().block, block);
    }
    assert!(claim(&db).unwrap().is_none());
}

#[cfg(test)]
#[test]
fn pausing_preserves_other_reviews_and_invalidates_the_running_attempt() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE overhead (review TEXT, revision TEXT, block TEXT, state TEXT);
         CREATE TABLE overhead_control (review TEXT PRIMARY KEY, paused INTEGER, generation INTEGER);
         CREATE TABLE reviews (id TEXT PRIMARY KEY, document TEXT);
         INSERT INTO overhead VALUES ('r', 'v', '@note/0', 'done'), ('r', 'v', '@note/1', 'queued'),
           ('r', 'old', 'R1', 'queued'), ('other', 'v', 'R1', 'queued');",
    ).unwrap();
    let before_pause = claim(&db).unwrap().unwrap();
    assert!(check_job(&db, &before_pause).is_ok());
    set_paused(&db, "r", true).unwrap();
    assert_eq!(check_job(&db, &before_pause).unwrap_err(), agent::ASSESSMENT_STOPPED);
    assert_eq!(claim(&db).unwrap().unwrap().review, "other");
    assert!(claim(&db).unwrap().is_none());
    set_paused(&db, "r", false).unwrap();
    let restarted = claim(&db).unwrap().unwrap();
    assert_eq!(restarted.block, before_pause.block);
    assert!(check_job(&db, &restarted).is_ok());
    assert!(check_job(&db, &before_pause).is_err());
    assert_eq!(claim(&db).unwrap().unwrap().revision, "old");
    assert!(claim(&db).unwrap().is_none());
}

fn drain(data: &Path) -> Result<()> {
    let db = review::open(data)?;
    while let Some(job) = claim(&db)? {
        let result = examine(&db, &job);
        let (state, verdict, comment, thread) = match result {
            Ok((finding, thread)) => ("done", Some(finding.verdict), finding.comment, Some(thread)),
            Err(error) => ("failed", None, error.chars().take(600).collect(), None),
        };
        db.execute(
            "UPDATE overhead SET state=?1, verdict=?2, comment=?3, thread=?4
             WHERE review=?5 AND revision=?6 AND block=?7 AND state='running'
             AND COALESCE((SELECT generation FROM overhead_control WHERE review=?5), 0)=?8",
            params![
                state,
                verdict,
                comment,
                thread,
                job.review,
                job.revision,
                job.block,
                job.generation,
            ],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn check_job(db: &Connection, job: &Job) -> Result<()> {
    let active = db.query_row(
        "SELECT EXISTS (SELECT 1 FROM overhead WHERE review=?1 AND revision=?2 AND block=?3 AND state='running'
         AND COALESCE((SELECT generation FROM overhead_control WHERE review=?1), 0)=?4)",
        params![job.review, job.revision, job.block, job.generation], |row| row.get::<_, bool>(0),
    ).map_err(|error| error.to_string())?;
    if active { Ok(()) } else { Err(agent::ASSESSMENT_STOPPED.into()) }
}

fn examine(db: &Connection, job: &Job) -> Result<(Finding, String)> {
    let check = || check_job(db, job);
    check()?;
    let review = review::load(db, &job.review)?;
    let revision = review
        .revisions
        .iter()
        .find(|revision| revision.id == job.revision)
        .ok_or("Версия ревью недоступна.")?;
    let profile = crate::review::execution_profile(db, &review, revision.profile.as_ref())?;
    if let Some(index) = job.block.strip_prefix("@note/").and_then(|s| s.parse().ok()) {
        let (assessment, thread) = crate::triage::assess(&review, revision, index, profile.as_ref(), &check)?;
        return Ok((Finding { verdict: "assessed".into(), comment: serde_json::to_string(&assessment).map_err(|e| e.to_string())? }, thread));
    }
    let report = serde_json::to_value(&revision.report).map_err(|error| error.to_string())?;
    let (kind, block) = ["requirements", "decisions", "steps", "scenarios"]
        .iter()
        .filter_map(|kind| {
            report[*kind].as_array().and_then(|items| {
                items
                    .iter()
                    .find(|item| item["id"] == job.block)
                    .map(|item| (*kind, item))
            })
        })
        .next()
        .ok_or("Блок ревью недоступен.")?;
    let requirement = report["requirements"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["id"] == block["requirement"]));
    let sources: Vec<_> = revision
        .sources
        .iter()
        .filter(|source| {
            source.verified
                && block["anchors"].as_array().is_some_and(|anchors| {
                    anchors.iter().any(|anchor| {
                        anchor["path"] == source.anchor.path && anchor["line"] == source.anchor.line
                    })
                })
        })
        .take(8)
        .collect();
    let context = json!({
        "task":review.task, "block_type":kind, "block":block, "requirement":requirement,
        "source_excerpt":sources, "comparison_base":review.base, "snapshot_tree":revision.tree,
        "skipped_findings":crate::triage::skipped_findings(&review),
    });
    let prompt = format!(
        "Ты независимый инженерный ревьюер. Проверь на оверхед ровно один блок из JSON ниже. \
        Ищи лишнюю сложность, ненужные абстракции, работу в рантайме или дублирование проверок, если их создал или усугубил текущий diff и для устранения достаточно минимальной правки в рамках задачи. \
        Сопоставь это с требованиями и пользой решения. Изучай данные снимка через git diff <comparison_base> <snapshot_tree> или git show <snapshot_tree>:<path>. \
        {skipped_rule} Используй verdict=overhead только для подходящей новой находки. \
        Не используй текущее состояние файлов как доказательство и не меняй код. \
        verdict: overhead — конкретная избыточность; reasonable — по проверенным данным решение оправдано; uncertain — данных недостаточно. \
        Напиши краткий самостоятельный комментарий на русском, 1–3 предложения: что именно проверил, вывод, при необходимости конкретное упрощение. \
        Не утверждай, что измерял производительность или запускал тесты.\n\n{context}",
        skipped_rule = crate::triage::SKIPPED_FINDING_RULE,
    );
    let schema = json!({
        "type":"object","additionalProperties":false,"required":["verdict","comment"],
        "properties":{"verdict":{"type":"string","enum":["overhead","reasonable","uncertain"]},"comment":{"type":"string"}}
    });
    let mut agent = agent::connect(&review.repository, &review, profile.as_ref(), Some(&check))?;
    let thread = agent.open_thread(&review.repository, TurnMode::Overhead)?;
    let response = agent.review(
        &review.repository,
        &thread,
        prompt,
        schema,
        TurnMode::Overhead,
        &|_| {},
    )?;
    let mut finding: Finding = serde_json::from_str(&response)
        .map_err(|error| format!("Агент вернул некорректный комментарий: {error}"))?;
    if !matches!(
        finding.verdict.as_str(),
        "overhead" | "reasonable" | "uncertain"
    ) || finding.comment.trim().is_empty()
    {
        return Err("Агент не вернул вывод проверки.".into());
    }
    finding.comment = finding.comment.trim().chars().take(1500).collect();
    Ok((finding, thread))
}
