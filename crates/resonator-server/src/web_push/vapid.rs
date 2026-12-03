//! The server's Web Push identity (VAPID, RFC 8292): a P-256 key. Its
//! public half is what browsers subscribe with (`applicationServerKey`);
//! with the private half the server signs a short token (a JWT, ES256)
//! for every push, so that a push service takes pushes for a subscription
//! only from the server it was made for.
//!
//! The private key is kept in a file next to the server's other keys and
//! never leaves this module.

use std::path::Path;

use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};

use super::crypto::{decode_base64url, encode_base64url, generate_secret, public_bytes};

/// How long a token is valid, in seconds. Push services refuse more than
/// 24 hours.
const TOKEN_LIFETIME_SECS: i64 = 12 * 3600;

/// The VAPID key. Its `Debug` form shows the public key only.
pub struct VapidKey {
    signing: SigningKey,
    /// The uncompressed public point, base64url.
    public: String,
}

impl std::fmt::Debug for VapidKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VapidKey")
            .field("public", &self.public)
            .finish_non_exhaustive()
    }
}

fn invalid(path: &Path) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("{} does not hold a Web Push key", path.display()),
    )
}

impl VapidKey {
    /// A key from its 32 private bytes.
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        if bytes.len() != 32 {
            return None;
        }
        let secret = p256::SecretKey::from_slice(bytes).ok()?;
        let public = encode_base64url(&public_bytes(&secret.public_key()));
        Some(VapidKey {
            signing: SigningKey::from(secret),
            public,
        })
    }

    /// A new random key.
    pub fn generate() -> std::io::Result<Self> {
        let secret = generate_secret().map_err(std::io::Error::other)?;
        Self::from_bytes(&secret.to_bytes()).ok_or_else(|| std::io::Error::other("no key"))
    }

    /// Reads the key kept in `path` (the private key as base64url), or
    /// makes one and keeps it there (mode 600, never overwriting a file).
    /// Losing the file ends every subscription: browsers subscribe to
    /// one key.
    pub fn load_or_create(path: &Path) -> std::io::Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(text) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = std::fs::metadata(path)?.permissions().mode();
                    if mode & 0o077 != 0 {
                        tracing::warn!(path = %path.display(), "the Web Push key can be read by others; chmod 600 it");
                    }
                }
                decode_base64url(text.trim())
                    .and_then(|bytes| Self::from_bytes(&bytes))
                    .ok_or_else(|| invalid(path))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let key = Self::generate()?;
                if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    std::fs::create_dir_all(parent)?;
                }
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                {
                    use std::io::Write;
                    let mut file = options.open(path)?;
                    let line = format!("{}\n", encode_base64url(&key.signing.to_bytes()));
                    file.write_all(line.as_bytes())?;
                    file.sync_all()?;
                }
                tracing::info!(path = %path.display(), "made a new Web Push key");
                Ok(key)
            }
            Err(error) => Err(error),
        }
    }

    /// The public key as browsers take it: the uncompressed point,
    /// base64url without padding.
    pub fn public_key(&self) -> &str {
        &self.public
    }

    /// The signed token for pushes to `audience` (the origin of the push
    /// service, `https://host[:port]`), valid from `now_secs` on.
    /// `subject` is the operator's contact URL; it must be free of
    /// characters that need escaping in JSON (the configuration checks).
    pub fn token(&self, audience: &str, subject: &str, now_secs: i64) -> String {
        let header = encode_base64url(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = serde_json::json!({
            "aud": audience,
            "exp": now_secs + TOKEN_LIFETIME_SECS,
            "sub": subject,
        });
        let unsigned = format!(
            "{header}.{}",
            encode_base64url(claims.to_string().as_bytes())
        );
        let signature: Signature = self.signing.sign(unsigned.as_bytes());
        format!("{unsigned}.{}", encode_base64url(&signature.to_bytes()))
    }

    /// The `Authorization` header of a push (RFC 8292, section 3).
    pub fn authorization(&self, audience: &str, subject: &str, now_secs: i64) -> String {
        format!(
            "vapid t={}, k={}",
            self.token(audience, subject, now_secs),
            self.public
        )
    }
}

