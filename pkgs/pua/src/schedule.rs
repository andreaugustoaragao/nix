//! A watch fires once on the first indexed match. Only operator commands
//! register work. Notifications are durable jobs with deterministic IDs.
use crate::{
    agent::{Job, now},
    archive,
};
use anyhow::Result;
use rusqlite::{Connection, params};

pub fn register(db: &Connection, j: &Job) -> Result<Option<String>> {
    let q = j.question.trim();
    if q == "!unwatch" {
        db.execute("DELETE FROM schedule WHERE thread=?", [&j.thread])?;
        db.execute(
            "UPDATE jobs SET done=2 WHERE thread=? AND done=0 AND id LIKE 'notice:%'",
            [&j.thread],
        )?;
        return Ok(Some(
            "Removed watches and reminders from this thread.".into(),
        ));
    }
    let (due, kind, text) = if let Some(words) = q.strip_prefix("!watch ") {
        if !archive::search(db, words)?.is_empty() {
            return Ok(Some(
                "Already matched. Use !search to inspect current results.".into(),
            ));
        }
        (now() + 60, "watch", words)
    } else if let Some(tail) = q.strip_prefix("!remind ") {
        let Some((minutes, text)) = tail.split_once(' ') else {
            return Ok(Some("Use !remind MINUTES MESSAGE".into()));
        };
        let minutes = minutes.parse::<i64>().unwrap_or(0);
        if !(1..=525600).contains(&minutes) {
            return Ok(Some("Use a delay of 1 to 525600 minutes.".into()));
        }
        (j.asked + 60 * minutes, "reminder", text)
    } else {
        return Ok(None);
    };
    if text.len() > 512 || text.trim().is_empty() {
        return Ok(Some("Use up to 512 characters.".into()));
    }
    db.execute(
        "INSERT OR IGNORE INTO schedule VALUES (?,?,?,?,?,?)",
        params![j.id, j.thread, j.device, due, kind, text],
    )?;
    Ok(Some(
        "Scheduled. Use !unwatch in this thread to cancel.".into(),
    ))
}
pub fn tick(db: &Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let mut stmt = tx.prepare(
        "SELECT id,thread,device,kind,text FROM schedule WHERE due<=unixepoch() LIMIT 8",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for (id, thread, device, kind, text) in rows {
        let answer = if kind == "watch" {
            if archive::search(&tx, &text)?.is_empty() {
                tx.execute("UPDATE schedule SET due=unixepoch()+900 WHERE id=?", [id])?;
                continue;
            }
            format!("An indexed match is available for your watch. Try !search {text}")
        } else {
            format!("Reminder · {text}")
        };
        tx.execute("INSERT OR IGNORE INTO jobs(id,thread,device,asked,question,answer) VALUES('notice:'||?,?,?,unixepoch(),'!notice',?)",params![id,thread,device,answer])?;
        tx.execute("DELETE FROM schedule WHERE id=?", [id])?;
    }
    tx.commit()?;
    Ok(())
}
