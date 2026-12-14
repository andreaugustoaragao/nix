use crate::{
    agent::{self, Job},
    archive,
};
use anyhow::{Context, Result, ensure};
use matrix_sdk::{
    Client, Room, RoomMemberships, RoomState,
    authentication::matrix::MatrixSession,
    config::SyncSettings,
    deserialized_responses::{EncryptionInfo, VerificationState},
    ruma::{
        OwnedRoomId, UserId,
        api::client::membership::joined_members,
        events::{
            relation::Thread,
            room::message::{MessageType, OriginalSyncRoomMessageEvent, Relation},
        },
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
        archive::open(&self.dir.join("archive.db"), &self.key)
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
        _ => ev.event_id.to_string(),
    };
    let MessageType::Text(msg) = ev.content.msgtype else {
        return Ok(());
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
        question: msg.body,
        device,
        answer: None,
    };
    let mut db = p.db()?;
    if job.question.trim() == "!status" {
        archive::activate(&mut db, &p.dir, &p.key)?;
    }
    if agent::admit(&db, &job)? {
        let _ = r.typing_notice(true).await;
    }
    Ok(())
}
pub(crate) async fn original(db: &Connection, prefix: &str) -> Result<(String, Vec<u8>)> {
    ensure!(prefix.len() == 16 && hex::decode(prefix).is_ok());
    let (hash,source):(String,String)=db.query_row(
        "SELECT original,source FROM paths WHERE substr(original,1,16)=? GROUP BY substr(original,1,16) HAVING count(distinct original)=1",
        [prefix],|r|Ok((r.get(0)?,r.get(1)?)))?;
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
                let cfg = matrix_sdk::attachment::AttachmentConfig::new()
                    .txn_id(archive::digest(&job.id).into());
                room.send_attachment(name, &mime::APPLICATION_OCTET_STREAM, data, cfg)
                    .await?;
                db.execute("UPDATE jobs SET done=1 WHERE id=?", [&job.id])?;
                let _ = room.typing_notice(false).await;
                return Ok(());
            }
            "Original unavailable, unauthorized or above the attachment limit.".to_owned()
        } else {
            "File request expired. Request the original again.".to_owned()
        }
    } else {
        let Some(a) = agent::answer(db, job).await? else {
            db.execute("UPDATE jobs SET due=unixepoch()+90 WHERE id=?", [&job.id])?;
            return Ok(());
        };
        db.execute(
            "UPDATE jobs SET answer=? WHERE id=? AND done=0",
            params![a, job.id],
        )?;
        a
    };
    let room = p.authorize(client, &job.device).await?;
    let pending: bool = db.query_row("SELECT done=0 FROM jobs WHERE id=?", [&job.id], |r| {
        r.get(0)
    })?;
    if !pending {
        return Ok(());
    }
    let mut content = crate::rich::message(&answer);
    content.relates_to = Some(Relation::Thread(Thread::reply(
        job.thread.parse()?,
        job.id.strip_prefix("notice:").unwrap_or(&job.id).parse()?,
    )));
    let txn = archive::digest(&job.id);
    room.send(content).with_transaction_id(txn.into()).await?;
    db.execute("UPDATE jobs SET done=1 WHERE id=?", [&job.id])?;
    let _ = room.typing_notice(false).await;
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
    let db = policy.db()?;
    let sync = client.sync(SyncSettings::default());
    let work = async {
        let mut schedule_due = 0;
        loop {
            if agent::now() >= schedule_due {
                crate::schedule::tick(&db)?;
                schedule_due = agent::now() + 15;
            }
            if let Some(job) = agent::next(&db)? {
                if process(&client, &policy, &db, &job).await.is_err() {
                    db.execute("UPDATE jobs SET due=unixepoch()+30 WHERE id=?", [job.id])?;
                    eprintln!("Pua job deferred");
                }
            } else {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        }
        #[allow(unreachable_code)]
        Ok::<(), anyhow::Error>(())
    };
    tokio::select! {r=sync=>Ok(r?),r=work=>r}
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
