//! Search published conversations by their participant metadata. The analytical
//! activity projection is a separate, more selective source of contact labels.
use crate::archive::Hit;
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) fn normalized(raw: &str) -> String {
    let value = raw.trim().to_lowercase();
    let value = value
        .strip_prefix("tel:")
        .or_else(|| value.strip_prefix("mailto:"))
        .unwrap_or(&value);
    let value = value
        .strip_suffix("@s.whatsapp.net")
        .or_else(|| value.strip_suffix("@c.us"))
        .unwrap_or(value);
    if value
        .chars()
        .all(|c| c.is_ascii_digit() || "+ -().".contains(c))
    {
        return value.chars().filter(char::is_ascii_digit).collect();
    }
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn source(path: &str) -> &'static str {
    match path.split('/').nth(2) {
        Some("Chats") => "Chat exports",
        Some("Messages") if path.contains("/Twitter/") => "Twitter",
        Some("Messages") => "Messages",
        _ => "Other message pages",
    }
}

fn parts(body: &str) -> Option<(&str, &str)> {
    body.strip_prefix("---\n")?.split_once("\n---\n")
}

fn participants(meta: &Value) -> BTreeSet<String> {
    let mut parties = BTreeSet::new();
    let mut add = |raw: &str| {
        let id = normalized(raw);
        if !id.is_empty() && id.len() <= 320 {
            parties.insert(id);
        }
    };
    if let Some(peers) = meta["peers"].as_array() {
        for p in peers.iter().filter_map(Value::as_str) {
            add(p)
        }
    } else {
        for key in [
            "participant",
            "participant_uri",
            "conversation_name",
            "conversation",
            "sender",
            "recipient",
        ] {
            if let Some(s) = meta[key].as_str() {
                add(s)
            }
        }
    }
    parties
}

