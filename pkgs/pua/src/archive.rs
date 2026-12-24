use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::BufRead, path::Path, time::Duration};

pub fn digest(data: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(data))
}

pub fn open(path: &Path, key: &str) -> Result<Connection> {
    ensure!(
        key.len() == 64 && hex::decode(key).is_ok(),
        "expected 32-byte hex secret"
    );
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.pragma_update(None, "key", format!("x'{key}'"))?;
    let version: String = db.query_row("pragma cipher_version", [], |r| r.get(0))?;
    ensure!(!version.is_empty());
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS objects(id INTEGER PRIMARY KEY,hash TEXT UNIQUE NOT NULL,body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS photo_generation(stamp TEXT NOT NULL,model TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS photo_vectors(hash TEXT PRIMARY KEY,years TEXT NOT NULL,vector BLOB,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS waiting_photos ON photo_vectors(retry,hash) WHERE vector IS NULL;
 CREATE TABLE IF NOT EXISTS photo_captions(hash TEXT PRIMARY KEY,model TEXT NOT NULL,people_count INTEGER NOT NULL,indoor_outdoor TEXT NOT NULL,setting TEXT NOT NULL,actions TEXT NOT NULL,objects TEXT NOT NULL,visible_text TEXT NOT NULL,caption TEXT NOT NULL,search_text TEXT NOT NULL,embedding BLOB,indexed_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS photo_captions_people ON photo_captions(people_count,indoor_outdoor);
 CREATE VIRTUAL TABLE IF NOT EXISTS photo_captions_fts USING fts5(hash UNINDEXED,setting,actions,objects,visible_text,caption,tokenize='unicode61 remove_diacritics 2');
 CREATE TABLE IF NOT EXISTS photo_caption_retry(hash TEXT PRIMARY KEY,attempts INTEGER NOT NULL DEFAULT 0,retry INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS pictures(hash TEXT PRIMARY KEY,layout BLOB NOT NULL,caption TEXT,embedding BLOB);
 CREATE TABLE IF NOT EXISTS embeddings(obj INTEGER PRIMARY KEY REFERENCES objects(id) ON DELETE CASCADE,model TEXT,vector BLOB);
 CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(body,content='objects',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
 CREATE TRIGGER IF NOT EXISTS ai AFTER INSERT ON objects BEGIN INSERT INTO docs(rowid,body) VALUES(new.id,new.body); END;
 CREATE TRIGGER IF NOT EXISTS ad AFTER DELETE ON objects BEGIN INSERT INTO docs(docs,rowid,body) VALUES('delete',old.id,old.body); END;
 CREATE TABLE IF NOT EXISTS paths(path TEXT PRIMARY KEY,kind TEXT,source TEXT,original TEXT,obj INTEGER REFERENCES objects(id));
 CREATE INDEX IF NOT EXISTS ref ON paths(obj);
 CREATE INDEX IF NOT EXISTS prefix_ref ON paths(substr(original,1,16));
 CREATE INDEX IF NOT EXISTS original_ref ON paths(original);
 CREATE TABLE IF NOT EXISTS originals(hash TEXT PRIMARY KEY, body BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS revision(id INTEGER PRIMARY KEY CHECK(id=1),indexed INTEGER,count INTEGER);
 CREATE TABLE IF NOT EXISTS observations(year INTEGER,kind TEXT,data TEXT);
 CREATE TABLE IF NOT EXISTS contacts(alias TEXT, peer TEXT, label TEXT,PRIMARY KEY(alias,peer,label)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS observation_year ON observations(year,kind);
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,thread TEXT NOT NULL,asked INTEGER NOT NULL,question TEXT NOT NULL,answer TEXT,done INTEGER DEFAULT 0,due INTEGER DEFAULT 0,device TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS pending ON jobs(done,due,asked);
 CREATE INDEX IF NOT EXISTS by_conversation ON jobs(thread);
 CREATE TABLE IF NOT EXISTS replies(event TEXT PRIMARY KEY,job TEXT UNIQUE NOT NULL REFERENCES jobs(id));
 CREATE TABLE IF NOT EXISTS media(job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,hash TEXT NOT NULL,event TEXT UNIQUE,name TEXT,UNIQUE(job,hash));
 CREATE TABLE IF NOT EXISTS voice(job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,content TEXT);
 CREATE TRIGGER IF NOT EXISTS clean_voice AFTER UPDATE OF done ON jobs WHEN new.done<>0 BEGIN DELETE FROM voice WHERE job=new.id; END;
 CREATE TABLE IF NOT EXISTS generated(job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,hash TEXT NOT NULL,name TEXT NOT NULL,body BLOB NOT NULL);
 CREATE TRIGGER IF NOT EXISTS release_generated AFTER UPDATE OF done ON jobs WHEN new.done<>0 BEGIN DELETE FROM generated WHERE job=new.id; END;
 CREATE TABLE IF NOT EXISTS summaries(thread TEXT PRIMARY KEY, boundary INTEGER NOT NULL, through_id TEXT NOT NULL, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS schedule(id TEXT PRIMARY KEY,thread TEXT,device TEXT,due INTEGER,kind TEXT,text TEXT);
 CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY,phrases TEXT);
 CREATE TABLE IF NOT EXISTS memory(id INTEGER PRIMARY KEY,fact TEXT UNIQUE,created INTEGER);
 CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY,value TEXT);")?;
    agent_runtime::work::initialize(&db)?;
    db.execute_batch("CREATE TRIGGER IF NOT EXISTS close_progress AFTER UPDATE OF done ON jobs
        WHEN new.done=2 AND new.question<>'' AND new.id NOT LIKE 'cancelled:%' AND EXISTS(SELECT 1 FROM progress WHERE job=new.id) BEGIN
        INSERT OR IGNORE INTO jobs(id,thread,asked,question,answer,device)
        VALUES('cancelled:'||new.id,new.thread,unixepoch(),'!notice','Cancelled.',new.device); END;")?;
    Ok(db)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    path: String,
    kind: String,
    source: String,
    original: String,
    hash: String,
    text: String,
    #[serde(default)]
    published: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Line {
    Row(Record),
    End { complete: usize },
}

pub fn import(db: &mut Connection, mut input: impl BufRead) -> Result<(usize, usize)> {
    // A snapshot is published only after the exporter's completion record.
    let tx = db.transaction()?;
    tx.execute_batch("CREATE TEMP TABLE seen(path TEXT PRIMARY KEY) WITHOUT ROWID;")?;
    let (mut count, mut added, mut sealed) = (0, 0, false);
    let mut line = String::new();
    loop {
        line.clear();
        if std::io::Read::take(&mut input, 16 << 20).read_line(&mut line)? == 0 {
            break;
        }
        ensure!(!sealed && line.ends_with('\n'), "incomplete snapshot");
        let record = match serde_json::from_str::<Line>(&line)? {
            Line::End { complete } => {
                ensure!(complete > 0 && complete == count);
                sealed = true;
                continue;
            }
            Line::Row(r) => r,
        };
        let r = record;
        ensure!(
            r.text.len() <= 2 << 20
                && digest(&r.text) == r.hash
                && r.original.len() == 64
                && hex::decode(&r.original).is_ok()
        );
        if let Some(raw) = &r.published {
            ensure!(
                r.source == r.path
                    && r.kind == "note"
                    && raw.len() <= 2 << 20
                    && digest(raw) == r.original
            );
            tx.prepare_cached("INSERT OR IGNORE INTO originals VALUES(?,?)")?
                .execute(params![r.original, raw.as_bytes()])?;
        }
        tx.prepare_cached("INSERT INTO seen VALUES(?)")?
            .execute([&r.path])?;
        added += tx
            .prepare_cached("INSERT OR IGNORE INTO objects(hash,body) VALUES(?,?)")?
            .execute(params![r.hash, r.text])?;
        tx.prepare_cached("INSERT INTO paths SELECT ?1,?2,?3,?4,id FROM objects WHERE hash=?5
 ON CONFLICT(path) DO UPDATE SET kind=excluded.kind,source=excluded.source,original=excluded.original,obj=excluded.obj
 WHERE (kind,source,original,obj) IS NOT (excluded.kind,excluded.source,excluded.original,excluded.obj)")?
 .execute(params![r.path,r.kind,r.source,r.original,r.hash])?;
        count += 1;
    }
    ensure!(sealed, "no complete snapshot");
    tx.execute_batch(
        "DELETE FROM paths WHERE path NOT IN (SELECT path FROM seen);
 DELETE FROM objects WHERE NOT EXISTS(SELECT 1 FROM paths WHERE obj=objects.id);
 DELETE FROM originals WHERE NOT EXISTS(SELECT 1 FROM paths WHERE original=originals.hash);
 DROP TABLE seen;",
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO revision VALUES(1,unixepoch(),?)",
        [count],
    )?;
    tx.commit()?;
    Ok((count, added))
}
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Hit {
    pub source: String,
    pub original: String,
    pub kind: String,
    pub excerpt: String,
}

pub fn search(db: &Connection, q: &str) -> Result<Vec<Hit>> {
    let mut terms: Vec<_> = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.chars().count() > 1 && s.len() < 96)
        .map(str::to_lowercase)
        .filter(|s| {
            !matches!(
                s.as_str(),
                "the"
                    | "find"
                    | "my"
                    | "for"
                    | "and"
                    | "what"
                    | "was"
                    | "from"
                    | "this"
                    | "that"
                    | "where"
                    | "me"
                    | "de"
                    | "da"
                    | "do"
                    | "para"
                    | "por"
                    | "uma"
                    | "meu"
                    | "minha"
            )
        })
        .take(16)
        .collect();
    for group in [
        &["geladeira", "refrigerador", "refrigerator", "fridge"][..],
        &["fatura", "invoice"],
        &["receipt", "recibo"],
        &["warranty", "garantia"],
        &["insurance", "seguro"],
        &["flight", "voo"],
        &["viagem", "trip"],
    ] {
        if terms.iter().any(|s| group.contains(&s.as_str())) {
            terms.extend(group.iter().map(|s| s.to_string()))
        }
    }
    terms.sort();
    terms.dedup();
    if terms.is_empty() {
        return Ok(vec![]);
    }
    let expr = terms
        .iter()
        .map(|t| format!("\"{t}\""))
        .collect::<Vec<_>>()
        .join(" OR ");
    matches(db, &expr)
}

// Tool searches use the words supplied by the model. Requiring all terms
// avoids attributing unrelated notes to someone who shares a single name.
pub fn lookup(db: &Connection, query: &str) -> Result<Vec<Hit>> {
    let words = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .take(24)
        .map(|s| format!("\"{s}\""))
        .collect::<Vec<_>>();
    if words.is_empty() {
        return Ok(vec![]);
    }
    matches(db, &words.join(" AND "))
}

fn matches(db: &Connection, expr: &str) -> Result<Vec<Hit>> {
    let mut stmt=db.prepare_cached("WITH matches AS MATERIALIZED (SELECT rowid,snippet(docs,0,'[',']',' … ',32) AS excerpt,rank FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT 24)
 SELECT source,original,kind,excerpt FROM matches JOIN paths ON paths.rowid=(SELECT min(rowid) FROM paths WHERE obj=matches.rowid) ORDER BY matches.rank")?;
    let mut hits = vec![];
    for item in stmt.query_map([expr], |r| {
        Ok(Hit {
            source: r.get(0)?,
            original: r.get(1)?,
            kind: r.get(2)?,
            excerpt: r.get(3)?,
        })
    })? {
        let mut h = item?;
        if hits.iter().any(|v: &Hit| v.original == h.original) {
            continue;
        }
        h.excerpt = h.excerpt.chars().take(600).collect();
        hits.push(h);
        if hits.len() == 8 {
            break;
        }
    }
    Ok(hits)
}

pub fn benchmark(db: &Connection, query: &str) -> Result<String> {
    let hits = search(db, query)?.len();
    let mut times = Vec::new();
    for _ in 0..40 {
        let start = std::time::Instant::now();
        search(db, query)?;
        times.push(start.elapsed().as_micros());
    }
    times.sort();
    Ok(format!("hits={hits} warm_p95_us={} samples=40", times[37]))
}

pub fn check(db: &Connection) -> Result<()> {
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    ensure!(integrity == "ok");
    db.execute(
        "INSERT INTO docs(docs,rank) VALUES('integrity-check',1)",
        [],
    )
    .context("FTS integrity")?;
    Ok(())
}

/// One-time enrollment. Copy only catalog tables from a sealed, locally
/// approved pilot. Matrix state, schedules, memory and jobs stay independent.
pub fn activate(db: &mut Connection, dir: &Path, key: &str) -> Result<bool> {
    let staged = dir.join("pilot/archive.db");
    if !staged.is_file()
        || db.query_row("SELECT EXISTS(SELECT 1 FROM revision)", [], |r| {
            r.get::<_, bool>(0)
        })?
    {
        return Ok(false);
    }
    db.execute(
        "ATTACH DATABASE ?1 AS pilot KEY ?2",
        params![staged.to_str().context("path")?, format!("x'{key}'")],
    )?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let allowed: bool = tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM main.revision)
        AND NOT EXISTS(SELECT 1 FROM main.paths)
        AND NOT EXISTS(SELECT 1 FROM main.objects)
        AND EXISTS(SELECT 1 FROM pilot.revision WHERE id=1 AND count>0
            AND count=(SELECT count(*) FROM pilot.paths))
        AND NOT EXISTS(SELECT 1 FROM pilot.paths p LEFT JOIN pilot.originals f ON f.hash=p.original
                       WHERE p.kind!='note' OR f.hash IS NULL OR p.source!=p.path)",
        [],
        |r| r.get(0),
    )?;
    ensure!(allowed, "invalid staged catalog");
    tx.execute_batch(
        "INSERT INTO main.objects(id,hash,body) SELECT id,hash,body FROM pilot.objects;
        INSERT INTO main.paths SELECT * FROM pilot.paths;
        INSERT INTO main.originals SELECT * FROM pilot.originals;
        INSERT INTO main.embeddings SELECT * FROM pilot.embeddings;
        INSERT INTO main.revision SELECT * FROM pilot.revision;",
    )?;
    check(&tx)?;
    tx.commit()?;
    db.execute_batch("DETACH DATABASE pilot")?;
    Ok(true)
}
