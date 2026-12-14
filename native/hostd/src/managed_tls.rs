//! Loads configured remote TLS files inside the managed host and computes the
//! leaf certificate fingerprint used by pairing and mDNS.

use rustls_pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use webpki::EndEntityCert;

const CERT_ENV: &str = "PORACODE_REMOTE_TLS_CERT";
const KEY_ENV: &str = "PORACODE_REMOTE_TLS_KEY";
const MAX_TLS_FILE_BYTES: u64 = 4 * 1024 * 1024;

pub fn dispatch(_root: &Path, op: &str, params: &Value) -> Result<Value, String> {
    match op {
        "host.tls.load" => load(params),
        other => Err(format!("unsupported managed TLS operation: {other}")),
    }
}

fn load(params: &Value) -> Result<Value, String> {
    let cert_path = params
        .get("certPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key_path = params
        .get("keyPath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if cert_path.is_empty() && key_path.is_empty() {
        return Ok(Value::Null);
    }
    if cert_path.is_empty() || key_path.is_empty() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {CERT_ENV} and {KEY_ENV} must be set together. Refusing to start plaintext instead."
        ));
    }
    let cert_file = std::path::PathBuf::from(cert_path);
    let key_file = std::path::PathBuf::from(key_path);
    if !cert_file.is_file() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {CERT_ENV} points to a missing file ({cert_path}). Refusing to start plaintext instead."
        ));
    }
    if !key_file.is_file() {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {KEY_ENV} points to a missing file ({key_path}). Refusing to start plaintext instead."
        ));
    }
    let cert = read_bounded_text(&cert_file, CERT_ENV, cert_path)?;
    read_bounded_text(&key_file, KEY_ENV, key_path)?;
    let certificate = CertificateDer::from_pem_slice(cert.as_bytes()).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {CERT_ENV} is not a parsable PEM certificate.")
    })?;
    EndEntityCert::try_from(&certificate).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {CERT_ENV} is not a parsable PEM certificate.")
    })?;
    let fingerprint = certificate_fingerprint(certificate.as_ref());
    Ok(json!({
        "fingerprint": fingerprint,
        "certPath": cert_path,
        "keyPath": key_path,
    }))
}

/// Build the listener acceptor from the same configured paths used by `load`.
/// `fingerprint` is mandatory and binds this read to the earlier managed
/// material projection, so certificate rotation between those operations fails
/// startup instead of publishing a stale fingerprint for a new leaf.
pub fn acceptor(payload: &Value) -> Result<tokio_rustls::TlsAcceptor, String> {
    let cert_path = payload
        .get("certPath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| format!("{CERT_ENV} is required for TLS termination."))?;
    let key_path = payload
        .get("keyPath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| format!("{KEY_ENV} is required for TLS termination."))?;
    let expected = payload
        .get("fingerprint")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .ok_or_else(|| "A canonical TLS leaf fingerprint is required.".to_owned())?;

    let cert_path = Path::new(cert_path.trim());
    let key_path = Path::new(key_path.trim());
    let cert = read_bounded_text(cert_path, CERT_ENV, &cert_path.to_string_lossy())?;
    let key = read_bounded_text(key_path, KEY_ENV, &key_path.to_string_lossy())?;
    let certificates: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(cert.as_bytes())
            .collect::<Result<_, _>>()
            .map_err(|_| format!("{CERT_ENV} is not a parsable PEM certificate chain."))?;
    let leaf = certificates
        .first()
        .ok_or_else(|| format!("{CERT_ENV} contains no PEM certificates."))?;
    EndEntityCert::try_from(leaf)
        .map_err(|_| format!("{CERT_ENV} is not a parsable X.509 certificate."))?;
    if certificate_fingerprint(leaf.as_ref()) != expected {
        return Err("Remote TLS certificate changed after managed material loading; reload TLS material before listener startup.".to_owned());
    }
    let private_key = PrivateKeyDer::from_pem_slice(key.as_bytes())
        .map_err(|_| format!("{KEY_ENV} is not a parsable PEM private key."))?;

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|_| "Unable to configure TLS protocol versions.".to_owned())?
        .with_no_client_auth()
        .with_single_cert(certificates, private_key)
        .map_err(|_| {
            "The configured TLS certificate and private key cannot be used together.".to_owned()
        })?;
    Ok(tokio_rustls::TlsAcceptor::from(Arc::new(config)))
}

fn certificate_fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn read_bounded_text(path: &Path, env_name: &str, display_path: &str) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} could not be read ({display_path}).")
    })?;
    let mut bytes = Vec::new();
    file.take(MAX_TLS_FILE_BYTES + 1).read_to_end(&mut bytes).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} could not be read ({display_path}).")
    })?;
    if bytes.len() as u64 > MAX_TLS_FILE_BYTES {
        return Err(format!(
            "[poracode] Remote access TLS is misconfigured: {env_name} exceeds the 4 MiB file limit ({display_path})."
        ));
    }
    String::from_utf8(bytes).map_err(|_| {
        format!("[poracode] Remote access TLS is misconfigured: {env_name} is not valid UTF-8 ({display_path}).")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_configuration_is_plaintext_but_partial_configuration_fails_closed() {
        assert!(load(&json!({})).is_ok_and(|value| value.is_null()));
        assert!(load(&json!({"certPath":"cert.pem"})).is_err_and(|e| e.contains(KEY_ENV)));
        assert!(load(&json!({"keyPath":"key.pem"})).is_err_and(|e| e.contains(CERT_ENV)));
    }

    #[test]
    fn missing_files_and_malformed_certificates_are_reported_without_contents()
    -> std::io::Result<()> {
        assert!(
            load(&json!({"certPath":"/no/cert","keyPath":"/no/key"}))
                .is_err_and(|e| e.contains("missing file"))
        );
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let cert = dir.join("cert.pem");
        let key = dir.join("key.pem");
        assert!(
            std::fs::write(
                &cert,
                "-----BEGIN CERTIFICATE-----\nnot cert\n-----END CERTIFICATE-----"
            )
            .is_ok()
        );
        assert!(std::fs::write(&key, "private data").is_ok());
        assert!(
            load(&json!({"certPath":cert,"keyPath":key})).is_err_and(|error| {
                error.contains("not a parsable PEM certificate") && !error.contains("private data")
            })
        );
        Ok(())
    }
}
