//! Read-only rollout probe. No delivery loop, production queue or Matrix send.
//! Query only fleet aggregates and print pass indicators, never tool data.
use super::{Network, investigation::Datasets, queue::Event};
use agent_runtime::engine::{Call, Function};
use anyhow::{Result, ensure};
use serde_json::json;

pub async fn check(app: &Network) -> Result<()> {
    let now = super::now();
    ensure!(app.model.ready().await, "model unavailable");
    app.admit(Event{
        room:"!local:example.test".into(),root:"$fixture".into(),id:"$fixture".into(),
        kind:"ask".into(),question:"Use grafana with an empty query and state the number of dashboards in one short sentence.".into(),
        role:"Console".into(),console:true,thread:false,ts:now
    },now)?;
    let mut j = app
        .next(now, false)?
        .ok_or_else(|| anyhow::anyhow!("missing synthetic turn"))?;
    let mut data = Datasets::default();
    for (name, args) in [
        ("grafana", json!({"query":""})),
        ("promql", json!({"query":"count(up)"})),
        (
            "logql",
            json!({"query":r#"sum(count_over_time({device="maui"}[30m]))"#,"window":"30m","step":"5m"}),
        ),
        (
            "analyze",
            json!({"code":"return data.r1.length > 0 && data.r2.length > 0 && Array.isArray(data.r3);"}),
        ),
    ] {
        let c = Call {
            id: "probe".into(),
            kind: "function".into(),
            function: Function {
                name: name.into(),
                arguments: args.to_string(),
            },
        };
        let output = data.lookup(app, &j, &c).await?;
        ensure!(
            output.get("error").is_none()
                && if name == "analyze" {
                    output["value"] == true
                } else {
                    output["rows"].is_array()
                },
            "{name} probe failed"
        );
        println!("{name} ok");
    }
    let text = app.answer(&mut j, now).await?.unwrap_or_default();
    let plans: String =
        app.db
            .query_row("SELECT phrases FROM plans WHERE id='$fixture'", [], |r| {
                r.get(0)
            })?;
    ensure!(
        plans.contains("\"grafana\"")
            && !text.is_empty()
            && text != super::answer::UNAVAILABLE
            && !agent_runtime::engine::protocol(&text),
        "model investigation failed"
    );
    println!("model tool call and final answer ok");
    Ok(())
}
