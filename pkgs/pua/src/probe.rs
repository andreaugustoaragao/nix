//! Exercise the deployed tool protocol without connecting to a room or
//! accessing the live archive. Only synthetic values enter the in-memory store.
use crate::{agent, archive, rich};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::path::Path;

pub async fn check_chat() -> Result<()> {
    let mut db = archive::open(
        Path::new(":memory:"),
        &archive::digest("synthetic in-memory fixture"),
    )?;
    let text = "Alex Forest coordinated the turquoise lighthouse project.";
    let record = json!({"path":"example","source":"example","kind":"note","text":text,"hash":archive::digest(text),"original":archive::digest(text)});
    archive::import(
        &mut db,
        format!("{record}\n{{\"complete\":1}}\n").as_bytes(),
    )?;
    let j = agent::Job {
        id: "fixture".into(),
        thread: "example".into(),
        device: "test".into(),
        asked: agent::now(),
        question: "What information do you have about Alex Forest?".into(),
        answer: None,
    };
    ensure!(agent::admit(&db, &j)?);
    let reply = agent::answer(&db, &j).await?.context("missing answer")?;
    let calls: String = db.query_row("SELECT phrases FROM plans WHERE id='fixture'", [], |r| {
        r.get(0)
    })?;
    ensure!(calls.contains("search_notes") && reply.to_lowercase().contains("lighthouse"));
    let event = serde_json::to_value(rich::message(&reply))?;
    ensure!(
        event["format"] == "org.matrix.custom.html"
            && event["body"].as_str().is_some_and(|b| !b.contains("**"))
            && event["formatted_body"]
                .as_str()
                .is_some_and(|b| b.to_lowercase().contains("lighthouse"))
    );
    println!("synthetic_chat=ok lookup=ok matrix_html=ok");
    Ok(())
}
