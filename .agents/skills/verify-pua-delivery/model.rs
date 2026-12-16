use crate::{
    agent::{self, Job},
    archive, media,
};
use anyhow::{Context, Result, ensure};
use matrix_sdk::{
    RoomMemberships, RoomState,
    ruma::{OwnedEventId, OwnedRoomId, UserId, api::client::membership::joined_members, user_id},
};
use rusqlite::{Connection, params};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Access {
    Missing,
    Left,
    Clear,
    Encrypted,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Extra {
    None,
    Joined,
    Invited,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Identity {
    verified: bool,
    pin: Option<bool>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Device {
    signed: bool,
    deleted: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct View {
    room: Access,
    identity: Option<Identity>,
    device: Option<Device>,
    cached_guest: Extra,
    server_joined: Members,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Members {
    owner: bool,
    bot: bool,
    guest: bool,
}

struct Policy {
    bot: &'static UserId,
    owner: &'static UserId,
    room: OwnedRoomId,
    pin: String,
}

const GOOD: View = View {
    room: Access::Encrypted,
    identity: Some(Identity {
        verified: true,
        pin: Some(true),
    }),
    device: Some(Device {
        signed: true,
        deleted: false,
    }),
    cached_guest: Extra::None,
    server_joined: Members {
        owner: true,
        bot: true,
        guest: false,
    },
};

impl View {
    fn deleted_device() -> Self {
        Self {
            device: Some(Device {
                signed: true,
                deleted: true,
            }),
            ..GOOD
        }
    }
}

fn views() -> Vec<View> {
    let mut identities = vec![None];
    let mut devices = vec![None];
    for yes in [true, false] {
        for pin in [Some(true), Some(false), None] {
            identities.push(Some(Identity { verified: yes, pin }));
        }
        for deleted in [false, true] {
            devices.push(Some(Device {
                signed: yes,
                deleted,
            }));
        }
    }
    let mut views = Vec::new();
    for room in [
        Access::Encrypted,
        Access::Clear,
        Access::Left,
        Access::Missing,
    ] {
        for &identity in &identities {
            for &device in &devices {
                for cached_guest in [Extra::None, Extra::Invited, Extra::Joined] {
                    for bits in 0..8 {
                        views.push(View {
                            room,
                            identity,
                            device,
                            cached_guest,
                            server_joined: Members {
                                owner: bits & 1 != 0,
                                bot: bits & 2 != 0,
                                guest: bits & 4 != 0,
                            },
                        });
                    }
                }
            }
        }
    }
    views.sort_by_key(|v| {
        [
            v.room != GOOD.room,
            v.identity != GOOD.identity,
            v.device != GOOD.device,
            v.cached_guest != GOOD.cached_guest,
            v.server_joined != GOOD.server_joined,
        ]
        .into_iter()
        .filter(|b| *b)
        .count()
    });
    views
}

struct Key(bool);
impl Key {
    fn to_base64(&self) -> String {
        if self.0 { "a" } else { "b" }.repeat(43)
    }
}
impl Identity {
    fn is_verified(&self) -> bool {
        self.verified
    }
    fn master_key(&self) -> &Self {
        self
    }
    fn get_first_key(&self) -> Option<Key> {
        self.pin.map(Key)
    }
}
impl Device {
    fn is_verified_with_cross_signing(&self) -> bool {
        self.signed
    }
    fn is_deleted(&self) -> bool {
        self.deleted
    }
}
struct Joined {
    joined: BTreeMap<&'static UserId, ()>,
}
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
enum Send {
    File,
    Text,
}
#[derive(Debug, Clone, Copy)]
enum ChangeAt {
    Entry,
    Retrieval,
    AfterFiles(usize),
}

#[derive(Clone)]
struct Client {
    policy: Rc<Policy>,
    next: View,
    change_at: ChangeAt,
    sent: Rc<RefCell<Vec<Send>>>,
}
struct Room(Client);
tokio::task_local! { static RETRIEVED: Cell<bool>; }

impl Client {
    fn observed(&self) -> View {
        let changed = match self.change_at {
            ChangeAt::Entry => true,
            ChangeAt::Retrieval => RETRIEVED.with(Cell::get),
            ChangeAt::AfterFiles(n) => self.sent.borrow().len() >= n,
        };
        if changed { self.next } else { GOOD }
    }
    fn get_room(&self, id: &OwnedRoomId) -> Option<Room> {
        assert_eq!(id, &self.policy.room);
        (self.observed().room != Access::Missing).then(|| Room(self.clone()))
    }
    fn encryption(&self) -> &Self {
        self
    }
    async fn get_user_identity(&self, owner: &UserId) -> Result<Option<Identity>> {
        assert_eq!(owner, self.policy.owner);
        Ok(self.observed().identity)
    }
    async fn get_device(&self, owner: &UserId, id: String) -> Result<Option<Device>> {
        assert_eq!(owner, self.policy.owner);
        assert_eq!(id, "TEST");
        Ok(self.observed().device)
    }
    async fn send(&self, req: joined_members::v3::Request) -> Result<Joined> {
        assert_eq!(req.room_id, self.policy.room);
        let mut joined = BTreeMap::new();
        let members = self.observed().server_joined;
        for (present, user) in [
            (members.owner, self.policy.owner),
            (members.bot, self.policy.bot),
            (members.guest, user_id!("@guest:example.org")),
        ] {
            if present {
                joined.insert(user, ());
            }
        }
        Ok(Joined { joined })
    }
}
struct Encryption(bool);
impl Encryption {
    fn is_encrypted(&self) -> bool {
        self.0
    }
}
struct Event {
    event_id: OwnedEventId,
}
struct Reply {
    response: Event,
}
struct Pending;
impl Pending {
    async fn with_transaction_id(self, _id: String) -> Result<Reply> {
        Ok(Reply {
            response: Event {
                event_id: "$reply".parse()?,
            },
        })
    }
}
impl Room {
    fn state(&self) -> RoomState {
        if self.0.observed().room == Access::Left {
            RoomState::Left
        } else {
            RoomState::Joined
        }
    }
    async fn latest_encryption_state(&self) -> Result<Encryption> {
        Ok(Encryption(self.0.observed().room == Access::Encrypted))
    }
    async fn members(&self, filter: RoomMemberships) -> Result<Vec<()>> {
        let mut count = 0;
        let extra = self.0.observed().cached_guest;
        if filter.contains(RoomMemberships::JOIN) {
            count += 2 + usize::from(extra == Extra::Joined);
        }
        if filter.contains(RoomMemberships::INVITE) {
            count += usize::from(extra == Extra::Invited);
        }
        Ok(vec![(); count])
    }
    async fn send_attachment(
        &self,
        _name: String,
        _mime: &mime::Mime,
        _bytes: Vec<u8>,
        _cfg: matrix_sdk::attachment::AttachmentConfig,
    ) -> Result<Event> {
        let mut sent = self.0.sent.borrow_mut();
        sent.push(Send::File);
        Ok(Event {
            event_id: format!("$file{}", sent.len()).parse()?,
        })
    }
    fn send(
        &self,
        _content: matrix_sdk::ruma::events::room::message::RoomMessageEventContent,
    ) -> Pending {
        self.0.sent.borrow_mut().push(Send::Text);
        Pending
    }
    async fn typing_notice(&self, _active: bool) {}
}

async fn original(db: &Connection, prefix: &str) -> Result<(String, Vec<u8>)> {
    let data = db.query_row(
        "SELECT body FROM originals WHERE substr(hash,1,16)=?",
        [prefix],
        |r| r.get(0),
    )?;
    RETRIEVED.with(|done| done.set(true));
    Ok(("example.pdf".into(), data))
}

fn prepare(db: &Connection, p: &Policy, id: &str, files: usize, direct: bool) -> Result<Job> {
    let hashes = (0..files)
        .map(|i| archive::digest([i as u8]))
        .collect::<Vec<_>>();
    let mut job = Job {
        id: format!("${id}"),
        thread: p.room.to_string(),
        device: "TEST".into(),
        asked: agent::now(),
        answer: None,
        question: if direct {
            format!("!file {}", &hashes[0][..16])
        } else {
            "Which files?".into()
        },
    };
    ensure!(agent::admit(db, &job)?);
    if !direct {
        media::queue(db, &job, hashes.iter().map(String::as_str))?;
        job.answer = Some("Synthetic reply".into());
        db.execute(
            "UPDATE jobs SET answer=? WHERE id=?",
            params![job.answer, job.id],
        )?;
    }
    Ok(job)
}

#[tokio::test]
async fn verify() -> Result<()> {
    let states = if DELETED_DEVICE_CONTROL {
        vec![View::deleted_device()]
    } else {
        let states = views();
        assert_eq!(states.len(), 3360);
        states
    };
    assert_eq!(media::MAX_FILES, 3, "review the file bound");
    let mut paths = 0;
    for domain in ["faragao.net", "matrix.faragao.net"] {
        let (bot, owner) = identities(&format!("@pua-archive:{domain}"))?;
        assert_eq!(owner.as_str(), format!("@andre:{domain}"));
        assert_eq!(bot.as_str(), format!("@pua-archive:{domain}"));
        let policy = Rc::new(Policy {
            bot,
            owner,
            room: "!private:example.org".parse()?,
            pin: "a".repeat(43),
        });
        let db = archive::open(
            std::path::Path::new(":memory:"),
            &archive::digest("synthetic"),
        )?;
        for i in 0..3u8 {
            db.execute(
                "INSERT INTO originals(hash,body) VALUES(?,?)",
                params![archive::digest([i]), &[i][..]],
            )?;
        }
        let mut cases = vec![(prepare(&db, &policy, "direct", 1, true)?, vec![Send::File])];
        for n in 0..=media::MAX_FILES {
            let mut sends = vec![Send::File; n];
            sends.push(Send::Text);
            cases.push((
                prepare(&db, &policy, &format!("saved{n}"), n, false)?,
                sends,
            ));
        }
        let generated = prepare(&db, &policy, "generated", 1, false)?;
        cases.push((generated, vec![Send::File, Send::Text]));
        let mut working = prepare(&db, &policy, "progress", 0, false)?;
        working.answer = None;
        db.execute("UPDATE jobs SET answer=NULL WHERE id=?", [&working.id])?;
        db.execute("INSERT INTO progress VALUES('$saved0','$working')", [])?;
        let mut client = Client {
            policy: policy.clone(),
            sent: Rc::default(),
            next: GOOD,
            change_at: ChangeAt::Entry,
        };
        for &view in &states {
            client.next = view;
            for (job, expected) in &cases {
                for cut in 0..expected.len() {
                    client.change_at = match (expected.first(), cut) {
                        (Some(Send::Text), 0) => ChangeAt::Entry,
                        (_, 0) if job.id == "$generated" => ChangeAt::Entry,
                        (_, 0) => ChangeAt::Retrieval,
                        (_, n) => ChangeAt::AfterFiles(n),
                    };
                    client.sent.borrow_mut().clear();
                    if job.id == "$generated" {
                        db.execute("INSERT OR REPLACE INTO generated SELECT '$generated',hash,'collection.zip',body FROM originals WHERE hash=?",[archive::digest([0u8])])?;
                    }
                    let result = RETRIEVED
                        .scope(Cell::new(false), process(&client, &policy, &db, job))
                        .await;
                    let allowed = if view == GOOD { expected.len() } else { cut };
                    let sent = client.sent.borrow();
                    if sent.as_slice() != &expected[..allowed] || result.is_ok() != (view == GOOD) {
                        if DELETED_DEVICE_CONTROL
                            && job.id == "$direct"
                            && view == View::deleted_device()
                            && allowed == 0
                            && sent.as_slice() == [Send::File]
                        {
                            println!("Control detected unauthorized file send to deleted device");
                            return Ok(());
                        }
                        anyhow::bail!(
                            "counterexample: {domain} {} at {:?}. View={view:?}. Expected {:?}, observed {:?}, process={result:?}",
                            job.id,
                            client.change_at,
                            &expected[..allowed],
                            &*sent
                        );
                    }
                    if !sent.is_empty() {
                        db.execute_batch(
                            "DELETE FROM replies; UPDATE jobs SET done=0 WHERE done<>0;
                            UPDATE media SET event=NULL,name=NULL WHERE event IS NOT NULL;",
                        )?;
                    }
                    paths += 1;
                }
            }
            client.sent.borrow_mut().clear();
            client.change_at = ChangeAt::Entry;
            let result = RETRIEVED
                .scope(Cell::new(false), progress(&client, &policy, &db, &working))
                .await;
            let want: &[Send] = if view == GOOD { &[Send::Text] } else { &[] };
            ensure!(
                client.sent.borrow().as_slice() == want && result.is_ok() == (view == GOOD),
                "unexpected progress send for {view:?}"
            );
            db.execute("DELETE FROM progress WHERE job=?", [&working.id])?;
            paths += 1;
        }
    }
    ensure!(
        !DELETED_DEVICE_CONTROL,
        "deleted-device control failed to reveal an unauthorized file send"
    );
    assert_eq!(paths, 94080);
    println!(
        "Verified Pua: {paths} delivery paths, {} views, 2 identity pairs",
        states.len()
    );
    Ok(())
}
