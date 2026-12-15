//! Only the local mode has access to these tools. Full datasets live for
//! the current turn and are reconstructed on replay, never stored in SQLite.
use super::{Network, queue::Job};
use agent_runtime::{
    engine::{Call, function},
    sandbox::Sandbox,
};
use anyhow::{Context, Result, ensure};
use rusqlite::params;
use serde_json::{Value, json};
use std::time::Duration;

const DOCS: &str = include_str!("../knowledge.md");
pub const ANALYSIS: Sandbox = Sandbox {
    input: 1 << 20,
    output: 4096,
    heap: 32 << 20,
    max_code: 6000,
    deadline: Duration::from_millis(400),
    timeout: Duration::from_secs(5),
    bindings: "data",
};

const QUERIES: &[(&str, &str)] = &[
    (
        "get_active_alerts",
        "Current Alertmanager alerts and netwatch findings. Use empty query.",
    ),
    (
        "get_device_health",
        "Live fleet scorecard and device ICMP reachability from maui. Empty query.",
    ),
    (
        "get_metric_history",
        "Last 24h and 7d ICMP success percentages and state changes by device. Empty query.",
    ),
    (
        "get_recent_changes",
        "Loki config, upgrade, backup matches over the last hour. Empty query.",
    ),
    (
        "search_logs",
        "Count Loki matches and show sample times in past 24h. Query is device then space then literal text, e.g. tamatoa link down.",
    ),
    (
        "get_network_topology",
        "Documented device links, VLANs and roles. Empty query.",
    ),
    (
        "search_network_docs",
        "Search curated network runbooks by a short keyword, e.g. DHCP or tala.",
    ),
    (
        "get_incident_history",
        "Search previous alert cards and investigations in this room for one keyword or empty query.",
    ),
    (
        "recall",
        "Search earlier delivered answers in this conversation by a short phrase. Previous answers can be stale.",
    ),
    (
        "grafana",
        "Read provisioned Grafana dashboards. Empty query lists dashboards. Search panels by title, metric, dashboard UID or UID/panelID. Use promql or logql for live values.",
    ),
];

pub fn tools() -> Vec<Value> {
    let mut tools: Vec<_> = QUERIES
        .iter()
        .map(|(name, description)| {
            function(
                name,
                description,
                json!({"query":{"type":"string"}}),
                "query",
            )
        })
        .collect();
    for (name, desc) in [
        (
            "promql",
            "Query Prometheus. Instant by default. Optional window up to 7d, up to 64 series.",
        ),
        (
            "logql",
            r#"Query fleet Loki. At most 25 recent redacted lines or use metric queries. Default window 1h, maximum 24h. Example: sum by (device) (count_over_time({device="maui"}[5m]))."#,
        ),
    ] {
        tools.push(function(name,&format!("{desc} Optional window (30m, 6h), offset (end this long ago, up to 30d), step (1m, default auto). Local timestamps and string values."),json!({"query":{"type":"string"},"window":{"type":"string"},"offset":{"type":"string"},"step":{"type":"string"}}),"query"));
    }
    tools.push(function("analyze","Run a JavaScript function body on full datasets from this turn. No I/O. Return a small JSON value, e.g. return data.r1.map(row=>[row.labels.device,Math.max(...row.samples.map(([time,v])=>Number(v)))]);",json!({"code":{"type":"string"}}),"code"));
    tools
}

#[derive(Default)]
pub struct Datasets(Vec<Value>);

