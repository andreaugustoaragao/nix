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
    let reply = tokio::runtime::Runtime::new()?.block_on(agent::chat(
        &[
            json!({"role":"system","content":"Answer with the year only."}),
            json!({"role":"user","content":"Fatura emitida em 2019. When was it issued?"}),
        ],
        &[],
    ))?;
    assert!(
        reply["message"]["content"]
            .as_str()
            .unwrap()
            .contains("2019")
    );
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

#[test]
fn original_permissions() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let mut db = open(&temp.path().join("test"), &"ab".repeat(32))?;
    let record = |raw: &str, hash: &str| {
        format!(
            "{}\n{{\"complete\":1}}\n",
            json!({"path":"n.md","source":"n.md","kind":"note","hash":digest("sample"),"text":"sample","original":hash,"published":raw})
        )
    };
    let raw = "---\nid: example\n---\nsample";
    let hash = digest(raw);
    import(&mut db, record(raw, &hash).as_bytes())?;
    assert!(import(&mut db, record("wrong", &hash).as_bytes()).is_err());
    let rt = tokio::runtime::Runtime::new()?;
    assert_eq!(
        rt.block_on(crate::matrix::original(&db, &hash[..16]))?.1,
        raw.as_bytes()
    );
    import(&mut db, record("other", &digest("other")).as_bytes())?;
    assert!(
        rt.block_on(crate::matrix::original(&db, &hash[..16]))
            .is_err()
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM originals", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[test]
fn staged_enrollment_is_atomic_and_once_only() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let key = "cd".repeat(32);
    let mut live = open(&dir.path().join("archive.db"), &key)?;
    agent::admit(&live, &job("existing", "!memory"))?;
    assert!(!activate(&mut live, dir.path(), &key)?);
    std::fs::create_dir(dir.path().join("pilot"))?;
    let path = dir.path().join("pilot/archive.db");
    let mut staged = open(&path, &key)?;
    let data = format!(
        "{}\n{{\"complete\":1}}\n",
        json!({"path":"file","source":"file","kind":"note","text":"geladeira","hash":digest("geladeira"),"original":digest("example"),"published":"example"})
    );
    import(&mut staged, data.as_bytes())?;
    agent::admit(&staged, &job("foreign", "!memory"))?;
    staged.execute(
        "INSERT INTO embeddings SELECT id,'test',x'00' FROM objects",
        [],
    )?;
    drop(staged);
    assert!(activate(&mut live, dir.path(), &key)?);
    assert_eq!(search(&live, "refrigerator")?.len(), 1);
    assert_eq!(
        live.query_row("SELECT count(*) FROM embeddings", [], |r| r
            .get::<_, i64>(0))?,
        1
    );
    assert_eq!(
        live.query_row("SELECT count(*) FROM jobs", [], |r| r.get::<_, i64>(0))?,
        1
    );
    assert_eq!(agent::next(&live)?.unwrap().id, "existing");
    assert!(!activate(&mut live, dir.path(), &key)?);
    Ok(())
}

#[test]
fn help_and_conversation_are_not_result_lists() -> anyhow::Result<()> {
    let db = rusqlite::Connection::open_in_memory()?;
    for q in ["!help", "!ajuda"] {
        let reply = agent::local_command(&db, &job("id", q))?.unwrap();
        assert!(reply.contains("!search") && reply.chars().count() < 450);
    }
    for q in [
        "What can you do for me?",
        "Hey Pua, what can you do with my notes?",
        "O que você pode fazer por mim?",
        "What do you know about a person?",
    ] {
        assert!(agent::local_command(&db, &job("id", q))?.is_none());
    }
    let hit = Hit {
        source: "private/path".into(),
        original: digest("sample"),
        kind: "note".into(),
        excerpt: "sensitive excerpt".into(),
    };
    let hits = vec![hit];
    assert_eq!(agent::compose("Hi!", &hits, false), "Hi!");
    let reply = agent::compose("A relevant answer [1].", &hits, false);
    assert!(
        reply.contains("!file ")
            && !reply.contains("private/path")
            && !reply.contains("sensitive excerpt")
    );
    assert!(agent::references(&hits).contains("sensitive excerpt"));
    let long = format!("{}Full sentence at the end [1].", "é ".repeat(700));
    assert!(agent::compose(&long, &hits, false).starts_with(&long));
    Ok(())
}