// Run only on an offline catalog, before its immutable attachment by Pua.
pub fn index(db: &Connection) -> Result<()> {
    db.execute_batch("DROP TABLE IF EXISTS participants;DROP TABLE IF EXISTS message_sources;
        CREATE TABLE participants(party TEXT NOT NULL,page INTEGER NOT NULL,day TEXT NOT NULL,PRIMARY KEY(party,page)) WITHOUT ROWID;
        CREATE TABLE message_sources(source TEXT PRIMARY KEY,pages INTEGER,unique_hashes INTEGER);")?;
    let mut stmt = db.prepare("SELECT id,path,body FROM records WHERE kind='message'")?;
    let mut rows = stmt.query([])?;
    let mut insert = db.prepare("INSERT INTO participants VALUES(?,?,?)")?;
    db.execute_batch("CREATE TEMP TABLE indexed_sources(page INTEGER PRIMARY KEY,src TEXT)")?;
    let mut groups = db.prepare("INSERT INTO indexed_sources VALUES(?,?)")?;
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let path = r.get_ref(1)?.as_str()?;
        groups.execute(params![id, source(path)])?;
        let Some((front, _)) = parts(r.get_ref(2)?.as_str()?) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<Value>(front) else {
            continue;
        };
        let day = meta["date"]
            .as_str()
            .and_then(|s| s.get(..10))
            .unwrap_or("");
        for party in participants(&meta) {
            insert.execute(params![party, id, day])?;
        }
    }
    db.execute_batch("INSERT INTO message_sources SELECT src,count(*),count(DISTINCT hash) FROM indexed_sources JOIN records ON id=page GROUP BY src;
    DROP TABLE indexed_sources;")?;
    Ok(())
}

pub fn available(db: &Connection) -> bool {
    db.query_row("SELECT EXISTS(SELECT 1 FROM catalog.sqlite_master WHERE name='message_sources' AND type='table')",[],|r|r.get(0)).unwrap_or(false)
}

pub fn coverage(db: &Connection) -> Result<Value> {
    let mut info = json!({});
    if available(db) {
        let mut query =
            db.prepare("SELECT source,pages,unique_hashes FROM catalog.message_sources")?;
        let mut rows = query.query([])?;
        let mut total = 0;
        while let Some(row) = rows.next()? {
            let name: String = row.get(0)?;
            let count: i64 = row.get(1)?;
            total += count;
            info["message_files"]["by_source"][name] =
                json!({"paths":count,"distinct_file_hashes":row.get::<_,i64>(2)?});
        }
        info["message_files"]["paths"] = json!(total);
        info["message_files"]["unit"] = json!(
            "Indexed Markdown pages across sources. Different file hashes do not prove distinct messages. One page can contain multiple saved versions."
        );
    }
    let (records,peers,named,first,last):(i64,i64,i64,Option<i64>,Option<i64>)=db.query_row(
        "SELECT count(*),count(distinct json_extract(data,'$.peer')),count(distinct coalesce(json_extract(data,'$.name'),json_extract(data,'$.peer'))),min(year),max(year) FROM observations WHERE kind='message'",
        [],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
    info["activity_messages"] = json!({"rows":records,"addresses":peers,"name_or_address_groups":named,"first_year":first,"last_year":last,
        "unit":"Selected Messages metadata with consistent date, direction and address. Excludes chat and social exports. Rows are not guaranteed unique events. Labels may combine addresses or people."});
    Ok(info)
}

fn readable(body: &str) -> String {
    let content = parts(body).map_or(body, |(_, s)| s);
    let content = content
        .split_once("[Original headers, native records and source contexts]")
        .and_then(|(_, s)| s.split_once('\n'))
        .map_or(content, |(_, s)| s);
    let mut parts = Vec::new();
    let mut current = String::new();
    for l in content.lines().map(str::trim) {
        if l.starts_with("## Saved representation ") {
            if !current.is_empty() && !parts.contains(&current) {
                parts.push(std::mem::take(&mut current));
            }
            current.clear();
            continue;
        }
        if l.is_empty()
            || l.starts_with("# ")
            || l.contains("](../")
            || l.starts_with("Date: ")
            || l.starts_with("From: ")
            || l.starts_with("To: ")
        {
            continue;
        }
        if !current.is_empty() {
            current.push(' ')
        }
        current.push_str(l);
        if current.len() > 2048 {
            break;
        }
    }
    if !current.is_empty() && !parts.contains(&current) {
        parts.push(current);
    }
    parts.join(" / ")
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Request {
    pub contact: String,
    query: String,
    year: Option<i64>,
    offset: Option<usize>,
}

pub fn refresh_contacts(db: &Connection) -> Result<()> {
    db.execute("DELETE FROM contacts", [])?;
    let mut insert = db.prepare("INSERT OR IGNORE INTO contacts VALUES(?,?,?)")?;
    let mut names=db.prepare("SELECT distinct json_extract(data,'$.name'),json_extract(data,'$.peer') FROM observations WHERE json_extract(data,'$.name') IS NOT NULL AND kind IN ('message','call')")?;
    let mut rows = names.query([])?;
    while let Some(r) = rows.next()? {
        let name = r.get_ref(0)?.as_str()?;
        let peer = r.get_ref(1)?.as_str()?;
        let peer = normalized(peer);
        for alias in [normalized(name), peer.clone()] {
            if !alias.is_empty() && !peer.is_empty() {
                insert.execute(params![alias, peer, name])?;
            }
        }
    }
    db.execute(
        "INSERT OR REPLACE INTO meta VALUES('contacts-version','1')",
        [],
    )?;
    Ok(())
}

pub fn contacts(db: &Connection, text: &str) -> Result<(BTreeSet<String>, BTreeSet<String>)> {
    let who = normalized(text);
    ensure!(!who.is_empty() && who.len() <= 320);
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM meta WHERE name='contacts-version' AND value='1')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        let tx =
            rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)?;
        refresh_contacts(&tx)?;
        tx.commit()?;
    }
    let mut parties = BTreeSet::from([who.clone()]);
    let mut labels = BTreeSet::new();
    let mut q = db.prepare_cached("SELECT peer,label FROM contacts WHERE alias=? LIMIT 65")?;
    let mut rows = q.query([who])?;
    while let Some(r) = rows.next()? {
        parties.insert(r.get::<_, String>(0)?);
        labels.insert(r.get::<_, String>(1)?);
    }
    ensure!(parties.len() <= 64 && labels.len() <= 64);
    Ok((parties, labels))
}

