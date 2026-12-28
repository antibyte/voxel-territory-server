use crate::{
    auth::Shared,
    config::Config,
    engine::VERSION,
    sim::{Client, Hub, Request},
};
use anyhow::{bail, ensure, Context, Result};
use axum::{
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use bytes::{Bytes, BytesMut};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU32, AtomicUsize, Ordering},
    Arc,
};
use tokio::{
    sync::{mpsc, watch, Semaphore},
    time::{interval, timeout, Duration, Instant},
};
use tower_http::{cors::CorsLayer, services::ServeDir};
use wtransport::{Connection, Endpoint, Identity, RecvStream, SendStream, ServerConfig};

const MAX_INPUT: usize = 2048;
const AUTH_LIMIT: Duration = Duration::from_secs(5);
static ID: AtomicU32 = AtomicU32::new(1);

// Ping once every two seconds. Use consecutive measurements, not the
// minimum used by hit rewind. A single spike cannot warn or evict anyone.
#[derive(Default)]
struct Latency {
    spectator: bool,
    poor: u8,
    severe: u8,
    good: u8,
    warned: bool,
}

impl Latency {
    // Only the room can confirm spectator intent. A queued player or an
    // existing player reconnecting with play=false still uses the limits.
    fn role_changed(&mut self, data: &[u8]) -> Result<bool> {
        if !data.starts_with(br#"{"k":"welcome","#) && !data.starts_with(br#"{"k":"next","#) {
            return Ok(false);
        }
        let spectator = serde_json::from_slice::<Value>(data)?["play"] == false;
        let clear = spectator && self.warned;
        if spectator != self.spectator {
            *self = Self {
                spectator,
                ..Self::default()
            };
        }
        Ok(clear)
    }

    fn sample(&mut self, ms: u32) -> Option<u32> {
        if self.spectator {
            return None;
        }
        self.poor = if ms > 100 {
            self.poor.saturating_add(1)
        } else {
            0
        };
        self.severe = if ms > 150 {
            self.severe.saturating_add(1)
        } else {
            0
        };
        self.good = if ms <= 100 {
            self.good.saturating_add(1)
        } else {
            0
        };
        if self.poor >= 3 {
            self.warned = true;
            Some(ms)
        } else if self.warned && self.good >= 2 {
            self.warned = false;
            Some(0)
        } else {
            None
        }
    }
}

#[test]
fn latency_uses_sustained_server_measurements() {
    let mut link = Latency::default();
    for ms in [101, 100, 800, 700, 100, 101, 101] {
        assert_eq!(link.sample(ms), None);
    }
    assert_eq!(link.sample(101), Some(101));
    for _ in 0..24 {
        assert_eq!(link.sample(150), Some(150));
        assert_eq!(link.severe, 0);
    }
    assert_eq!(link.sample(100), None);
    assert_eq!(link.sample(100), Some(0));
    for _ in 0..9 {
        link.sample(180);
        assert!(link.severe < 10);
    }
    link.sample(150);
    assert_eq!(link.severe, 0);
    for _ in 0..10 {
        link.sample(151);
    }
    assert_eq!(link.severe, 10);
}

