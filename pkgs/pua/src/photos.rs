use crate::{
    agent,
    archive::{self, Hit},
    matrix, semantic, vision,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    env,
    io::{Read, Write},
    process::{Child, Command, Stdio},
    time::Duration,
};

const MODEL: &str = "clip-vit-b32-6b7c5237-q8-v1";
pub const CAPTION_MODEL: &str = "vlm-local-default-v1";
const DIM: usize = 512;
const EMBED_DIM: usize = 1024;
const SEMANTIC_MIN_COSINE: f32 = 0.48;

struct Encoder(Child);
impl Encoder {
    fn open(mode: &str) -> Result<Self> {
        let path = env::var_os("PUA_PHOTO_ENCODER").context("photo encoder unavailable")?;
        Ok(Self(
            Command::new(path)
                .arg(mode)
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?,
        ))
    }
    fn encode(&mut self, bytes: &[u8]) -> Result<[u8; DIM]> {
        ensure!(!bytes.is_empty() && bytes.len() <= 18 << 20);
        let input = self.0.stdin.as_mut().context("encoder input")?;
        input.write_all(&(bytes.len() as u32).to_le_bytes())?;
        input.write_all(bytes)?;
        let mut output = [0; DIM];
        self.0
            .stdout
            .as_mut()
            .context("encoder output")?
            .read_exact(&mut output)?;
        Ok(output)
    }
}
impl Drop for Encoder {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn current(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM photo_generation g JOIN temp.catalog_generation c ON g.stamp=(c.id||':years1') WHERE g.model=?)",[MODEL],|r|r.get(0))?)
}

fn directory_year(path: &str) -> Option<&str> {
    let (dirs, _) = path.rsplit_once('/')?;
    let mut years = dirs.split('/').filter(|part| {
        part.len() == 4
            && part.bytes().all(|b| b.is_ascii_digit())
            && matches!(&part[..2], "19" | "20")
    });
    let y = years.next()?;
    years.all(|other| other == y).then_some(y)
}

