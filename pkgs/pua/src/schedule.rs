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
            "Removed reports, watches and reminders from this thread.".into(),
        ));
    }
    if let Some(tail) = q.strip_prefix("!report ") {
        let Some((minutes, question)) = agent_runtime::work::interval(tail, true) else {
            return Ok(Some(
                "Use !report 1h QUESTION. Minimum interval is 15 minutes.".into(),
            ));
        };
        if db.query_row(
            "SELECT count(*) FROM schedule WHERE kind LIKE 'report:%'",
            [],
            |r| r.get::<_, i64>(0),
        )? >= 8
        {
            return Ok(Some("Eight reports are already active.".into()));
        }
        db.execute(
            "INSERT OR IGNORE INTO schedule VALUES(?,?,?,?,?,?)",
            params![
                j.id,
                j.thread,
                j.device,
                j.asked + minutes * 60,
                format!("report:{minutes}"),
                question
            ],
        )?;
        return Ok(Some(format!(
            "Scheduled every {minutes} minutes. Use !unwatch here to cancel."
        )));
    }
    let (due, kind, text) = if let Some(words) = q.strip_prefix("!watch ") {
        if !archive::search(db, words)?.is_empty() {
            return Ok(Some(
                "Already matched. Use !search to inspect current results.".into(),
            ));
        }
        (now() + 60, "watch", words)
    } else if let Some(tail) = q.strip_prefix("!remind ") {
        let Some((minutes, text)) = agent_runtime::work::interval(tail, false) else {
            return Ok(Some("Use !remind MINUTES MESSAGE".into()));
        };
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
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
    let mut stmt = tx.prepare(
        "SELECT id,thread,device,kind,text,due FROM schedule WHERE due<=unixepoch() LIMIT 8",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for (id, thread, device, kind, text, due) in rows {
        if let Some(minutes) = kind.strip_prefix("report:") {
            let period = minutes.parse::<i64>()? * 60;
            let next = agent_runtime::work::next_due(now(), due, period);
            tx.execute("INSERT OR IGNORE INTO jobs(id,thread,device,asked,question) VALUES(?,?,?,unixepoch(),?)",
                params![format!("notice:{due}:{id}"),thread,device,format!("!deep {text}")])?;
            tx.execute("UPDATE schedule SET due=? WHERE id=?", params![next, id])?;
            continue;
        }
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
