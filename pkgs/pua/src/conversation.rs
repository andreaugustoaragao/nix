use crate::agent::{self, Job};
use agent_runtime::conversation::Conversation;
use anyhow::Result;
use rusqlite::{Connection, params};
use serde_json::Value;

// A Matrix room ID scopes the main conversation. A thread uses its root event
// ID and can see that one parent, never sibling threads or the rest of the room.
const VISIBLE: &str = "FROM jobs WHERE (thread=?1 OR id=?1 OR id=(SELECT job FROM replies WHERE event=?1) OR id=(SELECT job FROM media WHERE event=?1))
 AND rowid>?2 AND rowid<?3 AND done=1 AND answer IS NOT NULL
 AND instr(lower(answer),'<tool_call')=0 AND instr(lower(answer),'<function=')=0
 AND (ltrim(question) NOT LIKE '!%' OR ltrim(question) LIKE '!deep %' OR ltrim(question) LIKE '!public %' OR ltrim(question) LIKE '!vision %')";

fn bounds(db: &Connection, j: &Job) -> Result<(i64, i64)> {
    let end: i64 = db.query_row(
        "SELECT rowid FROM jobs WHERE id=? AND thread=?",
        params![j.id, j.thread],
        |r| r.get(0),
    )?;
    let start=db.query_row("SELECT coalesce(max(rowid),0) FROM jobs WHERE thread=? AND rowid<? AND done=1 AND trim(question) IN ('!new','!forget-thread')",params![j.thread,end],|r|r.get(0))?;
    Ok((start, end))
}

fn conversation<'a>(db: &'a Connection, j: &'a Job) -> Result<Conversation<'a>> {
    let (start, end) = bounds(db, j)?;
    Ok(Conversation {
        db,
        id: &j.id,
        scope: &j.thread,
        visible: VISIBLE,
        start,
        end,
    })
}
pub fn recall(db: &Connection, j: &Job, args: &str) -> Result<Value> {
    conversation(db, j)?.recall(args)
}
pub async fn history(db: &Connection, j: &Job) -> Result<Vec<Value>> {
    conversation(db, j)?.history(agent::model).await
}
