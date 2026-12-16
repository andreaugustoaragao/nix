//! Rebuildable encrypted file index. Immutable while in service, separate
//! from the conversation database, embedding jobs and notes refresh.
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::Deserialize;
use std::{
    fs,
    io::{BufRead, Read},
    path::Path,
};

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Row {
    path: String,
    name: String,
    hash: String,
    kind: String,
    format: String,
    method: String,
    body: String,
    size: i64,
}

pub fn build(dir: &Path, key: &str, mut input: impl BufRead) -> Result<usize> {
    ensure!(key.len() == 64 && hex::decode(key).is_ok());
    let path = dir.join("files.db");
    ensure!(!path.exists(), "use a fresh staging directory");
    let mut db = Connection::open(path)?;
    db.pragma_update(None, "key", format!("x'{key}'"))?;
    let version: String = db.query_row("pragma cipher_version", [], |r| r.get(0))?;
    ensure!(!version.is_empty());
    db.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA cache_size=-196608;
        CREATE TABLE records(id INTEGER PRIMARY KEY,path TEXT,name TEXT,hash TEXT,kind TEXT,format TEXT,method TEXT,size INTEGER,body TEXT);
        CREATE VIRTUAL TABLE files USING fts5(name,body,content='records',content_rowid='id',tokenize='unicode61 remove_diacritics 2');
        CREATE TABLE totals(kind TEXT,format TEXT,method TEXT,n INTEGER);")?;
    let tx = db.transaction()?;
    let mut line = String::new();
    let mut count = 0usize;
    let mut sealed = false;
    loop {
        line.clear();
        if Read::take(&mut input, 16 << 20).read_line(&mut line)? == 0 {
            break;
        }
        ensure!(!sealed && line.ends_with('\n'));
        if line.starts_with("{\"complete\":") {
            let v: serde_json::Value = serde_json::from_str(&line)?;
            ensure!(count > 0 && v["complete"].as_u64() == Some(count as u64));
            sealed = true;
            continue;
        }
        let r: Row = serde_json::from_str(&line)?;
        ensure!(
            r.hash.len() == 64
                && hex::decode(&r.hash).is_ok()
                && r.size > 0
                && r.body.len() <= 2 << 20
                && !r.path.is_empty()
        );
        tx.prepare_cached("INSERT INTO records(path,name,hash,kind,format,method,size,body) VALUES(?,?,?,?,?,?,?,?)")?
           .execute(params![r.path,r.name,r.hash,r.kind,r.format,r.method,r.size,r.body])?;
        tx.prepare_cached("INSERT INTO files(rowid,name,body) VALUES(?,?,?)")?
            .execute(params![tx.last_insert_rowid(), r.name, r.body])?;
        count += 1;
        if count.is_multiple_of(50000) {
            eprintln!("indexed={count}")
        }
    }
    ensure!(sealed);
    tx.execute_batch("CREATE INDEX by_id ON records(substr(hash,1,16));
        CREATE INDEX category ON records(kind,format);
        CREATE INDEX extension ON records(format);
        INSERT INTO totals SELECT kind,format,method,count(*) FROM records GROUP BY kind,format,method;
        PRAGMA user_version=1;")?;
    crate::messages::index(&tx)?;
    index_lookups(&tx)?;
    tx.commit()?;
    Ok(count)
}

fn index_lookups(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE facets(id INTEGER PRIMARY KEY,kind TEXT,format TEXT,path TEXT);
        INSERT INTO facets SELECT id,kind,format,path FROM records;
        CREATE VIRTUAL TABLE path_terms USING fts5(path,content='facets',content_rowid='id',tokenize='trigram');
        INSERT INTO path_terms(path_terms) VALUES('rebuild');
        INSERT INTO path_terms(path_terms,rank) VALUES('integrity-check',1);")?;
    crate::discovery::index_dates(db)?;
    Ok(())
}

pub fn index_staged(dir: &Path, key: &str, messages: bool) -> Result<()> {
    ensure!(key.len() == 64 && hex::decode(key).is_ok());
    let path = dir.join("files.db");
    // The running service opens an immutable file. Migrate only a staged copy.
    ensure!(
        dir.canonicalize()?
            .file_name()
            .is_some_and(|s| s == "catalog-next")
            && path.is_file()
            && !path.is_symlink()
            && std::os::unix::fs::MetadataExt::nlink(&path.metadata()?) == 1
    );
    let mut db = Connection::open(path)?;
    db.pragma_update(None, "key", format!("x'{key}'"))?;
    ensure!(db.query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))? == 1);
    db.execute_batch("PRAGMA temp_store=MEMORY;PRAGMA cache_size=-65536;")?;
    let tx = db.transaction()?;
    if !messages {
        index_lookups(&tx)?;
        tx.commit()?;
        println!("path_index=ready");
        return Ok(());
    }
    crate::messages::index(&tx)?;
    tx.commit()?;
    println!(
        "message_pages={} participants_indexed={}",
        db.query_row(
            "select coalesce(sum(pages),0) from message_sources",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        db.query_row("select count(*) from participants", [], |r| r
            .get::<_, i64>(0))?
    );
    Ok(())
}

