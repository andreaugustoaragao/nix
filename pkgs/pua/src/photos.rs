use crate::{
    archive::{self, Hit},
    matrix, vision,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    env,
    io::{Read, Write},
    process::{Child, Command, Stdio},
};

const MODEL: &str = "clip-vit-b32-6b7c5237-q8-v1";
const DIM: usize = 512;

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

pub fn counts(db: &Connection) -> Result<(i64, i64, i64)> {
    db.query_row("SELECT (SELECT count(*) FROM photo_vectors), (SELECT count(*) FROM photo_vectors WHERE vector IS NULL), (SELECT count(*) FROM photo_vectors WHERE vector IS NULL AND attempts>0)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(Into::into)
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

fn ranked(
    db: &Connection,
    target: &[u8],
    skip: &str,
    year: &str,
    offset: usize,
) -> Result<(Vec<Hit>, Value)> {
    ensure!(offset <= 240 && target.len() == DIM && target.iter().any(|x| *x != 0));
    let mut stmt=db.prepare("SELECT hash,vector,years FROM photo_vectors WHERE vector IS NOT NULL AND hash!=? AND (?='' OR instr(years,?)>0)")?;
    let mut rows = stmt.query(params![skip, year, year])?;
    let mut best: Vec<(f32, String, bool)> = Vec::new();
    let mut count = 0;
    while let Some(row) = rows.next()? {
        let Some(s) = score(row.get_ref(1)?.as_blob()?, target) else {
            continue;
        };
        count += 1;
        if best.len() < offset + 12 || best.last().is_some_and(|v| v.0 < s) {
            let hash = row.get_ref(0)?.as_str()?;
            let i = best.partition_point(|x| x.0 >= s);
            best.insert(
                i,
                (
                    s,
                    hash.to_owned(),
                    row.get_ref(2)?.as_str()?.starts_with("folder:"),
                ),
            );
            best.truncate(offset + 12);
        }
    }
    drop(rows);
    let mut hits = Vec::new();
    for (_, hash, folder) in best.into_iter().skip(offset) {
        if let Ok(mut hit) = vision::image(db, &hash) {
            if !year.is_empty() {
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

pub async fn search(
    db: &Connection,
    mode: &str,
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
        return vision::search(db, mode, text).await;
    }
    if mode == "similar_to" {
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
    } else {
        let target = Encoder::open("text")?.encode(text.as_bytes())?;
        ranked(db, &target, "", year, offset)
    }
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
            && info["compared"]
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
}
