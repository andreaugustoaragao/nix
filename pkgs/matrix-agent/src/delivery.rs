use super::{
    Network,
    answer::UNAVAILABLE,
    queue::{Job, MIN},
};
use agent_runtime::rich;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

fn payload(j: &Job, answer: &str) -> Value {
    const BROKER_REQUEST_BYTES: usize = 32768;
    const BROKER_ANSWER_BYTES: usize = 16000;
    const BROKER_HTML_BYTES: usize = 20000;
    const DIGEST_EDIT_CHARS: usize = 700;
    let mut body = json!({"room":j.room,"root":j.root,"id":format!("{}:{}",j.id,j.due),
        "answer":"","thread":j.meta.thread || matches!(j.kind.as_str(),"watch"|"card"),
        "edit":if j.kind=="digest"{&j.root}else{""},"sources":j.meta.sources});
    let (mut plain, html) = if j.kind == "packages" {
        (answer.to_owned(), String::new())
    } else {
        rich::render(answer, false)
    };
    let limit = if j.kind == "digest" {
        plain
            .char_indices()
            .nth(DIGEST_EDIT_CHARS)
            .map_or(BROKER_ANSWER_BYTES, |(i, _)| i)
    } else {
        BROKER_ANSWER_BYTES
    };
    let mut remaining = BROKER_REQUEST_BYTES.saturating_sub(body.to_string().len());
    while remaining < limit.min(plain.len())
        && body["sources"].as_array_mut().and_then(Vec::pop).is_some()
    {
        remaining = BROKER_REQUEST_BYTES.saturating_sub(body.to_string().len());
    }
    let complete = rich::fit_plain(&mut plain, limit, remaining);
    body["answer"] = Value::String(plain);
    if complete && !html.is_empty() && html.len() <= BROKER_HTML_BYTES {
        body["formatted"] = Value::String(html);
        if body.to_string().len() > BROKER_REQUEST_BYTES {
            body.as_object_mut().unwrap().remove("formatted");
        }
    }
    body
}

