use crate::{
    archive::{self, Hit},
    catalog::{self, Query},
    messages, semantic,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn day(text: &str) -> Option<&str> {
    let d = text.get(..10)?;
    let b = d.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, v)| i == 4 || i == 7 || v.is_ascii_digit())
    {
        return None;
    }
    let (y, m, n) = (
        d[..4].parse::<u32>().ok()?,
        d[5..7].parse::<usize>().ok()?,
        d[8..].parse::<u32>().ok()?,
    );
    let leap = y.is_multiple_of(4) && (!y.is_multiple_of(100) || y.is_multiple_of(400));
    let days = [
        0,
        31,
        28 + leap as u32,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    (n > 0 && n <= *days.get(m)?).then_some(d)
}

fn dated(path: &str, body: &str) -> Option<(String, String)> {
    if let Some((header, _)) = body
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---"))
        && let Ok(Value::Object(meta)) = serde_json::from_str(header)
    {
        let mut location = serde_json::Map::new();
        let mut stamp = None;
        for (key, v) in meta {
            let field = key.to_ascii_lowercase().replace(['_', ' '], "");
            if matches!(
                field.as_str(),
                "date"
                    | "datetime"
                    | "datetaken"
                    | "takenat"
                    | "creationdate"
                    | "createdat"
                    | "capturedate"
                    | "timestamp"
                    | "datetimedigitized"
                    | "datetimeoriginal"
                    | "sentat"
            ) && let Some(d) = v.as_str().and_then(day)
            {
                stamp = Some((d.to_owned(), field.clone()));
            }
            if matches!(
                field.as_str(),
                "gps"
                    | "latitude"
                    | "longitude"
                    | "gpslatitude"
                    | "gpslongitude"
                    | "city"
                    | "location"
            ) && v.to_string().len() < 256
            {
                location.insert(field, v);
            }
        }
        if let Some((d, k)) = stamp {
            return Some((d, format!("metadata {k} {}", Value::Object(location))));
        }
    }
    path.char_indices()
        .find_map(|(i, _)| day(&path[i..]).map(|d| (d.to_owned(), "path date".to_owned())))
}

pub fn index_dates(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE dated(day TEXT,record INTEGER,basis TEXT,PRIMARY KEY(day,record)) WITHOUT ROWID")?;
    let mut insert = db.prepare("INSERT INTO dated VALUES(?,?,?)")?;
    let mut read=db.prepare("SELECT id,path,CASE WHEN substr(body,1,3)='---' THEN substr(body,1,65536) ELSE '' END FROM records")?;
    let mut rows = read.query([])?;
    while let Some(r) = rows.next()? {
        if let Some((d, basis)) = dated(r.get_ref(1)?.as_str()?, r.get_ref(2)?.as_str()?) {
            insert.execute(params![d, r.get::<_, i64>(0)?, basis])?;
        }
    }
    Ok(())
}