#[test]
fn spectator_exemption_ends_when_requesting_play() {
    let mut link = Latency::default();
    let watch = br#"{"k":"welcome","play":false}"#;
    assert!(!link.role_changed(watch).unwrap());
    for _ in 0..20 {
        assert_eq!(link.sample(420), None);
    }
    link.role_changed(br#"{"k":"next","play":true}"#).unwrap();
    // Camera changes while waiting or respawning are not role changes.
    for _ in 0..2 {
        assert_eq!(link.sample(220), None);
        link.role_changed(br#"{"k":"seat","mode":"team"}"#).unwrap();
    }
    assert_eq!(link.sample(220), Some(220));
    assert!(link.role_changed(br#"{"k":"next","play":false}"#).unwrap());
    assert_eq!(link.sample(220), None);
    link.role_changed(br#"{"k":"welcome","play":true}"#)
        .unwrap();
    for _ in 0..10 {
        link.sample(200);
    }
    assert_eq!(link.severe, 10);
}

#[test]
fn burst_preserves_reliable_controls() {
    let (tx, _rx) = mpsc::channel(24);
    for _ in 0..100 {
        enqueue(&tx, json!({"k":"i"})).unwrap();
        enqueue(&tx, json!({"k":"ack"})).unwrap();
    }
    assert_eq!(tx.capacity(), 6);
    for n in 1..=3 {
        enqueue(&tx, json!({"k":"regionAck","n":n})).unwrap();
    }
    enqueue(&tx, json!({"k":"focus","quiet":true})).unwrap();
    assert_eq!(tx.capacity(), 2);
}

#[derive(Clone)]
pub struct Network {
    pub config: Arc<Config>,
    pub db: Shared,
    pub hub: Hub,
    pub permits: Arc<Semaphore>,
}
pub fn routes(network: Network) -> Router {
    let c = &network.config;
    let origins: Vec<HeaderValue> = c.origins.iter().map(|o| o.parse().unwrap()).collect();
    let auth = Router::new()
        .route("/v1/challenge", post(crate::auth::challenge))
        .route("/v1/proof", post(crate::auth::proof))
        .with_state(network.db.clone());
    let auth = if c.quic_bind.is_some() {
        auth.layer(axum::middleware::from_fn(proxy_address))
    } else {
        auth
    };
    let endpoints = Router::new()
        .route("/v1/info", get(info))
        .route("/v1/ws", get(ws))
        .with_state(network.clone())
        .merge(auth)
        .layer(axum::extract::DefaultBodyLimit::max(MAX_INPUT))
        .layer(axum::middleware::map_response(|mut r: Response| async {
            r.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            r
        }))
        .layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::POST, Method::GET])
                .allow_headers([header::CONTENT_TYPE]),
        );
    if let Some(path) = &c.web_root {
        endpoints.fallback_service(ServeDir::new(path))
    } else {
        endpoints
    }
}

// Only enabled behind an explicitly configured local proxy that overwrites X-Real-IP.
async fn proxy_address(mut req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    use axum::extract::ConnectInfo;
    use std::net::{IpAddr, SocketAddr};
    let ip = req
        .headers()
        .get("x-real-ip")
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.parse::<IpAddr>().ok());
    if let Some(ip) = ip {
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::new(ip, 0)));
        next.run(req).await
    } else {
        StatusCode::BAD_REQUEST.into_response()
    }
}
async fn info(State(net): State<Network>) -> Response {
    let mut res = net.hub.info.borrow().clone();
    if res.is_null() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    res["webtransport"] = json!(net.config.certificate.is_some());
    Json(res).into_response()
}
async fn ws(State(net): State<Network>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !net
        .config
        .origins
        .iter()
        .any(|o| Some(o.as_str()) == origin)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(permit) = net.permits.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    upgrade
        .max_frame_size(MAX_INPUT)
        .max_message_size(MAX_INPUT)
        .on_upgrade(move |socket| async move {
            let _hold = permit;
            report("ws", net.serve(Transport::Socket(Box::new(socket))).await);
        })
}

pub async fn udp(net: Network) -> Result<()> {
    let c = &net.config;
    let Some(cert) = c.certificate.as_ref() else {
        return std::future::pending().await;
    };
    let identity = Identity::load_pemfiles(cert, c.private_key.as_ref().unwrap()).await?;
    let transport = ServerConfig::builder()
        .with_bind_address(c.quic_bind.unwrap_or(c.bind))
        .with_identity(identity)
        .build();
    let endpoint = Endpoint::server(transport)?;
    loop {
        let session = endpoint.accept().await;
        let Ok(permit) = net.permits.clone().try_acquire_owned() else {
            continue;
        };
        let network = net.clone();
        tokio::spawn(async move {
            let _hold = permit;
            let accepted = timeout(AUTH_LIMIT, async {
                let req = session.await?;
                if req.path() != "/v1/wt"
                    || !network
                        .config
                        .origins
                        .iter()
                        .any(|o| Some(o.as_str()) == req.origin())
                {
                    req.forbidden().await;
                    bail!("forbidden");
                }
                let conn = req.accept().await?;
                ensure!(
                    conn.max_datagram_size().unwrap_or_default() >= 800,
                    "datagrams unavailable"
                );
                let (tx, rx) = conn.accept_bi().await?;
                Ok::<_, anyhow::Error>(Transport::Quic {
                    conn,
                    tx,
                    rx,
                    pending: BytesMut::new(),
                    terrain: None,
                    radio: None,
                })
            })
            .await;
            if let Ok(Ok(stream)) = accepted {
                report("wt", network.serve(stream).await);
            }
        });
    }
}

// Never log client data, ticket material, or untrusted transport errors.
fn report(kind: &str, result: Result<()>) {
    if let Err(e) = result {
        let reason = match e.to_string().as_str() {
            "refused" | "closed" => return,
            "too frequent" => "rate",
            "input backlog" => "input",
            "idle client" => "idle",
            _ if e.is::<tokio::time::error::Elapsed>() => "timeout",
            _ => "stream",
        };
        eprintln!("connection_end={reason} transport={kind}");
    }
}

