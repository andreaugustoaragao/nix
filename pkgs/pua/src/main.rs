mod activity;
mod agent;
mod archive;
mod catalog;
mod conversation;
mod matrix;
mod media;
mod messages;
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
fn main() {
    if let Err(e) = run() {
        eprintln!(
            "Pua operation failed ({})",
            match e.downcast_ref::<rusqlite::Error>() {
                Some(_) => "storage",
                None => "configuration or input",
            }
        );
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
    if env::args().nth(1).as_deref() == Some("index-messages") {
        catalog::index_messages(&dir, &key)?;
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
