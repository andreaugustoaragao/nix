use crate::{
    agent::{self, Job},
    archive, media,
};
use anyhow::{Context, Result, ensure};
use matrix_sdk::{
    Client, Room, RoomMemberships, RoomState,
    authentication::matrix::MatrixSession,
    config::SyncSettings,
    deserialized_responses::{EncryptionInfo, VerificationState},
    ruma::{
        OwnedRoomId, UserId,
        api::client::{membership::joined_members, room::get_room_event},
        events::room::message::{MessageType, OriginalSyncRoomMessageEvent, Relation},
        user_id,
    },
};
use matrix_sdk_crypto::CollectStrategy;
use rusqlite::{Connection, OptionalExtension, params};
use std::{env, fs, path::PathBuf, sync::Arc, time::Duration};

// The encrypted session selects one exact pair. Never accept the owner
// from one homeserver in a room on the other during migration.
fn identities(bot: &str) -> Result<(&'static UserId, &'static UserId)> {
    match bot {
        "@pua-archive:faragao.net" => Ok((
            user_id!("@pua-archive:faragao.net"),
            user_id!("@andre:faragao.net"),
        )),
        "@pua-archive:matrix.faragao.net" => Ok((
            user_id!("@pua-archive:matrix.faragao.net"),
            user_id!("@andre:matrix.faragao.net"),
        )),
        _ => anyhow::bail!("unexpected archive account"),
    }
}

struct Policy {
    bot: &'static UserId,
    owner: &'static UserId,
    room: OwnedRoomId,
    pin: String,
    dir: PathBuf,
    key: String,
}
impl Policy {
    fn db(&self) -> Result<Connection> {
        let db = archive::open(&self.dir.join("archive.db"), &self.key)?;
        if crate::catalog::attach(&db, &self.dir).is_err() {
            let _ = db.execute_batch("DETACH DATABASE catalog");
            eprintln!("File catalog unavailable");
        }
        Ok(db)
    }
    async fn authorize(&self, client: &Client, device: &str) -> Result<Room> {
        let room = client.get_room(&self.room).context("room")?;
        ensure!(
            room.state() == RoomState::Joined
                && room.latest_encryption_state().await?.is_encrypted()
        );
        let owner = self.owner;
        let identity = client
            .encryption()
            .get_user_identity(owner)
            .await?
            .context("identity")?;
        ensure!(
            identity.is_verified()
                && identity
                    .master_key()
                    .get_first_key()
                    .map(|k| k.to_base64())
                    .as_ref()
                    == Some(&self.pin)
        );
        let d = client
            .encryption()
            .get_device(owner, device.into())
            .await?
            .context("device")?;
        ensure!(d.is_verified_with_cross_signing() && !d.is_deleted());
        ensure!(
            room.members(RoomMemberships::JOIN | RoomMemberships::INVITE)
                .await?
                .len()
                == 2
        );
        let joined = client
            .send(joined_members::v3::Request::new(self.room.clone()))
            .await?
            .joined;
        ensure!(joined.len() == 2 && joined.contains_key(owner) && joined.contains_key(self.bot));
        Ok(room)
    }
}