fn enqueue(cmd: &mpsc::Sender<Request>, msg: Value) -> Result<()> {
    // Movement and snapshot acknowledgments are redundant. Keep room for
    // terrain ACKs and reliable controls even during a catch-up burst.
    if cmd.capacity() <= 6 && (msg["k"] == "i" || msg["k"] == "ack") {
        return Ok(());
    }
    cmd.try_send(Request::Data(msg))
        .map_err(|_| anyhow::anyhow!("input backlog"))
}

enum Transport {
    Socket(Box<WebSocket>),
    Quic {
        conn: Connection,
        tx: SendStream,
        rx: RecvStream,
        pending: BytesMut,
        terrain: Option<SendStream>,
        radio: Option<SendStream>,
    },
}

// Terrain can be much larger than one WebTransport datagram. Compress on
// the network task, outside the fixed-step simulation. Coordinates retain
// their exact representation on both browser transports.
fn terrain(data: Bytes, compact: bool) -> Bytes {
    if !compact || data.len() < 512 {
        return data;
    }
    let bytes = miniz_oxide::deflate::compress_to_vec_zlib(&data, 1);
    if bytes.len() < data.len() {
        bytes.into()
    } else {
        data
    }
}

async fn reliable(
    conn: &Connection,
    stream: &mut Option<SendStream>,
    data: Bytes,
    priority: i32,
) -> Result<()> {
    if stream.is_none() {
        let s = conn.open_uni().await?.await?;
        s.set_priority(priority);
        *stream = Some(s);
    }
    let tx = stream.as_mut().context("missing stream")?;
    tx.write_all(&(data.len() as u32).to_be_bytes()).await?;
    tx.write_all(&data).await?;
    Ok(())
}

impl Transport {
    // Ordered JSON with newline framing. The separate datagram lane carries
    // redundant controls and bounded replaceable poses.
    async fn receive(&mut self, datagrams: bool) -> Result<Value> {
        match self {
            Self::Socket(ws) => loop {
                match ws.recv().await.context("closed")?? {
                    Message::Text(t) => return Ok(serde_json::from_slice(t.as_bytes())?),
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => bail!("closed"),
                }
            },
            Self::Quic {
                conn, rx, pending, ..
            } => {
                let mut buf = [0; MAX_INPUT];
                loop {
                    if let Some(end) = pending.iter().position(|&b| b == b'\n') {
                        ensure!(end <= MAX_INPUT, "message size");
                        return Ok(serde_json::from_slice(&pending.split_to(end + 1))?);
                    }
                    ensure!(pending.len() <= MAX_INPUT, "message size");
                    tokio::select! {
                        read=rx.read(&mut buf)=>{
                            let n=read?.context("closed")?;
                            pending.extend_from_slice(&buf[..n]);
                        },
                        datagram=conn.receive_datagram(),if datagrams=>{
                            let msg=datagram?;
                            ensure!(msg.len()<=MAX_INPUT,"datagram size");
                            let m:Value=serde_json::from_slice(&msg)?;
                            ensure!(m["k"]=="i" || m["k"]=="ack","not a datagram");
                            return Ok(m);
                        }
                    }
                }
            }
        }
    }

