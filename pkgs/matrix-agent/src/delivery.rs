use super::{
    Network,
    answer::UNAVAILABLE,
    queue::{Job, MIN},
};
use agent_runtime::rich;
use anyhow::Result;
use rusqlite::params;
use serde_json::{Value, json};

fn payload(j: &Job, answer: &str) -> Value {
    // Keep the original delivery key across crashes and HTTP retries.
    let mut body = json!({"room":j.room,"root":j.root,"id":format!("{}:{}",j.id,j.due),
        "answer":answer,"thread":j.meta.thread || matches!(j.kind.as_str(),"watch"|"card"),
        "edit":if j.kind=="digest"{&j.root}else{""},"sources":j.meta.sources});
    if j.kind != "packages" {
        let (plain, html) = rich::render(answer, false);
        body["answer"] = json!(plain);
        body["formatted"] = json!(html);
        if body.to_string().len() > 32768 {
            body.as_object_mut().unwrap().remove("formatted");
        }
    }
    // A response near the bridge limit must not block every later job.
    if body.to_string().len() > 32768 || body["answer"].as_str().is_some_and(|s| s.len() > 16000) {
        body["answer"] = json!(answer.chars().take(3000).collect::<String>() + "…");
        body["formatted"] = json!("");
        while body.to_string().len() > 32768
            && body["sources"].as_array_mut().and_then(Vec::pop).is_some()
        {}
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
        let late = now - j.due > 5 * MIN;
        if background && late && j.answer.is_none() {
            self.finish(&j, now)?;
            return Ok(true);
        }
        if j.answer.is_none() {
            let answer = if late && j.kind != "watch" {
                "Question expired. Ask again for a fresh reading.".into()
            } else {
                match self.answer(&mut j, now).await {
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
        self.backend(
            "/reply",
            &payload(&j, j.answer.as_deref().unwrap_or(UNAVAILABLE)),
        )
        .await?;
        self.finish(&j, now)?;
        Ok(true)
    }
}
