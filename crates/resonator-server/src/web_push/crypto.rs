//! Message encryption for Web Push (RFC 8291): the `aes128gcm` content
//! encoding (RFC 8188) with a key agreed by ECDH on P-256 between a fresh
//! key of the sender and the browser's subscription key.
//!
//! The body of a push is one record:
//! `salt[16] || record size[4] || key id length[1] = 65 || sender public
//! key[65] || AES-128-GCM(plaintext || 0x02)`.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use p256::{PublicKey, SecretKey};
use sha2::Sha256;
use thiserror::Error;

/// Length of an uncompressed P-256 point.
pub const PUBLIC_KEY_LEN: usize = 65;
/// Length of a subscription's authentication secret.
pub const AUTH_LEN: usize = 16;
const SALT_LEN: usize = 16;
const HEADER_LEN: usize = SALT_LEN + 4 + 1 + PUBLIC_KEY_LEN;
const TAG_LEN: usize = 16;
/// The record size announced; push services take bodies up to this.
const RECORD_SIZE: u32 = 4096;
/// The longest plaintext that fits one record of [`RECORD_SIZE`].
pub const MAX_PLAINTEXT: usize = RECORD_SIZE as usize - HEADER_LEN - TAG_LEN - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum CryptoError {
    #[error("the key is not a point on P-256")]
    BadKey,
    #[error("the authentication secret is not 16 bytes")]
    BadAuth,
    #[error("the message is too long for one push")]
    TooLong,
    #[error("the body is not a valid aes128gcm record")]
    BadBody,
    #[error("no randomness")]
    Random,
}

/// Decodes base64url, with or without padding.
pub fn decode_base64url(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text.trim_end_matches('=')).ok()
}

/// Encodes as base64url without padding.
pub fn encode_base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// A new random P-256 private key.
pub fn generate_secret() -> Result<SecretKey, CryptoError> {
    // A random 32-byte string is a valid scalar except with a chance of
    // about 2^-32; try again then.
    for _ in 0..8 {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| CryptoError::Random)?;
        if let Ok(key) = SecretKey::from_slice(&bytes) {
            return Ok(key);
        }
    }
    Err(CryptoError::Random)
}

/// The uncompressed point of a public key.
pub fn public_bytes(key: &PublicKey) -> Vec<u8> {
    p256::Sec1Point::from(key).as_bytes().to_vec()
}

/// Whether `bytes` is a subscription public key: an uncompressed point on
/// P-256.
pub fn is_public_key(bytes: &[u8]) -> bool {
    bytes.len() == PUBLIC_KEY_LEN && bytes[0] == 4 && PublicKey::from_sec1_bytes(bytes).is_ok()
}

/// The content encryption key and nonce (RFC 8291, section 3.4).
fn derive(
    shared: &[u8],
    auth: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8],
) -> Result<([u8; 16], [u8; 12]), CryptoError> {
    let mut key_info = Vec::with_capacity(14 + 2 * PUBLIC_KEY_LEN);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(ua_public);
    key_info.extend_from_slice(as_public);
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(auth), shared)
        .expand(&key_info, &mut ikm)
        .map_err(|_| CryptoError::BadBody)?;
    let prk = Hkdf::<Sha256>::new(Some(salt), &ikm);
    let mut key = [0u8; 16];
    prk.expand(b"Content-Encoding: aes128gcm\0", &mut key)
        .map_err(|_| CryptoError::BadBody)?;
    let mut nonce = [0u8; 12];
    prk.expand(b"Content-Encoding: nonce\0", &mut nonce)
        .map_err(|_| CryptoError::BadBody)?;
    Ok((key, nonce))
}

fn shared_secret(secret: &SecretKey, public: &PublicKey) -> Vec<u8> {
    p256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), public.as_affine())
        .raw_secret_bytes()
        .to_vec()
}

