mod agent;
mod archive;
mod matrix;
mod schedule;
mod semantic;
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
    let (dir, key) = state()?;
    let mut db = archive::open(&dir.join("archive.db"), &key)?;
    match env::args().nth(1).as_deref() {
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
        _ => anyhow::bail!("expected import, check, search or bench"),
    }
    Ok(())
}

#[cfg(test)]
mod tests;
