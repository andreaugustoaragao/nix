use crate::{agent::Job, archive, catalog, matrix, media};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use std::io::{Cursor, Write};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

const LIMIT: usize = 18 << 20;

pub async fn assemble(db: &Connection, ids: &[String]) -> Result<Vec<u8>> {
    ensure!((1..=24).contains(&ids.len()));
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let mut seen = std::collections::BTreeSet::new();
    let mut total = 0;
    for id in ids {
        let (hash, _) = catalog::resolve(db, id)?;
        if !seen.insert(hash.clone()) {
            continue;
        }
        let (name, bytes) = matrix::original(db, id).await?;
        total += bytes.len();
        ensure!(total < LIMIT && archive::digest(&bytes) == hash);
        let label: String = name
            .chars()
            .filter(|c| c.is_alphanumeric() || " .-_()".contains(*c))
            .take(128)
            .collect();
        let safe = format!("{:02}-{}", seen.len(), label.trim_matches([' ', '.']));
        writer.start_file(
            safe,
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )?;
        writer.write_all(&bytes)?;
    }
    let bytes = writer.finish()?.into_inner();
    ensure!(bytes.len() <= LIMIT);
    Ok(bytes)
}

pub fn stage(db: &Connection, j: &Job, name: &str, bytes: &[u8]) -> Result<()> {
    let hash = archive::digest(bytes);
    ensure!(bytes.len() <= LIMIT);
    db.execute("INSERT OR REPLACE INTO generated SELECT id,?2,?3,?4 FROM jobs WHERE id=?1 AND done=0 AND answer IS NULL",
        params![j.id,hash,name,bytes])?;
    media::queue(db, j, [hash.as_str()])
}

pub async fn queue(db: &Connection, j: &Job, ids: &[String]) -> Result<String> {
    let Ok(bytes) = assemble(db, ids).await else {
        return Ok("I couldn’t assemble the whole collection. Check the file IDs and the combined 18 MiB limit.".into());
    };
    stage(db, j, "collection.zip", &bytes)?;
    Ok("I prepared a ZIP of the selected originals, with identical files included once.".into())
}

pub fn staged(db: &Connection, j: &Job, hash: &str) -> Result<Option<(String, Vec<u8>)>> {
    Ok(db
        .query_row(
            "SELECT name,body FROM generated WHERE job=? AND hash=?",
            params![j.id, hash],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn collection_preserves_verified_contents_and_cleans_after_cancel() -> Result<()> {
        let db = archive::open(std::path::Path::new(":memory:"), &archive::digest("test"))?;
        let mut ids = vec![];
        for (i, text) in ["one", "two"].iter().enumerate() {
            let h = archive::digest(text);
            ids.push(h[..16].to_owned());
            db.execute(
                "INSERT INTO paths(path,source,original) VALUES(?,'../../unsafe\\path.txt',?)",
                params![i, h],
            )?;
            db.execute(
                "INSERT INTO originals VALUES(?,?)",
                params![h, text.as_bytes()],
            )?;
        }
        ids.push(ids[0].clone());
        let bytes = assemble(&db, &ids).await?;
        let mut zip = zip::ZipArchive::new(Cursor::new(&bytes))?;
        assert_eq!(zip.len(), 2);
        for (i, expected) in ["one", "two"].iter().enumerate() {
            let file = zip.by_index(i)?;
            assert!(!file.name()?.contains(['\\', '/']));
            assert_eq!(std::io::read_to_string(file)?, *expected);
        }
        let j = Job {
            id: "$j".into(),
            thread: "!main".into(),
            question: "zip".into(),
            device: "verified".into(),
            asked: crate::agent::now(),
            answer: None,
        };
        crate::agent::admit(&db, &j)?;
        stage(&db, &j, "collection.zip", &bytes)?;
        let hash = archive::digest(bytes);
        assert!(staged(&db, &j, &hash)?.is_some());
        db.execute("UPDATE jobs SET done=2", [])?;
        assert!(staged(&db, &j, &hash)?.is_none());
        ids.push("0000000000000000".into());
        assert!(assemble(&db, &ids).await.is_err());
        Ok(())
    }
}
