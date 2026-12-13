use super::archive::*;
use serde_json::json;
#[test]
fn private_snapshot() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let file = tmp.path().join("index");
    let mut db = open(&file, &"ae".repeat(32))?;
    let text = "garantia da geladeira série PUA-2024";
    let row = |path: &str| {
        format!(
            "{}\n",
            json!({"kind":"ocr","path":path,"source":"orig.pdf","hash":digest(text),"original":digest("pdf"),"text":text})
        )
    };
    let full = format!("{}{}{{\"complete\":2}}\n", row("a"), row("b"));
    assert_eq!(import(&mut db, full.as_bytes())?, (2, 1));
    assert_eq!(import(&mut db, full.as_bytes())?, (2, 0));
    assert_eq!(search(&db, "refrigerator")?.len(), 1);
    assert!(import(&mut db, row("new").as_bytes()).is_err());
    assert_eq!(search(&db, "serie")?.len(), 1);
    assert_eq!(search(&db, "\" OR * ?")?.len(), 0);
    check(&db)?;
    drop(db);
    let bytes = std::fs::read(&file)?;
    assert!(!bytes.windows(9).any(|w| w == b"geladeira"));
    assert!(open(&file, &"be".repeat(32)).is_err());
    let db = open(&file, &"ae".repeat(32))?;
    assert_eq!(search(&db, "warranty")?.len(), 1);
    Ok(())
}

use crate::agent::{self, Job};
fn job(id: &str, q: &str) -> Job {
    Job {
        id: id.into(),
        question: q.into(),
        device: "TEST".into(),
        asked: agent::now(),
        thread: "thread".into(),
        answer: None,
    }
}
#[test]
fn durable_queue() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let path = tmp.path().join("test");
    let db = open(&path, &"11".repeat(32))?;
    let j = job("id", "!search example");
    assert!(agent::admit(&db, &j)?);
    assert!(!agent::admit(&db, &j)?);
    let mut stale = job("stale", "!remember something");
    stale.asked -= 310;
    assert!(!agent::admit(&db, &stale)?);
    drop(db);
    let db = open(&path, &"11".repeat(32))?;
    assert_eq!(agent::next(&db)?.unwrap().question, j.question);
    let cancel = job("cancel", "!cancel");
    assert!(agent::admit(&db, &cancel)?);
    assert_eq!(agent::next(&db)?.unwrap().id, cancel.id);
    agent::local_command(&db, &job("save", "!remember test preference"))?;
    let list = job("list", "!memory");
    assert!(
        agent::local_command(&db, &list)?
            .unwrap()
            .contains("test preference")
    );
    agent::local_command(&db, &job("forget", "!forget 1"))?;
    assert!(
        !agent::local_command(&db, &list)?
            .unwrap()
            .contains("test preference")
    );
    Ok(())
}

#[test]
#[ignore = "requires workstation llama.cpp; synthetic data only"]
fn local_inference() -> anyhow::Result<()> {
    let text=tokio::runtime::Runtime::new()?.block_on(agent::inference("Answer the question from the supplied record using only a number.",json!({"question":"When was this synthetic invoice issued?","evidence":"Fatura emitida em 2019."})))?;
    assert!(text.contains("2019"));
    Ok(())
}

#[test]
#[ignore = "synthetic warm latency benchmark"]
fn baseline() -> anyhow::Result<()> {
    use std::io::Write;
    let tmp = tempfile::tempdir()?;
    let mut db = open(&tmp.path().join("bench"), &"ab".repeat(32))?;
    let mut data = vec![];
    for i in 0..10000 {
        let text = format!(
            "Receipt number {i} for {}",
            if i % 500 == 0 {
                "refrigerator"
            } else {
                "kitchen chair"
            }
        );
        let hash = digest(&text);
        writeln!(
            data,
            "{}",
            json!({"kind":"note","path":i.to_string(),"source":i.to_string(),"text":text,"hash":hash,"original":hash})
        )?;
    }
    writeln!(data, "{}", json!({"complete":10000}))?;
    assert_eq!(import(&mut db, data.as_slice())?, (10000, 10000));
    println!("{}", benchmark(&db, "geladeira")?);
    println!("{}", benchmark(&db, "receipt")?);
    assert_eq!(import(&mut db, data.as_slice())?, (10000, 0));
    Ok(())
}

#[test]
fn watch_and_reminder() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let mut db = open(&temp.path().join("test"), &"dc".repeat(32))?;
    let watch = job("$watch", "!watch invoice");
    let reminder = job("$reminder", "!remind 1 check again");
    for j in [&watch, &reminder] {
        assert!(crate::schedule::register(&db, j)?.is_some());
    }
    db.execute("UPDATE schedule SET due=0", [])?;
    crate::schedule::tick(&db)?;
    let first = agent::next(&db)?.unwrap();
    assert_eq!(first.id, "notice:$reminder");
    db.execute("UPDATE jobs SET done=1", [])?;
    let data = format!(
        "{}\n{}\n",
        json!({"kind":"doc","path":"x","source":"x","hash":digest("fatura"),"original":digest("fatura"),"text":"fatura"}),
        json!({"complete":1})
    );
    import(&mut db, data.as_bytes())?;
    db.execute("UPDATE schedule SET due=0", [])?;
    crate::schedule::tick(&db)?;
    crate::schedule::tick(&db)?;
    assert_eq!(agent::next(&db)?.unwrap().id, "notice:$watch");
    assert_eq!(
        db.query_row("SELECT count(*) FROM jobs", [], |r| r.get::<_, i64>(0))?,
        2
    );
    Ok(())
}

#[test]
#[ignore = "requires local Qwen3 embedding pilot endpoint"]
fn semantic_bilingual() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let mut db = open(&temp.path().join("test"), &"de".repeat(32))?;
    let mut data = String::new();
    for (id, text) in [
        "Reparo no telhado após uma tempestade de granizo",
        "Aulas de pintura para crianças",
        "Comprovante de pagamento do seguro do carro",
        "Reserva de hotel para viagem",
    ]
    .iter()
    .enumerate()
    {
        data.push_str(&format!(
            "{}\n",
            json!({"kind":"doc","path":id.to_string(),"source":id.to_string(),"hash":digest(text),"original":digest(text),"text":text})
        ));
    }
    data += "{\"complete\":4}\n";
    import(&mut db, data.as_bytes())?;
    let rt = tokio::runtime::Runtime::new()?;
    assert_eq!(rt.block_on(crate::semantic::build(&db))?, 4);
    let q = "hail damage to the roof";
    assert!(search(&db, q)?.is_empty());
    let start = std::time::Instant::now();
    let results = rt.block_on(crate::semantic::nearest(&db, q))?;
    println!("four-document pilot query {:?}", start.elapsed());
    assert_eq!(results[0].source, "0");
    Ok(())
}
