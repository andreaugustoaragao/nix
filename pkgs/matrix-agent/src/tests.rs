//! Synthetic HTTP and SQLite boundaries. No Matrix credentials or real queue.
use super::queue::{Event, MIN};
use super::*;
use rusqlite::params;
use serde_json::json;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

struct Fixture(tempfile::TempDir);

impl Fixture {
    fn new() -> Self {
        Self(tempfile::tempdir().unwrap())
    }
    fn socket(&self) -> PathBuf {
        self.0.path().join("mock.sock")
    }
    fn open(&self) -> Network {
        Network::open(
            Some(self.0.path()),
            Model::new(Some(&self.socket()), 768, true).unwrap(),
            &self.socket(),
            self.0.path().join("analysis.sock"),
            "America/Denver".parse().unwrap(),
        )
        .unwrap()
    }
    fn mock(&self, sequence: Vec<(&'static str, u16, Value)>) -> Mock {
        let listener = UnixListener::bind(self.socket()).unwrap();
        let queue = Arc::new(Mutex::new(VecDeque::from(sequence)));
        let calls = Arc::new(Mutex::new(vec![]));
        let mock = Mock {
            queue: queue.clone(),
            calls: calls.clone(),
        };
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let queue = queue.clone();
                let calls = calls.clone();
                tokio::spawn(async move {
                    let _ = http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(
                            TokioIo::new(stream),
                            service_fn(move |r: Request<Incoming>| {
                                let queue = queue.clone();
                                let calls = calls.clone();
                                async move {
                                    let path = r.uri().path().to_string();
                                    let bytes = r.into_body().collect().await.unwrap().to_bytes();
                                    let payload =
                                        serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                                    let mut calls = calls.lock().unwrap();
                                    let (expected, status, body) = queue
                                        .lock()
                                        .unwrap()
                                        .pop_front()
                                        .expect("unexpected request");
                                    assert_eq!(expected, path);
                                    calls.push(payload);
                                    let bytes = if let Some(s) = body.as_str() {
                                        s.to_owned()
                                    } else {
                                        body.to_string()
                                    };
                                    Ok::<_, Infallible>(
                                        Response::builder()
                                            .status(status)
                                            .body(Full::new(Bytes::from(bytes)))
                                            .unwrap(),
                                    )
                                }
                            }),
                        )
                        .await;
                });
            }
        });
        mock
    }
}
type ResponseQueue = VecDeque<(&'static str, u16, Value)>;
struct Mock {
    queue: Arc<Mutex<ResponseQueue>>,
    calls: Arc<Mutex<Vec<Value>>>,
}
impl Mock {
    fn done(&self) -> Vec<Value> {
        assert!(self.queue.lock().unwrap().is_empty());
        self.calls.lock().unwrap().clone()
    }
}
const CHAT: &str = "/v1/chat/completions";
const REPLY: &str = "/reply";
const TOOL: &str = "/tool";
const NOW: i64 = 1_800_000_000_000;
fn event(id: &str, kind: &str, q: &str) -> Event {
    Event {
        id: format!("${id}"),
        root: format!("${id}"),
        room: "!example:test".into(),
        role: "Console".into(),
        console: true,
        ts: NOW,
        thread: false,
        kind: kind.into(),
        question: q.into(),
    }
}
fn ask(id: &str) -> Event {
    event(id, "ask", "Check the WAN")
}
fn chat(s: &str) -> Value {
    json!({"choices":[{"message":{"content":s},"finish_reason":"stop"}]})
}
fn call(name: &str, args: Value) -> Value {
    json!({"choices":[{"message":{"content":"","tool_calls":[{"type":"function","id":"c","function":{"name":name,"arguments":args.to_string()}}]},"finish_reason":"tool_calls"}]})
}
fn answered(a: &Network, e: Event, answer: &str) {
    let id = e.id.clone();
    a.admit(e, NOW).unwrap();
    a.db.execute(
        "UPDATE jobs SET answer=?,done=1 WHERE id=?",
        params![answer, id],
    )
    .unwrap();
}

#[test]
fn upgrade_queue_without_meta_and_keep_delivery_id() -> Result<()> {
    let f = Fixture::new();
    let db = Connection::open(f.0.path().join("queue.sqlite"))?;
    db.execute_batch("CREATE TABLE jobs(id TEXT PRIMARY KEY,room TEXT,root TEXT,kind TEXT,question TEXT,ts INTEGER,session TEXT,due INTEGER,untilAt INTEGER,answer TEXT,done INTEGER DEFAULT 0,attempt INTEGER DEFAULT 0);
    INSERT INTO jobs VALUES('$legacy','!old','$root','ask','previous',0,'old',15,0,'prepared',0,1);")?;
    drop(db);
    for _ in 0..2 {
        let app = f.open();
        let job = app.next(NOW, false)?.unwrap();
        assert_eq!(job.id, "$legacy");
        assert_eq!(job.due, 15);
        assert_eq!(job.answer.as_deref(), Some("prepared"));
        assert_eq!(job.attempt, 1);
    }
    Ok(())
}

#[tokio::test]
async fn crash_after_reply_uses_same_transaction_and_no_second_model_call() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (CHAT, 200, chat("**Ready**")),
        (REPLY, 502, json!({})),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    a.admit(ask("one"), NOW)?;
    assert!(a.tick(NOW, false).await.is_err());
    assert_eq!(a.typing(NOW)?.len(), 1);
    drop(a);
    let b = f.open();
    b.admit(ask("one"), NOW + 20)?;
    assert!(b.tick(NOW + 20, false).await?);
    assert!(!b.tick(NOW + 21, false).await?);
    assert!(b.typing(NOW + 21)?.is_empty());
    let calls = mock.done();
    assert_eq!(calls[1], calls[2]);
    assert_eq!(calls[1]["id"], format!("$one:{NOW}"));
    assert_eq!(calls[1]["answer"], "Ready");
    assert!(
        calls[1]["formatted"]
            .as_str()
            .unwrap()
            .contains("data-mx-color")
    );
    Ok(())
}

#[tokio::test]
async fn watch_restart_stop_and_local_deadline() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (REPLY, 200, json!({})),
        (CHAT, 200, chat("Reachable")),
        (REPLY, 200, json!({})),
        (REPLY, 200, json!({})),
    ]);
    let n = DateTime::parse_from_rfc3339("2026-03-08T08:30:00Z")?.timestamp_millis();
    let a = f.open();
    assert_eq!(a.local(n), "2026-03-08 01:30:00 MST");
    a.admit(event("monitor", "watch", "1h Check the gateway"), n)?;
    a.tick(n, false).await?;
    drop(a);
    let a = f.open();
    assert!(!a.tick(n + 1, false).await?);
    assert!(a.tick(n + 5 * MIN, false).await?);
    a.admit(
        Event {
            root: "$monitor".into(),
            ..event("end", "stop", "")
        },
        n + 5 * MIN + 1,
    )?;
    a.tick(n + 5 * MIN + 1, false).await?;
    assert!(!a.tick(n + 12 * MIN, false).await?);
    let calls = mock.done();
    assert!(
        calls[0]["answer"]
            .as_str()
            .unwrap()
            .contains("03:30:00 MDT")
    );
    assert_eq!(calls[2]["thread"], true);
    assert_eq!(calls[3]["answer"], "Watch stopped.");
    Ok(())
}