impl Datasets {
    pub fn preview(&mut self, raw: &str) -> Result<Value> {
        ensure!(raw.len() <= 81920);
        let mut result: Value = serde_json::from_str(raw)?;
        if let Some(e) = result["error"].as_str() {
            return Ok(json!({"error":e.chars().take(240).collect::<String>()}));
        }
        let rows = result["rows"].take();
        let rows_ref = rows.as_array().context("invalid dataset")?;
        let mut preview = Vec::new();
        let mut size = 2;
        let mut omitted = false;
        for row in rows_ref {
            let mut item = row.clone();
            if let Some(samples) = row["samples"].as_array()
                && samples.len() > 5
            {
                item["sampleCount"] = json!(samples.len());
                item["samples"] = Value::Array(
                    samples[..2]
                        .iter()
                        .chain(&samples[samples.len() - 3..])
                        .cloned()
                        .collect(),
                );
                omitted = true;
            }
            size += item.to_string().len() + 1;
            if size > 3400 {
                omitted = true;
                break;
            }
            preview.push(item);
        }
        result["dataset"] = json!(format!("data.r{}", self.0.len() + 1));
        result["rowCount"] = json!(rows_ref.len());
        result["previewOnly"] = json!(omitted);
        result["rows"] = Value::Array(preview);
        self.0.push(rows);
        Ok(result)
    }

    pub async fn lookup(&mut self, app: &Network, job: &Job, call: &Call) -> Result<Value> {
        let name = call.function.name.as_str();
        let args: Value = serde_json::from_str(&call.function.arguments)?;
        if name == "analyze" {
            if self.0.is_empty() {
                return Ok(json!({"error":"Query grafana, promql or logql in this turn first."}));
            }
            let code = args["code"].as_str().context("code")?;
            let data = Value::Object(
                self.0
                    .iter()
                    .enumerate()
                    .map(|(i, v)| (format!("r{}", i + 1), v.clone()))
                    .collect(),
            );
            return ANALYSIS
                .execute(app.analysis.clone(), code.to_owned(), data)
                .await
                .map(|v| json!({"value":v}));
        }
        let query = args["query"].as_str().unwrap_or("");
        if matches!(name, "grafana" | "logql" | "promql") {
            let mut input = json!({"name":name,"query":query});
            for k in ["window", "offset", "step"] {
                if let Some(s) = args[k].as_str() {
                    input[k] = json!(s)
                }
            }
            ensure!(input.to_string().len() <= 8192);
            return self.preview(&app.backend("/tool", &input).await?);
        }
        let q = query.chars().take(100).collect::<String>();
        let text = match name {
            "recall" => return app.conversation(job)?.recall(&call.function.arguments),
            "get_network_topology" => DOCS.split("# Runbooks").next().unwrap_or("").to_string(),
            "search_network_docs" => {
                let found = DOCS
                    .lines()
                    .filter(|l| l.to_lowercase().contains(&q.to_lowercase()))
                    .collect::<Vec<_>>()
                    .join("\n");
                if found.is_empty() {
                    "No documented match".to_owned()
                } else {
                    found
                }
            }
            "get_incident_history" => app.incidents(job, &q)?,
            "get_active_alerts" | "get_device_health" | "get_metric_history"
            | "get_recent_changes" | "search_logs" => {
                app.backend("/tool", &json!({"name":name,"query":q}))
                    .await?
            }
            _ => anyhow::bail!("unsupported tool"),
        };
        Ok(Value::String(text.chars().take(4000).collect()))
    }
}

impl Network {
    fn incidents(&self, job: &Job, query: &str) -> Result<String> {
        // Only operational records are room-wide. Direct questions and
        // answers use the same reset and thread boundaries as normal recall.
        let mut stmt=self.db.prepare_cached("SELECT ts,kind,question,answer FROM jobs WHERE room=? AND id<>? AND done=1 AND kind IN ('card','digest','watch') AND ts>? AND ts<=? AND (instr(lower(question),lower(?)) OR instr(lower(answer),lower(?))) ORDER BY ts DESC LIMIT 12")?;
        let rows = stmt
            .query_map(
                params![
                    job.room,
                    job.id,
                    job.ts - 30 * 86_400_000,
                    job.ts,
                    query,
                    query
                ],
                |r| {
                    let answer = r.get::<_, Option<String>>(3)?.unwrap_or_default();
                    Ok(format!(
                        "{} {} {} {}",
                        self.local(r.get(0)?),
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        answer.chars().take(240).collect::<String>()
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(if rows.is_empty() {
            "No matching incidents in this room in the past 30 days".into()
        } else {
            rows.join("\n")
        })
    }
}
