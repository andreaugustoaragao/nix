//! Native `pipewire-rs` capture backend (`libpipewire-0.3` direct streams).
//!
//! Runs a **single** PipeWire `MainLoop` + `Context` + `Core` on one dedicated OS
//! thread (`pw-native-loop`) that multiplexes both `call` and `mic` `pw::Stream`
//! instances. Inside each real-time PipeWire `process` callback, PCM frames are
//! copied into a pre-allocated lock-free SPSC ring buffer (zero heap allocations,
//! zero locks, zero disk I/O).

#![cfg(all(target_os = "linux", feature = "native-pipewire"))]

use call_recorder_core::wav::SAMPLE_RATE;
use call_recorder_core::CoreError;
use pipewire as pw;
use pw::properties::properties;
use pw::spa::param::audio::{AudioFormat, AudioInfoRaw};
use pw::spa::pod::serialize::PodSerializer;
use pw::spa::pod::{Pod, Value as SpaValue};
use pw::spa::sys as spa_sys;
use pw::stream::{StreamFlags, StreamListener, StreamRc};
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, Read};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, Once};
use std::thread::{self, JoinHandle};
use std::time::Duration;

static PW_INIT: Once = Once::new();
static NEXT_STREAM_ID: AtomicU64 = AtomicU64::new(1);

/// Pre-allocated lock-free SPSC byte ring buffer (256 KiB = ~8s @ 16kHz s16).
const RING_CAP: usize = 262_144;
const RING_MASK: usize = RING_CAP - 1;

struct SpscRing {
    buf: Box<[std::cell::UnsafeCell<u8>; RING_CAP]>,
    head: AtomicUsize,
    tail: AtomicUsize,
    closed: AtomicBool,
    dropped_bytes: AtomicU64,
    pw_ticks: AtomicU64,
}

// SAFETY: Single producer (PipeWire RT thread) writes `buf[tail..]` and updates `tail`;
// single consumer (WAV writer thread) reads `buf[head..]` and updates `head`.
unsafe impl Sync for SpscRing {}
unsafe impl Send for SpscRing {}

impl SpscRing {
    fn new() -> Arc<Self> {
        let mut vec = Vec::with_capacity(RING_CAP);
        for _ in 0..RING_CAP {
            vec.push(std::cell::UnsafeCell::new(0u8));
        }
        let boxed: Box<[std::cell::UnsafeCell<u8>; RING_CAP]> = vec
            .into_boxed_slice()
            .try_into()
            .unwrap_or_else(|_| unreachable!());
        Arc::new(Self {
            buf: boxed,
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            dropped_bytes: AtomicU64::new(0),
            pw_ticks: AtomicU64::new(0),
        })
    }

    /// Lock-free, zero-allocation write called from the PipeWire RT process callback.
    fn push_rt(&self, src: &[u8]) {
        let head = self.head.load(Ordering::Acquire);
        let tail = self.tail.load(Ordering::Relaxed);
        let used = tail.wrapping_sub(head);
        let free = RING_CAP.saturating_sub(used);
        let to_write = src.len().min(free);
        if to_write < src.len() {
            self.dropped_bytes
                .fetch_add((src.len() - to_write) as u64, Ordering::Relaxed);
        }
        for (i, &b) in src[..to_write].iter().enumerate() {
            let idx = tail.wrapping_add(i) & RING_MASK;
            // SAFETY: `idx` lies strictly inside the producer-owned free region `[tail, head + RING_CAP)`.
            unsafe {
                *self.buf[idx].get() = b;
            }
        }
        self.tail
            .store(tail.wrapping_add(to_write), Ordering::Release);
    }

