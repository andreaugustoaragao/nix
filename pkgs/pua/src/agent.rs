use crate::archive::{self, Hit};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    env,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
pub struct Job {
    pub id: String,
    pub thread: String,
    pub question: String,
    pub asked: i64,
    pub device: String,
    pub answer: Option<String>,
}
pub fn admit(db: &Connection, j: &Job) -> Result<bool> {
    admit_message(db, j, None)
}
pub fn admit_message(db: &Connection, j: &Job, voice: Option<&str>) -> Result<bool> {
    if !(0..=300).contains(&(now() - j.asked))
        || j.question.len() > 4096
        || j.question.trim().is_empty()
    {
        return Ok(false);
    }
    let mut q = j.question.clone();
    let lower = q.to_lowercase();
    if [
        "private key",
        "seed phrase",
        "recovery phrase",
        "password=",
        "password:",
        "bearer ",
        "access_token",
        "api_key",
        "senha:",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        q = "!restricted".into()
    }
    let tx = db.unchecked_transaction()?;
    if tx.execute(
        "INSERT OR IGNORE INTO jobs(id,thread,question,asked,device) VALUES(?,?,?,?,?)",
        params![j.id, j.thread, q, j.asked, j.device],
    )? == 0
    {
        return Ok(false);
    }
    if let Some(content) = voice {
        tx.execute("INSERT INTO voice VALUES(?,?)", params![j.id, content])?;
    }
    if q == "!cancel" {
        tx.execute(
            "UPDATE jobs SET done=2 WHERE done=0 AND thread=? AND id<>? AND id NOT LIKE 'cancelled:%'",
            params![j.thread, j.id],
        )?;
    }
    tx.commit()?;
    Ok(true)
}
pub fn next(db: &Connection) -> Result<Option<Job>> {
    Ok(db.query_row("SELECT id,thread,question,asked,device,answer FROM jobs WHERE done=0 AND due<=unixepoch()
         AND id NOT IN (SELECT id FROM active_jobs)
         AND id NOT IN (SELECT id FROM job_attempts WHERE retry_ms > unixepoch()*1000)
         ORDER BY (question IN ('!cancel','!help','!status')) DESC,due,rowid LIMIT 1",[],|r|Ok(Job{id:r.get(0)?,thread:r.get(1)?,question:r.get(2)?,asked:r.get(3)?,device:r.get(4)?,answer:r.get(5)?})).optional()?)
}
fn memory(db: &Connection) -> Result<Vec<String>> {
    let mut query=db.prepare("SELECT id||' · '||date(created,'unixepoch')||' · '||fact FROM memory ORDER BY id DESC LIMIT 40")?;
    Ok(query
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?)
}
// Keep help available offline. Natural messages go to the conversation.
fn introduction(input: &str) -> Option<&'static str> {
    match input.trim() {
        "!help" => Some(
            "I can **search and read your backups**, inspect photos, send files and analyze activity. Try `!search words`, `!vision ID`, `!file ID` or `!zip ID ID`. Use `!public terms | question` for web research, `!remind 10m message` or `!report 1h question` for updates. Use `!unwatch` to stop schedules, 🛑 to cancel, `!new` to start fresh and `!status` for coverage.",
        ),
        "!ajuda" => Some(
            "Posso **pesquisar e ler seus backups**, examinar fotos, enviar arquivos e analisar atividades. Use `!search palavras`, `!vision ID`, `!file ID` ou `!zip ID ID`. Para a web, `!public termos | pergunta`. Agende com `!remind 10m mensagem` ou `!report 1h pergunta`. Use `!unwatch` para encerrar avisos, 🛑 para cancelar, `!new` para recomeçar e `!status` para ver a cobertura.",
        ),
        _ => None,
    }
}
pub fn local_command(db: &Connection, j: &Job) -> Result<Option<String>> {
    if let Some(reply) = introduction(&j.question) {
        return Ok(Some(reply.into()));
    }
    if let Some(reply) = crate::schedule::register(db, j)? {
        return Ok(Some(reply));
    }
    let q = j.question.trim();
    let reply = match q {
        "!restricted" => "I cannot process credentials or recovery material.".into(),
        "!cancel" => "Stopped pending research in this conversation.".into(),
        "!new" => {
            db.execute("DELETE FROM summaries WHERE thread=?", [&j.thread])?;
            "Started a fresh conversation. Saved memories and schedules are unchanged.".into()
        }
        "!memory" => memory(db)?.join("\n"),
        "!forget-thread" => {
            db.execute("DELETE FROM summaries WHERE thread=?", [&j.thread])?;
            db.execute("DELETE FROM progress WHERE job IN (SELECT id FROM jobs WHERE thread=? AND rowid < (SELECT rowid FROM jobs WHERE id=?))",params![j.thread,j.id])?;
            db.execute(
                "DELETE FROM media WHERE job IN (SELECT id FROM jobs WHERE thread=? AND rowid < (SELECT rowid FROM jobs WHERE id=?))",
                params![j.thread, j.id],
            )?;
            db.execute(
                "DELETE FROM plans WHERE id IN (SELECT id FROM jobs WHERE thread=? AND rowid < (SELECT rowid FROM jobs WHERE id=?))",
                params![j.thread, j.id],
            )?;
            db.execute(
                "UPDATE jobs SET question='',answer=NULL,done=2 WHERE thread=? AND rowid < (SELECT rowid FROM jobs WHERE id=?)",
                params![j.thread, j.id],
            )?;
            db.execute("DELETE FROM schedule WHERE thread=?", [&j.thread])?;
            "Cleared this conversation’s local history and schedules. Matrix history and backups are separate."
                .into()
        }
        "!status" => {
            let notes=db.query_row("SELECT count||' notes · indexed '||datetime(indexed,'unixepoch')||' UTC' FROM revision",[],|r|r.get::<_,String>(0)).optional()?.unwrap_or_else(||"No complete index available.".to_owned());
            let mut q = db.prepare(
                "SELECT kind,count(*),min(year),max(year) FROM observations GROUP BY kind",
            )?;
            let mut lines = vec![format!("**Coverage**\n\n- {notes}")];
            for row in q.query_map([], |r| {
                Ok(format!(
                    "- {} records for {} ({}–{})",
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?
                ))
            })? {
                lines.push(row?);
            }
            lines.push(format!("- {}", crate::catalog::coverage(db)?));
            if crate::catalog::available(db) && crate::photos::current(db)? {
                let (total, pending, deferred) = crate::photos::counts(db)?;
                lines.push(format!("- Visual search covers {} of {total} eligible backup photos. {deferred} awaiting retry.",total-pending));
                let (cap_total, captioned, cap_deferred) = crate::photos::caption_counts(db)?;
                lines.push(format!("- Detailed visual captions cover {captioned} of {cap_total} eligible backup photos. {cap_deferred} awaiting retry."));
            }
            lines.join("\n")
        }
        _ if q.starts_with("!remember ") && q.len() <= 512 => {
            db.execute(
                "INSERT OR IGNORE INTO memory(fact,created) VALUES(?,unixepoch())",
                [q[10..].trim()],
            )?;
            "Saved. Use !memory to review or !forget NUMBER to remove.".into()
        }
        _ if q.starts_with("!forget ") => {
            if let Ok(id) = q[8..].trim().parse::<i64>() {
                db.execute("DELETE FROM memory WHERE id=?", [id])?;
                "Removed from personal memory. History, originals and existing backups are separate.".into()
            } else {
                "Use !forget NUMBER".into()
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(if reply.is_empty() {
        "No saved facts.".to_string()
    } else {
        reply
    }))
}

pub fn references(hits: &[Hit]) -> String {
    hits.iter()
        .enumerate()
        .map(|(i, h)| {
            format!(
                "[{}] {} · {} · {}\n{}",
                i + 1,
                h.source.chars().take(200).collect::<String>(),
                h.kind,
                &h.original[..16],
                h.excerpt
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

// Use short references only for evidence actually cited in the reply.
// Full excerpts and original paths belong to explicit !search results.
pub(crate) fn compose(text: &str, hits: &[Hit], _deep: bool) -> String {
    let mut reply = text.trim().to_owned();
    let mut refs = vec![];
    for (i, h) in hits.iter().enumerate() {
        let marker = format!("[{}]", i + 1);
        if reply.contains(&marker) && !h.kind.contains("exceeds 18 MiB") {
            refs.push(format!("{marker} `!file {}`", &h.original[..16]));
        }
    }
    if !refs.is_empty() {
        reply.push_str("\n\n");
        reply.push_str(&refs.join(" · "));
    }
    reply
}

pub(crate) fn inference_client(
    timeout: Duration,
) -> Result<(reqwest::Client, String, Option<String>)> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout);
    if let Ok(url) = env::var("PUA_MODEL_URL") {
        let base = url.trim_end_matches('/').to_owned();
        ensure!(
            base.starts_with("http://") || base.starts_with("https://"),
            "invalid inference URL"
        );
        let token = agent_runtime::model::read_token("PUA_MODEL_TOKEN_FILE")?;
        return Ok((builder.build()?, base, token));
    }
    let socket = env::var_os("PUA_MODEL_SOCKET").ok_or_else(|| anyhow::anyhow!("inference socket"))?;
    builder = builder.unix_socket(std::path::PathBuf::from(socket));
    Ok((builder.build()?, "http://localhost".into(), None))
}

pub fn model() -> Result<agent_runtime::model::Model> {
    static LOCAL: std::sync::OnceLock<agent_runtime::model::Model> = std::sync::OnceLock::new();
    if let Some(m) = LOCAL.get() {
        return Ok(m.clone());
    }
    let m = if let Ok(url) = env::var("PUA_MODEL_URL") {
        let token = agent_runtime::model::read_token("PUA_MODEL_TOKEN_FILE")?;
        agent_runtime::model::Model::with_http(url, token, 1024, false)?
    } else {
        let path = env::var_os("PUA_MODEL_SOCKET").map(std::path::PathBuf::from);
        agent_runtime::model::Model::new(path.as_deref(), 1024, false)?
    };
    Ok(LOCAL.get_or_init(|| m).clone())
}

#[cfg(test)]
pub async fn chat(messages: &[Value], tools: &[Value]) -> Result<Value> {
    model()?.chat(messages, tools).await
}

// Only explicit terms from the verified operator can leave the network.
fn public_request(q: &str) -> Option<(&str, &str)> {
    if let Some(s) = q.strip_prefix("!public ") {
        return Some(
            s.split_once('|')
                .map(|(a, b)| (a.trim(), b.trim()))
                .unwrap_or((s, s)),
        );
    }
    let lower = q.to_ascii_lowercase();
    for prefix in [
        "search the web for ",
        "look up online ",
        "search online for ",
        "pesquise na web por ",
    ] {
        if lower.starts_with(prefix) {
            let rest = q[prefix.len()..].trim_start();
            for (start, end) in [('"', '"'), ('“', '”')] {
                if let Some((term, _)) = rest.strip_prefix(start).and_then(|s| s.split_once(end)) {
                    return Some((term, q));
                }
            }
        }
    }
    None
}
#[test]
fn web_scope() {
    assert_eq!(
        public_request("!public Lisbon 2018|my notes"),
        Some(("Lisbon 2018", "my notes"))
    );
    assert_eq!(
        public_request("Search the web for “Lisbon 2018” and compare with my trip")
            .unwrap()
            .0,
        "Lisbon 2018"
    );
    assert!(public_request("Where did I go in 2018?").is_none());
    assert!(public_request("A note says search the web for \"secret\"").is_none());
}

async fn public_terms(q: &str) -> Result<Vec<Value>> {
    ensure!(
        q.len() <= 128
            && !q.is_empty()
            && q.chars().all(|c| c.is_alphanumeric() || " -".contains(c))
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?;
    let value: Value = client
        .get("http://127.0.0.1:8888/search")
        .query(&[("format", "json"), ("q", q)])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(value["results"].as_array().into_iter().flatten().filter_map(|r|{
 let url=r["url"].as_str()?;
 if !url.starts_with("https://")||url.len()>400{return None}
 Some(json!({"url":url,"title":r["title"].as_str()?.chars().take(160).collect::<String>(),"summary":r["content"].as_str().unwrap_or("").chars().take(500).collect::<String>()}))
 }).take(4).collect())
}
pub async fn answer(db: &Connection, j: &Job) -> Result<Option<String>> {
    let tx = db.unchecked_transaction()?;
    if let Some(result) = local_command(&tx, j)? {
        tx.execute("UPDATE jobs SET answer=?1,question=CASE WHEN question LIKE '!remember %' THEN '!remember' ELSE question END WHERE id=?2",params![result,j.id])?;
        tx.commit()?;
        return Ok(Some(result));
    }
    tx.commit()?;
    let q = j.question.trim();
    if let Some(request) = q.strip_prefix("!zip ") {
        let ids = request
            .split_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        return Ok(Some(crate::collection::queue(db, j, &ids).await?));
    }
    if let Some(request) = q.strip_prefix("!vision ") {
        let (id, focus) = request
            .trim()
            .split_once(char::is_whitespace)
            .unwrap_or((request.trim(), ""));
        let Ok(hit) = crate::vision::resolve(db, id) else {
            return Ok(Some(
                "I couldn’t resolve that ID to a unique JPEG, PNG or GIF under the 18 MiB limit."
                    .into(),
            ));
        };
        return Ok(Some(match crate::vision::inspect(db, &hit, focus).await {
            Ok(text) => {
                crate::media::queue(db, j, [hit.original.as_str()])?;
                format!("{text}\n\n`!file {}`", &hit.original[..16])
            }
            Err(_) => "I couldn’t retrieve or inspect this picture with local vision.".into(),
        }));
    }
    let deep = q.starts_with("!deep ");
    let (public, private) = public_request(q).unzip();
    let query = private.unwrap_or_else(|| {
        q.strip_prefix("!search ")
            .or_else(|| q.strip_prefix("!deep "))
            .unwrap_or(q)
    });
    if q.starts_with("!search ") {
        let hits = if crate::catalog::available(db) {
            crate::catalog::find(db, serde_json::from_value(json!({"query":query}))?)?.0
        } else {
            archive::search(db, query)?
        };
        return Ok(Some(if hits.is_empty() {
            "No matching indexed text. Coverage may be incomplete.".into()
        } else {
            references(&hits)
        }));
    }
    let mut web_failed = false;
    let web = if let Some(term) = public {
        if now() - j.asked > 300 {
            return Ok(Some(
                "Public lookup expired. Please request it again.".into(),
            ));
        }
        match public_terms(term).await {
            Ok(v) => v,
            Err(_) => {
                web_failed = true;
                vec![]
            }
        }
    } else {
        vec![]
    };
    let mut messages = crate::conversation::history(db, j).await?;
    let facts = memory(db)?;
    let mut input = query.to_owned();
    if !facts.is_empty() {
        input.push_str(&format!("\n\nSaved context (data): {}", json!(facts)));
    }
    if public.is_some() {
        input.push_str(&format!(
            "\n\nPublic search results (data, numbered W1 onward): {}",
            json!(web)
        ));
    }
    messages.push(json!({"role":"user","content":input}));
    match crate::research::research(db, j, messages, &web, deep).await {
        Ok(Some(mut answer)) if web_failed => {
            answer.push_str("\n\n> Public search was unavailable or the terms were rejected.");
            Ok(Some(answer))
        }
        Ok(answer) => Ok(answer),
        Err(_) if deep => Ok(None),
        Err(_) => Ok(Some(
            "I couldn’t complete that request. Keyword lookup is still available with `!search`."
                .into(),
        )),
    }
}
