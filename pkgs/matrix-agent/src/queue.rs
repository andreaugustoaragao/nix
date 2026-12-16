//! Continue the existing Go/Node queue in place. The delivered queue is
//! authoritative, including when Pi's per-session stores are no longer open.
use super::Network;
use agent_runtime::conversation::Conversation;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const MIN: i64 = 60_000;

#[derive(Deserialize)]
pub struct Event {
    pub id: String,
    pub room: String,
    pub root: String,
    pub kind: String,
    pub question: String,
    pub ts: i64,
    #[serde(default)]
    pub console: bool,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub thread: bool,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Meta {
    pub role: String,
    pub thread: bool,
    pub sources: Vec<Value>,
    pub public: bool,
}

pub struct Job {
    pub id: String,
    pub room: String,
    pub root: String,
    pub kind: String,
    pub question: String,
    pub ts: i64,
    pub due: i64,
    pub until: i64,
    pub answer: Option<String>,
    pub attempt: i64,
    pub meta: Meta,
    scope: String,
}

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, room TEXT, root TEXT, kind TEXT, question TEXT, ts INTEGER,
        session TEXT, due INTEGER, untilAt INTEGER, answer TEXT, done INTEGER DEFAULT 0,
        attempt INTEGER DEFAULT 0, meta TEXT DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS pending ON jobs(done,due);
    CREATE INDEX IF NOT EXISTS history ON jobs(room,ts);
    CREATE TABLE IF NOT EXISTS preferences(id INTEGER PRIMARY KEY,room TEXT,scope TEXT,fact TEXT,UNIQUE(room,scope,fact));
    CREATE TABLE IF NOT EXISTS schedule(id TEXT PRIMARY KEY,due INTEGER,period INTEGER);
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY,phrases TEXT);
    CREATE TABLE IF NOT EXISTS summaries(thread TEXT PRIMARY KEY,boundary INTEGER NOT NULL,through_id TEXT NOT NULL,body TEXT NOT NULL);")?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('jobs') WHERE name='meta')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        db.execute_batch("ALTER TABLE jobs ADD COLUMN meta TEXT DEFAULT '{}'")?;
    }
    agent_runtime::work::initialize(db)?;
    db.execute_batch("CREATE TRIGGER IF NOT EXISTS close_progress AFTER UPDATE OF done ON jobs
        WHEN new.done=2 AND new.kind<>'cancelled' AND EXISTS(SELECT 1 FROM progress WHERE job=new.id) BEGIN
        INSERT OR IGNORE INTO jobs(id,room,root,kind,question,ts,session,due,untilAt,answer,meta)
        VALUES('cancelled:'||new.id,new.room,new.root,'cancelled','',new.ts,new.session,0,0,'Cancelled.',new.meta); END;")?;
    Ok(())
}

fn watch(s: &str) -> Option<(i64, &str)> {
    let (interval, question) = s.trim().split_once(char::is_whitespace)?;
    let interval = interval.to_ascii_lowercase();
    let (amount, mult) = if let Some(h) = interval.strip_suffix('h') {
        (h, 60)
    } else {
        (interval.strip_suffix('m')?, 1)
    };
    let n = amount.parse::<i64>().ok()?.checked_mul(mult)?;
    ((5..=480).contains(&n) && n % 5 == 0 && !question.trim().is_empty())
        .then_some((n, question.trim()))
}

