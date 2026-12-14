//! No JS bindings to Rust, system calls, network, credentials or the database.
//! The production runner gets one bounded JSON request over an inherited socket.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    time::{Duration, Instant},
};

const MAX: usize = 24 << 20;
const OUTPUT: usize = 12 << 10;

fn evaluate(code: &str, data: &Value) -> Result<Value> {
    ensure!(code.len() <= 7000);
    let rt = rquickjs::Runtime::new()?;
    rt.set_memory_limit(148 << 20);
    rt.set_max_stack_size(512 << 10);
    let start = Instant::now();
    rt.set_interrupt_handler(Some(Box::new(move || {
        start.elapsed() > Duration::from_millis(1800)
    })));
    let ctx = rquickjs::Context::full(&rt)?;
    let payload = serde_json::to_string(data)?;
    ensure!(payload.len() < MAX);
    let raw = ctx
        .with(|c| -> rquickjs::Result<String> {
            c.globals().set("__input", payload)?;
            c.eval(format!(
                r#""use strict";
    const {{notes,hits,events,outgoing,incoming,calendar,web,coverage}}=JSON.parse(__input);
    JSON.stringify((()=>{{
    {code}
    }})())"#
            ))
        })
        .map_err(|_| anyhow::anyhow!("execution failed"))?;
    ensure!(raw.len() <= OUTPUT);
    Ok(serde_json::from_str(&raw)?)
}
pub fn worker() -> Result<()> {
    let mut buf = Vec::new();
    std::io::stdin()
        .take((MAX + 1) as u64)
        .read_to_end(&mut buf)?;
    ensure!(buf.len() <= MAX);
    let input: Value = serde_json::from_slice(&buf)?;
    let response = match evaluate(input["code"].as_str().context("code")?, &input["data"]) {
        Ok(value) => json!({"value":value}),
        Err(_) => json!({"error":"execution rejected"}),
    };
    serde_json::to_writer(std::io::stdout(), &response)?;
    Ok(())
}
pub async fn execute(code: String, data: Value) -> Result<Value> {
    #[cfg(test)]
    if std::env::var_os("PUA_SANDBOX_SOCKET").is_none() {
        return evaluate(&code, &data);
    }
    let path = std::env::var("PUA_SANDBOX_SOCKET")?;
    tokio::task::spawn_blocking(move || -> Result<Value> {
        let bytes = serde_json::to_vec(&json!({"code":code,"data":data}))?;
        ensure!(bytes.len() < MAX);
        let mut socket = std::os::unix::net::UnixStream::connect(path)?;
        socket.set_read_timeout(Some(Duration::from_secs(10)))?;
        socket.set_write_timeout(Some(Duration::from_secs(5)))?;
        socket.write_all(&bytes)?;
        socket.shutdown(std::net::Shutdown::Write)?;
        let mut result = vec![];
        socket.take(OUTPUT as u64 + 128).read_to_end(&mut result)?;
        let reply: Value = serde_json::from_slice(&result)?;
        Ok(reply.get("value").context("response")?.clone())
    })
    .await?
}
#[test]
fn isolation_and_computation() {
    let input = json!({"events":[{"id":"a"},{"id":"a"},{"id":"b"}]});
    assert_eq!(
        evaluate("return new Set(events.map(e=>e.id)).size", &input).unwrap(),
        2
    );
    for code in [
        "return process.env",
        "return require('fs')",
        "return fetch('https://example.org')",
        "return std.open('/etc/passwd')",
        "return 'x'.repeat(99999999)",
        "while(true){}",
    ] {
        assert!(evaluate(code, &input).is_err());
    }
}