    fn pop(&self, dst: &mut [u8]) -> usize {
        let tail = self.tail.load(Ordering::Acquire);
        let head = self.head.load(Ordering::Relaxed);
        let avail = tail.wrapping_sub(head);
        let to_read = dst.len().min(avail);
        for (i, slot) in dst[..to_read].iter_mut().enumerate() {
            let idx = head.wrapping_add(i) & RING_MASK;
            // SAFETY: `idx` lies strictly inside the consumer-owned filled region `[head, tail)`.
            unsafe {
                *slot = *self.buf[idx].get();
            }
        }
        self.head
            .store(head.wrapping_add(to_read), Ordering::Release);
        to_read
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

enum HubCmd {
    Attach {
        stream_id: u64,
        side: String,
        target_id: u32,
        ring: Arc<SpscRing>,
        reply: mpsc::Sender<Result<(), String>>,
    },
    Detach {
        stream_id: u64,
        ack: mpsc::Sender<()>,
    },
    Quit,
}

struct ActiveStream {
    _stream: StreamRc,
    _listener: StreamListener<()>,
    ring: Arc<SpscRing>,
}

struct SharedHub {
    cmd_tx: pw::channel::Sender<HubCmd>,
    pw_thread: Option<JoinHandle<()>>,
    active_streams: usize,
}

static SHARED_HUB: Mutex<Option<SharedHub>> = Mutex::new(None);

fn attach_stream_on_loop(
    core: &pw::core::CoreRc,
    side: &str,
    target_id: u32,
    ring: Arc<SpscRing>,
) -> Result<ActiveStream, String> {
    let props = properties! {
        *pw::keys::MEDIA_TYPE => "Audio",
        *pw::keys::MEDIA_CATEGORY => "Capture",
        *pw::keys::MEDIA_ROLE => "Communication",
        *pw::keys::APP_NAME => "call-recorder",
        *pw::keys::NODE_NAME => format!("call-recorder-{side}"),
        "target.object" => target_id.to_string(),
    };
    let stream = StreamRc::new(core.clone(), &format!("call-recorder-{side}"), props)
        .map_err(|e| format!("pw stream: {e}"))?;

    let ring_cb = Arc::clone(&ring);
    let listener = stream
        .add_local_listener_with_user_data(())
        .process(move |stream, _| {
            if let Ok(t) = stream.time() {
                ring_cb.pw_ticks.store(t.ticks(), Ordering::Relaxed);
            }
            if let Some(mut buffer) = stream.dequeue_buffer() {
                let datas = buffer.datas_mut();
                if let Some(data) = datas.first_mut() {
                    let chunk = data.chunk();
                    let offset = chunk.offset() as usize;
                    let size = chunk.size() as usize;
                    if size > 0
                        && let Some(slice) = data.data()
                        && offset + size <= slice.len()
                    {
                        ring_cb.push_rt(&slice[offset..offset + size]);
                    }
                }
            }
        })
        .register()
        .map_err(|e| format!("pw listener: {e}"))?;

    let mut audio_info = AudioInfoRaw::new();
    audio_info.set_format(AudioFormat::S16LE);
    audio_info.set_rate(SAMPLE_RATE);
    audio_info.set_channels(1);

    let obj = pw::spa::pod::Object {
        type_: spa_sys::SPA_TYPE_OBJECT_Format,
        id: spa_sys::SPA_PARAM_EnumFormat,
        properties: audio_info.into(),
    };
    let pod_bytes: Vec<u8> =
        PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &SpaValue::Object(obj))
            .map_err(|e| format!("spa pod serialize: {e:?}"))?
            .0
            .into_inner();
    let mut params =
        [Pod::from_bytes(&pod_bytes).ok_or_else(|| "invalid spa pod".to_string())?];

    stream
        .connect(
            pw::spa::utils::Direction::Input,
            Some(target_id),
            StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS | StreamFlags::RT_PROCESS,
            &mut params,
        )
        .map_err(|e| format!("pw stream connect: {e}"))?;

    Ok(ActiveStream {
        _stream: stream,
        _listener: listener,
        ring,
    })
}

fn spawn_shared_hub() -> Result<SharedHub, CoreError> {
    PW_INIT.call_once(pw::init);
    let (cmd_tx, cmd_rx) = pw::channel::channel::<HubCmd>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();

    let pw_thread = thread::Builder::new()
        .name("pw-native-loop".into())
        .spawn(move || {
            let run = || -> Result<(), String> {
                let mainloop = pw::main_loop::MainLoopRc::new(None)
                    .map_err(|e| format!("pw mainloop: {e}"))?;
                let context = pw::context::ContextRc::new(&mainloop, None)
                    .map_err(|e| format!("pw context: {e}"))?;
                let core = context
                    .connect_rc(None)
                    .map_err(|e| format!("pw connect: {e}"))?;

                let streams: Rc<RefCell<HashMap<u64, ActiveStream>>> =
                    Rc::new(RefCell::new(HashMap::new()));
                let streams_cb = Rc::clone(&streams);
                let core_cb = core.clone();
                let loop_weak = mainloop.downgrade();

                let _attach = cmd_rx.attach(mainloop.loop_(), move |cmd| match cmd {
                    HubCmd::Attach {
                        stream_id,
                        side,
                        target_id,
                        ring,
                        reply,
                    } => {
                        match attach_stream_on_loop(&core_cb, &side, target_id, ring) {
                            Ok(active) => {
                                streams_cb.borrow_mut().insert(stream_id, active);
                                let _ = reply.send(Ok(()));
                            }
                            Err(err) => {
                                let _ = reply.send(Err(err));
                            }
                        }
                    }
                    HubCmd::Detach { stream_id, ack } => {
                        if let Some(removed) = streams_cb.borrow_mut().remove(&stream_id) {
                            removed.ring.close();
                        }
                        let _ = ack.send(());
                    }
                    HubCmd::Quit => {
                        for (_, active) in streams_cb.borrow_mut().drain() {
                            active.ring.close();
                        }
                        if let Some(ml) = loop_weak.upgrade() {
                            ml.quit();
                        }
                    }
                });

                let _ = ready_tx.send(Ok(()));
                mainloop.run();
                for (_, active) in streams.borrow_mut().drain() {
                    active.ring.close();
                }
                Ok(())
            };

            if let Err(err) = run() {
                let _ = ready_tx.send(Err(err));
            }
        })
        .map_err(CoreError::Io)?;

    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(SharedHub {
            cmd_tx,
            pw_thread: Some(pw_thread),
            active_streams: 0,
        }),
        Ok(Err(msg)) => {
            let _ = pw_thread.join();
            Err(CoreError::contract(
                "capture",
                "native_pipewire_failed",
                true,
                msg,
            ))
        }
        Err(_) => Err(CoreError::contract(
            "capture",
            "native_pipewire_timeout",
            true,
            "timed out starting native PipeWire mainloop",
        )),
    }
}

