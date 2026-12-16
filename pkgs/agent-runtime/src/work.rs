use anyhow::{Result, ensure};
use rusqlite::{Connection, params};

pub const EXHAUSTED: &str =
    "I couldn’t finish this request after several attempts. Please try again.";

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS job_attempts(
            id TEXT PRIMARY KEY, attempts INTEGER NOT NULL, retry_ms INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS progress(job TEXT PRIMARY KEY,event TEXT UNIQUE NOT NULL);
         CREATE TABLE IF NOT EXISTS feedback(job TEXT PRIMARY KEY,reaction TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS summary_history(thread TEXT,boundary INTEGER,through_id TEXT,body TEXT,
            PRIMARY KEY(thread,boundary,through_id)) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS erase_summaries AFTER DELETE ON summaries BEGIN
           DELETE FROM summary_history WHERE thread=old.thread;
         END;
         CREATE TEMP TABLE IF NOT EXISTS active_jobs(id TEXT PRIMARY KEY);
         CREATE TABLE IF NOT EXISTS checkpoints(
            job TEXT NOT NULL, step TEXT NOT NULL, value BLOB NOT NULL, saved INTEGER NOT NULL,
            PRIMARY KEY(job,step)) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS clean_checkpoints AFTER UPDATE OF done,answer ON jobs
         WHEN new.done<>0 OR new.answer IS NOT NULL BEGIN
           DELETE FROM checkpoints WHERE job=new.id;
         END;
         CREATE TRIGGER IF NOT EXISTS finish_attempt AFTER UPDATE OF done ON jobs
         WHEN new.done<>0 BEGIN
           DELETE FROM job_attempts WHERE id=new.id;
         END;",
    )?;
    Ok(())
}

pub fn claim(db: &Connection, id: &str, now_ms: i64) -> Result<bool> {
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    if tx.execute(
        "INSERT OR IGNORE INTO active_jobs SELECT id FROM jobs WHERE id=?1 AND done=0 AND
         NOT EXISTS(SELECT 1 FROM job_attempts WHERE id=?1 AND retry_ms>?2)",
        params![id, now_ms],
    )? == 0
    {
        return Ok(false);
    }
    let attempt: i64 = tx.query_row(
        "INSERT INTO job_attempts VALUES(?1,1,?2)
         ON CONFLICT(id) DO UPDATE SET attempts=attempts+1,retry_ms=?2 RETURNING attempts",
        params![id, now_ms],
        |r| r.get(0),
    )?;
    if attempt > 3 {
        tx.execute(
            "UPDATE jobs SET answer=? WHERE id=? AND answer IS NULL AND done=0",
            params![EXHAUSTED, id],
        )?;
    }
    let delay = match attempt {
        1 => 0,
        2 => 15_000,
        3 => 60_000,
        4 => 300_000,
        5 => 900_000,
        _ => 3_600_000,
    };
    tx.execute(
        "UPDATE job_attempts SET retry_ms=? WHERE id=?",
        params![now_ms.saturating_add(delay), id],
    )?;
    tx.commit()?;
    Ok(true)
}

pub fn release(db: &Connection, id: &str, completed: bool) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    ensure!(tx.execute("DELETE FROM active_jobs WHERE id=?", [id])? == 1);
    if completed {
        tx.execute("DELETE FROM job_attempts WHERE id=?", [id])?;
    }
    tx.commit()?;
    Ok(())
}

pub fn resume<T: serde::de::DeserializeOwned>(
    db: &Connection,
    id: &str,
    step: &str,
    ttl: i64,
) -> Result<Option<T>> {
    use rusqlite::OptionalExtension;
    let data = db.query_row(
        "SELECT value FROM checkpoints JOIN jobs ON jobs.id=checkpoints.job
         WHERE job=?1 AND step=?2 AND done=0 AND answer IS NULL AND unixepoch()-saved BETWEEN 0 AND ?3",
        params![id,step,ttl], |r|r.get::<_,Vec<u8>>(0)
    ).optional()?;
    Ok(data.and_then(|v| serde_json::from_slice(&v).ok()))
}

pub fn save<T: serde::Serialize>(db: &Connection, id: &str, step: &str, value: &T) -> Result<()> {
    let raw = serde_json::to_vec(value)?;
    if raw.len() <= 128 * 1024 && step.len() <= 8192 {
        db.execute(
            "INSERT OR REPLACE INTO checkpoints(job,step,value,saved)
            SELECT id,?2,?3,unixepoch() FROM jobs WHERE id=?1 AND done=0 AND answer IS NULL",
            params![id, step, raw],
        )?;
    }
    Ok(())
}

pub fn interval(value: &str, repeat: bool) -> Option<(i64, &str)> {
    let (duration, body) = value.trim().split_once(char::is_whitespace)?;
    let body = body.trim();
    let (number, multiplier) = if let Some(n) = duration.strip_suffix('h') {
        (n, 60)
    } else if let Some(n) = duration.strip_suffix('d') {
        (n, 1440)
    } else {
        (duration.strip_suffix('m').unwrap_or(duration), 1)
    };
    let minutes = number.parse::<i64>().ok()?.checked_mul(multiplier)?;
    let min = if repeat { 15 } else { 1 };
    ((min..=525600).contains(&minutes) && !body.is_empty() && body.len() <= 512)
        .then_some((minutes, body))
}

pub fn next_due(now: i64, due: i64, period: i64) -> i64 {
    now + (period - (now - due).rem_euclid(period))
}

pub fn feedback(db: &Connection, job: &str, reaction: &str) -> Result<bool> {
    match reaction.trim_end_matches('\u{fe0f}') {
        "🛑" | "❌" => {
            Ok(db.execute("UPDATE jobs SET done=2 WHERE id=? AND done=0", [job])? == 1)
        }
        "👍" | "👎" => Ok(db.execute(
            "INSERT OR REPLACE INTO feedback SELECT id,?2 FROM jobs WHERE id=?1 AND done=1",
            params![job, reaction],
        )? == 1),
        _ => Ok(false),
    }
}
