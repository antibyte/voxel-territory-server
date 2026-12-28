use crate::{
    auth::Shared,
    config::Config,
    engine::{Engine, Packet, VERSION},
    profiles::{random_code, Credit, Profile},
};
use anyhow::{bail, Context, Result};
use bytes::Bytes;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self as channel, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, watch};

const LIMIT: usize = 256 * 1024;
const INTERVAL: Duration = Duration::from_nanos(1_000_000_000 / 120);
pub enum Request {
    Rtt(u32),
    Data(Value),
}
pub struct Client {
    pub id: u32,
    pub profile: Profile,
    pub join: Value,
    pub controls: mpsc::Receiver<Request>,
    pub outgoing: mpsc::Sender<Bytes>,
    pub latest: watch::Sender<Bytes>,
    pub pending: Arc<AtomicUsize>,
}

impl Client {
    fn send(&self, packet: Packet) -> bool {
        if packet.lane == 1 {
            return self.latest.send(packet.data).is_ok();
        }
        let len = packet.data.len();
        if self.pending.fetch_add(len, Ordering::Relaxed) + len > LIMIT {
            self.pending.fetch_sub(len, Ordering::Relaxed);
            eprintln!("connection_end=byte_limit bytes={len}");
            return false;
        }
        match self.outgoing.try_send(packet.data) {
            Ok(()) => packet.lane != 4,
            Err(mpsc::error::TrySendError::Full(_)) => {
                eprintln!("connection_end=queue_full");
                false
            }
            Err(_) => false,
        }
    }
}

#[derive(Clone)]
pub struct Hub {
    pub connect: SyncSender<Client>,
    pub info: watch::Receiver<Value>,
    pub stop: Arc<AtomicBool>,
}

// Serialize directly into the next V8 batch. Keep the allocation across ticks.
#[derive(Default)]
struct Input(Vec<u8>);

impl Input {
    fn push(&mut self, row: impl serde::Serialize) -> Result<()> {
        self.0.push(if self.0.is_empty() { b'[' } else { b',' });
        serde_json::to_writer(&mut self.0, &row)?;
        Ok(())
    }

    fn finish(&mut self) -> Result<&str> {
        if !self.0.is_empty() {
            self.0.push(b']');
        }
        Ok(std::str::from_utf8(&self.0)?)
    }
}

