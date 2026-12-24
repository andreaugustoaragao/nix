#![recursion_limit = "256"]

mod activity;
mod agent;
mod archive;
mod catalog;
mod collection;
mod conversation;
mod discovery;
mod matrix;
mod media;
mod messages;
mod photos;
mod probe;
mod research;
mod rich;
mod sandbox;
mod schedule;
mod semantic;
mod vision;
use anyhow::{Result, ensure};
use std::{env, fs, io, path::PathBuf};

fn state() -> Result<(PathBuf, String)> {
    let dir = PathBuf::from(env::var("PUA_STATE")?);
    use std::os::unix::fs::PermissionsExt;
    ensure!(
        fs::metadata(&dir)?.permissions().mode() & 0o077 == 0,
        "private state directory required"
    );
    let key = fs::read_to_string(env::var("PUA_KEY_FILE")?)?;
    Ok((dir, key.trim().to_owned()))
}
fn failure(error: &anyhow::Error) -> &'static str {
    use matrix_sdk::{Error, HttpError};
    if let Some(e) = error.downcast_ref::<Error>() {
        return match e {
            Error::Http(http) => match http.as_ref() {
                HttpError::Reqwest(e) if e.is_timeout() => "Matrix timeout",
                HttpError::Reqwest(e) if e.is_connect() => "Matrix connection",
                HttpError::Api(_) => {
                    match e.as_client_api_error().map(|e| e.status_code.as_u16()) {
                        Some(401 | 403) => "Matrix authorization",
                        Some(429) => "Matrix rate limit",
                        Some(500..=599) => "Matrix server",
                        Some(_) => "Matrix request rejected",
                        None => "Matrix response decoding",
                    }
                }
                _ => "Matrix transport",
            },
            Error::CryptoStoreError(_) => "Matrix crypto store",
            Error::StateStore(_) => "Matrix state store",
            Error::EventCacheStore(_) => "Matrix event store",
            Error::OlmError(_) | Error::MegolmError(_) => "Matrix encryption",
            Error::SerdeJson(_) => "Matrix JSON",
            Error::AuthenticationRequired => "Matrix authentication",
            _ => "Matrix client",
        };
    }
    if error.is::<rusqlite::Error>() {
        "storage"
    } else if error.is::<io::Error>() {
        "I/O"
    } else {
        "configuration or input"
    }
}

#[test]
fn failures_identify_the_subsystem_without_printing_private_details() {
    let err =
        anyhow::Error::new(matrix_sdk::Error::AuthenticationRequired).context("session secret");
    assert_eq!(failure(&err), "Matrix authentication");
    assert_eq!(failure(&io::Error::other("private path").into()), "I/O");
    assert_eq!(failure(&rusqlite::Error::InvalidQuery.into()), "storage");
    assert_eq!(
        failure(&anyhow::anyhow!("private input")),
        "configuration or input"
    );
}