#[tokio::test]
#[ignore = "synthetic local Qwen and sandbox integration"]
async fn local_code() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut db = open(&tmp.path().join("code"), &"ac".repeat(32))?;
    let mut input = String::new();
    for (id, dir, kind) in [
        (1, "outgoing", "call"),
        (1, "outgoing", "message"),
        (2, "outgoing", "message"),
        (3, "incoming", "message"),
    ] {
        input.push_str(&format!(
            "{}\n",
            json!({"kind":kind,"peer":format!("{id:024x}"),"direction":dir,"date":"2018-05-03"})
        ));
    }
    input.push_str(
        "{\"kind\":\"calendar\",\"date\":\"2018\",\"city\":\"Lisbon\"}\n{\"complete\":5}\n",
    );
    crate::activity::import(&mut db, input.as_bytes())?;
    let j = job("probe", "How many people did I contact in 2018?");
    agent::admit(&db, &j)?;
    let result = agent::answer(&db, &j).await?.unwrap();
    println!("Synthetic contact test: {result}");
    let saved: String = db.query_row("SELECT phrases FROM plans WHERE id='probe'", [], |r| {
        r.get(0)
    })?;
    assert!(saved.contains("outgoing") && saved.contains("peer"));
    assert!(
        result
            .split(|c: char| !c.is_alphanumeric())
            .any(|s| s == "2" || s == "two")
    );
    let j = job(
        "probe2",
        "Which cities show up in my 2018 calendar? Compare that to my travel notes.",
    );
    agent::admit(&db, &j)?;
    let result = agent::answer(&db, &j).await?.unwrap();
    println!("Synthetic multi-tool test: {result}");
    assert!(result.contains("Lisbon"));
    Ok(())
}

#[test]
fn sealed_activity() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut db = open(&tmp.path().join("activity"), &"ab".repeat(32))?;
    let input = "{\"kind\":\"calendar\",\"date\":\"2018\",\"city\":\"Lisbon\"}\n";
    assert_eq!(
        crate::activity::import(&mut db, format!("{input}{{\"complete\":1}}\n").as_bytes())?,
        1
    );
    assert!(crate::activity::import(&mut db, input.as_bytes()).is_err());
    assert!(crate::activity::import(&mut db, input.replace("city", "email").as_bytes()).is_err());
    assert_eq!(crate::activity::read(&db, &[2018])?.len(), 1);
    assert!(crate::activity::read(&db, &[2019])?.is_empty());
    Ok(())
}

#[tokio::test]
#[ignore = "synthetic workstation chat and lookup"]
async fn local_conversation() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut db = open(&tmp.path().join("chat"), &"23".repeat(32))?;
    let mut data = String::new();
    for (i, text) in [
        "Hugo Estrela led the violet canoe project.",
        "Hugo Green built a railway.",
        "Rita Estrela painted landscapes.",
    ]
    .iter()
    .enumerate()
    {
        data.push_str(&format!("{}\n",json!({"path":format!("f{i}"),"source":"test","kind":"note","text":text,"hash":digest(text),"original":digest(text)})));
    }
    data.push_str("{\"complete\":3}\n");
    import(&mut db, data.as_bytes())?;
    assert_eq!(lookup(&db, "Hugo Estrela")?.len(), 1);
    for (id, q) in [
        ("who", "What information do you have about Hugo Estrela?"),
        (
            "unknown",
            "What information do you have about Linnea Ulund?",
        ),
        ("chat", "What can you do for me?"),
        (
            "general",
            "Can you rewrite 'The dog ran fast' in the present tense?",
        ),
    ] {
        let j = job(id, q);
        agent::admit(&db, &j)?;
        let reply = agent::answer(&db, &j).await?.unwrap();
        println!("Synthetic {id}: {reply}");
        let called: bool =
            db.query_row("SELECT EXISTS(SELECT 1 FROM plans WHERE id=?)", [id], |r| {
                r.get(0)
            })?;
        let lower = reply.to_lowercase();
        assert!(
            !lower.contains("date range")
                && !lower.contains("smaller comparison")
                && !lower.contains("couldn’t finish")
                && !lower.contains("couldn’t complete")
        );
        match id {
            "who" => assert!(
                called
                    && lower.contains("canoe")
                    && !lower.contains("railway")
                    && !lower.contains("landscape")
            ),
            "unknown" => assert!(called && !lower.contains("canoe")),
            "general" => assert!(!called && lower.contains("runs")),
            _ => assert!(!called && reply.len() < 1200),
        }
    }
    Ok(())
}