fn timeline(db: &Connection, prefix: &str, offset: usize) -> Result<(Vec<Hit>, Value)> {
    ensure!(matches!(prefix.len(), 4 | 7 | 10) && offset <= 10000);
    let pad = match prefix.len() {
        4 => "-01-01",
        7 => "-01",
        _ => "",
    };
    ensure!(day(&format!("{prefix}{pad}")).is_some());
    let year = prefix[..4].parse::<i64>()?;
    let upper = format!("{prefix}~");
    let mut stmt=db.prepare("SELECT day,basis,path,hash,kind,substr(body,1,300) FROM catalog.dated d
        JOIN catalog.records r ON d.record=r.id WHERE day>=?1 AND day<?2 ORDER BY day,record LIMIT 13 OFFSET ?3")?;
    let mut hits = stmt
        .query_map(params![prefix, upper, offset], |r| {
            Ok(Hit {
                source: r.get(2)?,
                original: r.get(3)?,
                kind: r.get(4)?,
                excerpt: format!(
                    "{} ({}) {}",
                    r.get_ref(0)?.as_str()?,
                    r.get_ref(1)?.as_str()?,
                    r.get_ref(5)?.as_str()?
                ),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = hits.len() > 12;
    hits.truncate(12);
    let mut counts=db.prepare("SELECT json_extract(data,'$.date') d,kind,json_extract(data,'$.city') c,count(*) FROM observations
        WHERE year=?1 AND json_extract(data,'$.date')>=?2 AND json_extract(data,'$.date')<?3 GROUP BY d,kind,c ORDER BY d,kind,c LIMIT 25 OFFSET ?4")?;
    let mut activity=counts.query_map(params![year,prefix,upper,offset],|r|Ok(json!({"date":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"city":r.get::<_,Option<String>>(2)?,"records":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let activity_more = activity.len() > 24;
    activity.truncate(24);
    Ok((
        hits,
        json!({"period":prefix,"more_files":more,"activity":activity,"more_activity":activity_more,"basis":"Recorded dates and scheduled events alone do not establish physical presence."}),
    ))
}

fn copies(db: &Connection, id: &str, offset: usize) -> Result<(Vec<Hit>, Value)> {
    ensure!(offset <= 10000);
    let (hash, _) = catalog::resolve(db, id)?;
    let mut stmt = db.prepare(
        "WITH locations AS (SELECT path FROM catalog.records WHERE substr(hash,1,16)=?1 AND hash=?2
        UNION SELECT source FROM paths WHERE original=?2)
        SELECT substr(path,1,400),count(*) OVER() FROM locations ORDER BY path LIMIT 20 OFFSET ?3",
    )?;
    let mut rows = stmt.query(params![id, hash, offset])?;
    let mut total = None;
    let mut locations = Vec::new();
    while let Some(r) = rows.next()? {
        total = Some(r.get::<_, i64>(1)?);
        locations.push(r.get::<_, String>(0)?);
    }
    Ok((
        vec![],
        json!({"file_id":id,"distinct_paths":total,"matching_sha256":locations,"offset":offset}),
    ))
}

fn fuse(lists: Vec<Vec<Hit>>) -> Vec<Hit> {
    let mut scores = BTreeMap::new();
    for list in lists {
        let mut seen = std::collections::BTreeSet::new();
        for (rank, h) in list.into_iter().enumerate() {
            if seen.insert(h.original.clone()) {
                scores.entry(h.original.clone()).or_insert((0u64, h)).0 +=
                    1_000_000 / (60 + rank as u64);
            }
        }
    }
    let mut sorted = scores.into_values().collect::<Vec<_>>();
    sorted.sort_by_key(|x| std::cmp::Reverse(x.0));
    sorted.into_iter().take(12).map(|(_, h)| h).collect()
}

pub async fn search(db: &Connection, mut args: Value) -> Result<(Vec<Hit>, Value)> {
    let obj = args.as_object_mut().context("search arguments")?;
    let year = obj
        .remove("year")
        .map(|y| match y {
            Value::Number(n) => Ok(n.to_string()),
            Value::String(y) => Ok(y),
            _ => anyhow::bail!("invalid year"),
        })
        .transpose()?
        .unwrap_or_default();
    let mut mode = None;
    for key in [
        "contact",
        "timeline",
        "copies_of",
        "hybrid",
        "visual",
        "similar_to",
    ] {
        if let Some(value) = obj.remove(key) {
            if key == "hybrid" && value == false {
                continue;
            }
            ensure!(mode.is_none());
            mode = Some((key, value));
        }
    }
    ensure!(year.is_empty() || matches!(mode, Some(("visual" | "similar_to", _))));
    let q: Query = serde_json::from_value(args)?;
    let Some((mode, arg)) = mode else {
        return catalog::find(db, q);
    };
    let text = arg.as_str().unwrap_or("");
    if matches!(mode, "visual" | "similar_to") {
        // Legacy callers (and models following search_files schemas) often echo
        // kind="image" or duplicate the visual phrase in query; accept those cleanly.
        let allowed_kind = q.kind.is_empty() || q.kind.eq_ignore_ascii_case("image");
        let allowed_query = q.query.is_empty() || q.query.trim().eq_ignore_ascii_case(text.trim());
        ensure!(q.query.len() <= 400 && q.path.is_empty() && q.format.is_empty() && allowed_kind && allowed_query);
        return crate::photos::search(db, mode, text, &year, q.offset).await;
    }
    ensure!(q.query.len() <= 400 && q.path.is_empty() && q.format.is_empty() && q.kind.is_empty());
    match mode {
        "timeline" if q.query.is_empty() => timeline(db, text, q.offset),
        "copies_of" if q.query.is_empty() => copies(db, text, q.offset),
        "contact" if q.offset == 0 => {
            let (peers, labels) = messages::contacts(db, text)?;
            let mut results = vec![];
            if messages::available(db) {
                results.push(
                    messages::search(
                        db,
                        serde_json::from_value(json!({"contact":text,"query":q.query}))?,
                    )?
                    .0,
                );
            }
            for name in peers.iter().chain(labels.iter()).take(6) {
                let query = format!("{name} {}", q.query);
                if query.len() <= 400 {
                    results.push(
                        catalog::find(
                            db,
                            Query {
                                query: query.clone(),
                                ..Default::default()
                            },
                        )?
                        .0,
                    );
                    results.push(archive::lookup(db, &query)?);
                }
            }
            Ok((
                fuse(results),
                json!({"labels":labels,"identifiers":peers,"scope":"Candidate associations from contact data, participant metadata and text. Names can be shared."}),
            ))
        }
        "hybrid" if arg == true && q.offset == 0 && !q.query.trim().is_empty() => {
            let mut lists = vec![archive::lookup(db, &q.query)?];
            if q.query.len() <= 240 && q.query.chars().count() >= 3 {
                lists.push(
                    catalog::find(
                        db,
                        Query {
                            path: q.query.clone(),
                            ..Default::default()
                        },
                    )?
                    .0,
                );
            }
            let related = semantic::nearest(db, &q.query).await;
            let encoded = related.is_ok();
            lists.push(related.unwrap_or_default());
            lists.push(catalog::find(db, q)?.0);
            Ok((
                fuse(lists),
                json!({"semantic_notes":encoded,"scope":"Ranked path, text and related note candidates, not an exact count."}),
            ))
        }
        _ => anyhow::bail!("unsupported combination"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cross_source_search_remains_scoped_to_evidence() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let key = archive::digest("sample");
        std::fs::write(dir.path().join("files.key"), &key)?;
        let hash = archive::digest("twin");
        let row = |path: &str| json!({"Path":path,"Name":"Travel.pdf","Body":"---\n{\"DateTaken\":\"2020-02-29T10:52Z\",\"latitude\":1.25}\n---\nExample address alex@example.org","Kind":"document","Format":"pdf","Method":"ocr","Hash":hash,"Size":128});
        let data = format!(
            "{}\n{}\n{{\"complete\":2}}\n",
            row("2021/Travel.pdf"),
            row("2022/Travel.pdf")
        );
        catalog::build(dir.path(), &key, data.as_bytes())?;
        let db = archive::open(std::path::Path::new(":memory:"), &key)?;
        ensure!(catalog::attach(&db, dir.path())?);
        db.execute(
            "INSERT INTO observations VALUES(2020,'calendar',?)",
            [json!({"date":"2020-02-29","city":"Sample"}).to_string()],
        )?;
        db.execute(
            "INSERT INTO observations VALUES(2020,'message',?)",
            [
                json!({"date":"2020-02-28","peer":"alex@example.org","name":"Alex Doe"})
                    .to_string(),
            ],
        )?;
        let (_, info) = search(&db, json!({"copies_of":&hash[..16]})).await?;
        assert_eq!(info["distinct_paths"], 2);
        let (events, info) = search(&db, json!({"timeline":"2020-02-29"})).await?;
        assert_eq!(info["activity"].as_array().unwrap().len(), 1);
        assert_eq!(info["activity"][0]["city"], "Sample");
        assert!(events[0].excerpt.contains("latitude"));
        assert!(search(&db, json!({"timeline":"2019-02-29"})).await.is_err());
        let (hits, _) = search(&db, json!({"contact":"ALEX Doe"})).await?;
        assert_eq!(hits.len(), 1);
        let (hits, info) = search(&db, json!({"hybrid":true,"query":"Travel"})).await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(info["semantic_notes"], false);
        let (_, page) = search(
            &db,
            json!({"query":"address","path":"2021/","kind":"document"}),
        )
        .await?;
        assert_eq!(page["files"], 1);
        assert_eq!(
            search(
                &db,
                json!({"query":"address","path":"2021/","kind":"document"})
            )
            .await?
            .1,
            page
        );
        assert!(
            search(
                &db,
                json!({"query":"address","path":"2022/","kind":"email"})
            )
            .await?
            .0
            .is_empty()
        );
        assert!(search(&db, json!({"path":"\" OR *"})).await?.0.is_empty());
        assert!(
            search(&db, json!({"copies_of":"../../secret"}))
                .await
                .is_err()
        );
        // Regression test for photo-110245.jpg: search_files with visual + echoed query/kind must not fail.
        let pool_hash = archive::digest("pool-img");
        let data2 = format!(
            "{}\n{}\n{}\n{{\"complete\":3}}\n",
            row("2021/Travel.pdf"),
            row("2022/Travel.pdf"),
            json!({"Path":"photos/pool.jpg","Name":"pool.jpg","Body":"","Kind":"image","Format":"jpg","Method":"","Hash":pool_hash,"Size":200})
        );
        let dir2 = tempfile::tempdir()?;
        std::fs::write(dir2.path().join("files.key"), &key)?;
        db.execute_batch("DETACH catalog;")?;
        catalog::build(dir2.path(), &key, data2.as_bytes())?;
        ensure!(catalog::attach(&db, dir2.path())?);
        crate::photos::save_caption(
            &db,
            &pool_hash,
            crate::photos::CAPTION_MODEL,
            0,
            "outdoor",
            "backyard swimming pool",
            &[],
            &["swimming pool".into()],
            "",
            "An outdoor swimming pool.",
            "0 people. outdoor. backyard swimming pool.",
            None,
        )?;
        let (hits, _) = search(
            &db,
            json!({"visual":"swimming pool","query":"swimming pool","kind":"image"}),
        )
        .await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].original, pool_hash);
        Ok(())
    }
}
