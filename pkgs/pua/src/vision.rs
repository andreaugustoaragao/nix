//! Resolve catalog identities, never a path or URL supplied by the model.
use crate::{archive::Hit, catalog, matrix};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde_json::Value;
use std::{env, time::Duration};

pub(super) fn image(db: &Connection, hash: &str) -> Result<Hit> {
    ensure!(hash.len() == 64 && hex::decode(hash).is_ok());
    let hit = db.query_row(
        "SELECT path,format FROM catalog.records WHERE substr(hash,1,16)=?1 AND hash=?2
         AND lower(format) IN ('jpg','jpeg','png','gif','heic','webp','tiff','bmp') AND size BETWEEN 1 AND 18874368
         ORDER BY kind='image' DESC LIMIT 1",
        params![&hash[..16], hash],
        |r| {
            Ok(Hit {
                source: r.get(0)?,
                original: hash.into(),
                kind: format!("image · {}", r.get::<_, String>(1)?),
                excerpt: String::new(),
            })
        },
    )?;
    Ok(hit)
}

pub fn resolve(db: &Connection, id: &str) -> Result<Hit> {
    ensure!(catalog::available(db));
    let (hash, _) = catalog::resolve(db, id)?;
    if let Ok(hit) = image(db, &hash) {
        return Ok(hit);
    }
    // The photo library exports JSON front matter. Prefer a single original
    // over previews. Never follow a relative filesystem link or guess by name.
    let record:String=db.query_row("SELECT substr(body,1,65536) FROM catalog.records WHERE substr(hash,1,16)=?1 AND hash=?2 AND format='md' AND path LIKE '%/Library records/%' LIMIT 1",params![id,hash],|r|r.get(0))?;
    let json = record
        .strip_prefix("---\n")
        .context("record")?
        .split_once("\n---")
        .context("front matter")?
        .0;
    let info: Value = serde_json::from_str(json)?;
    let files = info["files"].as_array().context("media")?;
    ensure!(files.len() <= 64);
    let mut media = std::collections::BTreeSet::new();
    for item in files {
        let role = item["Role"].as_str().unwrap_or("").to_ascii_lowercase();
        if role.contains("preview") || role.contains("thumb") {
            continue;
        }
        if let Some(digest) = item["SHA256"].as_str()
            && let Ok(hit) = image(db, digest)
        {
            media.insert(hit.original);
        }
    }
    ensure!(media.len() == 1, "ambiguous or missing original");
    let full = media.first().unwrap();
    let (matched, _) = catalog::resolve(db, &full[..16])?;
    ensure!(matched == *full);
    image(db, full)
}

pub async fn inspect(db: &Connection, hit: &Hit, focus: &str) -> Result<String> {
    ensure!(focus.len() <= 512);
    let socket = env::var_os("PUA_MODEL_SOCKET").context("inference socket")?;
    let (_, bytes) = matrix::original(db, &hit.original[..16]).await?;
    ensure!(crate::archive::digest(&bytes) == hit.original);
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .unix_socket(std::path::PathBuf::from(socket))
        .timeout(Duration::from_secs(68))
        .build()?
        .post("http://localhost/v1/vision")
        .query(&[("focus", focus)])
        .body(bytes)
        .send()
        .await?
        .error_for_status()?;
    let reply: Value =
        serde_json::from_slice(&agent_runtime::model::bounded(response, 256 << 10).await?)?;
    if let Ok(layout) = serde_json::from_value::<Vec<u8>>(reply["signature"].clone())
        && layout.len() == 192
    {
        db.execute("INSERT INTO pictures(hash,layout) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET layout=excluded.layout",params![hit.original,layout])?;
    }
    let answer =
        agent_runtime::engine::answer_text(&reply["choices"][0]).context("no visual evidence")?;
    if let Ok(vector) = crate::semantic::encode("passage", answer).await {
        let vector = vector
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect::<Vec<_>>();
        db.execute(
            "UPDATE pictures SET caption=?,embedding=? WHERE hash=?",
            params![
                answer.chars().take(450).collect::<String>(),
                vector,
                hit.original
            ],
        )?;
    }
    Ok(answer.chars().take(4000).collect())
}

