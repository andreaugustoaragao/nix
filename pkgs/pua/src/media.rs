//! Only verified catalog hits enter the outbox. Never interpret model text,
//! Markdown URLs or quoted commands as permission to fetch a file.
use crate::{agent::Job, archive};
use anyhow::{Result, ensure};
use matrix_sdk::{
    attachment::{AttachmentConfig, AttachmentInfo, BaseFileInfo, BaseImageInfo},
    ruma::{
        OwnedEventId, RoomId,
        events::{
            relation::{Reply, Thread},
            room::message::{Relation, RoomMessageEventContentWithoutRelation},
        },
    },
};
use rusqlite::{Connection, params};

pub const MAX_FILES: usize = 3;

pub struct Item {
    pub hash: String,
    pub event: Option<OwnedEventId>,
    pub name: Option<String>,
}

pub fn queue<'a>(
    db: &Connection,
    job: &Job,
    hashes: impl IntoIterator<Item = &'a str>,
) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    // Regenerating an unsaved answer must replace its entire selection.
    let fresh: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=? AND done=0 AND answer IS NULL)",
        [&job.id],
        |r| r.get(0),
    )?;
    if !fresh {
        return Ok(());
    }
    tx.execute("DELETE FROM media WHERE job=? AND event IS NULL", [&job.id])?;
    let mut count = 0;
    for hash in hashes {
        if count == MAX_FILES {
            break;
        }
        ensure!(hash.len() == 64 && hex::decode(hash).is_ok());
        count += tx.execute(
            "INSERT OR IGNORE INTO media(job,hash) VALUES(?,?)",
            params![job.id, hash],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn items(db: &Connection, job: &Job) -> Result<Vec<Item>> {
    let mut stmt =
        db.prepare("SELECT hash,event,name FROM media WHERE job=? ORDER BY rowid LIMIT ?")?;
    let mut rows = stmt.query(params![job.id, MAX_FILES])?;
    let mut result = vec![];
    while let Some(row) = rows.next()? {
        let hash: String = row.get(0)?;
        ensure!(hash.len() == 64 && hex::decode(&hash).is_ok());
        result.push(Item {
            hash,
            event: row
                .get::<_, Option<String>>(1)?
                .map(|id| id.parse())
                .transpose()?,
            name: row.get(2)?,
        });
    }
    Ok(result)
}

pub fn relation(
    room: &RoomId,
    job: &Job,
) -> Result<Relation<RoomMessageEventContentWithoutRelation>> {
    let reference = job.id.strip_prefix("notice:").unwrap_or(&job.id);
    let parent = if reference.starts_with('$') {
        reference
    } else {
        reference.split_once(':').map_or(reference, |(_, id)| id)
    }
    .parse()?;
    Ok(if job.thread == room.as_str() {
        Relation::Reply(Reply::with_event_id(parent))
    } else {
        Relation::Thread(Thread::reply(job.thread.parse()?, parent))
    })
}

// Sniff the original bytes, never trust an extension to trigger inline rendering.
fn content_type(b: &[u8]) -> mime::Mime {
    if b.starts_with(&[0xff, 0xd8, 0xff]) {
        mime::IMAGE_JPEG
    } else if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        mime::IMAGE_PNG
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        mime::IMAGE_GIF
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        "image/webp".parse().unwrap()
    } else if b.starts_with(b"%PDF-") {
        mime::APPLICATION_PDF
    } else if b.starts_with(b"PK\x03\x04") {
        "application/zip".parse().unwrap()
    } else {
        mime::APPLICATION_OCTET_STREAM
    }
}

pub fn attachment(
    room: &RoomId,
    job: &Job,
    hash: &str,
    data: &[u8],
    direct: bool,
) -> Result<(mime::Mime, AttachmentConfig)> {
    let mime = content_type(data);
    let size = Some(data.len().try_into()?);
    let info = if mime.type_() == mime::IMAGE {
        AttachmentInfo::Image(BaseImageInfo {
            size,
            ..Default::default()
        })
    } else {
        AttachmentInfo::File(BaseFileInfo { size })
    };
    let txn = if direct {
        archive::digest(&job.id)
    } else {
        archive::digest(format!("media:{}:{hash}", job.id))
    };
    let extra = serde_json::from_value(serde_json::to_value(relation(room, job)?)?)?;
    Ok((
        mime,
        AttachmentConfig::new()
            .txn_id(txn.into())
            .info(info)
            .extra_content(Some(extra)),
    ))
}

pub fn progress_event(db: &Connection, job: &Job) -> Result<Option<OwnedEventId>> {
    use rusqlite::OptionalExtension;
    let id = db
        .query_row(
            "SELECT event FROM progress WHERE job=?",
            [job.id.strip_prefix("cancelled:").unwrap_or(&job.id)],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    Ok(id.map(|s| s.parse()).transpose()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent;
    use matrix_sdk::ruma::room_id;
    use std::path::Path;
    fn job() -> Job {
        Job {
            id: "$ask".into(),
            thread: "!room:example.org".into(),
            device: "example".into(),
            question: "Show me the photo".into(),
            asked: agent::now(),
            answer: None,
        }
    }

    #[test]
    fn media_types_and_threads() -> Result<()> {
        let mut j = job();
        let room = room_id!("!room:example.org");
        let hash = archive::digest("one");
        let (mime, cfg) = attachment(room, &j, &hash, b"\xff\xd8\xff\xe0", false)?;
        assert_eq!(mime, mime::IMAGE_JPEG);
        assert!(
            matches!(cfg.info,Some(AttachmentInfo::Image(info)) if info.size.unwrap()==4u32.into())
        );
        let extra = cfg.extra_content.unwrap();
        assert_eq!(extra["m.relates_to"]["m.in_reply_to"]["event_id"], "$ask");
        assert_eq!(
            cfg.txn_id,
            attachment(room, &j, &hash, b"GIF89a", false)?.1.txn_id
        );
        assert_ne!(
            cfg.txn_id,
            attachment(room, &j, &hash, b"x", true)?.1.txn_id
        );
        assert_ne!(
            cfg.txn_id,
            attachment(room, &j, &archive::digest("two"), b"x", false)?
                .1
                .txn_id
        );
        j.thread = "$root".into();
        let (mime, cfg) = attachment(room, &j, &hash, b"%PDF-1.6", false)?;
        assert_eq!(mime, mime::APPLICATION_PDF);
        assert!(matches!(cfg.info, Some(AttachmentInfo::File(_))));
        let extra = cfg.extra_content.unwrap();
        let rel = &extra["m.relates_to"];
        assert_eq!(rel["rel_type"], "m.thread");
        assert_eq!(rel["event_id"], "$root");
        assert_eq!(rel["m.in_reply_to"]["event_id"], "$ask");
        assert_eq!(content_type(b"\x89PNG\r\n\x1a\n"), mime::IMAGE_PNG);
        assert_eq!(
            content_type(b"<svg onload=evil>"),
            mime::APPLICATION_OCTET_STREAM
        );
        Ok(())
    }
    #[test]
    fn saved_selection_links_and_forget() -> Result<()> {
        let db = archive::open(Path::new(":memory:"), &archive::digest("example"))?;
        let j = job();
        assert!(agent::admit(&db, &j)?);
        let ids = ["a", "a", "b", "c", "d"].map(archive::digest);
        queue(&db, &j, ids.iter().map(String::as_str))?;
        assert_eq!(items(&db, &j)?.len(), MAX_FILES);
        assert!(queue(&db, &j, ["https://bad.test"]).is_err());
        db.execute(
            "UPDATE media SET event='$picture',name='a <img> & b.jpg' WHERE hash=?",
            [&ids[0]],
        )?;
        let raw = format!(
            "**Here** [1].\n\n[1] `!file {}` · [2] `!file {}`",
            &ids[0][..16],
            &ids[2][..16]
        );
        db.execute("UPDATE jobs SET answer=? WHERE id=?", params![raw, j.id])?;
        let saved = items(&db, &agent::next(&db)?.unwrap())?;
        let event = serde_json::to_value(crate::rich::with_media(
            &raw,
            room_id!("!room:example.org"),
            &saved,
        ))?;
        let html = event["formatted_body"].as_str().unwrap();
        assert!(
            html.contains("<a href=\"https://matrix.to/#/")
                && html.contains("picture")
                && html.contains("[1] a &lt;img&gt; &amp; b.jpg"),
            "{html}"
        );
        assert!(!html.contains("<img") && !html.contains(&ids[0][..16]));
        assert!(html.contains(&ids[2][..16]) && html.contains("unavailable"));
        assert!(
            event["body"]
                .as_str()
                .unwrap()
                .contains("https://matrix.to/")
        );
        let reset = Job {
            id: "$reset".into(),
            question: "!forget-thread".into(),
            ..job()
        };
        assert!(agent::admit(&db, &reset)?);
        agent::local_command(&db, &reset)?;
        assert!(items(&db, &j)?.is_empty());
        Ok(())
    }
}
