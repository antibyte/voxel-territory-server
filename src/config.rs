use anyhow::{ensure, Context, Result};
use axum::http::Uri;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub bind: SocketAddr,
    pub quic_bind: Option<SocketAddr>,
    pub origins: Vec<String>,
    pub certificate: Option<PathBuf>,
    pub private_key: Option<PathBuf>,
    pub web_root: Option<PathBuf>,
    pub database: PathBuf,
    pub player_slots: u8,
    pub spectator_slots: u8,
    pub bots_enabled: bool,
    pub max_bots: u8,
    pub maps: Vec<u8>,
    pub mode: String,
    pub friendly_fire: bool,
    pub respawn_seconds: u8,
    pub difficulty: u8,
    pub seed: u32,
}
impl Config {
    pub fn load(path: &Path) -> Result<Self> {
        let c: Self = serde_json::from_slice(&fs::read(path).context("open config")?)?;
        c.validate()?;
        if let Some(dir) = c.database.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(dir)?;
        }
        if let Some(root) = &c.web_root {
            let root = root.canonicalize().context("open web_root")?;
            ensure!(
                root.join("index.html").is_file(),
                "web_root needs index.html"
            );
            let parent = c.database.parent().unwrap_or(Path::new("."));
            ensure!(
                !fs::canonicalize(if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                })?
                .starts_with(&root),
                "database directory must be outside web_root"
            );
            for file in [
                Some(path),
                c.certificate.as_deref(),
                c.private_key.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                ensure!(
                    !file.canonicalize()?.starts_with(&root),
                    "private files must be outside web_root"
                );
            }
            public_files(&root, &root)?;
        }
        Ok(c)
    }

    fn validate(&self) -> Result<()> {
        ensure!(
            matches!(self.player_slots, 16 | 32),
            "player_slots must be 16 or 32"
        );
        ensure!(
            matches!(self.spectator_slots, 4 | 8),
            "spectator_slots must be 4 or 8"
        );
        ensure!(
            self.max_bots <= self.player_slots,
            "max_bots exceeds player_slots"
        );
        ensure!(
            !self.maps.is_empty() && self.maps.len() <= 64 && self.maps.iter().all(|n| *n < 7),
            "maps must contain indices 0 to 6"
        );
        ensure!(
            matches!(
                self.mode.as_str(),
                "objective" | "survival" | "panzerfaust" | "stopwatch"
            ),
            "unknown mode"
        );
        ensure!(
            self.difficulty <= 2 && matches!(self.respawn_seconds, 3 | 10),
            "difficulty 0..2, respawn_seconds 3 or 10"
        );
        ensure!(self.bind.port() > 0, "fixed port required");
        let secure = self.certificate.is_some();
        ensure!(
            secure == self.private_key.is_some(),
            "certificate and private_key must be supplied together"
        );
        if let Some(udp) = self.quic_bind {
            ensure!(
                secure && self.bind.ip().is_loopback() && udp.port() != 0,
                "a separate QUIC address requires a TLS loopback proxy"
            );
        }
        ensure!(
            secure || self.bind.ip().is_loopback(),
            "TLS is required off loopback"
        );
        ensure!(
            !self.origins.is_empty(),
            "at least one allowed origin required"
        );
        for origin in &self.origins {
            let uri: Uri = origin.parse()?;
            let auth = uri
                .authority()
                .context("missing origin authority")?
                .as_str();
            let scheme = uri.scheme_str().context("missing scheme")?;
            ensure!(origin == &format!("{scheme}://{auth}") && !auth.contains(['@','*']) &&
                (scheme == "https" || (scheme == "http" && self.bind.ip().is_loopback() &&
                 matches!(uri.host(), Some("localhost" | "127.0.0.1" | "[::1]")))),
                "origins must be exact HTTPS origins or local test origins without a trailing slash");
        }
        Ok(())
    }
}

// Serve a dedicated export only, never the source checkout or a user home.
fn public_files(root: &Path, path: &Path) -> Result<()> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let file = entry.path();
        let kind = entry.file_type()?;
        ensure!(
            !entry.file_name().to_string_lossy().starts_with('.') && !kind.is_symlink(),
            "private file or symlink under web_root"
        );
        if kind.is_dir() {
            public_files(root, &file)?;
        } else {
            let relative = file.strip_prefix(root)?;
            let valid = matches!(
                file.extension().and_then(|v| v.to_str()),
                Some(
                    "js" | "css"
                        | "webp"
                        | "png"
                        | "ogg"
                        | "mp3"
                        | "woff2"
                        | "ttf"
                        | "svg"
                        | "jpg"
                        | "ico"
                        | "avif"
                        | "wasm"
                )
            );
            ensure!(
                kind.is_file()
                    && (valid
                        || matches!(
                            relative.to_str(),
                            Some("index.html" | "licenses.txt" | "3d/voxel-territory/kit.json")
                        )
                        || (relative.starts_with("lang")
                            && file.extension().is_some_and(|x| x == "json"))),
                "unapproved static file {}",
                relative.display()
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_and_insecure_config() {
        let mut c: Config = serde_json::from_str(include_str!("../server.example.json")).unwrap();
        assert!(c.validate().is_ok());
        c.max_bots = 17;
        assert!(c.validate().is_err());
        c.max_bots = 0;
        c.spectator_slots = 5;
        assert!(c.validate().is_err());
        c.spectator_slots = 8;
        c.player_slots = 32;
        c.bind = "0.0.0.0:443".parse().unwrap();
        assert!(c.validate().is_err());
        c.certificate = Some("cert.pem".into());
        c.private_key = Some("key.pem".into());
        c.origins = vec!["https://game.example".into()];
        assert!(c.validate().is_ok());
        c.quic_bind = Some(c.bind);
        assert!(c.validate().is_err());
        c.bind = "127.0.0.1:8787".parse().unwrap();
        assert!(c.validate().is_ok());
        c.origins[0].push_str("/bad");
        assert!(c.validate().is_err());
    }
}