fn delivered(db: &rusqlite::Connection, j: &Job, answer: &str) -> anyhow::Result<()> {
    assert!(agent::admit(db, j)?);
    db.execute(
        "UPDATE jobs SET done=1,answer=? WHERE id=?",
        rusqlite::params![answer, j.id],
    )?;
    Ok(())
}

#[tokio::test]
async fn conversation_scopes_resets_and_retries() -> anyhow::Result<()> {
    use crate::conversation::{history, recall};
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("archive.db");
    let key = "b1".repeat(32);
    let db = open(&file, &key)?;
    let main = |id, q| Job {
        thread: "!main".into(),
        ..job(id, q)
    };
    delivered(
        &db,
        &main("$first", "Which design?"),
        "Turquoise. Want the dimensions?",
    )?;
    db.execute("INSERT INTO replies VALUES('$reply','$first')", [])?;
    delivered(&db, &job("other", "never cross over"), "private")?;
    delivered(
        &db,
        &main("$later", "Use the long version"),
        "The long version is 24 cm.",
    )?;
    let follow = main("$follow", "Yes, please");
    agent::admit(&db, &follow)?;
    delivered(&db, &main("$future", "Future turn"), "invisible to retries")?;
    drop(db);
    let db = open(&file, &key)?;
    let h = history(&db, &follow).await?;
    assert_eq!(h.len(), 4);
    assert_eq!(h[1]["content"], "Turquoise. Want the dimensions?");
    for thread in ["$first", "$reply"] {
        let branch = Job {
            thread: thread.into(),
            ..job(&format!("test{thread}"), "go on")
        };
        agent::admit(&db, &branch)?;
        assert_eq!(history(&db, &branch).await?, h[..2]);
    }
    let reset = main("$reset", "!new");
    agent::admit(&db, &reset)?;
    agent::answer(&db, &reset).await?;
    db.execute("UPDATE jobs SET done=1 WHERE id='$reset'", [])?;
    let fresh = main("$fresh", "continue");
    agent::admit(&db, &fresh)?;
    assert!(history(&db, &fresh).await?.is_empty());
    assert_eq!(
        recall(&db, &fresh, r#"{"query":"turquoise"}"#)?["exchanges"],
        json!([])
    );
    delivered(&db, &main("$story", "New topic"), "Autumn")?;
    db.execute(
        "INSERT INTO summaries VALUES('!main',0,'$story','test summary')",
        [],
    )?;
    let forget = main("$forget", "!forget-thread");
    agent::admit(&db, &forget)?;
    delivered(&db, &main("$queued", "Queued after forget"), "retained")?;
    agent::answer(&db, &forget).await?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM summaries", [], |r| r
            .get::<_, usize>(0))?,
        0
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM jobs WHERE thread='!main' AND done=1",
            [],
            |r| r.get::<_, usize>(0)
        )?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn protocol_in_old_answers_and_checkpoints_cannot_enter_context() -> anyhow::Result<()> {
    let db = open(std::path::Path::new(":memory:"), &"aa".repeat(32))?;
    delivered(&db, &job("clean", "first"), "remember me")?;
    db.execute(
        "INSERT INTO summaries VALUES('thread',0,'clean','<|python_tag|>')",
        [],
    )?;
    for (i, marker) in [
        "<TOOL_CALL>",
        "</tool_call>",
        "<function=lookup>",
        "<parameter=query>",
        "<|tool_call|>",
        "<|python_tag|>",
    ]
    .iter()
    .enumerate()
    {
        delivered(
            &db,
            &job(&format!("old{i}"), "old"),
            &format!("{}{marker}", "x".repeat(1100)),
        )?;
    }
    let j = job("next", "follow up");
    agent::admit(&db, &j)?;
    let h = crate::conversation::history(&db, &j).await?;
    assert_eq!(h.len(), 2);
    assert_eq!(h[1]["content"], "remember me");
    let hits = crate::conversation::recall(&db, &j, "{}")?;
    assert_eq!(hits["exchanges"].as_array().unwrap().len(), 1);
    assert_eq!(hits["exchanges"][0]["answer"], "remember me");
    Ok(())
}

