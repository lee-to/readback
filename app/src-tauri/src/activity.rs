use crate::{agent::Result, review};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    path::Path,
};
use uuid::Uuid;

#[derive(Debug, Serialize)]
pub struct Activity {
    message: String,
    started: i64,
}

fn file(data: &Path, id: &str) -> Result<File> {
    let id = Uuid::parse_str(id).map_err(|_| "Некорректный идентификатор сессии.")?;
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(data.join(format!("review-{id}.lock")))
        .map_err(|e| e.to_string())
}

pub fn lock(data: &Path, id: &str) -> Result<File> {
    let f = file(data, id)?;
    f.try_lock()
        .map_err(|_| "В этой сессии уже выполняется операция.")?;
    Ok(f)
}

pub fn list(db: &Connection, data: &Path) -> Result<BTreeMap<String, Activity>> {
    let mut stmt = db
        .prepare("SELECT review, message, started FROM review_runs")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                Activity {
                    message: r.get(1)?,
                    started: r.get(2)?,
                },
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<(String, Activity)>>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);
    let mut active = BTreeMap::new();
    for (id, state) in rows {
        let f = file(data, &id)?;
        match f.try_lock() {
            Err(std::fs::TryLockError::WouldBlock) => {
                active.insert(id, state);
            }
            Err(e) => return Err(e.to_string()),
            Ok(()) => {
                // A normal completion clears its row before releasing the lock.
                let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
                if tx
                    .execute("DELETE FROM review_runs WHERE review=?1", [&id])
                    .map_err(|e| e.to_string())?
                    > 0
                {
                    let mut r = review::load(&tx, &id)?;
                    r.error =
                        Some("Процесс ревью прервался. Можно запустить проверку повторно.".into());
                    review::save(&tx, &r)?;
                }
                tx.commit().map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(active)
}

pub fn track<T>(
    db: &Connection,
    id: &str,
    initial: &str,
    work: impl FnOnce(&dyn Fn(&str)) -> Result<T>,
) -> Result<T> {
    db.execute(
        "INSERT OR REPLACE INTO review_runs(review, message, started) VALUES (?1, ?2, unixepoch())",
        params![id, initial],
    )
    .map_err(|e| e.to_string())?;
    let result = work(&|message| {
        let _ = db.execute(
            "UPDATE review_runs SET message=?2 WHERE review=?1 AND message<>?2",
            params![id, message],
        );
    });
    if let Err(error) = &result {
        if let Ok(mut review) = review::load(db, id) {
            review.error = Some(error.clone());
            review::save(db, &review)?;
        }
    }
    db.execute("DELETE FROM review_runs WHERE review=?1", [id])
        .map_err(|e| e.to_string())?;
    result
}