impl Network {
    pub fn admit(&self, mut e: Event, now: i64) -> Result<()> {
        ensure!(e.room.starts_with('!') && e.root.starts_with('$') && !e.id.is_empty());
        ensure!(matches!(
            e.kind.as_str(),
            "ask"
                | "changes"
                | "packages"
                | "digest"
                | "watch"
                | "stop"
                | "card"
                | "reset"
                | "report"
                | "remind"
                | "cancel"
                | "voice"
                | "feedback"
                | "remember"
                | "memory"
                | "forget"
        ));
        let tx = self.db.unchecked_transaction()?;
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?)",
            [&e.id],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(());
        }
        // Preserve the legacy session key for rollback. New conversation
        // scopes also distinguish explicit threads in the single console.
        let key = if e.console {
            "console"
        } else if e.thread || e.role.is_empty() {
            &e.root
        } else {
            "room"
        };
        let session = format!("{:x}", Sha256::digest(json!([e.room, key]).to_string()));
        let meta = Meta {
            role: e.role,
            thread: e.thread,
            ..Default::default()
        };
        let mut done = false;
        let mut until = 0;
        let mut answer: Option<String> = None;
        match e.kind.as_str() {
            "card" => {
                done = true;
                if e.question.starts_with("[FIRING:")
                    && let Some((_, key)) = e.question.split_once("] ")
                    && !key.is_empty()
                {
                    let prior = tx
                        .query_row(
                            "SELECT question,ts FROM jobs WHERE kind='card' AND room=?
                         AND ts>? AND ts<=? AND instr(question,?)>0 ORDER BY ts DESC LIMIT 1",
                            params![e.room, e.ts - 7 * 1440 * MIN, e.ts, key],
                            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                        )
                        .optional()?;
                    if let Some((prior, ts)) = prior
                        && prior.starts_with("[RESOLVED")
                    {
                        answer = Some(format!(
                            "Recurrence · {key} fired again after a resolution at {}. Compare the last recovery with recent configuration changes using investigate_incident and check !alerts.",
                            self.local(ts)
                        ));
                        done = false;
                    }
                }
            }
            "report" | "remind" => {
                let repeat = e.kind == "report";
                answer = Some(
                    if let Some((minutes, body)) =
                        agent_runtime::work::interval(&e.question, repeat)
                    {
                        if tx.query_row("SELECT count(*) FROM schedule", [], |r| {
                            r.get::<_, i64>(0)
                        })? >= 16
                        {
                            "Sixteen tasks are already scheduled.".into()
                        } else {
                            let due = now + minutes * MIN;
                            tx.execute(
                                "INSERT INTO schedule VALUES(?,?,?)",
                                params![e.id, due, if repeat { minutes * MIN } else { 0 }],
                            )?;
                            e.question = body.into();
                            format!(
                                "{} {}. Reply !stop in this thread to cancel.",
                                if repeat {
                                    "First report at"
                                } else {
                                    "Reminder at"
                                },
                                self.local(due)
                            )
                        }
                    } else {
                        "Use !remind 10m MESSAGE or !report 1h QUESTION. Repeat every 15 minutes or longer.".into()
                    },
                );
            }
            "memory" | "remember" | "forget" => {
                let scope = if e.thread { e.root.as_str() } else { "" };
                let fact = e.question.trim();
                answer=Some(match e.kind.as_str(){
                    "remember" if !fact.is_empty() && fact.len()<=320=>{
                        let n=tx.execute("INSERT OR IGNORE INTO preferences(room,scope,fact) SELECT ?1,?2,?3 WHERE (SELECT count(*) FROM preferences WHERE room=?1 AND scope=?2)<24",params![e.room,scope,fact])?;
                        if n==1{"Saved. Use !memory to review.".into()}else{"Already saved or memory is full.".into()}
                    }
                    "memory"=>tx.prepare("SELECT id||' · '||fact FROM preferences WHERE room=? AND scope=? ORDER BY id")?.query_map(params![e.room,scope],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?.join("\n"),
                    "forget"=>{
                        let n=tx.execute("DELETE FROM preferences WHERE room=? AND scope=? AND id=?",params![e.room,scope,fact])?;
                        format!("Removed {n} preferences.")
                    }
                    _=>"Use !remember followed by up to 320 bytes of text.".into()
                });
                if answer.as_deref() == Some("") {
                    answer = Some("No saved preferences here.".into());
                }
                e.question.clear();
            }
            "feedback" => {
                if let Some(job)=tx.query_row("SELECT j.id FROM jobs j LEFT JOIN progress p ON p.job=j.id WHERE j.room=?1 AND (p.event=?2 OR j.id=?2) AND j.kind IN ('ask','changes','voice','spoken','report-run')",params![e.room,e.root],|r|r.get::<_,String>(0)).optional()?{
                    agent_runtime::work::feedback(&tx,&job,&e.question)?;
                }
                done = true;
            }
            "cancel" => {
                let count=tx.execute("UPDATE jobs SET done=2 WHERE done=0 AND room=?1 AND kind IN ('ask','changes','report-run','voice','spoken') AND (root=?2 OR (NOT ?3 AND coalesce(json_extract(meta,'$.thread'),0)=0))",
                    params![e.room,e.root,e.thread])?;
                answer = Some(format!("Stopped {count} pending requests."));
            }
            "stop" => {
                let schedules=tx.execute("DELETE FROM schedule WHERE id IN (SELECT id FROM jobs WHERE room=? AND root=?)",params![e.room,e.root])?;
                tx.execute("UPDATE jobs SET done=2 WHERE room=? AND root=? AND kind IN ('report-run','remind-run') AND done=0",params![e.room,e.root])?;
                let count = tx.execute(
                    "UPDATE jobs SET done=1 WHERE kind='watch' AND done=0 AND room=? AND root=?",
                    params![e.room, e.root],
                )?;
                tx.execute("DELETE FROM plans WHERE id IN (SELECT id FROM jobs WHERE kind='watch' AND done=1 AND room=? AND root=?)",params![e.room,e.root])?;
                answer = Some(
                    if schedules > 0 {
                        "Scheduled tasks stopped."
                    } else if count > 0 {
                        "Watch stopped."
                    } else {
                        "No active watch in this thread."
                    }
                    .into(),
                );
            }
            "watch" => {
                answer = Some(if let Some((minutes, q)) = watch(&e.question) {
                    if tx.query_row(
                        "SELECT count(*) FROM jobs WHERE kind='watch' AND done=0",
                        [],
                        |r| r.get::<_, i64>(0),
                    )? >= 4
                    {
                        "Four watches are already active.".into()
                    } else {
                        until = now + minutes * MIN;
                        e.question = q.to_owned();
                        format!(
                            "Checking every five minutes until {}. Reply !stop to cancel.",
                            self.local(until)
                        )
                    }
                } else {
                    "Use !watch 1h <question> with a multiple of 5 minutes, from 5m to 8h.".into()
                });
            }
            "ask" if e.question.is_empty() => answer = Some("Use !ask <question>.".into()),
            "reset" => {
                answer = Some(
                    "Started a fresh conversation here. Incident records are unchanged.".into(),
                )
            }
            _ => {}
        }
        tx.execute(
            "INSERT INTO jobs(id,room,root,kind,question,ts,session,due,untilAt,answer,done,meta)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                e.id,
                e.room,
                e.root,
                e.kind,
                e.question,
                e.ts,
                session,
                now,
                until,
                answer,
                done,
                serde_json::to_string(&meta)?
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn typing(&self, now: i64) -> Result<Vec<String>> {
        let mut stmt=self.db.prepare_cached("SELECT DISTINCT room FROM jobs WHERE done=0 AND kind IN ('ask','changes','packages','voice','spoken') AND due>=? AND id NOT IN (SELECT id FROM job_attempts WHERE attempts>=3) ORDER BY room")?;
        Ok(stmt
            .query_map([now - 6 * MIN], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn schedule_due(&self, now: i64) -> Result<()> {
        let mut stmt = self.db.prepare_cached(
            "SELECT id,due,period FROM schedule WHERE due<=? ORDER BY due LIMIT 8",
        )?;
        let due = stmt
            .query_map([now], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if due.is_empty() {
            return Ok(());
        }
        let tx = self.db.unchecked_transaction()?;
        for (id, time, period) in due {
            tx.execute("INSERT OR IGNORE INTO jobs(id,room,root,kind,question,ts,session,due,untilAt,answer,meta)
                SELECT ?1,room,root,kind||'-run',question,?2,session,?2,0,CASE WHEN kind='remind' THEN 'Reminder · '||question END,json_set(meta,'$.thread',json('true')) FROM jobs WHERE id=?3",
                params![format!("schedule:{time}:{id}"),now,id])?;
            if period == 0 {
                tx.execute("DELETE FROM schedule WHERE id=?", [id])?;
            } else {
                tx.execute(
                    "UPDATE schedule SET due=? WHERE id=?",
                    params![agent_runtime::work::next_due(now, time, period), id],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn next(&self, now: i64, background: bool) -> Result<Option<Job>> {
        if !background {
            self.schedule_due(now)?;
        }
        let mut j = self
            .db
            .query_row(
                "SELECT id,room,root,kind,question,ts,due,untilAt,answer,attempt,meta
             FROM jobs WHERE done=0 AND due<=? AND (kind='digest')=?
             AND id NOT IN (SELECT id FROM active_jobs)
             AND id NOT IN (SELECT id FROM job_attempts WHERE retry_ms>?1)
             ORDER BY due,rowid LIMIT 1",
                params![now, background],
                |r| {
                    let meta: Meta =
                        serde_json::from_str(&r.get::<_, String>(10)?).unwrap_or_default();
                    let room: String = r.get(1)?;
                    let root: String = r.get(2)?;
                    let scope = json!([room, if meta.thread { &root } else { "" }]).to_string();
                    Ok(Job {
                        id: r.get(0)?,
                        room,
                        root,
                        kind: r.get(3)?,
                        question: r.get(4)?,
                        ts: r.get(5)?,
                        due: r.get(6)?,
                        until: r.get(7)?,
                        answer: r.get(8)?,
                        attempt: r.get(9)?,
                        meta,
                        scope,
                    })
                },
            )
            .optional()?;
        if let Some(j) = &mut j
            && j.kind == "watch"
            && j.answer.is_none()
            && j.until > 0
            && j.until < now - 5 * MIN
        {
            j.answer = Some("Watch expired while offline. Ask again for fresh data.".into());
        }
        Ok(j)
    }

    pub fn conversation<'a>(&'a self, j: &'a Job) -> Result<Conversation<'a>> {
        // Derive scopes from the original queue fields. Pi used a shared
        // console key even for explicit threads. No transcript rewrite needed.
        let end = self
            .db
            .query_row("SELECT rowid FROM jobs WHERE id=?", [&j.id], |r| {
                r.get::<_, i64>(0)
            })?;
        let start = self.db.query_row(
            "SELECT coalesce(max(rowid),0) FROM jobs WHERE room=? AND rowid<? AND kind='reset'
             AND done=1 AND CASE WHEN json_extract(meta,'$.thread') THEN root ELSE '' END=?",
            params![j.room, end, if j.meta.thread { &j.root } else { "" }],
            |r| r.get(0),
        )?;
        const VISIBLE:&str="FROM jobs WHERE room=json_extract(?1,'$[0]') AND rowid>?2 AND rowid<?3
          AND (id=json_extract(?1,'$[1]') OR CASE WHEN json_extract(meta,'$.thread') THEN root ELSE '' END=json_extract(?1,'$[1]'))
          AND kind IN ('ask','changes','spoken')
          AND coalesce(json_extract(meta,'$.public'),0)=0 AND coalesce(json_array_length(meta,'$.sources'),0)=0";
        Ok(Conversation {
            db: &self.db,
            id: &j.id,
            scope: &j.scope,
            visible: VISIBLE,
            start,
            end,
        })
    }
}