#[tokio::test]
async fn recall_beyond_summary_is_scoped() -> anyhow::Result<()> {
    let db = open(std::path::Path::new(":memory:"), &"aa".repeat(32))?;
    for i in 0..300 {
        delivered(
            &db,
            &job(&format!("turn{i}"), &format!("Choice {i}")),
            &format!("item-{i:04}"),
        )?;
    }
    db.execute(
        "INSERT INTO summaries VALUES('thread',0,'turn296','Selected various items')",
        [],
    )?;
    let j = job("now", "What was the first choice?");
    agent::admit(&db, &j)?;
    let history = crate::conversation::history(&db, &j).await?;
    assert_eq!(history.len(), 8);
    assert!(!json!(history).to_string().contains("item-0000"));
    let matches = crate::conversation::recall(&db, &j, r#"{"query":"item-0000"}"#)?;
    assert_eq!(matches["exchanges"][0]["question"], "Choice 0");
    Ok(())
}

#[tokio::test]
#[ignore = "uses the workstation model with synthetic data"]
async fn local_durable_chat() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("archive.db");
    let key = "be".repeat(32);
    let db = open(&file, &key)?;
    delivered(
        &db,
        &job(
            "origin",
            "Our project is called Cedar. Its chosen color is indigo.",
        ),
        "Agreed on indigo for Cedar.",
    )?;
    for i in 1..=22 {
        let j = job(&format!("review{i}"), &format!("Confirm revision {i}."));
        agent::admit(&db, &j)?;
        let history = crate::conversation::history(&db, &j).await?;
        assert!(history.len() <= 20);
        assert_eq!(history[0]["role"], "user");
        assert_eq!(history.last().unwrap()["role"], "assistant");
        db.execute(
            "UPDATE jobs SET done=1,answer='Confirmed.' WHERE id=?",
            [&j.id],
        )?;
    }
    let summary: String = db.query_row(
        "SELECT body FROM summaries WHERE thread='thread'",
        [],
        |r| r.get(0),
    )?;
    assert!(summary.to_lowercase().contains("indigo"));
    delivered(
        &db,
        &job("offer", "I need a quick reminder."),
        "Would you like me to repeat the chosen project color?",
    )?;
    drop(db);
    let db = open(&file, &key)?;
    let j = job("go", "Go ahead.");
    agent::admit(&db, &j)?;
    let answer = agent::answer(&db, &j).await?.unwrap();
    assert!(answer.to_lowercase().contains("indigo"), "{answer}");
    Ok(())
}

