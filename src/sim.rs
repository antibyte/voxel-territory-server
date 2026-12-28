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
    let stop = hub.stop.clone();
    let options = serde_json::to_string(config)?;
    let handle = thread::Builder::new()
        .name("world".into())
        .stack_size(4 << 20)
        .spawn(move || {
            let mut engine = Engine::new()?;
            let mut packets = vec![];
            let mut peers = HashMap::<u32, Client>::new();
            let mut input = Vec::new();
            let mut gone = vec![];
            let mut cuts = engine.tick(&options, &mut packets)?;
            let mut next = Instant::now();
            let mut stats = Metrics::new();
            while !stop.load(Ordering::Acquire) {
                let begin = Instant::now();
                // Drain the startup map before accepting the first players.
                if packets.is_empty() {
                    for (id, k, ok) in saved.try_iter().take(128) {
                        input.push(json!(["saved", id, k, ok]));
                    }
                    for peer in rx.try_iter().take(4) {
                        if peers.len() >= 96 {
                            let _ = peer
                                .outgoing
                                .try_send(Bytes::from_static(br#"{"k":"error","code":"busy"}"#));
                            continue;
                        }
                        input.push(json!(["join", peer.id, peer.profile, peer.join]));
                        peers.insert(peer.id, peer);
                    }
                    for (&cid, p) in &mut peers {
                        for _ in 0..4 {
                            match p.controls.try_recv() {
                                Ok(Request::Data(m)) => {
                                    input.push(Value::Array(vec!["message".into(), cid.into(), m]))
                                }
                                Ok(Request::Rtt(rtt)) => input.push(json!(["rtt", cid, rtt])),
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
                            input.push(json!(["leave", cid]));
                        }
                    }
                    let raw = if input.is_empty() {
                        String::new()
                    } else {
                        serde_json::to_string(&input)?
                    };
                    input.clear();
                    let total = engine.tick(&raw, &mut packets)?;
                    stats.new_cuts = total.saturating_sub(cuts);
                    cuts = total;
                }
                for packet in packets.drain(..) {
                    match packet.lane {
                        2 => {
                            let credit: Credit = serde_json::from_slice(&packet.data)?;
                            if jobs.try_send(credit).is_err() {
                                input.push(json!(["saved", credit.0, credit.1, false]));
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
                if next.elapsed() < INTERVAL / 2 {
                    engine.idle();
                }
                let end = Instant::now();
                stats.record(
                    end.duration_since(begin),
                    end.saturating_duration_since(next),
                    peers.len(),
                );
                next += INTERVAL;
                // Do not catch up an unbounded stall by bursting stale simulation ticks.
                if end.saturating_duration_since(next) > INTERVAL * 4 {
                    next = end;
                }
                if next > end {
                    thread::sleep(next - end);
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
            peak_queued: 0,
            map: 0,
            new_cuts: 0,
            slowest: (0, 0, 0),
        }
    }
    fn record(&mut self, took: Duration, elapsed_since_due: Duration, peers: usize) {
        self.late = self.late.max(elapsed_since_due.saturating_sub(INTERVAL));
        self.missed += u32::from(elapsed_since_due > INTERVAL);
        let us = took.as_micros() as u32;
        self.slowest = self.slowest.max((us, self.map, self.new_cuts));
        self.steps.push(us);
        if self.steps.len() == 1200 {
            self.steps.sort_unstable();
            let elapsed = self.start.elapsed().as_secs_f64();
            let peak = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
            let high = peak
                .lines()
                .find(|l| l.starts_with("VmHWM:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("?");
            println!("peers={peers} hz={:.1} tick_us_p50={} p95={} p99={} max={} over={} out_kbit={:.1} peak_kib={high} late_us={} missed={} queue={} over6={} slow_map={} slow_cuts={}",
                1200. / elapsed,self.steps[599],self.steps[1139],self.steps[1187],self.steps[1199],
                self.steps.iter().filter(|v| **v > 8333).count(), self.bytes as f64 * 8. / 1000. / elapsed,self.late.as_micros(),self.missed,self.peak_queued,
                self.steps.len() - self.steps.partition_point(|v| *v <= 6000),self.slowest.1,self.slowest.2);
            self.slowest = (0, 0, 0);
            self.steps.clear();
            self.bytes = 0;
            self.late = Duration::ZERO;
            self.missed = 0;
            self.peak_queued = 0;
            self.start = Instant::now();
        }
    }
}
