use agent_runtime::sandbox::Sandbox;
use anyhow::Result;
use serde_json::Value;
use std::time::Duration;

const ARCHIVE: Sandbox = Sandbox {
    input: 24 << 20,
    output: 12 << 10,
    heap: 148 << 20,
    max_code: 7000,
    deadline: Duration::from_millis(1800),
    timeout: Duration::from_secs(10),
    bindings: "{notes,hits,events,outgoing,incoming,calendar,web,coverage}",
};

pub fn worker() -> Result<()> {
    ARCHIVE.worker()
}

pub async fn execute(code: String, data: Value) -> Result<Value> {
    #[cfg(test)]
    if std::env::var_os("PUA_SANDBOX_SOCKET").is_none() {
        return ARCHIVE.evaluate(&code, &data);
    }
    ARCHIVE
        .execute(std::env::var("PUA_SANDBOX_SOCKET")?.into(), code, data)
        .await
}

#[test]
fn isolation_and_computation() {
    let input = serde_json::json!({"events":[{"id":"a"},{"id":"a"},{"id":"b"}]});
    assert_eq!(
        ARCHIVE
            .evaluate("return new Set(events.map(e=>e.id)).size", &input)
            .unwrap(),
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
        assert!(ARCHIVE.evaluate(code, &input).is_err());
    }
}