#[test]
fn crash_budget_survives_restart_and_does_not_starve_later_work() -> anyhow::Result<()> {
    use agent_runtime::work::{claim, release};
    let tmp = tempfile::tempdir()?;
    let file = tmp.path().join("jobs.db");
    let key = digest("work");
    let db = open(&file, &key)?;
    assert!(agent::admit(&db, &job("first", "slow"))?);
    assert!(agent::admit(&db, &job("second", "quick"))?);
    let t = agent::now() * 1000;
    assert!(claim(&db, "first", t)?);
    assert!(!claim(&db, "first", t)?);
    assert_eq!(agent::next(&db)?.unwrap().id, "second");
    use agent_runtime::work::{resume, save};
    save(&db, "first", "step-1", &vec!["result"])?;
    drop(db);
    let db = open(&file, &key)?;
    assert_eq!(
        resume::<Vec<String>>(&db, "first", "step-1", 30)?.unwrap(),
        ["result"]
    );
    assert!(resume::<Vec<String>>(&db, "second", "step-1", 30)?.is_none());
    db.execute("UPDATE checkpoints SET saved=unixepoch()-31", [])?;
    assert!(resume::<Vec<String>>(&db, "first", "step-1", 30)?.is_none());
    assert!(claim(&db, "first", t)?);
    release(&db, "first", false)?;
    assert_eq!(agent::next(&db)?.unwrap().id, "second");
    assert!(!claim(&db, "first", t + 14_999)?);
    assert!(claim(&db, "first", t + 15_000)?);
    release(&db, "first", false)?;
    assert!(claim(&db, "first", t + 75_000)?);
    let fallback: String =
        db.query_row("SELECT answer FROM jobs WHERE id='first'", [], |r| r.get(0))?;
    assert!(fallback.contains("several attempts"));
    assert_eq!(
        db.query_row("SELECT count(*) FROM checkpoints", [], |r| r
            .get::<_, i64>(0))?,
        0
    );
    assert!(agent::admit(&db, &job("stop", "!cancel"))?);
    release(&db, "first", true)?;
    assert!(!claim(&db, "first", t + 999_999)?);
    assert_eq!(agent::next(&db)?.unwrap().id, "stop");
    Ok(())
}

#[test]
fn report_resumes_once_after_downtime_and_cancels() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("reports.db");
    let key = digest("reports");
    let db = open(&path, &key)?;
    let report = job("$period", "!report 1h list new notes");
    crate::schedule::register(&db, &report)?;
    db.execute("UPDATE schedule SET due=unixepoch()-7200", [])?;
    drop(db);
    let db = open(&path, &key)?;
    crate::schedule::tick(&db)?;
    crate::schedule::tick(&db)?;
    let j = agent::next(&db)?.unwrap();
    assert_eq!(j.question, "!deep list new notes");
    assert_eq!(j.thread, report.thread);
    assert_eq!(
        db.query_row("SELECT count(*) FROM jobs", [], |r| r.get::<_, usize>(0))?,
        1
    );
    assert!(
        db.query_row("SELECT due>unixepoch() FROM schedule", [], |r| r
            .get::<_, bool>(0))?
    );
    crate::schedule::register(&db, &job("$cancel", "!unwatch"))?;
    assert!(agent::next(&db)?.is_none());
    Ok(())
}

#[test]
fn mobile_chart_is_bounded_and_cannot_inject_markup() {
    let chart = agent_runtime::rich::chart(&json!({"chart":[["<b>\n```",-4],["two",8]]})).unwrap();
    assert!(chart.contains("███████") && chart.contains("-4") && !chart.contains("<b>"));
    assert_eq!(chart.matches("```").count(), 2);
    assert!(agent_runtime::rich::chart(&json!({"chart":[["a",0],["b",0]]})).is_none());
}

#[tokio::test]
async fn stopped_progress_becomes_one_edit_without_files() -> anyhow::Result<()> {
    let db = open(std::path::Path::new(":memory:"), &digest("cancel"))?;
    agent::admit(&db, &job("$pending", "look"))?;
    db.execute("INSERT INTO progress VALUES('$pending','$notice')", [])?;
    assert!(agent_runtime::work::feedback(&db, "$pending", "🛑")?);
    assert!(!agent_runtime::work::feedback(&db, "$pending", "🛑")?);
    let cancel = agent::next(&db)?.unwrap();
    assert_eq!(cancel.answer.as_deref(), Some("Cancelled."));
    assert_eq!(
        crate::media::progress_event(&db, &cancel)?
            .unwrap()
            .as_str(),
        "$notice"
    );
    assert!(crate::media::items(&db, &cancel)?.is_empty());
    Ok(())
}
