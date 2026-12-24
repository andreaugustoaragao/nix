//! Matrix Ops owns authorization, state-changing commands and delivery.
//! This process accepts only local HTTP over the existing Unix socket.
mod answer;
mod delivery;
mod investigation;
mod probe;
mod queue;
#[cfg(test)]
mod tests;

use agent_runtime::model::{Model, bounded, read_token};
use anyhow::{Result, ensure};
use chrono::DateTime;
use chrono_tz::Tz;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use rusqlite::Connection;
use serde_json::Value;
use std::{
    convert::Infallible,
    env, fs,
    io::ErrorKind,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    rc::Rc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::UnixListener,
    sync::{Notify, Semaphore},
    task::{LocalSet, spawn_local},
    time::{sleep, timeout},
};

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

struct Network {
    db: Connection,
    model: Model,
    zone: Tz,
    tools: reqwest::Client,
    analysis: PathBuf,
    direct: Notify,
    notices: Notify,
}

impl Network {
    fn open(
        dir: Option<&Path>,
        model: Model,
        tools: &Path,
        analysis: PathBuf,
        zone: Tz,
    ) -> Result<Self> {
        let db = match dir {
            Some(dir) => Connection::open(dir.join("queue.sqlite"))?,
            None => Connection::open_in_memory()?,
        };
        queue::initialize(&db)?;
        let tools = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .unix_socket(tools.to_owned())
            .build()?;
        Ok(Self {
            db,
            model,
            zone,
            tools,
            analysis,
            direct: Notify::new(),
            notices: Notify::new(),
        })
    }

    fn local(&self, ms: i64) -> String {
        DateTime::from_timestamp_millis(ms)
            .map(|d| {
                d.with_timezone(&self.zone)
                    .format("%Y-%m-%d %H:%M:%S %Z")
                    .to_string()
            })
            .unwrap_or_else(|| "unknown".into())
    }

    async fn backend(&self, path: &str, payload: &Value) -> Result<String> {
        let r = self
            .tools
            .post(format!("http://localhost{path}"))
            .json(payload)
            .send()
            .await?;
        ensure!(r.status().is_success());
        Ok(String::from_utf8(bounded(r, 256 << 10).await?)?)
    }

    async fn request(&self, req: Request<Incoming>) -> Result<Response<Full<Bytes>>> {
        if req.method() == Method::GET && req.uri().path() == "/typing" {
            return Ok(Response::builder()
                .header("content-type", "application/json")
                .body(Full::new(Bytes::from(serde_json::to_vec(
                    &self.typing(now())?,
                )?)))?);
        }
        ensure!(req.method() == Method::POST && req.uri().path() == "/event");
        let buf = Limited::new(req.into_body(), 12000)
            .collect()
            .await
            .map_err(|_| anyhow::anyhow!("body rejected"))?
            .to_bytes();
        let event: queue::Event = serde_json::from_slice(&buf)?;
        let wake = if event.kind == "digest" {
            &self.notices
        } else {
            &self.direct
        };
        self.admit(event, now())?;
        wake.notify_one();
        Ok(Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Full::default())?)
    }

    async fn process(&self, background: bool) {
        let notify = if background {
            &self.notices
        } else {
            &self.direct
        };
        loop {
            let pause = match self.tick(now(), background).await {
                Ok(true) => continue,
                Ok(false) => Duration::from_secs(1),
                Err(_) => {
                    eprintln!("Matrix investigation queue unavailable, retrying");
                    Duration::from_secs(5)
                }
            };
            tokio::select! {_ = sleep(pause)=>(), _=notify.notified()=>()}
        }
    }
}

async fn serve(app: Rc<Network>, socket: &Path) -> Result<()> {
    if let Err(e) = fs::remove_file(socket)
        && e.kind() != ErrorKind::NotFound
    {
        return Err(e.into());
    }
    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o660))?;
    let permits = std::sync::Arc::new(Semaphore::new(24));
    let accept = async {
        loop {
            let permit = permits.clone().acquire_owned().await?;
            let (stream, _) = listener.accept().await?;
            let service = app.clone();
            spawn_local(async move {
                let _permit = permit;
                let conn = http1::Builder::new().keep_alive(false).serve_connection(
                    TokioIo::new(stream),
                    service_fn(move |req| {
                        let app = service.clone();
                        async move {
                            let response = app.request(req).await.unwrap_or_else(|_| {
                                let mut response = Response::new(Full::default());
                                *response.status_mut() = StatusCode::BAD_REQUEST;
                                response
                            });
                            Ok::<_, Infallible>(response)
                        }
                    }),
                );
                let _ = timeout(Duration::from_secs(5), conn).await;
            });
        }
    };
    tokio::select! {
        result=accept=>result,
        _=app.process(false)=>anyhow::bail!("interactive queue stopped"),
        _=app.process(false)=>anyhow::bail!("second interactive worker stopped"),
        _=app.process(true)=>anyhow::bail!("notification queue stopped"),
    }
}

fn path(key: &str, default: &str) -> PathBuf {
    env::var_os(key).map_or_else(|| PathBuf::from(default), PathBuf::from)
}

fn main() -> Result<()> {
    if env::args().nth(1).as_deref() == Some("sandbox") {
        return investigation::ANALYSIS.worker();
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    LocalSet::new().block_on(&runtime, async {
        let dir = path("STATE_DIRECTORY", "/var/lib/matrix-agent");
        let state = match env::args().nth(1).as_deref() {
            Some("check") => None,
            None => Some(dir.as_path()),
            _ => anyhow::bail!("expected check, sandbox or no arguments"),
        };
        let model = if let Ok(url) = env::var("MODEL_URL") {
            Model::with_http(url, read_token("MODEL_TOKEN_FILE")?, 768, true)?
        } else {
            Model::new(Some(&path("MODEL_SOCKET", "/run/matrix-model/model.sock")), 768, true)?
        };
        let app = Network::open(
            state,
            model,
            &path("TOOLS_SOCKET", "/run/matrix-ops/tools.sock"),
            path("ANALYSIS_SOCKET", "/run/matrix-analysis.sock"),
            env::var("TZ")
                .unwrap_or_else(|_| "America/Denver".into())
                .parse()?,
        )?;
        if state.is_none() {
            return probe::check(&app).await;
        }
        serve(
            Rc::new(app),
            &path("AGENT_SOCKET", "/run/matrix-agent/agent.sock"),
        )
        .await
    })
}