/// Checks a token as a push service does: the signature against
/// `public_key` (base64url, uncompressed point), and returns the claims.
/// Here for the tests and for tools.
pub fn verify_token(token: &str, public_key: &str) -> Option<serde_json::Value> {
    use p256::ecdsa::VerifyingKey;
    use p256::ecdsa::signature::Verifier;
    let (unsigned, signature) = token.rsplit_once('.')?;
    let (header, claims) = unsigned.split_once('.')?;
    let header: serde_json::Value = serde_json::from_slice(&decode_base64url(header)?).ok()?;
    if header["alg"] != "ES256" || header["typ"] != "JWT" {
        return None;
    }
    let key = VerifyingKey::from_sec1_bytes(&decode_base64url(public_key)?).ok()?;
    let signature = Signature::from_slice(&decode_base64url(signature)?).ok()?;
    key.verify(unsigned.as_bytes(), &signature).ok()?;
    serde_json::from_slice(&decode_base64url(claims)?).ok()
}

/// Splits a `vapid t=..., k=...` header into the token and the key.
pub fn parse_authorization(header: &str) -> Option<(&str, &str)> {
    let rest = header.strip_prefix("vapid ")?;
    let mut token = None;
    let mut key = None;
    for part in rest.split(',') {
        match part.trim().split_once('=')? {
            ("t", value) => token = Some(value),
            ("k", value) => key = Some(value),
            _ => {}
        }
    }
    Some((token?, key?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_signed_with_es256_and_verify() {
        let key = VapidKey::generate().unwrap();
        assert_eq!(decode_base64url(key.public_key()).unwrap().len(), 65);
        let header = key.authorization(
            "https://push.example.net",
            "mailto:admin@example.com",
            1_000,
        );
        let (token, public) = parse_authorization(&header).unwrap();
        assert_eq!(public, key.public_key());
        assert_eq!(token.split('.').count(), 3);
        // The signature is the 64 bytes r || s, not DER.
        let signature = decode_base64url(token.rsplit('.').next().unwrap()).unwrap();
        assert_eq!(signature.len(), 64);
        let claims = verify_token(token, public).unwrap();
        assert_eq!(
            claims,
            serde_json::json!({
                "aud": "https://push.example.net",
                "exp": 1_000 + TOKEN_LIFETIME_SECS,
                "sub": "mailto:admin@example.com",
            })
        );
        // Another key, or a changed claim, does not verify.
        let other = VapidKey::generate().unwrap();
        assert!(verify_token(token, other.public_key()).is_none());
        let (unsigned, signature) = token.rsplit_once('.').unwrap();
        let (head, _) = unsigned.split_once('.').unwrap();
        let forged = format!(
            "{head}.{}.{signature}",
            encode_base64url(br#"{"aud":"https://evil.example","exp":99999,"sub":"mailto:x@y"}"#)
        );
        assert!(verify_token(&forged, public).is_none());
    }

    #[test]
    fn a_known_key_gives_its_public_key() {
        // The sender key of RFC 8291, appendix A.
        let key = VapidKey::from_bytes(
            &decode_base64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap(),
        )
        .unwrap();
        assert_eq!(
            key.public_key(),
            "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
        );
        assert!(!format!("{key:?}").contains("yfWP"));
        assert!(VapidKey::from_bytes(&[0u8; 32]).is_none());
        assert!(VapidKey::from_bytes(&[1u8; 31]).is_none());
    }

    #[test]
    fn the_key_is_made_once_and_kept_private() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys").join("web-push.key");
        let made = VapidKey::load_or_create(&path).unwrap();
        let again = VapidKey::load_or_create(&path).unwrap();
        assert_eq!(made.public_key(), again.public_key());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::write(&path, "not a key\n").unwrap();
        assert!(VapidKey::load_or_create(&path).is_err());
    }
}
