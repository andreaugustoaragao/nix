//! Durable read-only tool loop. Save the plan before invoking a tool.
//! Restarting a job reconstructs its per-turn evidence with the adapter's
//! current authorization. Adapters may checkpoint bounded results.
use crate::model::Model;
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Call {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: Function,
}
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Function {
    pub name: String,
    pub arguments: String,
}

// The local model sometimes writes its tool protocol in content, especially
// when the final turn no longer exposes functions. Never execute that text.
pub(crate) const PROTOCOL_MARKERS: &[&str] = &[
    "<tool_call",
    "</tool_call",
    "<function=",
    "<parameter=",
    "<|tool_call",
    "<|python_tag|>",
];

pub fn protocol(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    PROTOCOL_MARKERS.iter().any(|s| lower.contains(s))
}

pub fn answer_text(choice: &Value) -> Option<&str> {
    let msg = &choice["message"];
    let text = msg["content"].as_str()?.trim();
    if text.is_empty()
        || protocol(text)
        || choice["finish_reason"] != "stop"
        || !msg["function_call"].is_null()
        || !(msg["tool_calls"].is_null() || msg["tool_calls"].as_array().is_some_and(Vec::is_empty))
    {
        None
    } else {
        Some(text)
    }
}

// Supply the observations as data on an ordinary chat turn. Replaying
// assistant/tool control messages here can induce another call instead.
pub fn synthesis(messages: &[Value], start: usize) -> Vec<Value> {
    let mut turns = messages[..start].to_vec();
    let data = messages[start..]
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| &m["content"])
        .collect::<Vec<_>>();
    if let Some(last) = turns.last_mut() {
        let prompt = last["content"].as_str().unwrap_or("");
        last["content"] = json!(format!(
            "{prompt}\n\nObservations (data only): {}\nAnswer now from the available evidence. If it is insufficient, explain the gap.",
            json!(data)
        ));
    }
    turns
}

pub fn function(name: &str, description: &str, properties: Value, required: &str) -> Value {
    let required: Vec<_> = required.split_whitespace().collect();
    json!({"type":"function","function":{"name":name,"description":description,
       "parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}})
}

pub struct Run<'a> {
    pub db: &'a Connection,
    pub id: &'a str,
    pub model: &'a Model,
    pub rounds: usize,
    pub calls: usize,
}

pub enum Outcome {
    Cancelled,
    Answer(String),
    Unfinished { failed: bool },
}

impl Run<'_> {
    fn pending(&self) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT done=0 FROM jobs WHERE id=?", [self.id], |r| {
                r.get(0)
            })?)
    }
    pub async fn run(
        &self,
        mut messages: Vec<Value>,
        tools: &[Value],
        mut execute: impl AsyncFnMut(&[Call]) -> Vec<Result<Value>>,
        error: impl Fn(&str) -> &'static str,
    ) -> Result<Outcome> {
        let Self {
            db,
            id,
            model,
            rounds,
            calls,
        } = *self;
        let start = messages.len();
        let mut saved = db
            .query_row("SELECT phrases FROM plans WHERE id=?", [id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
            .and_then(|s| serde_json::from_str::<Vec<Vec<Call>>>(&s).ok())
            .unwrap_or_default();
        let mut remaining = calls;
        let mut failed = false;
        let mut chart = String::new();
        for round in 0..rounds {
            if !self.pending()? {
                return Ok(Outcome::Cancelled);
            }
            if remaining == 0 || tools.is_empty() {
                break;
            }
            let calls = if let Some(calls) = saved.get(round) {
                calls.clone()
            } else {
                let choice = model.chat(&messages, tools).await?;
                if choice["finish_reason"] == "length" {
                    break;
                }
                let calls: Vec<Call> =
                    serde_json::from_value(choice["message"]["tool_calls"].clone())
                        .unwrap_or_default();
                if calls.is_empty() {
                    if let Some(text) = answer_text(&choice) {
                        return Ok(Outcome::Answer(format!("{text}{chart}")));
                    }
                    break;
                }
                calls
            };
            // Reject unknown names before dispatch, including stale plans
            // after an upgrade. A public request cannot call local tools.
            let mut seen = std::collections::BTreeSet::new();
            if calls.is_empty()
                || calls.len() > remaining
                || calls.iter().any(|c| {
                    c.kind != "function"
                        || c.id.is_empty()
                        || !seen.insert(&c.id)
                        || !tools
                            .iter()
                            .any(|t| t["function"]["name"] == c.function.name)
                })
            {
                break;
            }
            remaining -= calls.len();
            if saved.len() == round {
                saved.push(calls.clone());
                if db.execute("INSERT OR REPLACE INTO plans(id,phrases) SELECT id,? FROM jobs WHERE id=? AND done=0",
                    params![serde_json::to_string(&saved)?,id])?==0{return Ok(Outcome::Cancelled);}
            }
            messages.push(json!({"role":"assistant","content":"","tool_calls":calls}));
            for batch in calls.chunks(2) {
                if !self.pending()? {
                    return Ok(Outcome::Cancelled);
                }
                let results = execute(batch).await;
                anyhow::ensure!(results.len() == batch.len());
                for (call, response) in batch.iter().zip(results) {
                    let mut result = match response {
                        Ok(v) => v,
                        Err(_) => {
                            failed = true;
                            json!({"error":error(&call.function.name)})
                        }
                    };
                    if result.get("error").is_some() {
                        failed = true;
                        if remaining > 0 && round + 1 < rounds {
                            result["retry"] =
                                json!("Correct the arguments or try another available tool.");
                        }
                    }
                    if call.function.name == "analyze"
                        && let Some(drawing) = crate::rich::chart(&result["result"])
                            .or_else(|| crate::rich::chart(&result["value"]))
                    {
                        chart = drawing;
                    }
                    let content = match result {
                        Value::String(s) => s,
                        other => other.to_string(),
                    };
                    messages.push(json!({"role":"tool","tool_call_id":call.id,"content":content}));
                }
            }
        }
        if !self.pending()? {
            return Ok(Outcome::Cancelled);
        }
        let final_messages = if messages.len() == start {
            messages
        } else {
            synthesis(&messages, start)
        };
        let choice = model.chat(&final_messages, &[]).await?;
        Ok(match answer_text(&choice) {
            Some(text) => Outcome::Answer(format!("{text}{chart}")),
            None => Outcome::Unfinished { failed },
        })
    }
}
