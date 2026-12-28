mod auth;
mod config;
mod engine;
mod network;
mod profiles;
mod sim;

use anyhow::{Context, Result};
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{atomic::Ordering, Arc},
};
use tokio::sync::Semaphore;

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let path = std::env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| "server.json".into());
    if path.to_str() == Some("--witness") {
        let mut engine = engine::Engine::new()?;
        let mut out = vec![];
        engine.tick("witness", &mut out)?;
        println!("{}", std::str::from_utf8(&out[0].data)?);
        return Ok(());
    }
    let c = Arc::new(config::Config::load(&path)?);
    let db = auth::Accounts::new(profiles::Profiles::open(&c.database)?);
    let (mut hub, worker) = sim::start(&c, db.clone())?;
    hub.info.changed().await.context("simulation startup")?;
    let network = network::Network {
        config: c.clone(),
        hub: hub.clone(),
        db,
        permits: Arc::new(Semaphore::new(96)),
    };
    let app = network::routes(network.clone()).into_make_service_with_connect_info::<SocketAddr>();
    println!(
        "Voxel Territory {} on {} ({} active, {} viewers)",
        engine::VERSION,
        c.bind,
        c.player_slots,
        c.spectator_slots
    );
    let http = async {
        if let (Some(cert), Some(key)) = (&c.certificate, &c.private_key) {
            let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(cert, key).await?;
            axum_server::bind_rustls(c.bind, tls).serve(app).await?;
        } else {
            axum_server::bind(c.bind).serve(app).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let result = tokio::select! {
        result=http=>result,
        result=network::udp(network)=>result,
        _=shutdown()=>Ok(()),
        _=async {while !worker.is_finished(){tokio::time::sleep(std::time::Duration::from_millis(500)).await;}}=>Ok(()),
    };
    hub.stop.store(true, Ordering::Release);
    worker.join().ok().context("simulation terminated")??;
    result
}