async fn receive(
    ev: OriginalSyncRoomMessageEvent,
    room: Room,
    info: Option<EncryptionInfo>,
    p: Arc<Policy>,
) -> Result<()> {
    if room.room_id() != p.room || ev.sender.as_str() != p.owner.as_str() {
        return Ok(());
    }
    let Some(info) = info else { return Ok(()) };
    ensure!(
        info.sender == ev.sender && matches!(info.verification_state, VerificationState::Verified)
    );
    let device = info.sender_device.context("device")?.to_string();
    let thread = match ev.content.relates_to {
        Some(Relation::Thread(t)) => t.event_id.to_string(),
        Some(Relation::Replacement(_)) => return Ok(()),
        _ => p.room.to_string(),
    };
    let (question, audio) = match ev.content.msgtype {
        MessageType::Text(msg) => (msg.body, None),
        MessageType::Audio(audio) => {
            let raw = serde_json::to_string(&audio)?;
            ensure!(raw.len() <= 8192);
            ("!voice".to_owned(), Some(raw))
        }
        _ => return Ok(()),
    };
    let asked = u64::from(ev.origin_server_ts.get()) as i64 / 1000;
    if !(0..=300).contains(&(agent::now() - asked)) {
        return Ok(());
    }
    let r = p.authorize(&room.client(), &device).await?;
    let job = Job {
        id: ev.event_id.to_string(),
        thread,
        asked,
        question,
        device,
        answer: None,
    };
    let mut db = p.db()?;
    if job.question.trim() == "!status" {
        archive::activate(&mut db, &p.dir, &p.key)?;
    }
    if if let Some(audio) = audio {
        agent::admit_message(&db, &job, Some(&audio))?
    } else {
        agent::admit(&db, &job)?
    } {
        let _ = r.typing_notice(true).await;
    }
    Ok(())
}
async fn transcribe(client: &Client, db: &Connection, job: &Job) -> Result<String> {
    use matrix_sdk::ruma::events::room::message::AudioMessageEventContent;
    let raw: String = db.query_row("SELECT content FROM voice WHERE job=?", [&job.id], |r| {
        r.get(0)
    })?;
    let content: AudioMessageEventContent = serde_json::from_str(&raw)?;
    let info = content.info.as_ref().context("audio metadata")?;
    ensure!(
        info.size.is_some_and(|n| u64::from(n) <= 2 << 20)
            && info.duration.is_none_or(|d| d <= Duration::from_secs(120))
    );
    let data = client
        .media()
        .get_file(&content, false)
        .await?
        .context("audio download")?;
    ensure!(data.len() <= 2 << 20);
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .unix_socket(env::var("PUA_MODEL_SOCKET")?)
        .timeout(Duration::from_secs(62))
        .build()?
        .post("http://localhost/v1/voice")
        .body(data)
        .send()
        .await?
        .error_for_status()?;
    let value: serde_json::Value =
        serde_json::from_slice(&agent_runtime::model::bounded(response, 8192).await?)?;
    let transcript = value["text"].as_str().context("speech unavailable")?.trim();
    ensure!(!transcript.is_empty() && transcript.len() <= 4096);
    Ok(format!("!deep {transcript}"))
}

async fn reaction(
    ev: matrix_sdk::ruma::events::reaction::OriginalSyncReactionEvent,
    room: Room,
    info: Option<EncryptionInfo>,
    p: Arc<Policy>,
) -> Result<()> {
    if ev.sender != p.owner
        || room.room_id() != p.room
        || !(0..=300).contains(&(agent::now() - u64::from(ev.origin_server_ts.get()) as i64 / 1000))
    {
        return Ok(());
    }
    let info = info.context("encrypted reaction")?;
    ensure!(
        info.sender == ev.sender && matches!(info.verification_state, VerificationState::Verified)
    );
    p.authorize(
        &room.client(),
        info.sender_device.context("device")?.as_str(),
    )
    .await?;
    let db = p.db()?;
    let reaction = ev.content.relates_to;
    if let Some(job)=db.query_row("SELECT job FROM progress WHERE event=?1 UNION SELECT job FROM replies WHERE event=?1 UNION SELECT job FROM media WHERE event=?1",[reaction.event_id.as_str()],|r|r.get::<_,String>(0)).optional()?{
        agent_runtime::work::feedback(&db,&job,&reaction.key)?;
    }
    Ok(())
}

