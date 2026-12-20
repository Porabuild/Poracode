use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use aws_lc_rs::hkdf::{self, HKDF_SHA256};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

const PREFIX: &str = "lcb1_";
const INFO: &[u8] = b"poracode relay channel binding v1";
const AAD_PREFIX: &str = "poracode-relay-bound-access-token:v1:";
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

struct KeyLength;

impl hkdf::KeyType for KeyLength {
    fn len(&self) -> usize {
        32
    }
}

pub struct RelayBinding {
    key: LessSafeKey,
    aad: Vec<u8>,
}

impl RelayBinding {
    pub fn new(server_id: &str, secret: &str) -> Result<Self, String> {
        if server_id.is_empty() || secret.is_empty() {
            return Err("Missing relay binding identity.".into());
        }
        let prk = hkdf::Salt::new(HKDF_SHA256, server_id.as_bytes()).extract(secret.as_bytes());
        let info = [INFO];
        let okm = prk
            .expand(&info, KeyLength)
            .map_err(|_| "Failed to derive relay binding key.".to_owned())?;
        let mut key = [0u8; 32];
        okm.fill(&mut key)
            .map_err(|_| "Failed to derive relay binding key.".to_owned())?;
        let key = UnboundKey::new(&AES_256_GCM, &key)
            .map_err(|_| "Failed to initialize relay binding key.".to_owned())?;
        Ok(Self {
            key: LessSafeKey::new(key),
            aad: format!("{AAD_PREFIX}{server_id}").into_bytes(),
        })
    }

    pub fn bind(&self, raw: &str) -> Result<String, String> {
        if raw.is_empty() {
            return Err("Cannot bind an empty relay credential.".into());
        }
        let mut nonce = [0u8; NONCE_BYTES];
        getrandom::fill(&mut nonce)
            .map_err(|_| "Failed to generate relay binding nonce.".to_owned())?;
        let mut ciphertext = raw.as_bytes().to_vec();
        self.key
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.aad.as_slice()),
                &mut ciphertext,
            )
            .map_err(|_| "Failed to bind relay credential.".to_owned())?;
        let mut payload = Vec::with_capacity(NONCE_BYTES + ciphertext.len());
        payload.extend_from_slice(&nonce);
        payload.extend_from_slice(&ciphertext);
        Ok(format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(payload)))
    }

    pub fn unbind(&self, presented: &str) -> Option<String> {
        let encoded = presented.strip_prefix(PREFIX)?;
        let payload = URL_SAFE_NO_PAD.decode(encoded).ok()?;
        if payload.len() < NONCE_BYTES + TAG_BYTES + 1 {
            return None;
        }
        let nonce: [u8; NONCE_BYTES] = payload[..NONCE_BYTES].try_into().ok()?;
        let mut ciphertext = payload[NONCE_BYTES..].to_vec();
        let plaintext = self
            .key
            .open_in_place(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.aad.as_slice()),
                &mut ciphertext,
            )
            .ok()?;
        String::from_utf8(plaintext.to_vec()).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_node_hkdf_aes_gcm_fixture() -> Result<(), String> {
        // Generated with Node hkdfSync/createCipheriv using nonce 000102030405060708090a0b.
        let binding = RelayBinding::new("synthetic-server", "synthetic-enrollment-secret")?;
        let fixture = "lcb1_AAECAwQFBgcICQoLA1zUzkwTAk8FGo11rn9ayuEQdca_gzlTxu3CeZqIrZNUxqlp5cM";
        assert_eq!(
            binding.unbind(fixture).as_deref(),
            Some("synthetic-access-token")
        );
        assert!(
            RelayBinding::new("other-server", "synthetic-enrollment-secret")?
                .unbind(fixture)
                .is_none()
        );
        assert!(
            RelayBinding::new("synthetic-server", "other-secret")?
                .unbind(fixture)
                .is_none()
        );
        Ok(())
    }

    #[test]
    fn binds_and_rejects_malformed_or_modified_credentials() -> Result<(), String> {
        let binding = RelayBinding::new("synthetic-server", "synthetic-enrollment-secret")?;
        let first = binding.bind("synthetic-refresh-token")?;
        let second = binding.bind("synthetic-refresh-token")?;
        assert_ne!(first, second);
        assert_eq!(
            binding.unbind(&first).as_deref(),
            Some("synthetic-refresh-token")
        );
        let mut payload = URL_SAFE_NO_PAD
            .decode(first.strip_prefix(PREFIX).ok_or("missing prefix")?)
            .map_err(|error| error.to_string())?;
        payload[NONCE_BYTES] ^= 1;
        assert!(
            binding
                .unbind(&format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(payload)))
                .is_none()
        );
        for malformed in ["", "raw-token", "lcb1_", "lcb1_!!!", "lcb1_AA"] {
            assert!(binding.unbind(malformed).is_none());
        }
        assert!(binding.bind("").is_err());
        Ok(())
    }
}