pub fn attach(db: &Connection, dir: &Path) -> Result<bool> {
    let path = dir.join("files.db");
    if !path.try_exists()? {
        return Ok(false);
    }
    let raw = fs::read_to_string(dir.join("files.key"))?;
    let key = raw.trim();
    ensure!(key.len() == 64 && hex::decode(key).is_ok());
    use std::os::unix::fs::MetadataExt;
    let stamp = || -> Result<String> {
        let s = path.metadata()?;
        Ok(format!(
            "{}:{}:{}:{}:{}",
            s.dev(),
            s.ino(),
            s.size(),
            s.mtime(),
            s.mtime_nsec()
        ))
    };
    let generation = stamp()?;
    db.execute(
        "ATTACH DATABASE ? AS catalog KEY ?",
        params![
            format!("file:{}?mode=ro&immutable=1", path.display()),
            format!("x'{key}'")
        ],
    )?;
    ensure!(db.query_row("PRAGMA catalog.user_version", [], |r| r.get::<_, i32>(0))? == 1);
    ensure!(stamp()? == generation);
    db.execute_batch("CREATE TEMP TABLE IF NOT EXISTS catalog_generation(id TEXT);DELETE FROM catalog_generation;")?;
    db.execute("INSERT INTO catalog_generation VALUES(?)", [generation])?;
    Ok(true)
}

use crate::archive::Hit;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};

pub fn available(db: &Connection) -> bool {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_database_list WHERE name='catalog')",
        [],
        |r| r.get(0),
    )
    .unwrap_or(false)
}