/// Encrypts `plaintext` for the subscription with public key `ua_public`
/// (`p256dh`) and secret `auth`, with a fresh sender key and salt.
pub fn encrypt(ua_public: &[u8], auth: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let mut salt = [0u8; SALT_LEN];
    getrandom::fill(&mut salt).map_err(|_| CryptoError::Random)?;
    encrypt_with(ua_public, auth, plaintext, &generate_secret()?, &salt)
}

/// [`encrypt`] with the sender key and salt given.
fn encrypt_with(
    ua_public: &[u8],
    auth: &[u8],
    plaintext: &[u8],
    as_secret: &SecretKey,
    salt: &[u8; SALT_LEN],
) -> Result<Vec<u8>, CryptoError> {
    if !is_public_key(ua_public) {
        return Err(CryptoError::BadKey);
    }
    if auth.len() != AUTH_LEN {
        return Err(CryptoError::BadAuth);
    }
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(CryptoError::TooLong);
    }
    let ua_key = PublicKey::from_sec1_bytes(ua_public).map_err(|_| CryptoError::BadKey)?;
    let as_public = public_bytes(&as_secret.public_key());
    let shared = shared_secret(as_secret, &ua_key);
    let (key, nonce) = derive(&shared, auth, ua_public, &as_public, salt)?;
    // One record, the last: the delimiter is 2 and there is no padding.
    let mut record = Vec::with_capacity(plaintext.len() + 1);
    record.extend_from_slice(plaintext);
    record.push(2);
    let sealed = Aes128Gcm::new_from_slice(&key)
        .map_err(|_| CryptoError::BadBody)?
        .encrypt(Nonce::from_slice(&nonce), record.as_slice())
        .map_err(|_| CryptoError::BadBody)?;
    let mut body = Vec::with_capacity(HEADER_LEN + sealed.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(PUBLIC_KEY_LEN as u8);
    body.extend_from_slice(&as_public);
    body.extend_from_slice(&sealed);
    Ok(body)
}