async fn layout(db: &Connection, hit: &Hit) -> Result<Vec<u8>> {
    use rusqlite::OptionalExtension;
    if let Some(vector) = db
        .query_row(
            "SELECT layout FROM pictures WHERE hash=?",
            [&hit.original],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()?
    {
        ensure!(vector.len() == 192);
        return Ok(vector);
    }
    let (_, bytes) = matrix::original(db, &hit.original[..16]).await?;
    ensure!(crate::archive::digest(&bytes) == hit.original);
    let r = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .unix_socket(env::var("PUA_MODEL_SOCKET")?)
        .timeout(Duration::from_secs(10))
        .build()?
        .post("http://localhost/v1/features")
        .body(bytes)
        .send()
        .await?
        .error_for_status()?;
    let data: Value = serde_json::from_slice(&agent_runtime::model::bounded(r, 4096).await?)?;
    let vector: Vec<u8> = serde_json::from_value(data["signature"].clone())?;
    ensure!(vector.len() == 192);
    db.execute(
        "INSERT OR IGNORE INTO pictures(hash,layout) VALUES(?,?)",
        params![hit.original, vector],
    )?;
    Ok(vector)
}

pub async fn index(db: &Connection, limit: usize) -> Result<usize> {
    ensure!((1..=1000).contains(&limit));
    let ids=db.prepare("SELECT substr(hash,1,16) FROM catalog.records WHERE kind='image' AND format IN ('jpg','jpeg','png','gif') AND size BETWEEN 1 AND 18874368 AND NOT EXISTS(SELECT 1 FROM pictures p WHERE p.hash=records.hash) ORDER BY id LIMIT ?")?.query_map([limit],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut count = 0;
    for id in ids {
        if let Ok(hit) = resolve(db, &id)
            && layout(db, &hit).await.is_ok()
        {
            count += 1
        }
    }
    Ok(count)
}

pub async fn search(db: &Connection, mode: &str, text: &str) -> Result<(Vec<Hit>, Value)> {
    ensure!(!text.is_empty() && text.len() <= 400);
    let mut reference = None;
    let mut target = vec![];
    let mut semantic = vec![];
    if mode == "similar_to" {
        let hit = resolve(db, text)?;
        target = layout(db, &hit).await?;
        reference = Some(hit.original);
    } else {
        semantic = crate::semantic::encode("query", text).await?;
    }
    let mut read=db.prepare("SELECT hash,layout,embedding,caption FROM pictures WHERE (? OR embedding IS NOT NULL) ORDER BY rowid DESC LIMIT 20000")?;
    let mut rows = read.query([reference.is_some()])?;
    let mut best = Vec::new();
    let mut count = 0;
    while let Some(r) = rows.next()? {
        let hash = r.get_ref(0)?.as_str()?;
        if reference.as_deref() == Some(hash) {
            continue;
        }
        let score = if reference.is_some() {
            let raw = r.get_ref(1)?.as_blob()?;
            if raw.len() != target.len() {
                continue;
            }
            -raw.iter()
                .zip(&target)
                .map(|(&x, &y)| (x as f32 - y as f32).powi(2))
                .sum::<f32>()
        } else {
            let raw = r.get_ref(2)?.as_blob()?;
            if raw.len() != semantic.len() * 4 {
                continue;
            }
            raw.as_chunks::<4>()
                .0
                .iter()
                .zip(&semantic)
                .map(|(x, y)| f32::from_le_bytes(*x) * y)
                .sum()
        };
        count += 1;
        if best.len() < 12
            || best
                .last()
                .is_some_and(|(s, _, _): &(f32, String, Option<String>)| score > *s)
        {
            best.push((score, hash.to_owned(), r.get(3)?));
            best.sort_by(|a, b| b.0.total_cmp(&a.0));
            best.truncate(12);
        }
    }
    let mut hits = vec![];
    for (_, hash, caption) in best {
        if let Ok(mut hit) = image(db, &hash) {
            hit.excerpt = caption.unwrap_or_default();
            hits.push(hit)
        }
    }
    Ok((
        hits,
        serde_json::json!({"compared":count,"scope":if reference.is_some(){"Color and layout among indexed photos only"}else{"Semantic similarity to previously inspected captions only"}}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::digest;
    use serde_json::json;

    #[test]
    fn verified_original_or_ambiguity() -> anyhow::Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE paths(original,source); ATTACH ':memory:' AS catalog; CREATE TABLE catalog.records(path,hash,kind,format,size,body);")?;
        let photo = digest("one");
        let other = digest("two");
        let record = digest("record");
        let thumbnail = digest("thumbnail");
        for hash in [&photo, &other, &thumbnail] {
            db.execute(
                "INSERT INTO catalog.records VALUES('same.jpg',?,'image','jpg',45,'')",
                [hash],
            )?;
        }
        assert_eq!(resolve(&db, &photo[..16])?.original, photo);
        let file = |hash: &str, role: &str| json!({"SHA256":hash,"Role":role});
        let body = |list: Value| format!("---\n{}\n---\n", json!({"files":list}));
        let entries = json!([file(&thumbnail, "thumbnail"), file(&photo, "media")]);
        db.execute(
            "INSERT INTO catalog.records VALUES('A/Library records/photo.md',?,'doc','md',200,?)",
            params![record, body(entries)],
        )?;
        assert_eq!(resolve(&db, &record[..16])?.original, photo);
        for invalid in [
            json!([file(&photo, "media"), file(&other, "media")]),
            json!([file(&thumbnail, "preview")]),
            json!([file(&digest("not granted"), "media")]),
            json!([{"File":"../../same.jpg"}]),
        ] {
            db.execute(
                "UPDATE catalog.records SET body=? WHERE hash=?",
                params![body(invalid), record],
            )?;
            assert!(resolve(&db, &record[..16]).is_err());
        }
        db.execute(
            "UPDATE catalog.records SET size=20000000 WHERE hash=?",
            [&photo],
        )?;
        assert!(resolve(&db, &photo[..16]).is_err());
        assert!(resolve(&db, "https://example.test").is_err());
        Ok(())
    }
}
