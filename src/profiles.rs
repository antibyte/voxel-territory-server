use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
    signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug, Serialize)]
pub struct Profile {
    pub id: i64,
    pub name: String,
    pub version: i64,
    pub xp: [u32; 7],
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proof {
    pub op: String,
    pub nonce: String,
    pub name: String,
    pub key: String,
    pub signature: String,
    pub recovery: Option<String>,
}

pub fn random_code() -> String {
    let mut raw = [0u8; 24];
    SystemRandom::new().fill(&mut raw).expect("system entropy");
    B64.encode(raw)
}

fn normalize(raw: &str) -> Option<(String, String)> {
    let name = raw.trim().nfkc().collect::<String>();
    if !(2..=20).contains(&name.chars().count())
        || name.contains("  ")
        || !name.chars().all(|c| {
            c.is_alphanumeric()
                || unicode_normalization::char::is_combining_mark(c)
                || matches!(c, ' ' | '-' | '_' | '.')
        })
        || !name.chars().any(|c| c.is_alphanumeric())
    {
        return None;
    }
    let key = name.to_uppercase().to_lowercase().nfkc().collect();
    Some((name, key))
}

pub struct Profiles(Connection);
impl Profiles {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch("PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            PRAGMA foreign_keys=ON;
            PRAGMA cache_size=-2048;
            PRAGMA busy_timeout=1000;
            CREATE TABLE IF NOT EXISTS players (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                canonical TEXT NOT NULL UNIQUE,
                public_key BLOB NOT NULL UNIQUE,
                revision INTEGER NOT NULL DEFAULT 1,
                verifier BLOB NOT NULL,
                xp TEXT NOT NULL DEFAULT '[0,0,0,0,0,0,0]'
            );
            CREATE TABLE IF NOT EXISTS credits (
                run TEXT NOT NULL, n INTEGER NOT NULL, player INTEGER NOT NULL REFERENCES players(id),
                skill INTEGER NOT NULL, amount INTEGER NOT NULL,
                PRIMARY KEY(run,n)
            ) WITHOUT ROWID;")?;
        Ok(Self(db))
    }