#[tokio::test]
async fn scope_thread_parent_reset_and_retry_snapshot() -> Result<()> {
    let f = Fixture::new();
    let a = f.open();
    answered(&a, ask("parent"), "main evidence");
    answered(&a, ask("other"), "ordinary");
    answered(
        &a,
        Event {
            room: "!different".into(),
            ..ask("room")
        },
        "unrelated",
    );
    answered(
        &a,
        Event {
            root: "$parent".into(),
            thread: true,
            ..ask("child")
        },
        "branch",
    );
    answered(
        &a,
        Event {
            root: "$other".into(),
            thread: true,
            ..ask("sibling")
        },
        "sibling",
    );
    a.admit(
        Event {
            root: "$parent".into(),
            thread: true,
            ..ask("follow")
        },
        NOW,
    )?;
    answered(
        &a,
        Event {
            root: "$parent".into(),
            thread: true,
            ..ask("future")
        },
        "later",
    );
    let j = a.next(NOW, false)?.unwrap();
    let h = a.conversation(&j)?.history(|| Ok(a.model.clone())).await?;
    assert_eq!(h.len(), 4);
    assert_eq!(h[1]["content"], "main evidence");
    assert_eq!(h[3]["content"], "branch");
    let scope = a.conversation(&j)?;
    assert_eq!(
        scope.recall(r#"{"query":"later"}"#)?["exchanges"],
        json!([])
    );
    a.db.execute("UPDATE jobs SET done=1 WHERE id='$follow'", [])?;
    answered(&a, event("cut", "reset", ""), "reset");
    a.admit(ask("fresh"), NOW)?;
    let j = a.next(NOW, false)?.unwrap();
    assert!(
        a.conversation(&j)?
            .history(|| Ok(a.model.clone()))
            .await?
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn rolling_summary_keeps_original_turns_and_recovers_after_failure() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (CHAT, 500, json!({})),
        (CHAT, 200, chat("earlier context")),
    ]);
    let a = f.open();
    for n in 0..14 {
        answered(&a, ask(&format!("i{n}")), &format!("number-{n}"));
    }
    a.admit(ask("follow"), NOW)?;
    let j = a.next(NOW, false)?.unwrap();
    let h = a.conversation(&j)?.history(|| Ok(a.model.clone())).await?;
    assert!(h.len() <= 20 && h[1]["content"].as_str().unwrap().contains("omitted"));
    let h = a.conversation(&j)?.history(|| Ok(a.model.clone())).await?;
    assert_eq!(h[1]["content"], "earlier context");
    drop(a);
    let a = f.open();
    assert_eq!(
        a.conversation(&j)?.history(|| Ok(a.model.clone())).await?,
        h
    );
    let prior = a.conversation(&j)?.recall(r#"{"query":"number-0"}"#)?;
    assert_eq!(prior["exchanges"][0]["answer"], "number-0");
    mock.done();
    Ok(())
}

#[tokio::test]
async fn replay_interrupted_plan_without_persisting_tool_results() -> Result<()> {
    let f = Fixture::new();
    let data = json!({"rows":[{"samples":[1,2,3,4,5,6,7],"labels":{"job":"test"}}]});
    let mock = f.mock(vec![
        (
            CHAT,
            200,
            call("promql", json!({"query":"up","window":"10m"})),
        ),
        (TOOL, 200, data.clone()),
        (CHAT, 500, json!({})),
        (TOOL, 200, data),
        (CHAT, 200, chat("The evidence matches.")),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    a.admit(ask("q"), NOW)?;
    a.tick(NOW, false).await?;
    let saved =
        a.db.query_row("SELECT phrases FROM plans WHERE id='$q'", [], |r| {
            r.get::<_, String>(0)
        })?;
    assert!(saved.contains("promql") && !saved.contains("samples"));
    drop(a);
    let b = f.open();
    assert_eq!(b.typing(NOW)?.len(), 1);
    assert!(!b.tick(NOW + 14999, false).await?);
    b.tick(NOW + 15000, false).await?;
    assert_eq!(
        b.db.query_row("SELECT count(*) FROM plans", [], |r| r.get::<_, i64>(0))?,
        0
    );
    let calls = mock.done();
    assert_eq!(calls[1], calls[3]);
    let preview: Value =
        serde_json::from_str(calls[4]["messages"][3]["content"].as_str().unwrap())?;
    assert_eq!(preview["previewOnly"], true);
    assert_eq!(preview["rows"][0]["samples"], json!([1, 2, 5, 6, 7]));
    Ok(())
}

#[tokio::test]
async fn reply_budget_preserves_complete_interactive_answers() -> Result<()> {
    let f = Fixture::new();
    let answer = format!("**{} ending**", "x".repeat(3800));
    let mock = f.mock(vec![(CHAT, 200, chat(&answer)), (REPLY, 200, json!({}))]);
    let a = f.open();
    a.admit(ask("long"), NOW)?;
    a.tick(NOW, false).await?;
    let calls = mock.done();
    let plain = calls[1]["answer"].as_str().unwrap();
    assert!(plain.ends_with(" ending") && !plain.contains("**"));
    assert!(
        calls[1]["formatted"]
            .as_str()
            .unwrap()
            .contains("ending</span></strong>")
    );
    a.admit(ask("more"), NOW)?;
    let next = a.next(NOW, false)?.unwrap();
    let h = a
        .conversation(&next)?
        .history(|| Ok(a.model.clone()))
        .await?;
    assert_eq!(h[1]["content"], answer);
    Ok(())
}

#[tokio::test]
async fn reply_budget_fallback_uses_rendered_text_and_fits_the_broker() -> Result<()> {
    let f = Fixture::new();
    let answer = format!("**{}**", "🦀".repeat(5000));
    let mock = f.mock(vec![(CHAT, 200, chat(&answer)), (REPLY, 200, json!({}))]);
    let a = f.open();
    a.admit(ask("large"), NOW)?;
    a.tick(NOW, false).await?;
    let calls = mock.done();
    let plain = calls[1]["answer"].as_str().unwrap();
    assert!(plain.starts_with('🦀') && plain.ends_with('…'));
    assert!(plain.len() <= 16000 && plain.len() > 15995);
    assert!(calls[1].to_string().len() <= 32768);
    assert!(calls[1].get("formatted").is_none());
    Ok(())
}

#[tokio::test]
async fn protocol_in_old_answers_is_hidden_before_recall_limits() -> Result<()> {
    let f = Fixture::new();
    let a = f.open();
    answered(&a, ask("clean"), "remember me");
    for i in 0..5 {
        answered(
            &a,
            ask(&format!("bad{i}")),
            &format!("{}<PARAMETER=query>", "x".repeat(1100)),
        );
    }
    a.admit(ask("next"), NOW)?;
    let j = a.next(NOW, false)?.unwrap();
    let scope = a.conversation(&j)?;
    let hits = scope.recall("{}")?;
    assert_eq!(hits["exchanges"].as_array().unwrap().len(), 1);
    assert_eq!(hits["exchanges"][0]["answer"], "remember me");
    let h = scope.history(|| Ok(a.model.clone())).await?;
    assert_eq!(h.len(), 2);
    assert_eq!(h[1]["content"], "remember me");
    Ok(())
}

#[tokio::test]
async fn protocol_and_arbitrary_tool_names_never_reach_the_broker() -> Result<()> {
    for choice in [
        chat("<tool_call><function=search_files>"),
        json!({"choices":[{"finish_reason":"length","message":{"content":"unfinished"}}]}),
        json!({"choices":[{"finish_reason":"stop","message":{"content":"draft","tool_calls":{}}}]}),
        call("web_search", json!({"query":"from the model"})),
        call("read_file", json!({"number":1})),
    ] {
        let f = Fixture::new();
        let mock = f.mock(vec![
            (CHAT, 200, choice),
            (CHAT, 200, chat("Answer only")),
            (REPLY, 200, json!({})),
        ]);
        let a = f.open();
        a.admit(ask("q"), NOW)?;
        a.tick(NOW, false).await?;
        let calls = mock.done();
        assert!(calls[1].get("tools").is_none());
        assert_eq!(calls[2]["answer"], "Answer only");
    }
    Ok(())
}

#[tokio::test]
async fn offline_retry_and_silent_background_fallback() -> Result<()> {
    let f = Fixture::new();
    let err = (CHAT, 500, json!({}));
    let mock = f.mock(vec![
        err.clone(),
        err.clone(),
        // The fourth attempt is suppressed by the shared breaker.
        err,
        ("/health", 503, json!({"status":"loading"})),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    a.admit(ask("q"), NOW)?;
    a.admit(event("d", "digest", "notice"), NOW)?;
    for t in [NOW, NOW + 15000] {
        assert!(a.tick(t, true).await?);
        assert!(a.tick(t, false).await?);
    }
    let calls = mock.done();
    assert!(
        calls.last().unwrap()["answer"]
            .as_str()
            .unwrap()
            .contains("temporarily unavailable")
    );
    assert!(a.typing(NOW)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn public_requests_do_not_include_private_history_or_invoke_local_tools() -> Result<()> {
    for (q, tool) in [
        ("Explain the CVEs on the router", "cve_advisories"),
        ("Search the web for example release notes", "web_search"),
    ] {
        let f = Fixture::new();
        let hits = json!({"hits":[{"Title":"Record","URL":"https://example.test/","Excerpt":"public text"}]});
        let mock = f.mock(vec![
            (TOOL, 200, hits),
            (CHAT, 200, chat("Summary [1]")),
            (REPLY, 200, json!({})),
        ]);
        let a = f.open();
        answered(&a, ask("old"), "PRIVATE");
        a.admit(event("q", "ask", q), NOW)?;
        a.tick(NOW, false).await?;
        let calls = mock.done();
        assert_eq!(calls[0]["name"], tool);
        assert!(!calls[1].to_string().contains("PRIVATE"));
        assert!(calls[1].get("tools").is_none());
        assert_eq!(calls[2]["sources"][0]["Title"], "Record");
        a.admit(ask("next"), NOW)?;
        let j = a.next(NOW, false)?.unwrap();
        let h = a.conversation(&j)?.history(|| Ok(a.model.clone())).await?;
        assert_eq!(h.len(), 2);
    }
    Ok(())
}

#[tokio::test]
async fn notices_and_recurring_alerts_are_scoped_and_untrusted() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (REPLY, 200, json!({})),
        (CHAT, 200, chat("Plain explanation")),
        (REPLY, 200, json!({})),
        (CHAT, 200, chat("Updated")),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    answered(&a, ask("earlier"), "PRIVATE");
    a.admit(event("resolved", "card", "[RESOLVED:1] Gateway"), NOW)?;
    a.admit(event("alarm", "card", "[FIRING:1] Gateway"), NOW + 1)?;
    a.tick(NOW + 1, false).await?;
    a.admit(
        Event {
            root: "$alarm".into(),
            ..event("digest", "digest", "New finding")
        },
        NOW + 2,
    )?;
    a.tick(NOW + 2, true).await?;
    a.admit(
        Event {
            root: "$alarm".into(),
            ..ask("q")
        },
        NOW + 3,
    )?;
    a.tick(NOW + 3, false).await?;
    let calls = mock.done();
    assert!(calls[0]["answer"].as_str().unwrap().contains("Recurrence"));
    assert!(calls[1].get("tools").is_none() && !calls[1].to_string().contains("PRIVATE"));
    assert_eq!(calls[2]["edit"], "$alarm");
    assert!(
        calls[3].to_string().contains("New finding") && calls[3].to_string().contains("Gateway")
    );
    Ok(())
}

#[tokio::test]
async fn changes_select_host_packages_bypass_model_and_report_is_historical() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (
            TOOL,
            200,
            json!("This update removed the Matrix assistant. The Matrix assistant is running now."),
        ),
        (CHAT, 200, chat("The assistant is unavailable.")),
        (REPLY, 200, json!({})),
        (TOOL, 200, json!("diff")),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    a.admit(event("c", "changes", "Explain the upgrade to maui"), NOW)?;
    a.tick(NOW, false).await?;
    a.admit(
        Event {
            root: "$c".into(),
            ..event("p", "packages", "workstation-worker")
        },
        NOW + 1,
    )?;
    a.tick(NOW + 1, false).await?;
    let calls = mock.done();
    assert_eq!(calls[0]["root"], "");
    assert_eq!(calls[0]["host"], "maui");
    assert!(
        calls[2]["answer"]
            .as_str()
            .unwrap()
            .contains("running again")
    );
    assert_eq!(calls[3]["host"], "workstation-worker");
    assert_eq!(calls[3]["root"], "$c");
    assert_eq!(calls[4]["answer"], "diff");
    Ok(())
}

#[tokio::test]
async fn external_intent_and_cve_fallback_retain_sources() -> Result<()> {
    for q in [
        "How many CVEs are open?",
        "What is a CVE?",
        "Don't look up CVE-2024-12345",
        "Explain CVEs using local only",
        "Search the web without internet",
    ] {
        assert!(!answer::advisory(q));
        assert_eq!(answer::search_terms(q), None);
    }
    assert!(answer::advisory("Search the web for CVEs in chief-tui-opn"));
    assert!(answer::advisory("What is CVE-2024-12345?"));
    assert_eq!(
        answer::search_terms("Can you look up Grafana online?"),
        Some("Grafana")
    );
    let f = Fixture::new();
    let report = json!({"hits":[{"Title":"CVE","URL":"https://example.test/","Excerpt":"details"}],"note":"Local scope"});
    let mock = f.mock(vec![
        (TOOL, 200, report),
        (CHAT, 500, json!({})),
        ("/health", 200, json!({"status":"ok"})),
        (REPLY, 200, json!({})),
    ]);
    let a = f.open();
    a.admit(event("c", "ask", "Explain the CVEs on the gateway"), NOW)?;
    a.tick(NOW, false).await?;
    let reply = mock.done().pop().unwrap();
    assert_eq!(reply["sources"][0]["Title"], "CVE");
    assert!(
        reply["answer"]
            .as_str()
            .unwrap()
            .contains("couldn't summarize")
    );
    Ok(())
}

#[tokio::test]
async fn readiness_checks_status_and_does_not_follow_redirects() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        ("/health", 200, json!({"status":"ok"})),
        ("/health", 200, json!({"status":"loading"})),
        ("/health", 503, json!({"status":"ok"})),
        ("/health", 302, json!({})),
        ("/health", 200, json!("invalid")),
    ]);
    let a = f.open();
    assert!(a.model.ready().await);
    for _ in 0..4 {
        assert!(!a.model.ready().await);
    }
    mock.done();
    Ok(())
}

#[tokio::test]
async fn only_pending_questions_renew_typing() -> Result<()> {
    let f = Fixture::new();
    let a = f.open();
    a.admit(event("digest", "digest", "summary"), NOW)?;
    assert!(a.typing(NOW)?.is_empty());
    for id in ["one", "two"] {
        a.admit(ask(id), NOW)?;
    }
    a.admit(
        Event {
            room: "!other".into(),
            ..ask("other")
        },
        NOW,
    )?;
    assert_eq!(a.typing(NOW)?.len(), 2);
    assert!(a.typing(NOW + 7 * MIN)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn analysis_uses_entire_dataset_but_only_for_this_turn() -> Result<()> {
    use super::investigation::{ANALYSIS, Datasets};
    use agent_runtime::engine::Call;
    use std::io::{Read, Write};
    let f = Fixture::new();
    let a = f.open();
    let socket = std::os::unix::net::UnixListener::bind(&a.analysis)?;
    let worker = tokio::task::spawn_blocking(move || -> Result<()> {
        let (mut s, _) = socket.accept()?;
        let mut buf = Vec::new();
        s.read_to_end(&mut buf)?;
        let input: Value = serde_json::from_slice(&buf)?;
        let value = ANALYSIS.evaluate(input["code"].as_str().unwrap(), &input["data"])?;
        s.write_all(json!({"value":value}).to_string().as_bytes())?;
        Ok(())
    });
    a.admit(ask("q"), NOW)?;
    let j = a.next(NOW, false)?.unwrap();
    let mut data = Datasets::default();
    let raw = json!({"rows":[{"samples":[1,2,3,4,5,6,7]}]}).to_string();
    let preview = data.preview(&raw)?;
    assert_eq!(preview["rows"][0]["sampleCount"], 7);
    let c: Call = serde_json::from_value(
        call(
            "analyze",
            json!({"code":"return data.r1[0].samples.length"}),
        )["choices"][0]["message"]["tool_calls"][0]
            .clone(),
    )?;
    assert_eq!(data.lookup(&a, &j, &c).await?["value"], 7);
    worker.await??;
    assert!(
        Datasets::default()
            .lookup(&a, &j, &c)
            .await?
            .get("error")
            .is_some()
    );
    assert!(data.preview(&"a".repeat(81921)).is_err());
    Ok(())
}

#[test]
fn fresh_analysis_workers_have_no_host_access_and_bounded_outputs() -> Result<()> {
    use super::investigation::ANALYSIS;
    let data = json!({"r1":"'); throw Error(); //"});
    assert_eq!(
        ANALYSIS.evaluate(
            "return [data.r1,typeof process,typeof fetch,typeof require,typeof std];",
            &data
        )?,
        json!([
            data["r1"],
            "undefined",
            "undefined",
            "undefined",
            "undefined"
        ])
    );
    ANALYSIS.evaluate("globalThis.test=3;return test;", &data)?;
    assert_eq!(ANALYSIS.evaluate("return typeof test", &data)?, "undefined");
    for body in [
        "while(true){}",
        "return 'z'.repeat(5000)",
        "return Array(1e8).fill(3)",
        "return undefined;",
    ] {
        assert!(ANALYSIS.evaluate(body, &data).is_err());
    }
    Ok(())
}

#[tokio::test]
#[ignore = "synthetic data with workstation inference"]
async fn workstation_memory_and_tools() -> Result<()> {
    let f = Fixture::new();
    let m = f.mock(vec![
        (
            TOOL,
            200,
            json!("Alertmanager at 09:15 MST: APDown upstairs"),
        ),
        (REPLY, 200, json!({})),
        (REPLY, 200, json!({})),
    ]);
    let mut a = f.open();
    a.model = Model::new(None, 768, true)?;
    assert!(a.model.ready().await);
    a.admit(
        event(
            "one",
            "ask",
            "Call get_active_alerts and name the affected device.",
        ),
        NOW,
    )?;
    a.tick(NOW, false).await?;
    drop(a);
    let mut a = f.open();
    a.model = Model::new(None, 768, true)?;
    a.admit(
        event(
            "two",
            "ask",
            "Which device did we discuss in the preceding turn? Use memory only.",
        ),
        NOW + 1,
    )?;
    a.tick(NOW + 1, false).await?;
    let calls = m.done();
    assert_eq!(calls[0]["name"], "get_active_alerts");
    for c in &calls[1..] {
        assert!(
            c["answer"]
                .as_str()
                .unwrap()
                .to_lowercase()
                .contains("upstairs")
        );
    }
    Ok(())
}

#[tokio::test]
async fn event_and_typing_http_contract() -> Result<()> {
    LocalSet::new().run_until(async{
        let f=Fixture::new();
        let a=Rc::new(f.open());
        let path=f.0.path().join("agent.sock");
        let runner=spawn_local({let a=a.clone();let path=path.clone();async move{serve(a,&path).await}});
        tokio::task::yield_now().await;
        let client=reqwest::Client::builder().no_proxy().unix_socket(path).timeout(Duration::from_secs(2)).build()?;
        let request=json!({"id":"$test","room":"!fixture","root":"$test","ts":now(),"kind":"ask","question":"Hello","thread":false,"role":"Console","console":true});
        for _ in 0..2{
            let response=client.post("http://localhost/event").json(&request).send().await?;
            assert_eq!(response.status(),202);
        }
        let rooms=client.get("http://localhost/typing").send().await?.json::<Vec<String>>().await?;
        assert_eq!(rooms,vec!["!fixture"]);
        assert_eq!(a.db.query_row("SELECT count(*) FROM jobs",[],|r|r.get::<_,i64>(0))?,1);
        let response=client.post("http://localhost/event").body("z".repeat(12001)).send().await?;
        assert_eq!(response.status(),400);
        runner.abort();
        Ok(())
    }).await
}

#[tokio::test]
async fn stopped_watch_never_posts_an_in_flight_result() -> Result<()> {
    let f = Fixture::new();
    let a = f.open();
    a.admit(event("w", "watch", "1h Check the link"), NOW)?;
    a.db.execute("UPDATE jobs SET answer=NULL", [])?;
    let listener = UnixListener::bind(f.socket())?;
    let cancel = async {
        let (stream, _) = listener.accept().await?;
        a.admit(
            Event {
                root: "$w".into(),
                thread: true,
                ..event("stop", "stop", "")
            },
            NOW + 1,
        )?;
        http1::Builder::new()
            .keep_alive(false)
            .serve_connection(
                TokioIo::new(stream),
                service_fn(|_req| async {
                    Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(
                        chat("should not send").to_string(),
                    ))))
                }),
            )
            .await?;
        Ok::<_, anyhow::Error>(())
    };
    let (done, cancelled) = tokio::join!(a.tick(NOW, false), cancel);
    cancelled?;
    assert!(done?);
    assert_eq!(a.next(NOW + 2, false)?.unwrap().kind, "stop");
    Ok(())
}

#[tokio::test]
async fn overlapping_workers_do_not_share_a_job_or_block_a_later_reply() -> Result<()> {
    let f = Fixture::new();
    let app = f.open();
    app.admit(ask("slow"), NOW)?;
    app.admit(ask("quick"), NOW + 1)?;
    assert!(agent_runtime::work::claim(&app.db, "$slow", NOW)?);
    assert!(!agent_runtime::work::claim(&app.db, "$slow", NOW)?);
    let mock = f.mock(vec![
        (CHAT, 200, chat("Quick answer")),
        (REPLY, 200, json!({})),
    ]);
    assert!(app.tick(NOW + 1, false).await?);
    assert!(!app.tick(NOW + 1, false).await?);
    assert_eq!(mock.done()[1]["id"], format!("$quick:{}", NOW + 1));
    drop(app);
    let recovered = f.open();
    assert_eq!(recovered.next(NOW + 2, false)?.unwrap().id, "$slow");
    Ok(())
}

#[tokio::test]
async fn failed_delivery_cools_down_without_changing_transaction_or_losing_answer() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        (CHAT, 200, chat("Ready")),
        (REPLY, 503, json!({})),
        (REPLY, 503, json!({})),
        (REPLY, 200, json!({})),
    ]);
    let app = f.open();
    app.admit(ask("slow"), NOW)?;
    assert!(app.tick(NOW, false).await.is_err());
    assert!(app.tick(NOW + 1, false).await.is_err());
    drop(app);
    let app = f.open();
    assert!(!app.tick(NOW + 15_000, false).await?);
    assert!(app.tick(NOW + 15_001, false).await?);
    let sent = mock.done();
    assert_eq!(sent[1], sent[2]);
    assert_eq!(sent[2], sent[3]);
    assert_eq!(
        app.db
            .query_row("SELECT count(*) FROM job_attempts", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    Ok(())
}

#[test]
fn schedules_recover_once_and_do_not_cross_threads() -> Result<()> {
    let fixture = Fixture::new();
    let app = fixture.open();
    answered(
        &app,
        event("report", "report", "1h show outages"),
        "scheduled",
    );
    answered(&app, event("remind", "remind", "10m review"), "scheduled");
    drop(app);
    let app = fixture.open();
    let t = NOW + 185 * MIN;
    let first = app.next(t, false)?.unwrap();
    assert_eq!(first.answer.as_deref(), Some("Reminder · review"));
    app.db
        .execute("UPDATE jobs SET done=1 WHERE id=?", [&first.id])?;
    let second = app.next(t, false)?.unwrap();
    assert_eq!(second.question, "show outages");
    assert!(second.meta.thread);
    assert_eq!(second.root, "$report");
    assert_eq!(
        app.db
            .query_row("SELECT due FROM schedule", [], |r| r.get::<_, i64>(0))?,
        NOW + 240 * MIN
    );
    let mut stop = event("stop", "stop", "");
    stop.root = "$report".into();
    answered(&app, stop, "stopped");
    assert!(app.next(t + 24 * 60 * MIN, false)?.is_none());
    Ok(())
}

#[tokio::test]
async fn summary_never_skips_a_pending_turn() -> Result<()> {
    let fixture = Fixture::new();
    let app = fixture.open();
    app.admit(ask("slow"), NOW)?;
    for n in 0..16 {
        answered(&app, ask(&format!("row{n}")), "done");
    }
    app.admit(ask("follow"), NOW)?;
    agent_runtime::work::claim(&app.db, "$slow", NOW)?;
    let follow = app.next(NOW, false)?.unwrap();
    let history = app
        .conversation(&follow)?
        .history(|| panic!("compaction crossed unfinished turn"))
        .await?;
    assert!(history.len() <= 20);
    app.db.execute(
        "UPDATE jobs SET done=1,answer='prior choice' WHERE id='$slow'",
        [],
    )?;
    let mock = fixture.mock(vec![(CHAT, 200, chat("summary of earlier choices"))]);
    app.conversation(&follow)?
        .history(|| Ok(app.model.clone()))
        .await?;
    let calls = mock.done();
    assert!(calls[0].to_string().contains("prior choice"));
    let hits = app
        .conversation(&follow)?
        .recall(r#"{"query":"choices"}"#)?;
    assert_eq!(hits["summaries"][0], "summary of earlier choices");
    Ok(())
}

#[tokio::test]
async fn two_tool_results_keep_their_dataset_numbers() -> Result<()> {
    let fixture = Fixture::new();
    let mut first = call("promql", json!({"query":"up"}));
    let mut second =
        call("logql", json!({"query":"{}"}))["choices"][0]["message"]["tool_calls"][0].clone();
    second["id"] = json!("other");
    first["choices"][0]["message"]["tool_calls"]
        .as_array_mut()
        .unwrap()
        .push(second);
    let mock = fixture.mock(vec![
        (CHAT, 200, first),
        ("/tool", 200, json!({"rows":[1]})),
        ("/tool", 200, json!({"rows":[2]})),
        (CHAT, 200, chat("done")),
        (REPLY, 200, json!({})),
    ]);
    let app = fixture.open();
    app.admit(ask("check"), NOW)?;
    app.tick(NOW, false).await?;
    let requests = mock.done();
    let turns = requests[3]["messages"].as_array().unwrap();
    assert!(
        turns[turns.len() - 2]["content"]
            .as_str()
            .unwrap()
            .contains("data.r1")
    );
    assert!(
        turns.last().unwrap()["content"]
            .as_str()
            .unwrap()
            .contains("data.r2")
    );
    Ok(())
}

#[tokio::test]
async fn dependency_breaker_skips_requests_until_recovery() -> Result<()> {
    let fixture = Fixture::new();
    let mock = fixture.mock(vec![(CHAT, 500, json!({})); 3]);
    let app = fixture.open();
    for _ in 0..3 {
        assert!(app.model.chat(&[], &[]).await.is_err());
    }
    let err = app.model.clone().chat(&[], &[]).await.unwrap_err();
    assert!(err.to_string().contains("cooling down"));
    mock.done();
    Ok(())
}

#[tokio::test]
async fn voice_transcript_is_a_question_and_not_a_management_command() -> Result<()> {
    let f = Fixture::new();
    let mock = f.mock(vec![
        ("/progress", 200, json!({"event":"$progress"})),
        ("/voice", 200, json!({"text":"!stop"})),
        (CHAT, 200, chat("Response")),
        (REPLY, 200, json!({})),
    ]);
    let app = f.open();
    app.admit(event("v", "voice", "mxc://faragao.net/audio"), NOW)?;
    assert!(app.tick(NOW, false).await?);
    let calls = mock.done();
    assert!(calls[2].to_string().contains("!stop"));
    assert!(!calls[2].to_string().contains("mxc://"));
    assert_eq!(calls[3]["edit"], "$progress");
    let mut feedback = event("f", "feedback", "👍");
    feedback.root = "$progress".into();
    app.admit(feedback, NOW)?;
    assert_eq!(
        app.db
            .query_row("SELECT reaction FROM feedback WHERE job='$v'", [], |r| {
                r.get::<_, String>(0)
            })?,
        "👍"
    );
    Ok(())
}

#[tokio::test]
async fn cancel_reaction_edits_only_the_original_progress() -> Result<()> {
    let f = Fixture::new();
    let a = f.open();
    let mock = f.mock(vec![(REPLY, 200, json!({}))]);
    a.admit(ask("pending"), NOW)?;
    a.db.execute("INSERT INTO progress VALUES('$pending','$notice')", [])?;
    let mut stop = event("react", "feedback", "🛑");
    stop.root = "$notice".into();
    a.admit(stop, NOW)?;
    a.tick(NOW, false).await?;
    assert!(a.next(NOW, false)?.is_none());
    let calls = mock.done();
    assert_eq!(calls[0]["answer"], "Cancelled.");
    assert_eq!(calls[0]["edit"], "$notice");
    assert_eq!(calls[0]["progress"], "$pending");
    Ok(())
}

#[tokio::test]
async fn incident_combines_sources_and_replays_bounded_evidence() -> Result<()> {
    let f = Fixture::new();
    let app = f.open();
    answered(
        &app,
        event("past", "card", "[RESOLVED:1] tala"),
        "Recovered",
    );
    app.admit(ask("fresh"), NOW)?;
    let j = app.next(NOW, false)?.unwrap();
    let rows = json!({"rows":[{"labels":{"device":"tala"},"samples":[["now","0.3"]]}]});
    let mock = f.mock(vec![
        ("/tool", 200, json!("tala alert")),
        ("/tool", 200, json!("configuration change")),
        ("/tool", 200, rows.clone()),
        ("/tool", 200, rows),
        ("/tool", 500, json!({})),
    ]);
    let c:agent_runtime::engine::Call=serde_json::from_value(call("investigate_incident",json!({"query":"tala"}))["choices"][0]["message"]["tool_calls"][0].clone())?;
    let out = investigation::Datasets::default()
        .lookup(&app, &j, &c)
        .await?;
    assert!(
        out["timeline_newest_first"]
            .as_str()
            .unwrap()
            .contains("Recovered")
    );
    assert_eq!(out["activation_drift"]["unavailable"], true);
    assert_eq!(out["investigation_leads"].as_array().unwrap().len(), 1);
    let calls = mock.done();
    for name in [
        "get_active_alerts",
        "get_recent_changes",
        "promql",
        "grafana",
    ] {
        assert!(calls.iter().any(|r| r["name"] == name));
    }
    drop(app);
    let app = f.open();
    assert_eq!(
        investigation::Datasets::default()
            .lookup(&app, &j, &c)
            .await?,
        out
    );
    Ok(())
}