fn refresh(db: &Connection) -> Result<()> {
    if current(db)? {
        return Ok(());
    }
    // Build the eligibility list before taking the conversation database write lock.
    db.execute_batch("CREATE TEMP TABLE photo_source(id INTEGER PRIMARY KEY,hash TEXT NOT NULL,year TEXT,folder TEXT);")?;
    {
        let mut input=db.prepare("SELECT id,hash,path FROM catalog.records WHERE kind='image' AND format IN ('jpg','jpeg','png','gif','heic','webp','tiff','bmp')
 AND size BETWEEN 1 AND 18874368 AND length(hash)=64")?;
        let mut rows = input.query([])?;
        let mut save = db.prepare("INSERT INTO photo_source(id,hash,folder) VALUES(?,?,?)")?;
        while let Some(r) = rows.next()? {
            save.execute(params![
                r.get::<_, i64>(0)?,
                r.get_ref(1)?.as_str()?,
                directory_year(r.get_ref(2)?.as_str()?)
            ])?;
        }
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM catalog.sqlite_master WHERE name='dated')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        db.execute_batch("UPDATE photo_source SET year=substr(day,1,4) FROM catalog.dated WHERE record=photo_source.id;")?;
    }
    db.execute_batch("CREATE TEMP TABLE photo_set(hash TEXT PRIMARY KEY,years TEXT) WITHOUT ROWID;
 INSERT INTO photo_set SELECT hash,coalesce(group_concat(DISTINCT year),'folder:'||group_concat(DISTINCT folder),'') FROM photo_source GROUP BY hash;
 DROP TABLE photo_source;")?;
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM photo_vectors WHERE NOT EXISTS (SELECT 1 FROM photo_generation WHERE model=?) OR hash NOT IN (SELECT hash FROM photo_set)",[MODEL])?;
    tx.execute_batch(
        "INSERT INTO photo_vectors(hash,years) SELECT hash,years FROM photo_set WHERE true
 ON CONFLICT(hash) DO UPDATE SET years=excluded.years,attempts=0,retry=0;
 DELETE FROM photo_captions WHERE hash NOT IN (SELECT hash FROM photo_vectors);
 DELETE FROM photo_captions_fts WHERE hash NOT IN (SELECT hash FROM photo_vectors);
 DELETE FROM photo_caption_retry WHERE hash NOT IN (SELECT hash FROM photo_vectors);
 DELETE FROM photo_generation; DROP TABLE photo_set;",
    )?;
    tx.execute(
        "INSERT INTO photo_generation SELECT id||':years1',? FROM temp.catalog_generation",
        [MODEL],
    )?;
    tx.commit()?;
    Ok(())
}

fn pending(db: &Connection, limit: usize) -> Result<Vec<String>> {
    ensure!((1..=1000).contains(&limit));
    let mut s=db.prepare("SELECT hash FROM photo_vectors WHERE vector IS NULL AND retry<=unixepoch() ORDER BY retry,hash LIMIT ?")?;
    Ok(s.query_map([limit], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

fn defer(db: &Connection, hash: &str) -> Result<()> {
    db.execute("UPDATE photo_vectors SET retry=unixepoch()+min(86400,900 << min(attempts,7)), attempts=attempts+1 WHERE hash=? AND vector IS NULL",[hash])?;
    Ok(())
}

fn defer_caption(db: &Connection, hash: &str) -> Result<()> {
    db.execute(
        "INSERT INTO photo_caption_retry(hash,attempts,retry) VALUES(?,1,unixepoch()+900)
         ON CONFLICT(hash) DO UPDATE SET
           retry=unixepoch()+min(86400,900 << min(attempts,7)),
           attempts=attempts+1",
        [hash],
    )?;
    Ok(())
}

async fn original(db: &Connection, hash: &str) -> Result<Vec<u8>> {
    ensure!(hash.len() == 64 && hex::decode(hash).is_ok());
    let (_, bytes) = matrix::original(db, &hash[..16]).await?;
    ensure!(archive::digest(&bytes) == hash);
    Ok(bytes)
}

pub async fn index(db: &Connection, limit: usize) -> Result<usize> {
    ensure!((1..=1000).contains(&limit));
    refresh(db)?;
    let jobs = pending(db, limit)?;
    if jobs.is_empty() {
        return Ok(0);
    }
    let mut encoder = Encoder::open("vision")?;
    let mut count = 0;
    let mut failures = 0;
    for hash in jobs {
        let Ok(bytes) = original(db, &hash).await else {
            defer(db, &hash)?;
            failures += 1;
            if failures >= 5 {
                break;
            }
            continue;
        };
        failures = 0;
        let v = match encoder.encode(&bytes) {
            Ok(v) => v,
            Err(e) => {
                defer(db, &hash)?;
                return Err(e);
            }
        };
        if v == [0; DIM] {
            defer(db, &hash)?;
            continue;
        }
        count += db.execute(
            "UPDATE photo_vectors SET vector=?,retry=0,attempts=0 WHERE hash=? AND vector IS NULL",
            params![&v[..], hash],
        )?;
    }
    Ok(count)
}

#[derive(Deserialize)]
struct CaptionReply {
    model: String,
    people_count: i64,
    indoor_outdoor: String,
    #[serde(default)]
    setting: String,
    #[serde(default)]
    actions: Vec<String>,
    #[serde(default)]
    objects: Vec<String>,
    #[serde(default)]
    visible_text: String,
    caption: String,
    search_text: String,
    #[serde(default)]
    embedding: Vec<f32>,
}

fn normalize_embedding(raw: &[f32]) -> Option<Vec<u8>> {
    if raw.len() != EMBED_DIM || !raw.iter().all(|v| v.is_finite()) {
        return None;
    }
    let norm = raw.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return None;
    }
    Some(
        raw.iter()
            .flat_map(|v| (v / norm).to_le_bytes())
            .collect::<Vec<u8>>(),
    )
}

pub fn save_caption(
    db: &Connection,
    hash: &str,
    model: &str,
    people_count: i64,
    indoor_outdoor: &str,
    setting: &str,
    actions: &[String],
    objects: &[String],
    visible_text: &str,
    caption: &str,
    search_text: &str,
    embedding: Option<&[u8]>,
) -> Result<()> {
    let actions_text = actions.join(", ");
    let objects_text = objects.join(", ");
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO photo_captions(hash,model,people_count,indoor_outdoor,setting,actions,objects,visible_text,caption,search_text,embedding,indexed_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,unixepoch())
         ON CONFLICT(hash) DO UPDATE SET
           model=excluded.model,people_count=excluded.people_count,indoor_outdoor=excluded.indoor_outdoor,
           setting=excluded.setting,actions=excluded.actions,objects=excluded.objects,visible_text=excluded.visible_text,
           caption=excluded.caption,search_text=excluded.search_text,embedding=excluded.embedding,indexed_at=excluded.indexed_at",
        params![
            hash,
            model,
            people_count.clamp(0, 200),
            indoor_outdoor,
            setting,
            actions_text,
            objects_text,
            visible_text,
            caption,
            search_text,
            embedding
        ],
    )?;
    tx.execute("DELETE FROM photo_captions_fts WHERE hash=?", [hash])?;
    tx.execute(
        "INSERT INTO photo_captions_fts(hash,setting,actions,objects,visible_text,caption) VALUES(?,?,?,?,?,?)",
        params![hash, setting, actions_text, objects_text, visible_text, caption],
    )?;
    tx.execute("DELETE FROM photo_caption_retry WHERE hash=?", [hash])?;
    tx.commit()?;
    Ok(())
}

pub async fn index_captions(db: &Connection, limit: usize) -> Result<(usize, bool)> {
    ensure!((1..=500).contains(&limit));
    refresh(db)?;
    let jobs: Vec<String> = {
        let mut stmt = db.prepare(
            "SELECT v.hash FROM photo_vectors v
             LEFT JOIN photo_captions c ON c.hash=v.hash AND c.model=?1
             LEFT JOIN photo_caption_retry r ON r.hash=v.hash
             WHERE c.hash IS NULL AND coalesce(r.retry,0)<=unixepoch()
             ORDER BY CASE WHEN v.years!='' THEN 0 ELSE 1 END, v.years DESC, v.hash
             LIMIT ?2",
        )?;
        stmt.query_map(params![CAPTION_MODEL, limit], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?
    };
    if jobs.is_empty() {
        return Ok((0, false));
    }
    let (client, base, token) = agent::inference_client(Duration::from_secs(70))?;
    let endpoint = format!("{base}/v1/photo-index");
    let mut count = 0usize;
    let mut fetch_failures = 0usize;
    for hash in jobs {
        let Ok(bytes) = original(db, &hash).await else {
            defer_caption(db, &hash)?;
            fetch_failures += 1;
            if fetch_failures >= 5 {
                break;
            }
            continue;
        };
        fetch_failures = 0;
        let mut req = client.post(&endpoint).body(bytes);
        if let Some(t) = &token {
            req = req.bearer_auth(t);
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) if e.is_connect() || e.is_timeout() => {
                // Workstation offline or asleep; stop cleanly without deferring the photo.
                return Ok((count, true));
            }
            Err(_) => {
                defer_caption(db, &hash)?;
                continue;
            }
        };
        let status = resp.status().as_u16();
        if status == 429 || status == 503 || status == 502 {
            // GPU busy or workstation restarting; leave photo eligible for next tick.
            return Ok((count, true));
        }
        if status == 400 || status == 422 {
            defer_caption(db, &hash)?;
            continue;
        }
        if !resp.status().is_success() {
            return Ok((count, true));
        }
        let body = match agent_runtime::model::bounded(resp, 256 << 10).await {
            Ok(b) => b,
            Err(_) => {
                defer_caption(db, &hash)?;
                continue;
            }
        };
        let cap: CaptionReply = match serde_json::from_slice::<CaptionReply>(&body) {
            Ok(c) if !c.caption.trim().is_empty() => c,
            _ => {
                defer_caption(db, &hash)?;
                continue;
            }
        };
        let emb = normalize_embedding(&cap.embedding);
        save_caption(
            db,
            &hash,
            &cap.model,
            cap.people_count,
            &cap.indoor_outdoor,
            &cap.setting,
            &cap.actions,
            &cap.objects,
            &cap.visible_text,
            &cap.caption,
            &cap.search_text,
            emb.as_deref(),
        )?;
        count += 1;
    }
    Ok((count, false))
}

pub fn counts(db: &Connection) -> Result<(i64, i64, i64)> {
    db.query_row("SELECT (SELECT count(*) FROM photo_vectors), (SELECT count(*) FROM photo_vectors WHERE vector IS NULL), (SELECT count(*) FROM photo_vectors WHERE vector IS NULL AND attempts>0)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(Into::into)
}

pub fn caption_counts(db: &Connection) -> Result<(i64, i64, i64)> {
    db.query_row(
        "SELECT
           (SELECT count(*) FROM photo_vectors),
           (SELECT count(*) FROM photo_captions WHERE model=?1),
           (SELECT count(*) FROM photo_caption_retry r
              WHERE r.attempts>0 AND NOT EXISTS(SELECT 1 FROM photo_captions c WHERE c.hash=r.hash AND c.model=?1))",
        [CAPTION_MODEL],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .map_err(Into::into)
}

pub fn caption_stats(db: &Connection) -> Result<Value> {
    let (eligible, captioned, deferred) = caption_counts(db)?;
    let (with_embedding, empty_setting, avg_caption_chars): (i64, i64, f64) = db.query_row(
        "SELECT
           coalesce(sum(CASE WHEN embedding IS NOT NULL AND length(embedding)=?2 THEN 1 ELSE 0 END), 0),
           coalesce(sum(CASE WHEN trim(setting)='' THEN 1 ELSE 0 END), 0),
           coalesce(avg(length(caption)), 0.0)
         FROM photo_captions WHERE model=?1",
        params![CAPTION_MODEL, (EMBED_DIM * 4) as i64],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;

    let mut indoor_outdoor: BTreeMap<String, i64> = BTreeMap::new();
    let mut people_buckets: BTreeMap<&'static str, i64> = BTreeMap::from([
        ("0", 0),
        ("1", 0),
        ("2", 0),
        ("3", 0),
        ("4-5", 0),
        ("6+", 0),
    ]);
    let mut settings_counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut objects_counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut people_settings: BTreeMap<(i64, String, String), i64> = BTreeMap::new();

    let mut stmt = db.prepare(
        "SELECT people_count, indoor_outdoor, setting, objects FROM photo_captions WHERE model=?1",
    )?;
    let mut rows = stmt.query([CAPTION_MODEL])?;
    while let Some(r) = rows.next()? {
        let people: i64 = r.get(0)?;
        let io_kind: String = r.get(1)?;
        let setting: String = r.get(2)?;
        let objects: String = r.get(3)?;
        *indoor_outdoor.entry(io_kind.clone()).or_default() += 1;
        let bucket = match people {
            ..=0 => "0",
            1 => "1",
            2 => "2",
            3 => "3",
            4..=5 => "4-5",
            _ => "6+",
        };
        *people_buckets.entry(bucket).or_default() += 1;
        let setting_norm = setting.trim().to_ascii_lowercase();
        if !setting_norm.is_empty() {
            *settings_counts.entry(setting_norm.clone()).or_default() += 1;
            if people > 0 {
                *people_settings
                    .entry((people, io_kind, setting_norm))
                    .or_default() += 1;
            }
        }
        for raw in objects.split(',') {
            let obj = raw.trim().to_ascii_lowercase();
            if !obj.is_empty() {
                *objects_counts.entry(obj).or_default() += 1;
            }
        }
    }

    let mut top_settings: Vec<(i64, String)> = settings_counts
        .into_iter()
        .map(|(k, v)| (v, k))
        .collect();
    top_settings.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let top_settings: Vec<Value> = top_settings
        .into_iter()
        .take(15)
        .map(|(count, setting)| json!({"setting": setting, "count": count}))
        .collect();

    let mut top_objects: Vec<(i64, String)> = objects_counts
        .into_iter()
        .map(|(k, v)| (v, k))
        .collect();
    top_objects.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let top_objects: Vec<Value> = top_objects
        .into_iter()
        .take(15)
        .map(|(count, object)| json!({"object": object, "count": count}))
        .collect();

    let mut top_people_settings: Vec<(i64, i64, String, String)> = people_settings
        .into_iter()
        .map(|((people, io_kind, setting), count)| (count, people, io_kind, setting))
        .collect();
    top_people_settings.sort_unstable_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    let top_people_settings: Vec<Value> = top_people_settings
        .into_iter()
        .take(12)
        .map(|(count, people_count, indoor_outdoor, setting)| {
            json!({
                "people_count": people_count,
                "indoor_outdoor": indoor_outdoor,
                "setting": setting,
                "count": count,
            })
        })
        .collect();

    Ok(json!({
        "model": CAPTION_MODEL,
        "eligible": eligible,
        "captioned": captioned,
        "deferred": deferred,
        "with_embedding": with_embedding,
        "empty_setting": empty_setting,
        "avg_caption_chars": (avg_caption_chars * 10.0).round() / 10.0,
        "indoor_outdoor": indoor_outdoor,
        "people_count_buckets": people_buckets,
        "top_settings": top_settings,
        "top_objects": top_objects,
        "top_people_settings": top_people_settings,
    }))
}

fn score(a: &[u8], b: &[u8]) -> Option<f32> {
    if a.len() != DIM || b.len() != DIM {
        return None;
    }
    let (mut dot, mut left, mut right) = (0i32, 0i32, 0i32);
    for (&a, &b) in a.iter().zip(b) {
        let x = a as i8 as i32;
        let y = b as i8 as i32;
        dot += x * y;
        left += x * x;
        right += y * y;
    }
    (left > 0 && right > 0).then(|| dot as f32 / (left as f32 * right as f32).sqrt())
}

fn score_f32_le(blob: &[u8], target: &[f32]) -> Option<f32> {
    if blob.len() != target.len() * 4 || target.is_empty() {
        return None;
    }
    let s: f32 = blob
        .as_chunks::<4>()
        .0
        .iter()
        .zip(target)
        .map(|(a, b)| f32::from_le_bytes(*a) * b)
        .sum();
    s.is_finite().then_some(s)
}

fn rank_semantic_hits(
    embeds: &[(String, Vec<u8>)],
    qvec: &[f32],
    min_cosine: f32,
    limit: usize,
) -> Vec<String> {
    let mut scored: Vec<(f32, String)> = embeds
        .iter()
        .filter_map(|(h, blob)| {
            let s = score_f32_le(blob, qvec)?;
            (s >= min_cosine).then_some((s, h.clone()))
        })
        .collect();
    scored.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored.into_iter().take(limit).map(|(_, h)| h).collect()
}

fn fts_query(text: &str) -> String {
    let mut terms = Vec::new();
    for raw in text.split(|c: char| !c.is_alphanumeric()) {
        let t = raw.to_ascii_lowercase();
        if t.len() < 2 {
            continue;
        }
        if matches!(
            t.as_str(),
            "an" | "the"
                | "of"
                | "in"
                | "to"
                | "on"
                | "at"
                | "for"
                | "me"
                | "my"
                | "is"
                | "are"
                | "was"
                | "were"
                | "and"
                | "or"
                | "find"
                | "show"
                | "give"
                | "photo"
                | "photos"
                | "picture"
                | "pictures"
                | "image"
                | "images"
        ) {
            continue;
        }
        if !terms.contains(&t) {
            terms.push(t);
        }
        if terms.len() >= 12 {
            break;
        }
    }
    terms.join(" OR ")
}

#[derive(Default, Debug, Clone)]
pub struct PhotoQuery {
    pub description: String,
    pub people_count: Option<i64>,
    pub min_people: Option<i64>,
    pub max_people: Option<i64>,
    pub indoor_outdoor: Option<String>,
    pub year: String,
    pub similar_to: String,
    pub offset: usize,
}

impl PhotoQuery {
    fn has_structured_filters(&self) -> bool {
        self.people_count.is_some()
            || self.min_people.is_some()
            || self.max_people.is_some()
            || self
                .indoor_outdoor
                .as_deref()
                .is_some_and(|s| !s.is_empty())
    }
}

fn caption_excerpt(
    people: i64,
    io_kind: &str,
    setting: &str,
    caption: &str,
    year: &str,
    folder: bool,
) -> String {
    let people_label = if people == 1 {
        "1 person".to_owned()
    } else {
        format!("{people} people")
    };
    let mut meta = format!("[{people_label} · {io_kind}");
    if !setting.is_empty() {
        meta.push_str(" · ");
        meta.push_str(setting);
    }
    if !year.is_empty() {
        meta.push_str(if folder {
            " · folder "
        } else {
            " · dated "
        });
        meta.push_str(year);
    }
    meta.push_str("] ");
    meta.push_str(caption);
    meta
}

fn matches_structured(
    q: &PhotoQuery,
    people: i64,
    io_kind: &str,
    years: &str,
) -> bool {
    if let Some(exact) = q.people_count
        && people != exact
    {
        return false;
    }
    if let Some(min_p) = q.min_people
        && people < min_p
    {
        return false;
    }
    if let Some(max_p) = q.max_people
        && people > max_p
    {
        return false;
    }
    if let Some(ref want_io) = q.indoor_outdoor
        && !want_io.is_empty()
        && io_kind != want_io
    {
        return false;
    }
    if !q.year.is_empty() && !years.contains(&q.year) {
        return false;
    }
    true
}

fn ranked_clip(
    db: &Connection,
    target: &[u8],
    skip: &str,
    year: &str,
    allowed: Option<&HashSet<String>>,
    limit: usize,
) -> Result<(Vec<(String, bool)>, usize)> {
    let mut stmt = db.prepare(
        "SELECT hash,vector,years FROM photo_vectors
         WHERE vector IS NOT NULL AND hash!=? AND (?='' OR instr(years,?)>0)",
    )?;
    let mut rows = stmt.query(params![skip, year, year])?;
    let mut best: Vec<(f32, String, bool)> = Vec::new();
    let mut count = 0usize;
    while let Some(row) = rows.next()? {
        let hash = row.get_ref(0)?.as_str()?;
        if let Some(set) = allowed
            && !set.contains(hash)
        {
            continue;
        }
        let Some(s) = score(row.get_ref(1)?.as_blob()?, target) else {
            continue;
        };
        count += 1;
        if best.len() < limit || best.last().is_some_and(|v| v.0 < s) {
            let i = best.partition_point(|x| x.0 >= s);
            best.insert(
                i,
                (
                    s,
                    hash.to_owned(),
                    row.get_ref(2)?.as_str()?.starts_with("folder:"),
                ),
            );
            best.truncate(limit);
        }
    }
    Ok((
        best.into_iter().map(|(_, h, f)| (h, f)).collect(),
        count,
    ))
}

fn ranked(
    db: &Connection,
    target: &[u8],
    skip: &str,
    year: &str,
    offset: usize,
) -> Result<(Vec<Hit>, Value)> {
    ensure!(offset <= 240 && target.len() == DIM && target.iter().any(|x| *x != 0));
    let (items, count) = ranked_clip(db, target, skip, year, None, offset + 12)?;
    let mut hits = Vec::new();
    for (hash, folder) in items.into_iter().skip(offset) {
        if let Ok(mut hit) = vision::image(db, &hash) {
            if let Ok(Some((people, io_kind, setting, caption))) = db
                .query_row(
                    "SELECT people_count,indoor_outdoor,setting,caption FROM photo_captions WHERE hash=? AND model=?",
                    params![hash, CAPTION_MODEL],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)),
                )
                .optional()
            {
                hit.excerpt = caption_excerpt(people, &io_kind, &setting, &caption, year, folder);
            } else if !year.is_empty() {
                hit.excerpt = if folder {
                    format!("Year {year} from a backup folder. Capture date unknown.")
                } else {
                    format!("Year {year} from an indexed archive date.")
                };
            }
            hits.push(hit);
        }
    }
    Ok((
        hits,
        json!({"compared":count,"offset":offset,"year":year,"scope":"Local visual similarity among indexed backup photos. Matches are candidates, not verified identities."}),
    ))
}

pub async fn search_structured(db: &Connection, q: PhotoQuery) -> Result<(Vec<Hit>, Value)> {
    ensure!(q.offset <= 240);
    ensure!(q.description.len() <= 400);
    ensure!(q.year.is_empty() || (q.year.len() == 4 && q.year.bytes().all(|x| x.is_ascii_digit())));
    if let Some(n) = q.people_count {
        ensure!((0..=200).contains(&n));
    }
    if let Some(n) = q.min_people {
        ensure!((0..=200).contains(&n));
    }
    if let Some(n) = q.max_people {
        ensure!((0..=200).contains(&n));
    }
    let io_norm = q
        .indoor_outdoor
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    ensure!(
        io_norm.is_empty()
            || matches!(
                io_norm.as_str(),
                "indoor" | "outdoor" | "screenshot" | "document" | "unknown"
            )
    );
    let q = PhotoQuery {
        indoor_outdoor: (!io_norm.is_empty()).then_some(io_norm),
        ..q
    };

    if !q.similar_to.trim().is_empty() {
        return search_similar(db, &q.similar_to, &q.year, q.offset).await;
    }

    let (eligible, captioned, _deferred) = caption_counts(db).unwrap_or((0, 0, 0));
    let has_desc = !q.description.trim().is_empty();
    let has_filters = q.has_structured_filters();
    ensure!(has_desc || has_filters || !q.year.is_empty());

    // Load captioned rows matching structured filters + year.
    let mut allowed_hashes = HashSet::new();
    let mut caption_meta: BTreeMap<String, (i64, String, String, String, bool)> = BTreeMap::new();
    let mut caption_embeds: Vec<(String, Vec<u8>)> = Vec::new();
    {
        let mut stmt = db.prepare(
            "SELECT c.hash,c.people_count,c.indoor_outdoor,c.setting,c.caption,c.embedding,coalesce(v.years,'')
             FROM photo_captions c
             LEFT JOIN photo_vectors v ON v.hash=c.hash
             WHERE c.model=?",
        )?;
        let mut rows = stmt.query([CAPTION_MODEL])?;
        while let Some(r) = rows.next()? {
            let people: i64 = r.get(1)?;
            let io_kind: String = r.get(2)?;
            let years: String = r.get(6)?;
            if !matches_structured(&q, people, &io_kind, &years) {
                continue;
            }
            let hash: String = r.get(0)?;
            let setting: String = r.get(3)?;
            let caption: String = r.get(4)?;
            let folder = years.starts_with("folder:");
            if let Ok(Some(blob)) = r.get::<_, Option<Vec<u8>>>(5)
                && blob.len() == EMBED_DIM * 4
            {
                caption_embeds.push((hash.clone(), blob));
            }
            allowed_hashes.insert(hash.clone());
            caption_meta.insert(hash, (people, io_kind, setting, caption, folder));
        }
    }

    let mut signals = Vec::new();
    let mut fused: BTreeMap<String, (f64, bool)> = BTreeMap::new();
    let mut add_ranked = |list: &[String], weight: f64, is_captioned: bool| {
        for (rank, hash) in list.iter().enumerate() {
            let entry = fused.entry(hash.clone()).or_insert((0.0, is_captioned));
            entry.0 += weight * (1_000_000.0 / (40.0 + rank as f64));
            if is_captioned {
                entry.1 = true;
            }
        }
    };

    // Signal 1: FTS5 BM25 over structured captions.
    if has_desc && !allowed_hashes.is_empty() {
        let fts_q = fts_query(&q.description);
        if !fts_q.is_empty()
            && let Ok(mut stmt) = db.prepare(
                "SELECT hash FROM photo_captions_fts WHERE photo_captions_fts MATCH ? ORDER BY bm25(photo_captions_fts) LIMIT 120",
            )
            && let Ok(rows) = stmt.query_map([&fts_q], |r| r.get::<_, String>(0))
        {
            let matched: Vec<String> = rows
                .filter_map(Result::ok)
                .filter(|h| allowed_hashes.contains(h))
                .take(60)
                .collect();
            if !matched.is_empty() {
                signals.push("fts");
                add_ranked(&matched, 1.4, true);
            }
        }
    }

    // Signal 2: Qwen3 semantic similarity over caption embeddings (thresholded to avoid weak noise).
    if has_desc && !caption_embeds.is_empty() {
        if let Ok(qvec) = semantic::encode("query", &q.description).await {
            let top = rank_semantic_hits(&caption_embeds, &qvec, SEMANTIC_MIN_COSINE, 60);
            if !top.is_empty() {
                signals.push("semantic");
                add_ranked(&top, 1.1, true);
            }
        }
    }

    // Pure structured filter query with no description: return matching captioned photos directly.
    if !has_desc && !allowed_hashes.is_empty() {
        signals.push("structured");
        let list: Vec<String> = caption_meta.keys().take(120).cloned().collect();
        add_ranked(&list, 1.0, true);
    }

    // Signal 3: CLIP visual similarity across indexed photos.
    let mut clip_vec = None;
    if has_desc
        && let Ok(mut enc) = Encoder::open("text")
        && let Ok(v) = enc.encode(q.description.as_bytes())
    {
        clip_vec = Some(v);
    }
    if let Some(ref target) = clip_vec {
        let filter_set = if has_filters {
            Some(&allowed_hashes)
        } else {
            None
        };
        if let Ok((items, _)) = ranked_clip(db, target, "", &q.year, filter_set, 60) {
            if !items.is_empty() {
                signals.push("clip");
                let hashes: Vec<String> = items.into_iter().map(|(h, _)| h).collect();
                add_ranked(&hashes, 1.25, false);
            }
        }
    }

    let mut ranked_all: Vec<(f64, String, bool)> = fused
        .into_iter()
        .map(|(h, (s, cap))| {
            let is_cap = cap || caption_meta.contains_key(&h);
            (s, h, is_cap)
        })
        .collect();
    ranked_all.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let mut hits = Vec::new();
    let mut seen_hashes = HashSet::new();
    for (_, hash, _) in ranked_all.into_iter().skip(q.offset).take(12) {
        if let Ok(mut hit) = vision::image(db, &hash) {
            if let Some((people, io_kind, setting, caption, folder)) = caption_meta.get(&hash) {
                hit.excerpt =
                    caption_excerpt(*people, io_kind, setting, caption, &q.year, *folder);
            } else if !q.year.is_empty() {
                hit.excerpt = format!(
                    "Uncaptioned visual candidate (year {}). Verify with inspect_image(attach=false).",
                    q.year
                );
            } else {
                hit.excerpt =
                    "Uncaptioned visual candidate. Verify with inspect_image(attach=false)."
                        .to_owned();
            }
            seen_hashes.insert(hash);
            hits.push(hit);
        }
    }

    // Partial coverage fallback: when structured filters match < 6 captioned photos and uncaptioned
    // photos remain, append top uncaptioned CLIP visual candidates clearly labelled for verification.
    let mut uncaptioned_fallback = 0usize;
    if has_filters
        && hits.len() < 6
        && captioned < eligible
        && let Some(ref target) = clip_vec
        && let Ok((items, _)) = ranked_clip(db, target, "", &q.year, None, 18)
    {
        for (hash, folder) in items {
            if hits.len() >= 12 {
                break;
            }
            if seen_hashes.contains(&hash) || caption_meta.contains_key(&hash) {
                continue;
            }
            if let Ok(mut hit) = vision::image(db, &hash) {
                hit.excerpt = if !q.year.is_empty() {
                    format!(
                        "[uncaptioned visual candidate · {} {} — verify with inspect_image(attach=false)]",
                        if folder { "folder" } else { "dated" },
                        q.year
                    )
                } else {
                    "[uncaptioned visual candidate — verify with inspect_image(attach=false)]"
                        .to_owned()
                };
                seen_hashes.insert(hash);
                hits.push(hit);
                uncaptioned_fallback += 1;
            }
        }
    }

    let returned_hits = hits.len();
    Ok((
        hits,
        json!({
            "eligible_photos": eligible,
            "archive_captioned_total": captioned,
            "returned_hits": returned_hits,
            "structured_filter_matches": caption_meta.len(),
            "uncaptioned_fallback": uncaptioned_fallback,
            "signals_used": signals,
            "structured_filters": {
                "people_count": q.people_count,
                "min_people": q.min_people,
                "max_people": q.max_people,
                "indoor_outdoor": q.indoor_outdoor,
                "year": q.year,
            },
            "offset": q.offset,
            "scope": "Hybrid structured caption (FTS5 + Qwen3 semantic) and CLIP visual search over backup photos. Captioned counts are model-estimated; verify uncaptioned candidates with inspect_image(attach=false) before attaching."
        }),
    ))
}

async fn search_similar(
    db: &Connection,
    text: &str,
    year: &str,
    offset: usize,
) -> Result<(Vec<Hit>, Value)> {
    ensure!(!text.trim().is_empty() && text.len() <= 400 && offset <= 240);
    ensure!(year.is_empty() || (year.len() == 4 && year.bytes().all(|x| x.is_ascii_digit())));
    if !current(db)?
        || !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM photo_vectors WHERE vector IS NOT NULL)",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        ensure!(year.is_empty() && offset == 0);
        return vision::search(db, "similar_to", text).await;
    }
    let hit = vision::resolve(db, text)?;
    let cached = db
        .query_row(
            "SELECT vector FROM photo_vectors WHERE hash=? AND vector IS NOT NULL",
            [&hit.original],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()?;
    let target = if let Some(v) = cached {
        v
    } else {
        Encoder::open("vision")?
            .encode(&original(db, &hit.original).await?)?
            .to_vec()
    };
    ranked(db, &target, &hit.original, year, offset)
}