pub fn search(db: &Connection, req: Request) -> Result<(Vec<Hit>, Value)> {
    ensure!(req.query.len() <= 240);
    let (parties, labels) = contacts(db, &req.contact)?;
    let words = req
        .query
        .to_lowercase()
        .split_whitespace()
        .map(str::to_string)
        .collect::<Vec<_>>();
    let mut rows=db.prepare_cached("SELECT DISTINCT p.day,p.page FROM catalog.participants p WHERE party IN (SELECT value FROM json_each(?)) AND (?2='' OR substr(p.day,1,4)=?2) ORDER BY p.day,p.page")?;
    let found = rows
        .query_map(
            params![
                json!(parties).to_string(),
                req.year.map(|n| n.to_string()).unwrap_or_default()
            ],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )?
        .collect::<Result<Vec<_>, _>>()?;
    let mut read = db.prepare_cached("SELECT path,hash,body FROM catalog.records WHERE id=?")?;
    let mut years = BTreeMap::<String, usize>::new();
    let mut sources = BTreeMap::<String, usize>::new();
    let mut matches = Vec::new();
    let mut examined = 0usize;
    // Bound per-turn decoding, even for a very large conversation.
    let mut bytes = 0usize;
    for (day, id) in &found {
        if bytes >= 32 << 20 || examined >= 30000 {
            break;
        }
        let (path, hash, raw): (String, String, String) =
            read.query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        bytes += raw.len();
        examined += 1;
        let text = readable(&raw);
        if text.is_empty() {
            continue;
        }
        if !words.is_empty() {
            let lower = text.to_lowercase();
            if !words.iter().all(|w| lower.contains(w)) {
                continue;
            }
        }
        let src = source(&path);
        *sources.entry(src.to_owned()).or_default() += 1;
        *years
            .entry(day.get(..4).unwrap_or("undated").to_string())
            .or_default() += 1;
        matches.push(Hit {
            source: format!("{src} {day}"),
            original: hash,
            kind: "message".into(),
            excerpt: text.chars().take(320).collect(),
        });
    }
    const PAGE: usize = 16;
    let info = json!({"contact_labels":labels,"participant_pages":found.len(),"pages_checked":examined,"readable_matches":matches.len(),
        "by_year":years,"by_source":sources,"selection":if req.offset.is_some(){"chronological page"}else{"sample across timeline, favoring longer passages"},
        "unit":"Indexed pages with matching participant metadata, possibly including group chats. Excerpts are samples, not an exhaustive transcript."});
    let selected = if let Some(start) = req.offset {
        matches.into_iter().skip(start).take(PAGE).collect()
    } else {
        let n = matches.len().min(PAGE);
        (0..n)
            .filter_map(|i| {
                let chunk = &matches[i * matches.len() / n..(i + 1) * matches.len() / n];
                chunk.iter().max_by_key(|v| v.excerpt.len()).cloned()
            })
            .collect()
    };
    Ok((selected, info))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive;

    #[test]
    fn party_lookup_and_coverage() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let key = archive::digest("fixture");
        std::fs::write(dir.path().join("files.key"), &key)?;
        let page = |file: &str, metadata: Value, body: &str| {
            let hash = archive::digest(file);
            json!({"Path":format!("People/Andre/{file}"),"Name":file,"Hash":hash,
              "Body":format!("---\n{metadata}\n---\n\n# Message\n\n{body}"),"Kind":"message","Format":"md","Method":"text","Size":30})
        };
        let a = page(
            "Messages/2013/a.md",
            json!({"peers":["+1 (555) 555-0123"],"date":"2013-04-02"}),
            "[Original headers, native records and source contexts](../record)\n## Saved representation 1\n# Message\nCamping gear\n## Saved representation 2\nCamping gear",
        );
        let b = page(
            "Chats/WhatsApp/Messages/b.md",
            json!({"recipient":"15555550123@s.whatsapp.net","date":"2020-01-08"}),
            "Fishing\n[metadata](../source)",
        );
        let c = page(
            "Messages/2013/c.md",
            json!({"peers":["155555501234"],"date":"2013-04-02"}),
            "Alex Example 15555550123",
        );
        let data = format!("{a}\n{b}\n{c}\n{{\"complete\":3}}\n");
        crate::catalog::build(dir.path(), &key, data.as_bytes())?;
        let db = archive::open(Path::new(":memory:"), &key)?;
        ensure!(crate::catalog::attach(&db, dir.path())?);
        db.execute(
            "INSERT INTO observations VALUES(2013,'message',?)",
            [json!({"peer":"15555550123","name":"Alex Example"}).to_string()],
        )?;
        let (hits, info) = search(
            &db,
            Request {
                contact: "alex example".into(),
                ..Default::default()
            },
        )?;
        assert_eq!(info["participant_pages"], 2);
        assert_eq!(hits[0].excerpt, "Camping gear");
        assert_eq!(hits[1].excerpt, "Fishing");
        let (hits, _) = search(
            &db,
            Request {
                contact: "+1 5555550123".into(),
                year: Some(2020),
                query: "fish".into(),
                ..Default::default()
            },
        )?;
        assert_eq!(hits.len(), 1);
        let scope = coverage(&db)?;
        assert_eq!(scope["activity_messages"]["rows"], 1);
        assert_eq!(scope["message_files"]["paths"], 3);
        assert_eq!(
            scope["message_files"]["by_source"]["Messages"]["distinct_file_hashes"],
            2
        );
        Ok(())
    }
    use std::path::Path;
}