#[test]
fn input_batch_keeps_order_and_escapes_text() -> Result<()> {
    let mut batch = Input::default();
    assert_eq!(batch.finish()?, "");
    let msg = json!({"chat": "cargo \"A\" \n\u{2603}"});
    batch.push(("message", 2, &msg))?;
    batch.push(("rtt", 2, 70))?;
    batch.push(("leave", 1))?;
    assert_eq!(
        serde_json::from_str::<Value>(batch.finish()?)?,
        json!([["message", 2, msg], ["rtt", 2, 70], ["leave", 1]])
    );
    batch.0.clear();
    batch.push(("saved", 4, 8, false))?;
    assert_eq!(batch.finish()?, r#"[["saved",4,8,false]]"#);
    Ok(())
}

type Receipt = (i64, i64, bool);
fn writer(db: Shared, rx: channel::Receiver<Credit>, receipts: SyncSender<Receipt>) {
    let run = random_code();
    while let Ok(first) = rx.recv() {
        let mut batch = vec![first];
        batch.extend(rx.try_iter().take(63));
        for n in 0..5 {
            let committed = db
                .lock()
                .is_ok_and(|mut d| d.db.credit(&run, &batch).is_ok());
            if committed || n == 4 {
                if !committed {
                    eprintln!("XP writer failed after five attempts");
                }
                for &Credit(id, k, _, _) in &batch {
                    if receipts.send((id, k, committed)).is_err() {
                        return;
                    }
                }
                break;
            }
            thread::sleep(Duration::from_millis(100 << n));
        }
    }
}

pub fn start(config: &Config, db: Shared) -> Result<(Hub, thread::JoinHandle<Result<()>>)> {
    let (connect, rx) = channel::sync_channel(64);
    let (tx, info) = watch::channel(Value::Null);
    let (jobs, work) = channel::sync_channel(2048);
    let (receipts, saved) = channel::sync_channel(2048);
    let writer = thread::Builder::new()
        .name("profile-writer".into())
        .spawn(move || writer(db, work, receipts))?;
    let hub = Hub {
        connect,
        info,
        stop: Arc::new(AtomicBool::new(false)),
    };
    // A slow journal or /proc must not stall the game. Keep at most one waiting window.
    let (reports, mut pending) = mpsc::channel::<(Metrics, usize, Duration)>(1);
    tokio::spawn(async move {
        while let Some((stats, peers, elapsed)) = pending.recv().await {
            if tokio::task::spawn_blocking(move || stats.report(peers, elapsed))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    let stop = hub.stop.clone();
    let options = serde_json::to_string(config)?;
    let handle = thread::Builder::new()
        .name("world".into())
        .stack_size(4 << 20)
        .spawn(move || {
            let mut engine = Engine::new()?;
            let mut packets = vec![];
            let mut peers = HashMap::<u32, Client>::new();
            let mut input = Input::default();
            let mut gone = vec![];
            let mut cuts = engine.tick(&options, &mut packets)?;
            let mut next = Instant::now();
            let mut stats = Metrics::new();
            while !stop.load(Ordering::Acquire) {
                let begin = Instant::now();
                // Drain the startup map before accepting the first players.
                if packets.is_empty() {
                    for (id, k, ok) in saved.try_iter().take(128) {
                        input.push(("saved", id, k, ok))?;
                    }
                    for peer in rx.try_iter().take(4) {
                        if peers.len() >= 96 {
                            let _ = peer
                                .outgoing
                                .try_send(Bytes::from_static(br#"{"k":"error","code":"busy"}"#));
                            continue;
                        }
                        input.push(("join", peer.id, &peer.profile, &peer.join))?;
                        peers.insert(peer.id, peer);
                    }
                    for (&cid, p) in &mut peers {
                        for _ in 0..4 {
                            match p.controls.try_recv() {
                                Ok(Request::Data(m)) => input.push(("message", cid, m))?,
                                Ok(Request::Rtt(rtt)) => input.push(("rtt", cid, rtt))?,
                                Err(mpsc::error::TryRecvError::Disconnected) => {
                                    gone.push(cid);
                                    break;
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    for cid in gone.drain(..) {
                        if peers.remove(&cid).is_some() {
                            input.push(("leave", cid))?;
                        }
                    }
                    let total = engine.tick(input.finish()?, &mut packets)?;
                    input.0.clear();
                    stats.new_cuts = total.saturating_sub(cuts);
                    cuts = total;
                }
                for packet in packets.drain(..) {
                    match packet.lane {
                        2 => {
                            let credit: Credit = serde_json::from_slice(&packet.data)?;
                            if jobs.try_send(credit).is_err() {
                                input.push(("saved", credit.0, credit.1, false))?;
                                eprintln!("XP writer queue full");
                            }
                        }
                        3 => {
                            let mut info: Value = serde_json::from_slice(&packet.data)?;
                            stats.map = info["index"].as_u64().unwrap_or_default();
                            info["version"] = json!(VERSION);
                            tx.send_replace(info);
                        }
                        0 | 1 | 4 => {
                            let cid = packet.to;
                            if let Some(client) = peers.get(&cid) {
                                stats.bytes += packet.data.len() as u64;
                                stats.peak_queued = stats
                                    .peak_queued
                                    .max(client.pending.load(Ordering::Relaxed));
                                if !client.send(packet) {
                                    gone.push(cid);
                                }
                            }
                        }
                        _ => bail!("invalid server lane"),
                    }
                }
                let worked = Instant::now();
                if worked.saturating_duration_since(next) < INTERVAL / 2 {
                    engine.idle();
                }
                let end = Instant::now();
                stats.record(next, begin, worked, end);
                if stats.steps.len() == 1200 {
                    let elapsed = end.duration_since(stats.start);
                    let window = std::mem::replace(&mut stats, Metrics::new());
                    stats.map = window.map;
                    let _ = reports.try_send((window, peers.len(), elapsed));
                }
                next += INTERVAL;
                // Do not catch up an unbounded stall by bursting stale simulation ticks.
                if end.saturating_duration_since(next) > INTERVAL * 4 {
                    next = end;
                }
                // Account for metrics and packet bookkeeping before sleeping.
                if let Some(remaining) = next.checked_duration_since(Instant::now()) {
                    thread::sleep(remaining);
                }
            }
            drop(jobs);
            drop(saved);
            writer
                .join()
                .ok()
                .context("profile writer exited unexpectedly")?;
            Ok(())
        })?;
    Ok((hub, handle))
}

struct Metrics {
    start: Instant,
    steps: Vec<u32>,
    bytes: u64,
    late: Duration,
    missed: u32,
    over: u32,
    wake: Duration,
    work: Duration,
    idle: Duration,
    peak_queued: usize,
    map: u64,
    new_cuts: u32,
    slowest: (u32, u64, u32),
}
impl Metrics {
    fn new() -> Self {
        Self {
            start: Instant::now(),
            steps: Vec::with_capacity(1200),
            bytes: 0,
            late: Duration::ZERO,
            missed: 0,
            over: 0,
            wake: Duration::ZERO,
            work: Duration::ZERO,
            idle: Duration::ZERO,
            peak_queued: 0,
            map: 0,
            new_cuts: 0,
            slowest: (0, 0, 0),
        }
    }
    fn record(&mut self, due: Instant, begin: Instant, worked: Instant, end: Instant) {
        let took = end.duration_since(begin);
        let elapsed_since_due = end.saturating_duration_since(due);
        self.wake = self.wake.max(begin.saturating_duration_since(due));
        self.work = self.work.max(worked.duration_since(begin));
        self.idle = self.idle.max(end.duration_since(worked));
        self.late = self.late.max(elapsed_since_due.saturating_sub(INTERVAL));
        self.missed += u32::from(elapsed_since_due > INTERVAL);
        self.over += u32::from(took > INTERVAL);
        let us = took.as_micros() as u32;
        self.slowest = self.slowest.max((us, self.map, self.new_cuts));
        self.steps.push(us);
    }
    fn report(mut self, peers: usize, duration: Duration) {
        self.steps.sort_unstable();
        let elapsed = duration.as_secs_f64();
        let mean = self.steps.iter().map(|&v| u64::from(v)).sum::<u64>() / self.steps.len() as u64;
        let peak = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let high = peak
            .lines()
            .find(|l| l.starts_with("VmHWM:"))
            .and_then(|l| l.split_whitespace().nth(1))
            .unwrap_or("?");
        println!("peers={peers} hz={:.1} tick_us_p50={} p95={} p99={} max={} over={} out_kbit={:.1} peak_kib={high} late_us={} missed={} queue={} over6={} slow_map={} slow_cuts={} wake_us={} work_us={} idle_us={} mean_us={mean}",
                1200. / elapsed,self.steps[599],self.steps[1139],self.steps[1187],self.steps[1199],
                self.over, self.bytes as f64 * 8. / 1000. / elapsed,self.late.as_micros(),self.missed,self.peak_queued,
                self.steps.len() - self.steps.partition_point(|v| *v <= 6000),self.slowest.1,self.slowest.2,
                self.wake.as_micros(), self.work.as_micros(), self.idle.as_micros());
    }
}

#[test]
fn metrics_separate_late_wakes_from_game_and_idle_work() {
    let mut m = Metrics::new();
    let t = m.start;
    let ms = |n| t + Duration::from_millis(n);
    m.record(t, ms(10), ms(11), ms(12));
    m.record(t, t, ms(4), ms(5));
    assert_eq!(m.steps, [2000, 5000]);
    assert_eq!(m.missed, 1);
    assert_eq!(m.over, 0);
    // Compare the unrounded interval, including a one-nanosecond overrun.
    m.record(t, t, t + INTERVAL, t + INTERVAL);
    let late = t + INTERVAL + Duration::from_nanos(1);
    m.record(t, t, late, late);
    assert_eq!((m.over, m.missed), (1, 2));
    assert_eq!(m.wake.as_millis(), 10);
    assert_eq!(m.work, INTERVAL + Duration::from_nanos(1));
    assert_eq!(m.idle.as_millis(), 1);
}