    pub fn authenticate(&mut self, p: Proof) -> Result<(Profile, Option<String>), &'static str> {
        let (display, canonical) = normalize(&p.name).ok_or("name")?;
        let key = B64.decode(&p.key).map_err(|_| "key")?;
        let signature = B64.decode(&p.signature).map_err(|_| "invalid")?;
        let text = format!("VT1\n{}\n{}\n{}\n{}", p.op, p.nonce, p.name, p.key);
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &key)
            .verify(text.as_bytes(), &signature)
            .map_err(|_| "invalid")?;
        let tx = self.0.transaction().map_err(|_| "storage")?;
        let mut recovery = None;
        match p.op.as_str() {
            "register" | "recover" | "resume" => {
                let code = random_code();
                let hash = digest::digest(&digest::SHA256, code.as_bytes());
                if p.op == "resume" {
                    // A lost response can only be retried by the current signing key.
                    let changed = tx
                        .execute(
                            "UPDATE players SET verifier=?1 WHERE canonical=?2 AND public_key=?3",
                            params![hash.as_ref(), canonical, key],
                        )
                        .map_err(|_| "storage")?;
                    if changed == 0 {
                        return Err("invalid");
                    }
                } else if p.op == "register" {
                    let inserted = tx
                        .execute(
                            "INSERT INTO players(name,canonical,public_key,verifier)
                        VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING",
                            params![display, canonical, key, hash.as_ref()],
                        )
                        .map_err(|_| "storage")?;
                    if inserted == 0 {
                        return Err("taken");
                    }
                } else {
                    let previous = p.recovery.ok_or("invalid")?;
                    let check = digest::digest(&digest::SHA256, previous.trim().as_bytes());
                    let updated = tx
                        .execute(
                            "UPDATE players SET public_key=?1, verifier=?2, revision=revision+1
                        WHERE canonical=?3 AND verifier=?4 AND public_key<>?1",
                            params![key, hash.as_ref(), canonical, check.as_ref()],
                        )
                        .map_err(|_| "invalid")?;
                    if updated == 0 {
                        return Err("invalid");
                    }
                }
                recovery = Some(code);
            }
            "login" => {}
            _ => return Err("invalid"),
        }
        let profile = tx
            .query_row(
                "SELECT id,name,revision,xp FROM players WHERE canonical=?1 AND public_key=?2",
                params![canonical, key],
                Self::player,
            )
            .optional()
            .map_err(|_| "storage")?
            .ok_or("invalid")?;
        tx.commit().map_err(|_| "storage")?;
        Ok((profile, recovery))
    }

    fn player(row: &rusqlite::Row) -> rusqlite::Result<Profile> {
        let data: String = row.get(3)?;
        let xp = serde_json::from_str(&data).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
        })?;
        Ok(Profile {
            id: row.get(0)?,
            name: row.get(1)?,
            version: row.get(2)?,
            xp,
        })
    }
    pub fn current(&self, id: i64, version: i64) -> Result<Profile> {
        self.0
            .query_row(
                "SELECT id,name,revision,xp FROM players WHERE id=?1 AND revision=?2",
                params![id, version],
                Self::player,
            )
            .context("profile expired")
    }

    // Only the simulation writer constructs credits. A retried batch is idempotent.
    pub fn credit(&mut self, run: &str, batch: &[Credit]) -> Result<()> {
        let tx = self.0.transaction()?;
        for &Credit(id, n, skill, amount) in batch {
            ensure!(skill < 7, "unknown XP track");
            let inserted = tx.execute(
                "INSERT INTO credits(run,n,player,skill,amount)
                VALUES(?1,?2,?3,?4,?5) ON CONFLICT(run,n) DO NOTHING",
                params![run, n, id, skill as i64, amount],
            )?;
            if inserted == 0 {
                continue;
            }
            let mut profile = tx.query_row(
                "SELECT id,name,revision,xp FROM players WHERE id=?1",
                [id],
                Self::player,
            )?;
            profile.xp[skill] = profile.xp[skill].saturating_add_signed(amount);
            tx.execute(
                "UPDATE players SET xp=?1 WHERE id=?2",
                params![serde_json::to_string(&profile.xp)?, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}
#[derive(Clone, Copy, Deserialize)]
pub struct Credit(pub i64, pub i64, pub usize, pub i32);

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
    fn pair() -> EcdsaKeyPair {
        let rng = SystemRandom::new();
        let k = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, k.as_ref(), &rng).unwrap()
    }
    fn proof(pair: &EcdsaKeyPair, op: &str, name: &str, recovery: Option<String>) -> Proof {
        let key = B64.encode(pair.public_key().as_ref());
        let nonce = random_code();
        let text = format!("VT1\n{op}\n{nonce}\n{name}\n{key}");
        let signature = B64.encode(
            pair.sign(&SystemRandom::new(), text.as_bytes())
                .unwrap()
                .as_ref(),
        );
        Proof {
            op: op.into(),
            nonce,
            name: name.into(),
            key,
            signature,
            recovery,
        }
    }
    #[test]
    fn normalize_recover_and_preserve_credits() -> Result<()> {
        let mut db = Profiles::open(Path::new(":memory:"))?;
        let a = pair();
        let b = pair();
        assert!(normalize("सैनिक").is_some());
        assert!(normalize("鬼影").is_some());
        assert!(normalize("a\u{202e}b").is_none());
        let name = " Straße ";
        let (p, code) = db.authenticate(proof(&a, "register", name, None)).unwrap();
        assert_eq!(
            db.authenticate(proof(&b, "register", "ＳＴＲＡＳＳＥ", None))
                .unwrap_err(),
            "taken"
        );
        let award = Credit(p.id, 1, 2, 43);
        db.credit("one", &[award, award])?;
        db.credit("one", &[award])?;
        assert!(db
            .credit("two", &[Credit(p.id, 2, 2, 1), Credit(p.id, 3, 7, 3)])
            .is_err());
        let (recovered, next) = db
            .authenticate(proof(&b, "recover", "STRASSE", code.clone()))
            .unwrap();
        assert_eq!(recovered.id, p.id);
        assert_eq!(recovered.xp, [0, 0, 43, 0, 0, 0, 0]);
        assert_ne!(code, next);
        assert!(db.authenticate(proof(&a, "resume", name, None)).is_err());
        let (resumed, fresh) = db.authenticate(proof(&b, "resume", name, None)).unwrap();
        assert_eq!(resumed.version, recovered.version);
        assert_eq!(resumed.xp, recovered.xp);
        assert_ne!(next, fresh);
        assert!(db.authenticate(proof(&a, "recover", name, next)).is_err());
        assert!(db.current(p.id, p.version).is_err());
        assert!(db.authenticate(proof(&a, "login", name, None)).is_err());
        assert!(db.authenticate(proof(&a, "recover", name, code)).is_err());
        let mut modified = proof(&b, "login", name, None);
        modified.nonce = random_code();
        assert!(db.authenticate(modified).is_err());
        Ok(())
    }
}