fn retrieve(ssh: String, hash: String) -> Result<Vec<u8>> {
    use std::{
        io::{Read, Write},
        process::{Command, Stdio},
    };
    ensure!(hash.len() == 64 && hex::decode(&hash).is_ok());
    let mut child = Command::new(ssh)
        .env_clear()
        .args([
            "-T",
            "-F",
            "/dev/null",
            "-oBatchMode=yes",
            "-oIdentitiesOnly=yes",
            "-oStrictHostKeyChecking=yes",
            "-oUpdateHostKeys=no",
            "-oConnectTimeout=10",
            "-oServerAliveInterval=10",
            "-oServerAliveCountMax=2",
            "-oUserKnownHostsFile=/var/lib/pua/maui.known_hosts",
            "-i",
            "/var/lib/pua/maui_read",
            "adm@192.168.40.3",
            "deliver",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut bytes = Vec::new();
    let result = (|| -> Result<()> {
        child
            .stdin
            .take()
            .context("stdin")?
            .write_all(hash.as_bytes())?;
        child
            .stdout
            .take()
            .context("stdout")?
            .take((18 << 20) + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 18 << 20);
        Ok(())
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    result?;
    ensure!(status.success() && archive::digest(&bytes) == hash);
    Ok(bytes)
}

pub(crate) async fn original(db: &Connection, prefix: &str) -> Result<(String, Vec<u8>)> {
    let (hash, source) = crate::catalog::resolve(db, prefix)?;
    let name = std::path::Path::new(&source)
        .file_name()
        .context("file")?
        .to_string_lossy()
        .to_string();
    if let Some(data) = db
        .query_row("SELECT body FROM originals WHERE hash=?", [&hash], |r| {
            r.get::<_, Vec<u8>>(0)
        })
        .optional()?
    {
        ensure!(data.len() <= 2 << 20 && archive::digest(&data) == hash);
        return Ok((name, data));
    }
    if let Ok(ssh) = env::var("PUA_ARCHIVE_SSH") {
        let data = tokio::task::spawn_blocking(move || retrieve(ssh, hash)).await??;
        return Ok((name, data));
    }
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .unix_socket(env::var("PUA_ARCHIVE_SOCKET")?)
        .timeout(Duration::from_secs(90))
        .build()?;
    let mut response = http
        .post("http://localhost/original")
        .body(hash.clone())
        .send()
        .await?
        .error_for_status()?;
    let mut data = vec![];
    while let Some(bytes) = response.chunk().await? {
        ensure!(data.len() + bytes.len() <= 18 << 20);
        data.extend_from_slice(&bytes);
    }
    ensure!(archive::digest(&data) == hash);
    Ok((name, data))
}
async fn deliver(
    client: &Client,
    p: &Policy,
    db: &Connection,
    job: &Job,
) -> Result<Vec<media::Item>> {
    let mut items = media::items(db, job)?;
    for item in &mut items {
        if item.event.is_some() || !(0..=300).contains(&(agent::now() - job.asked)) {
            continue;
        }
        let (name, data) = if let Some(generated) = crate::collection::staged(db, job, &item.hash)?
        {
            generated
        } else if let Ok(original) = original(db, &item.hash[..16]).await {
            original
        } else {
            continue;
        };
        if archive::digest(&data) != item.hash {
            continue;
        }
        let room = p.authorize(client, &job.device).await?;
        let active: bool = db.query_row(
            "SELECT done=0 AND unixepoch()-asked BETWEEN 0 AND 300 FROM jobs WHERE id=?",
            [&job.id],
            |r| r.get(0),
        )?;
        if !active {
            break;
        }
        let (mime, cfg) = media::attachment(&p.room, job, &item.hash, &data, false)?;
        let sent = match room.send_attachment(name.clone(), &mime, data, cfg).await {
            Ok(sent) => sent,
            Err(_) => {
                eprintln!("Pua attachment unavailable");
                continue;
            }
        };
        db.execute(
            "UPDATE media SET event=?,name=? WHERE job=? AND hash=?",
            params![sent.event_id.as_str(), name, job.id, item.hash],
        )?;
        item.event = Some(sent.event_id);
        item.name = Some(name);
    }
    Ok(items)
}
async fn progress(client: &Client, p: &Policy, db: &Connection, job: &Job) -> Result<()> {
    if job.id.starts_with("notice:")
        || job.answer.is_some()
        || agent::now() - job.asked > 300
        || media::progress_event(db, job)?.is_some()
    {
        return Ok(());
    }
    let room = p.authorize(client, &job.device).await?;
    if !db.query_row("SELECT done=0 FROM jobs WHERE id=?", [&job.id], |r| {
        r.get::<_, bool>(0)
    })? {
        return Ok(());
    }
    let mut body = crate::rich::message("Working on this… React with 🛑 to cancel.");
    body.relates_to = Some(media::relation(&p.room, job)?);
    let txn = archive::digest(format!("progress:{}", job.id));
    let sent = room.send(body).with_transaction_id(txn.into()).await?;
    db.execute(
        "INSERT OR IGNORE INTO progress VALUES(?,?)",
        params![job.id, sent.response.event_id.as_str()],
    )?;
    db.execute("UPDATE jobs SET done=2 WHERE id=? AND done=2", [&job.id])?;
    Ok(())
}

async fn process(client: &Client, p: &Policy, db: &Connection, job: &Job) -> Result<()> {
    let _ = p.authorize(client, &job.device).await?;
    let answer = if let Some(saved) = &job.answer {
        saved.clone()
    } else if let Some(prefix) = job.question.trim().strip_prefix("!file ") {
        if agent::now() - job.asked <= 300 {
            if let Ok((name, data)) = original(db, prefix.trim()).await {
                let room = p.authorize(client, &job.device).await?;
                let active: bool = db.query_row(
                    "SELECT done=0 AND unixepoch()-asked<=300 FROM jobs WHERE id=?",
                    [&job.id],
                    |r| r.get(0),
                )?;
                if !active {
                    return Ok(());
                }
                let (mime, cfg) = media::attachment(&p.room, job, prefix.trim(), &data, true)?;
                room.send_attachment(name, &mime, data, cfg).await?;
                db.execute("UPDATE jobs SET done=1 WHERE id=?", [&job.id])?;
                let _ = room.typing_notice(false).await;
                return Ok(());
            }
            "Original unavailable, unauthorized or above the attachment limit.".to_owned()
        } else {
            "File request expired. Request the original again.".to_owned()
        }
    } else {
        // A crash before saving the answer may leave an unconfirmed selection.
        db.execute("DELETE FROM media WHERE job=? AND event IS NULL", [&job.id])?;
        let answer = agent::answer(db, job);
        tokio::pin!(answer);
        let result = tokio::select! {
            v=&mut answer=>v,
            _=tokio::time::sleep(std::time::Duration::from_millis(1100))=>{
                let _=progress(client,p,db,job).await;
                answer.await
            }
        };
        let Some(a) = result? else {
            db.execute("UPDATE jobs SET due=unixepoch()+90 WHERE id=?", [&job.id])?;
            return Ok(());
        };
        db.execute(
            "UPDATE jobs SET answer=? WHERE id=? AND done=0",
            params![a, job.id],
        )?;
        a
    };
    let items = deliver(client, p, db, job).await?;
    let room = p.authorize(client, &job.device).await?;
    let pending: bool = db.query_row("SELECT done=0 FROM jobs WHERE id=?", [&job.id], |r| {
        r.get(0)
    })?;
    if !pending {
        return Ok(());
    }
    let mut content = crate::rich::with_media(&answer, &p.room, &items);
    if let Some(event) = media::progress_event(db, job)? {
        content = content.make_replacement(
            matrix_sdk::ruma::events::room::message::ReplacementMetadata::new(event, None),
        );
    } else {
        content.relates_to = Some(media::relation(&p.room, job)?);
    }
    let txn = archive::digest(&job.id);
    let sent = room.send(content).with_transaction_id(txn.into()).await?;
    let tx = db.unchecked_transaction()?;
    tx.execute("UPDATE jobs SET done=1 WHERE id=?", [&job.id])?;
    tx.execute(
        "INSERT OR REPLACE INTO replies(event,job) VALUES(?,?)",
        params![sent.response.event_id.as_str(), job.id],
    )?;
    tx.commit()?;
    let _ = room.typing_notice(false).await;
    Ok(())
}
// Older versions used each top-level event ID as its own thread. Only carry
// over roots the homeserver confirms belong to this owner and encrypted room.
async fn adopt_roots(client: &Client, p: &Policy, db: &Connection) -> Result<()> {
    let room = p.room.as_str();
    let migrated: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM meta WHERE name='room-history' AND value=?)",
        [room],
        |r| r.get(0),
    )?;
    if migrated {
        return Ok(());
    }
    let ids=db.prepare("SELECT id FROM jobs WHERE id=thread AND done=1 AND answer IS NOT NULL AND question NOT LIKE '!%' ORDER BY rowid DESC LIMIT 24")?
        .query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut confirmed = Vec::new();
    for id in ids {
        let Ok(event_id) = id.parse() else { continue };
        let request = get_room_event::v3::Request::new(p.room.clone(), event_id);
        let Ok(response) = client.send(request).await else {
            continue;
        };
        let event: serde_json::Value = serde_json::from_str(response.event.json().get())?;
        if event["room_id"] == room
            && event["event_id"] == id
            && event["sender"] == p.owner.as_str()
            && event["type"] == "m.room.encrypted"
            && event["content"]["ciphertext"].is_string()
        {
            confirmed.push(id);
        }
    }
    let tx = db.unchecked_transaction()?;
    for id in confirmed {
        tx.execute(
            "UPDATE jobs SET thread=? WHERE id=? AND id=thread AND done=1",
            params![room, id],
        )?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO meta VALUES('room-history',?)",
        [room],
    )?;
    tx.commit()?;
    Ok(())
}

pub async fn serve(dir: PathBuf, key: String, bootstrap: bool) -> Result<()> {
    let session: MatrixSession = serde_json::from_slice(&fs::read(env::var("PUA_SESSION_FILE")?)?)?;
    let (bot, owner) = identities(session.meta.user_id.as_str())?;
    let policy = Arc::new(Policy {
        bot,
        owner,
        room: env::var("PUA_ROOM")?.parse()?,
        pin: env::var("PUA_OWNER_MASTER")?,
        dir,
        key,
    });
    ensure!(policy.pin.len() == 43);
    let client = Client::builder()
        .homeserver_url("https://matrix.faragao.net")
        .with_room_key_recipient_strategy(CollectStrategy::OnlyTrustedDevices)
        .sqlite_store(policy.dir.join("matrix"), Some(&policy.key))
        .build()
        .await?;
    client.restore_session(session).await?;
    if bootstrap {
        client
            .sync_once(SyncSettings::default().timeout(Duration::from_secs(3)))
            .await?;
        let identity = client
            .encryption()
            .get_user_identity(policy.owner)
            .await?
            .context("identity")?;
        ensure!(
            identity
                .master_key()
                .get_first_key()
                .map(|k| k.to_base64())
                .as_ref()
                == Some(&policy.pin)
        );
        client
            .encryption()
            .bootstrap_cross_signing_if_needed(None)
            .await?;
        identity.verify().await?;
        return Ok(());
    }
    let p = policy.clone();
    client.add_event_handler(move |ev, room, info| {
        let p = p.clone();
        async move {
            if receive(ev, room, info, p).await.is_err() {
                eprintln!("Pua refused or could not admit event")
            }
        }
    });
    let p = policy.clone();
    client.add_event_handler(move |ev, room, info| {
        let p = p.clone();
        async move {
            let _ = reaction(ev, room, info, p).await;
        }
    });
    let db = policy.db()?;
    if !matches!(
        tokio::time::timeout(Duration::from_secs(8), adopt_roots(&client, &policy, &db)).await,
        Ok(Ok(()))
    ) {
        eprintln!("Pua deferred legacy conversation import");
    }
    let receiver = client.clone();
    let marker = env::var_os("RUNTIME_DIRECTORY").map(|dir| PathBuf::from(dir).join("last-sync"));
    let sync = async move {
        receiver
            .sync_with_callback(SyncSettings::default(), move |_| {
                if let Some(path) = &marker
                    && fs::write(path, []).is_err()
                {
                    eprintln!("Pua sync timestamp unavailable");
                }
                std::future::ready(matrix_sdk::LoopCtrl::Continue)
            })
            .await
    };
    let work = async {
        let mut workers = tokio::task::JoinSet::new();
        let mut schedule_due = 0;
        loop {
            if agent::now() >= schedule_due {
                crate::schedule::tick(&db)?;
                schedule_due = agent::now() + 15;
            }
            if workers.len() < 2
                && let Some(mut job) = agent::next(&db)?
                && agent_runtime::work::claim(&db, &job.id, agent::now() * 1000)?
            {
                let policy = policy.clone();
                let client = client.clone();
                let handle = tokio::runtime::Handle::current();
                workers.spawn_blocking(move || {
                    let result = handle.block_on(async {
                        let mut db = policy.db()?;
                        let limit = std::time::Instant::now() + Duration::from_secs(300);
                        db.progress_handler(
                            20000,
                            Some(move || std::time::Instant::now() >= limit),
                        )?;
                        job.answer =
                            db.query_row("SELECT answer FROM jobs WHERE id=?", [&job.id], |r| {
                                r.get(0)
                            })?;
                        if job.answer.is_none() && job.question=="!voice" {
                            let _=progress(&client,&policy,&db,&job).await;
                            policy.authorize(&client,&job.device).await?;
                            match transcribe(&client,&db,&job).await{
                                Ok(question)=>job.question=question,
                                Err(_)=>job.answer=Some("I couldn’t transcribe this audio. Send a voice note up to two minutes and 2 MiB.".into())
                            }
                            db.execute("UPDATE jobs SET question=?,answer=? WHERE id=? AND done=0",params![job.question,job.answer,job.id])?;
                            db.execute("DELETE FROM voice WHERE job=?",[&job.id])?;
                        }
                        if job.answer.as_deref() == Some(agent_runtime::work::EXHAUSTED) {
                            db.execute(
                                "DELETE FROM media WHERE job=? AND event IS NULL",
                                [&job.id],
                            )?;
                        }
                        tokio::time::timeout(
                            Duration::from_secs(300),
                            process(&client, &policy, &db, &job),
                        )
                        .await??;
                        Ok::<_, anyhow::Error>(())
                    });
                    (job.id, result.is_ok())
                });
                continue;
            }
            tokio::select! {
                Some(result) = workers.join_next(), if !workers.is_empty() => {
                    let (id, ok) = result?;
                    let done:bool=db.query_row("SELECT done<>0 FROM jobs WHERE id=?", [&id], |r|r.get(0))?;
                    agent_runtime::work::release(&db,&id,done)?;
                    if !ok {
                        eprintln!("Pua job deferred");
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(300)) => {}
            }
        }
        #[allow(unreachable_code)]
        Ok::<(), anyhow::Error>(())
    };
    run_service(sync, work).await
}

async fn run_service(
    sync: impl Future<Output = matrix_sdk::Result<()>> + Send + 'static,
    work: impl Future<Output = Result<()>>,
) -> Result<()> {
    let mut receiver = tokio::spawn(sync);
    tokio::select! {
        result = &mut receiver => Ok(result??),
        result = work => {
            receiver.abort();
            let _ = receiver.await;
            result
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_progresses_while_archive_worker_is_blocked() {
    let (started, waiting) = tokio::sync::oneshot::channel();
    let (respond, response) = std::sync::mpsc::channel();
    let sync = async move {
        waiting.await.unwrap();
        respond.send(()).unwrap();
        std::future::pending().await
    };
    let work = async move {
        started.send(()).unwrap();
        response.recv_timeout(Duration::from_secs(2))?;
        Ok(())
    };
    run_service(sync, work).await.unwrap();
}

#[test]
fn exact_server_pairs() {
    for domain in ["matrix.faragao.net", "faragao.net"] {
        let id = format!("@pua-archive:{domain}");
        let (bot, owner) = identities(&id).unwrap();
        assert_eq!(bot.as_str(), id);
        assert_eq!(owner.as_str(), format!("@andre:{domain}"));
    }
    assert!(identities("@pua-archive:other.invalid").is_err());
    assert!(identities("@other:faragao.net").is_err());
}