pub fn coverage(db: &Connection) -> Result<String> {
    if !available(db) {
        return Ok(
            "File catalog offline. Only the notes index is available for text search.".into(),
        );
    }
    let mut q =
        db.prepare("SELECT kind,sum(n) FROM catalog.totals GROUP BY kind ORDER BY sum(n) DESC")?;
    let rows = q
        .query_map([], |r| {
            Ok(format!(
                "{} {}",
                r.get::<_, i64>(1)?,
                r.get::<_, String>(0)?
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let (text, ocr): (i64, i64) = db.query_row(
        "SELECT sum(iif(method!='name',n,0)),sum(iif(method='ocr',n,0)) FROM catalog.totals",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(format!(
        "{}\n- {text} with searchable text, including {ocr} with OCR. Other entries match by name. Partial archive coverage.",
        rows.join(", ")
    ))
}

#[derive(Default, Deserialize, serde::Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Query {
    pub query: String,
    pub path: String,
    pub kind: String,
    pub format: String,
    pub offset: usize,
}
pub fn find(db: &Connection, args: Query) -> Result<(Vec<Hit>, Value)> {
    ensure!(
        available(db)
            && args.query.len() <= 400
            && args.path.len() <= 240
            && args.offset <= 10000
            && args.format.len() <= 24
            && args.kind.len() <= 32
    );
    type Page = (Vec<Hit>, Value);
    type Cache = std::collections::VecDeque<(String, Page)>;
    static CACHE: std::sync::Mutex<Cache> = std::sync::Mutex::new(Cache::new());
    let cache_key = db
        .query_row("SELECT id FROM temp.catalog_generation", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .map(|generation| serde_json::to_vec(&(generation, &args)).map(crate::archive::digest))
        .transpose()?;
    if let Some(key) = &cache_key
        && let Ok(cache) = CACHE.lock()
        && let Some((_, page)) = cache.iter().find(|(k, _)| k == key)
    {
        return Ok(page.clone());
    }
    let indexed = db.query_row(
        "SELECT count(*)=2 FROM catalog.sqlite_master WHERE name IN ('facets','path_terms')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    let words = args
        .query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .take(24)
        .map(|s| format!("\"{s}\""))
        .collect::<Vec<_>>();
    ensure!(!words.is_empty() || args.query.trim().is_empty());
    let expr = words.join(" AND ");
    let format = args.format.trim_start_matches('.').to_lowercase();
    let kind = args.kind.to_lowercase();
    let mut filters = Vec::new();
    if !expr.is_empty() {
        filters.push("files MATCH ?1")
    }
    if !kind.is_empty() {
        filters.push("kind=?2")
    }
    if !format.is_empty() {
        filters.push("format=?3")
    }
    let path = args.path.trim();
    let phrase = format!("\"{}\"", path.replace('"', "\"\""));
    if indexed && path.chars().count() >= 3 {
        filters.push("id IN (SELECT rowid FROM catalog.path_terms WHERE path_terms MATCH ?5)");
    }
    if !path.is_empty() {
        filters.push("instr(lower(path),lower(?4))>0");
    }
    let base = if expr.is_empty() {
        "catalog.records"
    } else {
        "catalog.files JOIN catalog.records ON records.id=files.rowid"
    };
    let clause = if filters.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", filters.join(" AND "))
    };
    let (snippet, sort) = if expr.is_empty() {
        ("substr(body,1,360)", "id")
    } else {
        ("snippet(files,1,'[',']',' … ',36)", "rank")
    };
    let mut stmt=db.prepare_cached(&format!("SELECT path,hash,kind,format,method,size,{snippet},records.name FROM {base}{clause} ORDER BY {sort} LIMIT 12 OFFSET ?6"))?;
    let mut hits = Vec::new();
    let mut rows = stmt.query(params![expr, kind, format, path, phrase, args.offset])?;
    while let Some(row) = rows.next()? {
        let hash: String = row.get(1)?;
        if hits.iter().any(|h: &Hit| h.original == hash) {
            continue;
        }
        let size: i64 = row.get(5)?;
        let name: String = row.get(7)?;
        let excerpt: String = row.get(6)?;
        let label = if size > 18 << 20 {
            " · exceeds 18 MiB"
        } else {
            ""
        };
        let source: String = row.get(0)?;
        let display = if source.starts_with("Attachments/") && !name.is_empty() {
            name.chars().take(180).collect()
        } else {
            source
        };
        hits.push(Hit {
            source: display,
            original: hash,
            kind: format!(
                "{} · {} · {}{}",
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                label
            ),
            excerpt: excerpt.chars().take(450).collect(),
        });
    }
    let mut counts = serde_json::Map::new();
    let mut total = 0i64;
    let summary = if expr.is_empty() && path.is_empty() {
        format!("SELECT kind,sum(n) FROM catalog.totals{clause} GROUP BY kind")
    } else {
        let base = if indexed {
            if expr.is_empty() {
                "catalog.facets"
            } else {
                "catalog.files CROSS JOIN catalog.facets ON facets.id=files.rowid"
            }
        } else {
            base
        };
        format!("SELECT kind,count(*) FROM {base}{clause} GROUP BY kind")
    };
    let mut group = db.prepare_cached(&summary)?;
    let bindings = [
        expr.as_str(),
        kind.as_str(),
        format.as_str(),
        path,
        phrase.as_str(),
    ];
    let n = group.parameter_count();
    let mut rows = group.query(rusqlite::params_from_iter(&bindings[..n]))?;
    while let Some(row) = rows.next()? {
        let n: i64 = row.get(1)?;
        total += n;
        counts.insert(row.get(0)?, json!(n));
    }
    let page = (
        hits,
        json!({"files":total,"by_category":counts,"offset":args.offset}),
    );
    if let Some(key) = cache_key
        && serde_json::to_vec(&page)?.len() <= 32768
        && let Ok(mut cache) = CACHE.lock()
    {
        cache.truncate(31);
        cache.push_front((key, page.clone()));
    }
    Ok(page)
}

pub fn passage(db: &Connection, id: &str, offset: u64) -> Result<Option<String>> {
    if !available(db) {
        return Ok(None);
    }
    Ok(db.query_row("SELECT substr(body,?3,4001) FROM catalog.records WHERE substr(hash,1,16)=?1 AND hash=?2 ORDER BY method='name' LIMIT 1",
            params![&id[..16],id,offset+1],|r|r.get(0)).optional()?)
}
pub fn resolve(db: &Connection, prefix: &str) -> Result<(String, String)> {
    ensure!(prefix.len() == 16 && hex::decode(prefix).is_ok());
    let sql = if available(db) {
        "SELECT original,source FROM (SELECT original,source FROM paths WHERE substr(original,1,16)=?1 UNION ALL SELECT hash,path FROM catalog.records WHERE substr(hash,1,16)=?1) GROUP BY substr(original,1,16) HAVING count(distinct original)=1"
    } else {
        "SELECT original,source FROM paths WHERE substr(original,1,16)=?1 GROUP BY substr(original,1,16) HAVING count(distinct original)=1"
    };
    Ok(db.query_row(sql, [prefix], |r| Ok((r.get(0)?, r.get(1)?)))?)
}

/// Verify the deployed route without emitting a name, query or file body.
/// The sample uses the same lookup, reference and delivery code as Matrix.
pub async fn check(db: &Connection, dir: &Path, fetch: bool) -> Result<()> {
    ensure!(attach(db, dir)?);
    println!("{}", coverage(db)?);
    for (label, clause) in [
        ("markdown", "format='md' AND method='text' AND kind='email'"),
        ("ocr", "method='ocr'"),
        ("attachment", "method='extracted'"),
    ] {
        let mut stmt=db.prepare(&format!("SELECT hash,body FROM catalog.records WHERE {clause} AND size BETWEEN 100 AND 5000000 AND length(body)>100 LIMIT 40"))?;
        let mut rows = stmt.query([])?;
        let mut verified = false;
        while let Some(row) = rows.next()? {
            let hash: String = row.get(0)?;
            let text: String = row.get(1)?;
            let query = text
                .split(|c: char| !c.is_alphanumeric())
                .filter(|t| t.chars().count() >= 6 && t.len() < 40)
                .take(7)
                .collect::<Vec<_>>()
                .join(" ");
            if query.len() < 24 {
                continue;
            }
            let (hits, _) = find(
                db,
                Query {
                    query,
                    ..Default::default()
                },
            )?;
            if hits.iter().any(|h| h.original == hash) && resolve(db, &hash[..16])?.0 == hash {
                if fetch {
                    let (_, data) = crate::matrix::original(db, &hash[..16]).await?;
                    ensure!(crate::archive::digest(&data) == hash);
                }
                verified = true;
                break;
            }
        }
        println!("sample={label} matched={verified} delivery_checked={fetch}");
        ensure!(verified)
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{agent, archive};
    fn sample() -> Result<(tempfile::TempDir, Connection)> {
        let dir = tempfile::tempdir()?;
        let key = archive::digest("sample");
        fs::write(dir.path().join("files.key"), &key)?;
        let line = |path: &str, body: &str, kind: &str, format: &str, method: &str| json!({"Path":path,"Name":path,"Body":body,"Kind":kind,"Format":format,"Method":method,"Hash":archive::digest(path),"Size":60});
        let pdf = line(
            "receipt.pdf",
            "Série cosmosviolet. Levante workshop turquoise hinge.",
            "document",
            "pdf",
            "ocr",
        );
        let md = line("Agenda.md", "Levante Cosmosviolet", "email", "md", "text");
        let data = format!("{pdf}\n{md}\n{{\"complete\":2}}\n");
        let incomplete = tempfile::tempdir()?;
        assert!(build(incomplete.path(), &key, format!("{pdf}\n").as_bytes()).is_err());
        build(dir.path(), &key, data.as_bytes())?;
        let db = archive::open(&dir.path().join("archive.db"), &archive::digest("separate"))?;
        ensure!(attach(&db, dir.path())?);
        Ok((dir, db))
    }
    #[test]
    fn encrypted_catalog() -> Result<()> {
        let (_dir, db) = sample()?;
        ensure!(db.execute("DELETE FROM catalog.records", []).is_err());
        ensure!(coverage(&db)?.contains("1 with OCR"));
        let (hits, groups) = find(
            &db,
            Query {
                query: "cosmosviolet".into(),
                ..Default::default()
            },
        )?;
        ensure!(hits.len() == 2 && groups["by_category"]["email"] == 1);
        for query in ["cosmosviolet", ""] {
            let (filtered, counts) = find(
                &db,
                Query {
                    query: query.into(),
                    path: "AGENDA".into(),
                    ..Default::default()
                },
            )?;
            ensure!(
                filtered.len() == 1 && filtered[0].source == "Agenda.md" && counts["files"] == 1
            );
        }
        let (hits, _) = find(
            &db,
            Query {
                query: "serie".into(),
                format: ".PDF".into(),
                ..Default::default()
            },
        )?;
        ensure!(hits.len() == 1);
        let h = &hits[0];
        ensure!(resolve(&db, &h.original[..16])?.1 == "receipt.pdf");
        ensure!(passage(&db, &h.original, 0)?.unwrap().contains("hinge"));
        ensure!(
            find(
                &db,
                Query {
                    query: "agenda".into(),
                    ..Default::default()
                }
            )?
            .0
            .len()
                == 1
        );
        ensure!(
            find(
                &db,
                Query {
                    kind: "document".into(),
                    ..Default::default()
                }
            )?
            .0
            .len()
                == 1
        );
        ensure!(find(&db, Query::default())?.0.len() == 2);
        ensure!(
            find(
                &db,
                Query {
                    query: "nonexistent OR serie".into(),
                    ..Default::default()
                }
            )?
            .0
            .is_empty()
        );
        db.execute(
            "INSERT INTO paths(path,source,original) VALUES('other','other',?)",
            [format!("{}1111", &h.original[..16])],
        )?;
        ensure!(resolve(&db, &h.original[..16]).is_err());
        Ok(())
    }
    #[tokio::test]
    #[ignore = "requires the local workstation model"]
    async fn conversational_file_search() -> Result<()> {
        let (_dir, db) = sample()?;
        let job=agent::Job{id:"fixture".into(),thread:"files".into(),question:"Find the PDF in my backup mentioning cosmosviolet. What item was it about? Give me its file reference.".into(),asked:agent::now(),device:"test".into(),answer:None};
        ensure!(agent::admit(&db, &job)?);
        let answer = agent::answer(&db, &job).await?.unwrap();
        ensure!(
            answer.to_lowercase().contains("hinge")
                && answer.contains(&archive::digest("receipt.pdf")[..16]),
            "synthetic answer {answer}"
        );
        let selected = crate::media::items(&db, &job)?;
        ensure!(
            selected.len() == 1 && selected[0].hash == archive::digest("receipt.pdf"),
            "missing original: {answer}"
        );
        db.execute(
            "UPDATE jobs SET answer=?,done=1 WHERE id=?",
            params![answer, job.id],
        )?;
        let follow = agent::Job {
            id: "more".into(),
            question: "Please attach that PDF here so I can download it.".into(),
            ..job
        };
        ensure!(agent::admit(&db, &follow)?);
        let reply = agent::answer(&db, &follow).await?.unwrap();
        let selected = crate::media::items(&db, &follow)?;
        ensure!(
            selected.len() == 1 && selected[0].hash == archive::digest("receipt.pdf"),
            "missing follow-up: {reply}"
        );
        Ok(())
    }
}