/// What a browser does with a push: opens `body` with the subscription's
/// private key (32 bytes) and secret. Here for the tests and for tools.
pub fn decrypt(ua_private: &[u8], auth: &[u8], body: &[u8]) -> Result<Vec<u8>, CryptoError> {
    if ua_private.len() != 32 {
        return Err(CryptoError::BadKey);
    }
    let ua_secret = SecretKey::from_slice(ua_private).map_err(|_| CryptoError::BadKey)?;
    if auth.len() != AUTH_LEN {
        return Err(CryptoError::BadAuth);
    }
    if body.len() < HEADER_LEN + TAG_LEN + 1 || body[SALT_LEN + 4] as usize != PUBLIC_KEY_LEN {
        return Err(CryptoError::BadBody);
    }
    let salt = &body[..SALT_LEN];
    let as_public = &body[SALT_LEN + 5..HEADER_LEN];
    let as_key = PublicKey::from_sec1_bytes(as_public).map_err(|_| CryptoError::BadBody)?;
    let ua_public = public_bytes(&ua_secret.public_key());
    let shared = shared_secret(&ua_secret, &as_key);
    let (key, nonce) = derive(&shared, auth, &ua_public, as_public, salt)?;
    let mut record = Aes128Gcm::new_from_slice(&key)
        .map_err(|_| CryptoError::BadBody)?
        .decrypt(Nonce::from_slice(&nonce), &body[HEADER_LEN..])
        .map_err(|_| CryptoError::BadBody)?;
    // Padding is zeros after the delimiter.
    while record.last() == Some(&0) {
        record.pop();
    }
    if record.pop() != Some(2) {
        return Err(CryptoError::BadBody);
    }
    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(text: &str) -> Vec<u8> {
        decode_base64url(text).unwrap()
    }

    // RFC 8291, section 5 and appendix A.
    const PLAINTEXT: &[u8] = b"When I grow up, I want to be a watermelon";
    const AS_PRIVATE: &str = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
    const AS_PUBLIC: &str =
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
    const UA_PRIVATE: &str = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
    const UA_PUBLIC: &str =
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";
    const SALT: &str = "DGv6ra1nlYgDCS1FRnbzlw";
    const BODY: &str = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

    #[test]
    fn the_rfc_8291_example_is_reproduced() {
        let as_secret = SecretKey::from_slice(&b64(AS_PRIVATE)).unwrap();
        assert_eq!(public_bytes(&as_secret.public_key()), b64(AS_PUBLIC));
        let ua_public = b64(UA_PUBLIC);
        let ua_key = PublicKey::from_sec1_bytes(&ua_public).unwrap();
        // The intermediate values of appendix A.
        let shared = shared_secret(&as_secret, &ua_key);
        assert_eq!(
            encode_base64url(&shared),
            "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"
        );
        let (key, nonce) =
            derive(&shared, &b64(AUTH), &ua_public, &b64(AS_PUBLIC), &b64(SALT)).unwrap();
        assert_eq!(encode_base64url(&key), "oIhVW04MRdy2XN9CiKLxTg");
        assert_eq!(encode_base64url(&nonce), "4h_95klXJ5E_qnoN");
        let salt: [u8; SALT_LEN] = b64(SALT).try_into().unwrap();
        let body = encrypt_with(&ua_public, &b64(AUTH), PLAINTEXT, &as_secret, &salt).unwrap();
        assert_eq!(encode_base64url(&body), BODY);
    }

    #[test]
    fn the_rfc_8291_example_is_opened() {
        assert_eq!(
            decrypt(&b64(UA_PRIVATE), &b64(AUTH), &b64(BODY)).unwrap(),
            PLAINTEXT
        );
    }

    #[test]
    fn a_fresh_message_round_trips_and_differs_each_time() {
        let ua = generate_secret().unwrap();
        let ua_public = public_bytes(&ua.public_key());
        assert!(is_public_key(&ua_public));
        let auth = [7u8; AUTH_LEN];
        let text = "{\"kind\":\"message\",\"title\":\"\u{0540}\u{0561}\u{0575}\"}".as_bytes();
        let one = encrypt(&ua_public, &auth, text).unwrap();
        let two = encrypt(&ua_public, &auth, text).unwrap();
        assert_ne!(one, two);
        assert_eq!(one.len(), HEADER_LEN + text.len() + 1 + TAG_LEN);
        assert_eq!(decrypt(&ua.to_bytes(), &auth, &one).unwrap(), text);
        // Another secret or a changed body does not open.
        assert_eq!(
            decrypt(&ua.to_bytes(), &[8u8; AUTH_LEN], &one),
            Err(CryptoError::BadBody)
        );
        let mut broken = one.clone();
        *broken.last_mut().unwrap() ^= 1;
        assert_eq!(
            decrypt(&ua.to_bytes(), &auth, &broken),
            Err(CryptoError::BadBody)
        );
    }

    #[test]
    fn bad_keys_and_long_messages_are_refused() {
        let ua = generate_secret().unwrap();
        let ua_public = public_bytes(&ua.public_key());
        let auth = [0u8; AUTH_LEN];
        assert_eq!(
            encrypt(&[4u8; PUBLIC_KEY_LEN], &auth, b"x"),
            Err(CryptoError::BadKey)
        );
        assert_eq!(
            encrypt(&ua_public[..33], &auth, b"x"),
            Err(CryptoError::BadKey)
        );
        assert_eq!(
            encrypt(&ua_public, &auth[..8], b"x"),
            Err(CryptoError::BadAuth)
        );
        let longest = vec![b'a'; MAX_PLAINTEXT];
        assert_eq!(
            encrypt(&ua_public, &auth, &longest).unwrap().len(),
            RECORD_SIZE as usize
        );
        assert_eq!(
            encrypt(&ua_public, &auth, &[longest, vec![b'a']].concat()),
            Err(CryptoError::TooLong)
        );
        assert!(!is_public_key(&[]));
    }
}