impl Network {
    fn finish(&self, j: &Job, now: i64) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        if j.until > now {
            tx.execute(
                "UPDATE jobs SET due=?,attempt=0,answer=NULL WHERE id=? AND done=0",
                params![j.until.min(now + 5 * MIN), j.id],
            )?;
        } else {
            tx.execute("UPDATE jobs SET done=1 WHERE id=?", [&j.id])?;
        }
        tx.execute("DELETE FROM plans WHERE id=?", [&j.id])?;
        tx.commit()?;
        Ok(())
    }

    pub async fn tick(&self, now: i64, background: bool) -> Result<bool> {
        let Some(mut j) = self.next(now, background)? else {
            return Ok(false);
        };
        if !agent_runtime::work::claim(&self.db, &j.id, now)? {
            return Ok(false);
        }
        let id = j.id.clone();
        let result = async {
            j.answer = self
                .db
                .query_row("SELECT answer FROM jobs WHERE id=?", [&id], |r| {
                    r.get::<_, Option<String>>(0)
                })?
                .or(j.answer);
            self.run_job(j, now, background).await
        }
        .await;
        agent_runtime::work::release(&self.db, &id, result.is_ok())?;
        result
    }

    fn receipt(&self, job: &str, body: &str) -> Result<()> {
        if let Ok(v) = serde_json::from_str::<Value>(body)
            && let Some(id) = v["event"].as_str()
            && id.starts_with('$')
            && id.len() <= 255
        {
            self.db.execute(
                "INSERT OR IGNORE INTO progress VALUES(?,?)",
                params![job, id],
            )?;
        }
        Ok(())
    }

    async fn progress(&self, job: &str, room: &str, root: &str, thread: bool) -> Result<()> {
        if self.db.query_row("SELECT done=0 AND NOT EXISTS(SELECT 1 FROM progress WHERE job=?1) FROM jobs WHERE id=?1",[job],|r|r.get::<_,bool>(0))?{
            let body=self.backend("/progress",&json!({"id":job,"room":room,"root":root,"thread":thread})).await?;
            self.receipt(job, &body)?;
            self.db.execute("UPDATE jobs SET done=2 WHERE id=? AND done=2",[job])?;
        }
        Ok(())
    }

    async fn investigate(&self, j: &mut Job, now: i64) -> Result<Option<String>> {
        if !matches!(j.kind.as_str(), "ask" | "changes" | "spoken") {
            return self.answer(j, now).await;
        }
        let (id, room, root, thread) =
            (j.id.clone(), j.room.clone(), j.root.clone(), j.meta.thread);
        let answer = self.answer(j, now);
        tokio::pin!(answer);
        tokio::select! {
            r=&mut answer=>r,
            _=tokio::time::sleep(std::time::Duration::from_millis(1100))=>{
                let _=self.progress(&id,&room,&root,thread).await;
                answer.await
            }
        }
    }

    async fn run_job(&self, mut j: Job, now: i64, background: bool) -> Result<bool> {
        let late = now - j.due > 5 * MIN;
        if background && late && j.answer.is_none() {
            self.finish(&j, now)?;
            return Ok(true);
        }
        if j.kind == "voice" && j.answer.is_none() {
            let _ = self.progress(&j.id, &j.room, &j.root, j.meta.thread).await;
            let transcript = async {
                let r = self
                    .tools
                    .post("http://localhost/voice")
                    .json(&json!({"audio":j.question}))
                    .timeout(std::time::Duration::from_secs(60))
                    .send()
                    .await?
                    .error_for_status()?;
                let v: Value =
                    serde_json::from_slice(&agent_runtime::model::bounded(r, 8192).await?)?;
                let text = v["text"].as_str().unwrap_or_default().trim();
                anyhow::ensure!(!text.is_empty() && text.len() <= 4096);
                Ok::<_, anyhow::Error>(text.to_owned())
            }
            .await;
            match transcript {
                Ok(text) => {
                    j.kind = "spoken".into();
                    j.question = text;
                }
                Err(_) => j.answer = Some(
                    "Unable to transcribe. Please send a voice note up to two minutes and 2 MiB."
                        .into(),
                ),
            }
            if self.db.execute(
                "UPDATE jobs SET question=?,kind=?,answer=? WHERE id=? AND done=0",
                params![j.question, j.kind, j.answer, j.id],
            )? == 0
            {
                return Ok(true);
            }
        }
        if j.answer.is_none() {
            let answer = if late && j.kind != "watch" {
                "Question expired. Ask again for a fresh reading.".into()
            } else {
                match self.investigate(&mut j, now).await {
                    Ok(Some(text)) => text,
                    Ok(None) => return Ok(true),
                    Err(_) if j.attempt == 0 && !late => {
                        self.db.execute(
                            "UPDATE jobs SET attempt=1,due=? WHERE id=? AND done=0",
                            params![now + 15000, j.id],
                        )?;
                        return Ok(true);
                    }
                    Err(_) if background => {
                        self.finish(&j, now)?;
                        return Ok(true);
                    }
                    Err(_) => UNAVAILABLE.to_owned(),
                }
            };
            self.db.execute(
                "UPDATE jobs SET answer=?,meta=? WHERE id=? AND done=0",
                params![answer, serde_json::to_string(&j.meta)?, j.id],
            )?;
            j.answer = Some(answer);
        }
        // A watch may have been stopped while waiting for inference.
        if !self
            .db
            .query_row("SELECT done=0 FROM jobs WHERE id=?", [&j.id], |r| {
                r.get::<_, bool>(0)
            })?
        {
            return Ok(true);
        }
        let mut message = payload(&j, j.answer.as_deref().unwrap_or(UNAVAILABLE));
        let original = j.id.strip_prefix("cancelled:").unwrap_or(&j.id);
        let direct = matches!(
            j.kind.as_str(),
            "ask" | "changes" | "voice" | "spoken" | "cancelled"
        );
        if direct
            && let Some(event) = self
                .db
                .query_row("SELECT event FROM progress WHERE job=?", [original], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
        {
            message["edit"] = json!(event);
            message["progress"] = json!(original);
        }
        let result = self.backend("/reply", &message).await?;
        if direct {
            self.receipt(&j.id, &result)?;
        }
        self.finish(&j, now)?;
        Ok(true)
    }
}