pub async fn search(
    db: &Connection,
    mode: &str,
    text: &str,
    year: &str,
    offset: usize,
) -> Result<(Vec<Hit>, Value)> {
    ensure!(!text.trim().is_empty() && text.len() <= 400 && offset <= 240);
    ensure!(year.is_empty() || (year.len() == 4 && year.bytes().all(|x| x.is_ascii_digit())));
    if mode == "similar_to" {
        return search_similar(db, text, year, offset).await;
    }
    let has_vectors = current(db)?
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM photo_vectors WHERE vector IS NOT NULL)",
            [],
            |r| r.get::<_, bool>(0),
        )?;
    let has_captions: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM photo_captions WHERE model=?)",
            [CAPTION_MODEL],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_vectors && !has_captions {
        ensure!(year.is_empty() && offset == 0);
        return vision::search(db, mode, text).await;
    }
    search_structured(
        db,
        PhotoQuery {
            description: text.to_owned(),
            year: year.to_owned(),
            offset,
            ..Default::default()
        },
    )
    .await
}

pub async fn check(db: &Connection) -> Result<()> {
    ensure!(current(db)?);
    let (total, pending, deferred) = counts(db)?;
    ensure!(total > pending);
    let start = std::time::Instant::now();
    let (hits, info) = crate::discovery::search(db, json!({"visual":"a photo of the sea"})).await?;
    let elapsed = start.elapsed().as_millis();
    ensure!(
        !hits.is_empty()
            && info["eligible_photos"]
                .as_i64()
                .is_some_and(|n| n >= total - pending)
    );
    let reference = &hits[0].original;
    let (related, _) = crate::discovery::search(db, json!({"similar_to":&reference[..16]})).await?;
    ensure!(related.iter().all(|h| &h.original != reference));
    println!(
        "eligible={total} indexed={} deferred={deferred} search_ms={elapsed} matches={} related={}",
        total - pending,
        hits.len(),
        related.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Result<Connection> {
        let db = archive::open(std::path::Path::new(":memory:"), &"ab".repeat(32))?;
        db.execute_batch("ATTACH ':memory:' AS catalog;
  CREATE TEMP TABLE catalog_generation(id TEXT);
  INSERT INTO catalog_generation VALUES('old');
  CREATE TABLE catalog.records(id INTEGER PRIMARY KEY,path TEXT,hash TEXT,kind TEXT,format TEXT,size INTEGER);
  CREATE TABLE catalog.dated(day TEXT,record INTEGER);
  INSERT INTO catalog.dated VALUES('2018-02-01',1),('2019-01-01',2),('2021-07-15',3);
  INSERT INTO catalog.records VALUES(1,'one.jpg',printf('%064x',1),'image','jpg',100),(2,'copy.jpg',printf('%064x',1),'image','jpg',100),
    (3,'other.jpg',printf('%064x',2),'image','jpg',100),(4,'skip.jpg',printf('%064x',3),'image','jpg',18874369),(5,'not.txt',printf('%064x',4),'document','txt',50);")?;
        refresh(&db)?;
        Ok(db)
    }

    #[test]
    fn resume_retry_and_change_generation() -> Result<()> {
        let db = db()?;
        assert_eq!(counts(&db)?, (2, 2, 0));
        let jobs = pending(&db, 2)?;
        defer(&db, &jobs[0])?;
        assert_eq!(pending(&db, 2)?, jobs[1..]);
        db.execute(
            "UPDATE photo_vectors SET vector=? WHERE hash=?",
            params![&[1u8; DIM][..], jobs[1]],
        )?;
        refresh(&db)?;
        assert!(pending(&db, 2)?.is_empty());
        assert_eq!(counts(&db)?, (2, 1, 1));
        db.execute_batch(
            "UPDATE catalog_generation SET id='changed';DELETE FROM catalog.records WHERE id<3;",
        )?;
        assert!(!current(&db)?);
        refresh(&db)?;
        assert_eq!(counts(&db)?, (1, 0, 0));
        db.execute_batch("UPDATE photo_generation SET model='different'")?;
        refresh(&db)?;
        assert_eq!(counts(&db)?, (1, 1, 0));
        Ok(())
    }

    #[test]
    fn signed_cosine_dates_and_reference_exclusion() -> Result<()> {
        let db = db()?;
        let hashes = pending(&db, 2)?;
        let v = [1u8; DIM];
        assert_eq!(score(&v, &[255; DIM]), Some(-1.));
        assert_eq!(score(&v, &[0; DIM]), None);
        assert_eq!(score(&v, &[1; DIM - 1]), None);
        db.execute("UPDATE photo_vectors SET vector=?", [&v[..]])?;
        for year in ["2018", "2019"] {
            let (hits, meta) = ranked(&db, &v, "", year, 0)?;
            assert_eq!(meta["compared"], 1);
            assert_eq!(hits[0].original, hashes[0]);
        }
        let (hits, _) = ranked(&db, &v, &hashes[0], "", 0)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].original, hashes[1]);
        assert!(ranked(&db, &v, "", "2020", 0)?.0.is_empty());
        Ok(())
    }

    #[test]
    fn folder_years_are_a_labelled_fallback_and_reuse_vectors() -> Result<()> {
        assert_eq!(directory_year("backup/2018/Trip/IMG.jpg"), Some("2018"));
        assert_eq!(directory_year("2008/2008/pic.jpg"), Some("2008"));
        for path in [
            "work/2018.jpg",
            "2018",
            "a/2018-party/pic.jpg",
            "a/2009/2018/pic.jpg",
            "a/2100/pic.jpg",
            "a/éé/pic.jpg",
        ] {
            assert_eq!(directory_year(path), None);
        }
        let db = db()?;
        db.execute("UPDATE photo_vectors SET vector=?", [&[1u8; DIM][..]])?;
        db.execute_batch(
            "UPDATE photo_generation SET stamp='old';
        UPDATE catalog.records SET path='2001/x.jpg' WHERE id=2;
        UPDATE catalog.records SET path='backup/2001/y.jpg' WHERE id=3;
        DELETE FROM catalog.dated WHERE record IN (2,3);",
        )?;
        assert!(!current(&db)?);
        refresh(&db)?;
        assert_eq!(counts(&db)?, (2, 0, 0));
        let (hits, _) = ranked(&db, &[1; DIM], "", "2001", 0)?;
        assert_eq!(hits.len(), 1);
        assert!(hits[0].excerpt.contains("folder"));
        let (dated, _) = ranked(&db, &[1; DIM], "", "2018", 0)?;
        assert_eq!(dated.len(), 1);
        assert!(dated[0].excerpt.contains("indexed archive date"));
        Ok(())
    }

    #[test]
    fn includes_oldest_beyond_twenty_thousand() -> Result<()> {
        let db = db()?;
        db.execute("UPDATE photo_vectors SET vector=?", [&[1u8; DIM][..]])?;
        db.execute("WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<20003) INSERT INTO photo_vectors(hash,years,vector) SELECT printf('%064x',i),'',? FROM n",[&[255u8;DIM][..]])?;
        let (hits, meta) = ranked(&db, &[1; DIM], "", "", 0)?;
        assert_eq!(meta["compared"], 20003);
        assert_eq!(hits.len(), 2);
        Ok(())
    }

    #[tokio::test]
    async fn structured_caption_filters_rank_exact_people_and_scene() -> Result<()> {
        let db = archive::open(std::path::Path::new(":memory:"), &"ab".repeat(32))?;
        db.execute_batch(
            "ATTACH ':memory:' AS catalog;
             CREATE TEMP TABLE catalog_generation(id TEXT);
             INSERT INTO catalog_generation VALUES('captest');
             CREATE TABLE catalog.records(id INTEGER PRIMARY KEY,path TEXT,hash TEXT,kind TEXT,format TEXT,size INTEGER);
             CREATE TABLE catalog.dated(day TEXT,record INTEGER);",
        )?;
        let h_empty = format!("{:064x}", 10);
        let h_one = format!("{:064x}", 11);
        let h_three = format!("{:064x}", 12);
        let h_five = format!("{:064x}", 13);
        for (id, h, day) in [
            (1, &h_empty, "2020-07-01"),
            (2, &h_one, "2020-07-02"),
            (3, &h_three, "2021-08-05"),
            (4, &h_five, "2021-08-06"),
        ] {
            db.execute(
                "INSERT INTO catalog.records VALUES(?,?,?,?,?,?)",
                params![id, format!("photos/{id}.jpg"), h, "image", "jpg", 500],
            )?;
            db.execute("INSERT INTO catalog.dated VALUES(?,?)", params![day, id])?;
        }
        refresh(&db)?;
        save_caption(
            &db,
            &h_empty,
            CAPTION_MODEL,
            0,
            "outdoor",
            "empty swimming pool",
            &[],
            &["swimming pool".into()],
            "",
            "An empty backyard swimming pool with lounge chairs.",
            "0 people. outdoor. empty swimming pool.",
            None,
        )?;
        save_caption(
            &db,
            &h_one,
            CAPTION_MODEL,
            1,
            "outdoor",
            "hotel swimming pool",
            &["standing".into()],
            &["swimming pool".into()],
            "",
            "One person standing beside a hotel swimming pool.",
            "1 person. outdoor. hotel swimming pool.",
            None,
        )?;
        save_caption(
            &db,
            &h_three,
            CAPTION_MODEL,
            3,
            "outdoor",
            "backyard swimming pool",
            &["standing".into(), "smiling".into()],
            &["swimming pool".into(), "deck".into()],
            "",
            "Three people standing next to a backyard swimming pool.",
            "3 people. outdoor. backyard swimming pool.",
            None,
        )?;
        save_caption(
            &db,
            &h_five,
            CAPTION_MODEL,
            5,
            "outdoor",
            "resort swimming pool",
            &["standing".into()],
            &["swimming pool".into()],
            "",
            "Five people standing around a resort swimming pool.",
            "5 people. outdoor. resort swimming pool.",
            None,
        )?;

        assert_eq!(caption_counts(&db)?, (4, 4, 0));

        // Exact people_count=3 + compositional phrase
        let (hits, meta) = search_structured(
            &db,
            PhotoQuery {
                description: "standing next to a swimming pool".into(),
                people_count: Some(3),
                indoor_outdoor: Some("outdoor".into()),
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].original, h_three);
        assert!(hits[0].excerpt.contains("3 people"));
        assert_eq!(meta["structured_filter_matches"], 1);
        assert_eq!(meta["archive_captioned_total"], 4);
        assert_eq!(meta["returned_hits"], 1);

        // min_people=2, max_people=4
        let (hits, _) = search_structured(
            &db,
            PhotoQuery {
                description: "swimming pool".into(),
                min_people: Some(2),
                max_people: Some(4),
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].original, h_three);

        // Year filter
        let (hits, _) = search_structured(
            &db,
            PhotoQuery {
                description: "swimming pool".into(),
                year: "2020".into(),
                ..Default::default()
            },
        )
        .await?;
        assert_eq!(hits.len(), 2);

        // Pruning withdrawn hashes drops captions and FTS rows.
        db.execute_batch(
            "UPDATE catalog_generation SET id='pruned';
             DELETE FROM catalog.records WHERE id=3;",
        )?;
        refresh(&db)?;
        assert_eq!(caption_counts(&db)?, (3, 3, 0));

        // Aggregate caption_stats returns privacy-safe counts with no paths or raw captions.
        let stats = caption_stats(&db)?;
        assert_eq!(stats["eligible"], 3);
        assert_eq!(stats["captioned"], 3);
        assert_eq!(stats["deferred"], 0);
        assert_eq!(stats["indoor_outdoor"]["outdoor"], 3);
        assert_eq!(stats["people_count_buckets"]["0"], 1);
        assert_eq!(stats["people_count_buckets"]["1"], 1);
        assert_eq!(stats["people_count_buckets"]["4-5"], 1);
        assert_eq!(stats["top_objects"][0]["object"], "swimming pool");
        assert_eq!(stats["top_objects"][0]["count"], 3);
        assert!(stats["top_people_settings"].as_array().unwrap().len() >= 2);
        Ok(())
    }

    #[test]
    fn semantic_min_cosine_filters_weak_caption_noise() {
        let mk = |a: f32, b: f32| -> Vec<u8> {
            let mut v = vec![0.0f32; EMBED_DIM];
            v[0] = a;
            v[1] = b;
            v.into_iter().flat_map(|x| x.to_le_bytes()).collect()
        };
        let mut q = vec![0.0f32; EMBED_DIM];
        q[0] = 1.0;
        let embeds = vec![
            ("weak_ocean".to_owned(), mk(0.42, 0.907)),
            ("strong_pool".to_owned(), mk(0.55, 0.835)),
            ("exact_pool".to_owned(), mk(0.65, 0.760)),
        ];
        let hits = rank_semantic_hits(&embeds, &q, SEMANTIC_MIN_COSINE, 10);
        assert_eq!(hits, vec!["exact_pool", "strong_pool"]);
    }
}