    async fn write(&mut self, data: Bytes, fast: bool, compact: bool) -> Result<()> {
        let region = !fast && data.starts_with(br#"{"k":"region","#);
        let chat = !fast && data.starts_with(br#"{"k":"chat","#);
        let data = if region { terrain(data, compact) } else { data };
        match self {
            Self::Socket(ws) => {
                let msg = if fast {
                    Message::Binary(data)
                } else if region && compact {
                    let mut frame = BytesMut::with_capacity(data.len() + 4);
                    frame.extend_from_slice(&u32::MAX.to_be_bytes());
                    frame.extend_from_slice(&data);
                    Message::Binary(frame.freeze())
                } else {
                    Message::Text(data.try_into()?)
                };
                ws.send(msg).await?;
            }
            Self::Quic {
                conn,
                tx,
                terrain,
                radio,
                ..
            } => {
                if fast {
                    conn.send_datagram(&data)?;
                } else if region {
                    reliable(conn, terrain, data, -1).await?;
                } else if chat {
                    reliable(conn, radio, data, 1).await?;
                } else {
                    tx.write_all(&data).await?;
                    tx.write_all(b"\n").await?;
                }
            }
        }
        Ok(())
    }
    async fn send(&mut self, data: Bytes, fast: bool, compact: bool) -> Result<()> {
        timeout(Duration::from_secs(2), self.write(data, fast, compact)).await?
    }
    async fn error(&mut self, code: &str) -> Result<()> {
        self.send(
            json!({"k":"error","code":code}).to_string().into(),
            false,
            false,
        )
        .await?;
        if let Self::Quic { tx, .. } = self {
            let _ = timeout(Duration::from_millis(300), tx.finish()).await;
        }
        bail!("refused");
    }
}

impl Network {
    async fn serve(&self, mut transport: Transport) -> Result<()> {
        let mut join = timeout(AUTH_LIMIT, transport.receive(false)).await??;
        if join["k"] != "join" || join["version"] != VERSION {
            return transport.error("version").await;
        }
        let ticket = join
            .as_object_mut()
            .and_then(|o| o.remove("ticket"))
            .context("ticket missing")?;
        let db = self.db.clone();
        let claimed =
            tokio::task::spawn_blocking(move || db.lock().ok()?.claim(ticket.as_str()?)).await?;
        let Some((profile, mut revoked)) = claimed else {
            return transport.error("invalid").await;
        };
        let compact = join["compact"].as_bool().unwrap_or(false);
        let (cmd, controls) = mpsc::channel(24);
        let (outgoing, mut rx) = mpsc::channel(96);
        let (latest, mut poses) = watch::channel(Bytes::new());
        let pending = Arc::new(AtomicUsize::new(0));
        let client = Client {
            id: ID.fetch_add(1, Ordering::Relaxed),
            profile,
            join,
            controls,
            outgoing,
            latest,
            pending: pending.clone(),
        };
        if self.hub.connect.try_send(client).is_err() {
            return transport.error("busy").await;
        }
        let mut pulse = interval(Duration::from_secs(2));
        pulse.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Keep the handshake and initial map load out of latency decisions.
        pulse.reset();
        let mut quality = Latency::default();
        let mut ping = String::new();
        let mut sent = Instant::now();
        let mut last = sent;
        let mut tokens = 100.;
        let mut pos = 0;
        let mut rtts = [300u32; 6];
        loop {
            tokio::select! {
                biased;
                _=revoked.changed()=>return transport.error("replaced").await,
                _=pulse.tick()=>{
                    // Ordinary inputs cannot stand in for the outstanding reply.
                    if !ping.is_empty() {
                        ensure!(sent.elapsed()<Duration::from_secs(10),"idle client");
                        continue;
                    }
                    ping=crate::profiles::random_code();
                    sent=Instant::now();
                    transport.send(json!({"k":"ping","n":ping}).to_string().into(),false,false).await?;
                }
                next=rx.recv()=>{
                    let Some(data)=next else { break };
                    let len=data.len();
                    if quality.role_changed(&data)? {
                        transport.send(Bytes::from_static(br#"{"k":"latency","ms":0}"#),false,false).await?;
                    }
                    transport.send(data,false,compact).await?;
                    pending.fetch_sub(len,Ordering::Relaxed);
                },
                changed=poses.changed()=>{
                    if changed.is_err() { break; }
                    let data = poses.borrow_and_update().clone();
                    transport.send(data,true,false).await?;
                },
                incoming=transport.receive(true)=>{
                    let msg=incoming?;
                    let now=Instant::now();
                    tokens=f64::min(100., tokens+now.duration_since(last).as_secs_f64()*150.);
                    last=now;
                    // A catch-up burst may contain seconds of obsolete input.
                    // Preserve the sustained rate limit and the reliable lane.
                    tokens-=1.;
                    ensure!(tokens>=-100.,"too frequent");
                    if tokens<0. && (msg["k"]=="ack" || msg["k"]=="i") {continue;}
                    if msg["k"]=="pong" {
                        if ping.is_empty() || msg["n"]!=ping { continue; }
                        let time=match &transport {
                            Transport::Quic {conn,..}=>conn.rtt(),
                            _=>now.duration_since(sent),
                        };
                        let ms=time.as_millis().min(3000) as u32;
                        rtts[pos]=ms;
                        pos=(pos+1)%rtts.len();
                        let _=cmd.try_send(Request::Rtt(*rtts.iter().min().unwrap()));
                        ping.clear();
                        if let Some(notice)=quality.sample(ms) {
                            if quality.severe>=10 || quality.poor==6 {
                                let mut sample=rtts;
                                sample.sort_unstable();
                                let kind=if matches!(transport,Transport::Socket(_)) {"ws"} else {"wt"};
                                eprintln!("slow_link transport={kind} samples=6 min_ms={} median_ms={} max_ms={} disconnect={}",
                                    sample[0],(sample[2]+sample[3])/2,sample[5],quality.severe>=10);
                            }
                            if quality.severe>=10 {
                                let _=cmd.try_send(Request::Data(json!({"k":"leave"})));
                                return transport.error("latency").await;
                            }
                            transport.send(json!({"k":"latency","ms":notice}).to_string().into(),false,false).await?;
                        }
                    } else if msg["k"]=="leave" {
                        let _=cmd.try_send(Request::Data(msg));
                        break;
                    } else {
                        enqueue(&cmd,msg)?;
                    }
                },
            }
        }
        Ok(())
    }
}
