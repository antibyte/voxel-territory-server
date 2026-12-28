use crate::profiles::{random_code, Profile, Profiles, Proof};
use axum::{
    extract::{ConnectInfo, State},
    http::StatusCode,
    Json,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::watch, task};

pub type Shared = Arc<Mutex<Accounts>>;
type ApiError = (StatusCode, Json<Value>);
fn error(code: &'static str) -> ApiError {
    let status = match code {
        "busy" => StatusCode::TOO_MANY_REQUESTS,
        "storage" => StatusCode::SERVICE_UNAVAILABLE,
        "taken" => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(json!({ "code": code })))
}

pub struct Accounts {
    pub db: Profiles,
    nonces: HashMap<String, Instant>,
    tickets: HashMap<String, (i64, i64, Instant)>,
    limits: HashMap<IpAddr, (Instant, u16, u16)>,
    active: HashMap<i64, watch::Sender<bool>>,
}

impl Accounts {
    pub fn new(db: Profiles) -> Shared {
        Arc::new(Mutex::new(Self {
            db,
            nonces: HashMap::new(),
            tickets: HashMap::new(),
            active: HashMap::new(),
            limits: HashMap::new(),
        }))
    }
    fn prune(&mut self, now: Instant) {
        self.limits.retain(|_, v| now < v.0);
        self.nonces.retain(|_, end| now < *end);
        self.tickets.retain(|_, v| now < v.2);
        self.active.retain(|_, tx| !tx.is_closed());
    }
    fn challenge(&mut self, ip: IpAddr) -> Result<Value, &'static str> {
        let now = Instant::now();
        self.prune(now);
        if self.nonces.len() >= 512 || self.limits.len() >= 1024 {
            return Err("busy");
        }
        let entry = self
            .limits
            .entry(ip)
            .or_insert((now + Duration::from_secs(60), 0, 0));
        if entry.1 >= 96 || entry.2 >= 8 {
            return Err("busy");
        }
        entry.1 += 1;
        let nonce = random_code();
        self.nonces
            .insert(nonce.clone(), now + Duration::from_secs(45));
        Ok(json!({ "nonce": nonce }))
    }
    fn prove(&mut self, ip: IpAddr, p: Proof) -> Result<Value, &'static str> {
        let now = Instant::now();
        self.prune(now);
        if self.nonces.remove(&p.nonce).is_none() {
            return Err("invalid");
        }
        if self.tickets.len() >= 512 || self.limits.len() >= 1024 {
            return Err("busy");
        }
        let entry = self
            .limits
            .entry(ip)
            .or_insert((now + Duration::from_secs(60), 0, 0));
        if entry.2 >= 8 {
            return Err("busy");
        }
        let rotate = p.op == "recover";
        let (profile, code) = self.db.authenticate(p).inspect_err(|_| entry.2 += 1)?;
        let id = profile.id;
        self.tickets.retain(|_, value| value.0 != id);
        if rotate {
            if let Some(tx) = self.active.remove(&id) {
                tx.send_replace(true);
            }
        }
        let ticket = random_code();
        self.tickets.insert(
            ticket.clone(),
            (id, profile.version, now + Duration::from_secs(30)),
        );
        Ok(json!({ "profile": profile, "ticket": ticket, "recovery": code }))
    }

    pub fn claim(&mut self, ticket: &str) -> Option<(Profile, watch::Receiver<bool>)> {
        self.prune(Instant::now());
        let (id, revision, _) = self.tickets.remove(ticket)?;
        let profile = self.db.current(id, revision).ok()?;
        let (tx, rx) = watch::channel(false);
        if let Some(old) = self.active.insert(id, tx) {
            old.send_replace(true);
        }
        Some((profile, rx))
    }
}
async fn request(
    shared: Shared,
    f: impl FnOnce(&mut Accounts) -> Result<Value, &'static str> + Send + 'static,
) -> Result<Json<Value>, ApiError> {
    task::spawn_blocking(move || {
        let mut state = shared.lock().map_err(|_| "storage")?;
        f(&mut state)
    })
    .await
    .map_err(|_| error("storage"))?
    .map(Json)
    .map_err(error)
}

pub async fn challenge(
    State(state): State<Shared>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
) -> Result<Json<Value>, ApiError> {
    request(state, move |s| s.challenge(addr.ip())).await
}
pub async fn proof(
    State(state): State<Shared>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(p): Json<Proof>,
) -> Result<Json<Value>, ApiError> {
    request(state, move |s| s.prove(addr.ip(), p)).await
}