fn main() {
    if let Err(e) = run() {
        eprintln!("Pua operation failed ({})", failure(&e));
        std::process::exit(1)
    }
}
fn run() -> Result<()> {
    if env::args().nth(1).as_deref() == Some("sandbox") {
        return sandbox::worker();
    }
    if env::args().nth(1).as_deref() == Some("check-chat") {
        return tokio::runtime::Runtime::new()?.block_on(probe::check_chat());
    }
    let (dir, key) = state()?;
    if let Some(op @ ("index-messages" | "index-files")) = env::args().nth(1).as_deref() {
        catalog::index_staged(&dir, &key, op == "index-messages")?;
        return Ok(());
    }
    if env::args().nth(1).as_deref() == Some("catalog") {
        println!("files={}", catalog::build(&dir, &key, io::stdin().lock())?);
        return Ok(());
    }
    let mut db = archive::open(&dir.join("archive.db"), &key)?;
    match env::args().nth(1).as_deref() {
        Some("check-files") => tokio::runtime::Runtime::new()?.block_on(catalog::check(
            &db,
            &dir,
            env::args().nth(2).as_deref() == Some("--fetch"),
        ))?,
        Some("import-communications") => {
            println!(
                "observations={}",
                activity::import_communications(&mut db, io::stdin().lock())?
            )
        }
        Some("import-activity") => {
            println!(
                "observations={}",
                activity::import(&mut db, io::stdin().lock())?
            )
        }
        Some("stats") => {
            for (name, sql) in [
                ("paths", "SELECT count(*) FROM paths"),
                ("objects", "SELECT count(*) FROM objects"),
                ("originals", "SELECT count(*) FROM originals"),
                ("observations", "SELECT count(*) FROM observations"),
                ("embedded", "SELECT count(*) FROM embeddings"),
                ("waiting", "SELECT count(*) FROM jobs WHERE done=0"),
                ("delivered", "SELECT count(*) FROM jobs WHERE done=1"),
                ("indexed", "SELECT coalesce(max(indexed),0) FROM revision"),
            ] {
                let value: i64 = db.query_row(sql, [], |r| r.get(0))?;
                println!("pua_{name} {value}");
            }
        }
        Some("check-photos") => {
            ensure!(catalog::attach(&db, &dir)?);
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(photos::check(&db))?;
        }
        Some("caption-stats") => {
            println!("{}", serde_json::to_string_pretty(&photos::caption_stats(&db)?)?);
        }
        Some("index-photo-captions") => {
            ensure!(catalog::attach(&db, &dir)?);
            let n = env::args().nth(2).unwrap_or_else(|| "50".into()).parse()?;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let (indexed, busy) = rt.block_on(photos::index_captions(&db, n))?;
            let (eligible, captioned, deferred) = photos::caption_counts(&db)?;
            let remaining = (eligible - captioned).max(0);
            println!(
                "captioned_photos={indexed} eligible={eligible} captioned={captioned} remaining={remaining} deferred={deferred} busy={busy}"
            );
        }
        Some("probe-photo-query") => {
            let question = env::args().nth(2).unwrap_or_default();
            ensure!(!question.trim().is_empty());
            let probe_db = archive::open(std::path::Path::new(":memory:"), &key)?;
            let live_path = dir.join("archive.db");
            let escaped = live_path.display().to_string().replace('\'', "''");
            probe_db.execute_batch(&format!(
                "ATTACH '{escaped}' AS live_ro KEY \"x'{key}'\";"
            ))?;
            probe_db.execute_batch(
                "INSERT INTO photo_generation SELECT * FROM live_ro.photo_generation;
                 INSERT INTO photo_vectors SELECT * FROM live_ro.photo_vectors;
                 INSERT INTO photo_captions SELECT * FROM live_ro.photo_captions;
                 INSERT INTO photo_captions_fts SELECT hash,setting,actions,objects,visible_text,caption FROM live_ro.photo_captions_fts;
                 DETACH live_ro;",
            )?;
            let (eligible, captioned, _) = photos::caption_counts(&probe_db)?;
            ensure!(catalog::attach(&probe_db, &dir)?);
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let job = agent::Job {
                id: format!("probe:{}", agent::now()),
                thread: "probe".into(),
                question: question.clone(),
                asked: agent::now(),
                device: "probe".into(),
                answer: None,
            };
            probe_db.execute(
                "INSERT INTO jobs(id,thread,asked,question,device) VALUES(?,?,?,?,?)",
                rusqlite::params![job.id, job.thread, job.asked, job.question, job.device],
            )?;
            let start = std::time::Instant::now();
            let reply = rt.block_on(research::research(
                &probe_db,
                &job,
                vec![serde_json::json!({"role":"user","content":question})],
                &[],
                false,
            ))?;
            let elapsed_ms = start.elapsed().as_millis();
            let media_count: i64 = probe_db.query_row(
                "SELECT count(*) FROM media WHERE job=?",
                [&job.id],
                |r| r.get(0),
            )?;
            let tool_steps: i64 = probe_db
                .query_row("SELECT count(*) FROM progress WHERE job=?", [&job.id], |r| {
                    r.get(0)
                })
                .unwrap_or(0);
            let preview = reply
                .unwrap_or_default()
                .chars()
                .take(600)
                .collect::<String>();
            let out = serde_json::json!({
                "elapsed_ms": elapsed_ms,
                "eligible_photos": eligible,
                "captioned_photos": captioned,
                "tool_steps_saved": tool_steps,
                "attached_photos": media_count,
                "answer_preview": preview,
            });
            println!("{}", serde_json::to_string_pretty(&out)?);
        }
        Some("index-photos") => {
            ensure!(catalog::attach(&db, &dir)?);
            let n = env::args().nth(2).unwrap_or_else(|| "24".into()).parse()?;
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?;
            let indexed = if env::var_os("PUA_PHOTO_ENCODER").is_some() {
                rt.block_on(photos::index(&db, n))?
            } else {
                rt.block_on(vision::index(&db, n))?
            };
            let (eligible, pending, deferred) = photos::counts(&db)?;
            println!(
                "indexed_photos={indexed} eligible={eligible} pending={pending} deferred={deferred}"
            );
        }
        Some("embed") => {
            let n = tokio::runtime::Runtime::new()?.block_on(semantic::build(&db))?;
            println!("embedded={n}");
        }
        Some(mode @ ("serve" | "bootstrap")) => {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?
                .block_on(matrix::serve(dir, key, mode == "bootstrap"))?;
        }
        Some("import") => {
            let (n, new) = archive::import(&mut db, io::stdin().lock())?;
            println!("records={n} new_objects={new}")
        }
        Some("check") => {
            archive::check(&db)?;
            println!("integrity=ok")
        }
        Some("bench" | "search") => {
            let mut q = String::new();
            io::stdin().read_line(&mut q)?;
            if env::args().nth(1).as_deref() == Some("bench") {
                println!("{}", archive::benchmark(&db, &q)?)
            } else {
                println!("{}", serde_json::to_string(&archive::search(&db, &q)?)?)
            }
        }
        _ => {
            anyhow::bail!("expected import, check, stats, embed, search, bench, bootstrap or serve")
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
