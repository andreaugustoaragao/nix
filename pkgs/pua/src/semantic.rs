//! Bounded pilot. Keep the lexical index usable without the encoder.
use crate::archive::Hit;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use std::{env, time::Duration};

const DIM: usize = 1024;
const LIMIT: i64 = 20000;
const MODEL: &str = "qwen3-embedding-0.6b-q8-06507c7b";

pub(crate) async fn encode(prefix: &str, text: &str) -> Result<Vec<f32>> {
    let text = text.chars().take(450).collect::<String>();
    let input = if prefix == "query" {
        format!(
            "Instruct: Retrieve personal archive documents matching the question, in English or Portuguese.\nQuery: {text}"
        )
    } else {
        text
    };
    let (client, endpoint, token) = if let Ok(url) = env::var("PUA_MODEL_URL") {
        let base = url.trim_end_matches('/');
        ensure!(
            base.starts_with("http://") || base.starts_with("https://"),
            "invalid inference URL"
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(1400))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        (
            client,
            format!("{base}/v1/embeddings"),
            agent_runtime::model::read_token("PUA_MODEL_TOKEN_FILE")?,
        )
    } else {
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(1400))
            .redirect(reqwest::redirect::Policy::none());
        if let Ok(path) = env::var("PUA_EMBED_SOCKET") {
            builder = builder.unix_socket(path)
        } else {
            ensure!(env::var("PUA_EMBED_PILOT").as_deref() == Ok("1"))
        }
        (
            builder.build()?,
            "http://127.0.0.1:18972/v1/embeddings".into(),
            None,
        )
    };
    let mut req = client.post(endpoint).json(&json!({"input":input}));
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let res: serde_json::Value = req.send().await?.error_for_status()?.json().await?;
    let mut vector: Vec<f32> = serde_json::from_value(res["data"][0]["embedding"].clone())?;
    ensure!(vector.len() == DIM);
    let norm = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
    ensure!(norm.is_finite() && norm > 0.);
    for v in &mut vector {
        *v /= norm
    }
    Ok(vector)
}

pub async fn build(db: &Connection) -> Result<usize> {
    let n: i64 = db.query_row("SELECT count(*) FROM objects", [], |r| r.get(0))?;
    ensure!(n <= LIMIT, "pilot size exceeded");
    let mut total = 0;
    loop {
        let next:Option<(i64,String,String)>=db.query_row("SELECT id,hash,substr(body,1,450) FROM objects WHERE id>? AND NOT EXISTS(SELECT 1 FROM embeddings WHERE obj=objects.id AND model=?) ORDER BY id LIMIT 1",
 params![total,MODEL],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let Some((id, hash, body)) = next else { break };
        let bytes: Vec<u8> = encode("passage", &body)
            .await?
            .iter()
            .flat_map(|x| x.to_le_bytes())
            .collect();
        db.execute(
            "INSERT OR REPLACE INTO embeddings SELECT id,?,? FROM objects WHERE id=? AND hash=?",
            params![MODEL, bytes, id, hash],
        )?;
        total = id;
    }
    Ok(db.query_row(
        "SELECT count(*) FROM embeddings WHERE model=?",
        [MODEL],
        |r| r.get(0),
    )?)
}
pub async fn nearest(db: &Connection, q: &str) -> Result<Vec<Hit>> {
    let ready: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM embeddings WHERE model=?)",
        [MODEL],
        |r| r.get(0),
    )?;
    ensure!(ready);
    let vector = encode("query", q).await?;
    let mut stmt = db.prepare("SELECT obj,vector FROM embeddings WHERE model=? LIMIT ?")?;
    let mut rows = stmt.query(params![MODEL, LIMIT])?;
    let mut scores = vec![];
    while let Some(row) = rows.next()? {
        let bytes = row.get_ref(1)?.as_blob()?;
        ensure!(bytes.len() == 4 * DIM);
        let score = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .zip(&vector)
            .map(|(a, b)| f32::from_le_bytes(*a) * b)
            .sum::<f32>();
        scores.push((score, row.get::<_, i64>(0)?));
    }
    scores.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
    let mut hits = vec![];
    for (_, id) in scores.into_iter().take(4) {
        let h=db.query_row("SELECT p.source,p.original,p.kind,substr(o.body,1,450) FROM paths p JOIN objects o ON p.obj=o.id WHERE o.id=? LIMIT 1",
 [id],|r|Ok(Hit{source:r.get(0)?,original:r.get(1)?,kind:format!("semantic candidate · {}",r.get::<_,String>(2)?),excerpt:r.get(3)?}))?;
        hits.push(h)
    }
    Ok(hits)
}
