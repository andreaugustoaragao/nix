//! One request per systemd-activated worker. Select the resource profile in
//! the executable, never from the requesting model or the socket payload.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    path::PathBuf,
    time::{Duration, Instant},
};

#[derive(Clone, Copy)]
pub struct Sandbox {
    pub input: usize,
    pub output: usize,
    pub heap: usize,
    pub max_code: usize,
    pub deadline: Duration,
    pub timeout: Duration,
    pub bindings: &'static str,
}

impl Sandbox {
    // Used by the worker and synthetic tests only.
    pub fn evaluate(self, code: &str, data: &Value) -> Result<Value> {
        ensure!(code.len() <= self.max_code && data.is_object());
        let rt = rquickjs::Runtime::new()?;
        rt.set_memory_limit(self.heap);
        rt.set_max_stack_size(512 << 10);
        let start = Instant::now();
        rt.set_interrupt_handler(Some(Box::new(move || start.elapsed() > self.deadline)));
        let ctx = rquickjs::Context::full(&rt)?;
        let payload = serde_json::to_string(data)?;
        ensure!(payload.len() <= self.input);
        let raw = ctx
            .with(|c| -> rquickjs::Result<String> {
                c.globals().set("__input", payload)?;
                c.eval(format!(
                    r#""use strict";
                const {} = JSON.parse(__input);
                JSON.stringify((()=>{{
                    {code}
                }})())"#,
                    self.bindings
                ))
            })
            .map_err(|_| anyhow::anyhow!("execution failed"))?;
        ensure!(raw.len() <= self.output);
        Ok(serde_json::from_str(&raw)?)
    }

    pub fn worker(self) -> Result<()> {
        let mut buf = Vec::new();
        std::io::stdin()
            .take(self.input as u64 + 1)
            .read_to_end(&mut buf)?;
        ensure!(buf.len() <= self.input);
        let input: Value = serde_json::from_slice(&buf)?;
        let response = match self.evaluate(input["code"].as_str().context("code")?, &input["data"])
        {
            Ok(v) => json!({"value":v}),
            Err(_) => json!({"error":"execution rejected"}),
        };
        serde_json::to_writer(std::io::stdout(), &response)?;
        Ok(())
    }

    pub async fn execute(self, path: PathBuf, code: String, data: Value) -> Result<Value> {
        ensure!(code.len() <= self.max_code);
        tokio::task::spawn_blocking(move || -> Result<Value> {
            let bytes = serde_json::to_vec(&json!({"code":code,"data":data}))?;
            ensure!(bytes.len() <= self.input);
            let mut socket = std::os::unix::net::UnixStream::connect(path)?;
            socket.set_read_timeout(Some(self.timeout))?;
            socket.set_write_timeout(Some(Duration::from_secs(5)))?;
            socket.write_all(&bytes)?;
            socket.shutdown(std::net::Shutdown::Write)?;
            let mut result = vec![];
            socket
                .take(self.output as u64 + 128)
                .read_to_end(&mut result)?;
            let mut reply: Value = serde_json::from_slice(&result)?;
            Ok(reply.get_mut("value").context("response")?.take())
        })
        .await?
    }
}