/// `Read` adapter backed by one stream attached to the session's single `pw-native-loop`.
pub struct NativePipewireReader {
    stream_id: u64,
    ring: Arc<SpscRing>,
    stop_flag: Arc<AtomicBool>,
}

impl NativePipewireReader {
    /// Attach a 16 kHz mono `s16le` capture stream for `side` onto the single shared
    /// `pw::MainLoop` thread, starting the loop thread only if not already running.
    pub fn spawn(side: &str, target_id: u32, stop_flag: Arc<AtomicBool>) -> Result<Self, CoreError> {
        let stream_id = NEXT_STREAM_ID.fetch_add(1, Ordering::Relaxed);
        let ring = SpscRing::new();
        let (reply_tx, reply_rx) = mpsc::channel();

        let cmd_tx = {
            let mut guard = SHARED_HUB.lock().unwrap();
            if guard.is_none() {
                *guard = Some(spawn_shared_hub()?);
            }
            let hub = guard.as_mut().unwrap();
            hub.active_streams += 1;
            hub.cmd_tx.clone()
        };

        let send_res = cmd_tx.send(HubCmd::Attach {
            stream_id,
            side: side.to_string(),
            target_id,
            ring: Arc::clone(&ring),
            reply: reply_tx,
        });
        if send_res.is_err() {
            release_stream_slot(stream_id, false);
            return Err(CoreError::contract(
                "capture",
                "native_pipewire_failed",
                true,
                "native PipeWire mainloop channel closed",
            ));
        }

        match reply_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(Self {
                stream_id,
                ring,
                stop_flag,
            }),
            Ok(Err(msg)) => {
                release_stream_slot(stream_id, false);
                Err(CoreError::contract(
                    "capture",
                    "native_pipewire_failed",
                    true,
                    msg,
                ))
            }
            Err(_) => {
                release_stream_slot(stream_id, true);
                Err(CoreError::contract(
                    "capture",
                    "native_pipewire_timeout",
                    true,
                    "timed out connecting native PipeWire stream",
                ))
            }
        }
    }

    pub fn dropped_bytes(&self) -> u64 {
        self.ring.dropped_bytes.load(Ordering::Relaxed)
    }

    pub fn pw_ticks(&self) -> u64 {
        self.ring.pw_ticks.load(Ordering::Relaxed)
    }
}

fn release_stream_slot(stream_id: u64, send_detach: bool) {
    let mut join_handle: Option<JoinHandle<()>> = None;
    let detach_ack = if send_detach {
        let (ack_tx, ack_rx) = mpsc::channel();
        let sent = {
            let guard = SHARED_HUB.lock().unwrap();
            guard
                .as_ref()
                .map(|hub| hub.cmd_tx.send(HubCmd::Detach { stream_id, ack: ack_tx }).is_ok())
                .unwrap_or(false)
        };
        sent.then_some(ack_rx)
    } else {
        None
    };

    if let Some(ack_rx) = detach_ack {
        let _ = ack_rx.recv_timeout(Duration::from_secs(2));
    }

    {
        let mut guard = SHARED_HUB.lock().unwrap();
        if let Some(hub) = guard.as_mut() {
            hub.active_streams = hub.active_streams.saturating_sub(1);
            if hub.active_streams == 0 {
                let _ = hub.cmd_tx.send(HubCmd::Quit);
                join_handle = hub.pw_thread.take();
                *guard = None;
            }
        }
    }

    if let Some(handle) = join_handle {
        let _ = handle.join();
    }
}

impl Read for NativePipewireReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let n = self.ring.pop(buf);
            if n > 0 {
                return Ok(n);
            }
            if self.ring.is_closed() || self.stop_flag.load(Ordering::Acquire) {
                return Ok(0);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for NativePipewireReader {
    fn drop(&mut self) {
        self.ring.close();
        release_stream_slot(self.stream_id, true);
        tracing::debug!(
            stream_id = self.stream_id,
            dropped_bytes = self.dropped_bytes(),
            pw_ticks = self.pw_ticks(),
            "native pipewire capture stream closed"
        );
    }
}
