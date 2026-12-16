//! Bounded plugin artwork fetches and package-contained reads.
use super::{link_preview, scanner_file};
use http_body_util::{BodyExt, Empty};
use hyper::{Request, body::Bytes, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use std::{
    fs,
    io::Read,
    net::{IpAddr, SocketAddr},
    path::{Component, Path},
    time::Duration,
};
use tokio::{net::TcpStream, time::timeout};
use url::Url;

const MAX_REMOTE_BYTES: usize = 256 * 1024;
const MAX_LOCAL_BYTES: usize = 10 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);

/// Fetch an image from an uncredentialed, public IPv4 HTTPS endpoint.
///
/// This intentionally issues a single request: redirects and ambient proxy
/// configuration can change the validated destination, so neither is used.
pub(super) fn fetch_public_artwork(
    value: &str,
    mut closed: tokio::sync::watch::Receiver<()>,
) -> Result<Vec<u8>, String> {
    let url = Url::parse(value).map_err(|_| "Unsupported artwork URL.")?;
    validate_artwork_url(&url)?;
    tokio::runtime::Handle::current().block_on(async move {
        tokio::select! {
            biased;
            _ = closed.changed() => Err("Artwork request cancelled.".to_owned()),
            result = timeout(REQUEST_TIMEOUT, fetch_once(&url)) => {
                result.map_err(|_| "Artwork request timed out.".to_owned())?
            }
        }
    })
}

/// Read a regular file whose resolved target is contained by `root`, with a
/// caller-selected limit up to the plugin manifest limit.
pub(super) fn read_contained_artwork(
    root: &Path,
    value: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if max_bytes > MAX_LOCAL_BYTES || value.is_empty() || value.contains('\0') {
        return Err("Unsupported artwork path or size limit.".into());
    }
    if relative_is_absolute(value) || has_uri_scheme(value) {
        return Err("Unsupported artwork path.".into());
    }
    let relative = Path::new(value);
    if relative.is_absolute() || value.encode_utf16().count() > 32 * 1024 {
        return Err("Artwork escapes package root.".into());
    }
    let mut names = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(name) => names.push(name),
            Component::CurDir => {}
            Component::ParentDir if names.pop().is_some() => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Artwork escapes package root.".into());
            }
        }
    }

    let canonical_root = root
        .canonicalize()
        .map_err(|_| "Artwork package root is unavailable.")?;
    if !canonical_root.is_dir() {
        return Err("Artwork package root is unavailable.".into());
    }
    let mut candidate = canonical_root.clone();
    if names.is_empty() {
        return Err("Unsupported artwork path.".into());
    }
    for component in names {
        candidate.push(component);
    }
    let target = candidate
        .canonicalize()
        .map_err(|_| "Artwork file is unavailable.")?;
    if !target.starts_with(&canonical_root) {
        return Err("Artwork escapes package root.".into());
    }
    let metadata = fs::symlink_metadata(&target).map_err(|_| "Artwork file is unavailable.")?;
    if scanner_file::is_reparse_point(&metadata) || !metadata.is_file() {
        return Err("Artwork path is not a contained regular file.".into());
    }
    let file = scanner_file::open_regular_file(&target)
        .map_err(|_| "Artwork path is not a contained regular file.")?;
    if file
        .metadata()
        .map_err(|_| "Artwork file is unavailable.")?
        .len()
        > max_bytes as u64
    {
        return Err("Artwork exceeds size limit.".into());
    }
    let mut bytes = Vec::with_capacity(max_bytes.min(64 * 1024));
    file.take(max_bytes.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Artwork file could not be read.")?;
    if bytes.len() > max_bytes {
        return Err("Artwork exceeds size limit.".into());
    }
    Ok(bytes)
}

fn relative_is_absolute(value: &str) -> bool {
    Path::new(value).is_absolute() || (cfg!(windows) && value.starts_with('\\'))
}

fn has_uri_scheme(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    let mut characters = scheme.chars();
    characters
        .next()
        .is_some_and(|character| character.is_ascii_alphabetic())
        && characters.all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '+' | '.' | '-')
        })
}

fn validate_artwork_url(url: &Url) -> Result<(), String> {
    let host = url.host_str().ok_or("Unsupported artwork URL.")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
        || host.starts_with('[')
        || host.parse::<IpAddr>().is_ok()
    {
        return Err("Unsupported artwork URL.".into());
    }
    Ok(())
}

async fn fetch_once(url: &Url) -> Result<Vec<u8>, String> {
    let host = url.host_str().ok_or("Unsupported artwork URL.")?;
    let address = link_preview::resolve_public_ipv4(host).await?;
    let stream = TcpStream::connect(SocketAddr::new(IpAddr::V4(address), 443))
        .await
        .map_err(|_| "Artwork connection failed.")?;
    let tls = link_preview::client_tls_config()?
        .connect(
            rustls::pki_types::ServerName::try_from(host.to_owned())
                .map_err(|_| "Unsupported artwork host.")?,
            stream,
        )
        .await
        .map_err(|_| "Artwork TLS handshake failed.")?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(tls))
        .await
        .map_err(|_| "Artwork HTTP handshake failed.")?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let mut target = url.path().to_owned();
    if target.is_empty() {
        target.push('/');
    }
    if let Some(query) = url.query() {
        target.push('?');
        target.push_str(query);
    }
    let request = Request::builder()
        .method("GET")
        .uri(target)
        .header(header::HOST, host)
        .header(header::ACCEPT, "image/*")
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::USER_AGENT, "Poracode-Plugin-Artwork/1.0")
        .header(header::CONNECTION, "close")
        .body(Empty::<Bytes>::new())
        .map_err(|_| "Artwork request could not be created.")?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| "Artwork request failed.")?;
    if response.status() != hyper::StatusCode::OK {
        return Err("Artwork request refused.".into());
    }
    if response
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > MAX_REMOTE_BYTES)
    {
        return Err("Artwork exceeds size limit.".into());
    }

    let mut bytes = Vec::with_capacity(MAX_REMOTE_BYTES.min(64 * 1024));
    let mut body = response.into_body();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| "Artwork response read failed.")?;
        if let Ok(data) = frame.into_data()
            && !append_remote_chunk(&mut bytes, data.as_ref())
        {
            return Err("Artwork exceeds size limit.".into());
        }
    }
    Ok(bytes)
}

fn append_remote_chunk(bytes: &mut Vec<u8>, chunk: &[u8]) -> bool {
    let Some(length) = bytes.len().checked_add(chunk.len()) else {
        return false;
    };
    if length > MAX_REMOTE_BYTES {
        return false;
    }
    bytes.extend_from_slice(chunk);
    true
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn validates_public_artwork_url_shape() -> Result<(), String> {
        for value in [
            "http://example.com/a.png",
            "https://user@example.com/a.png",
            "https://example.com:8443/a.png",
            "https://127.0.0.1/a.png",
            "https://[::1]/a.png",
            "https://example.com/a.png#fragment",
        ] {
            let url = Url::parse(value).map_err(|error| error.to_string())?;
            assert!(validate_artwork_url(&url).is_err(), "accepted {value}");
        }
        validate_artwork_url(
            &Url::parse("https://art.example.com/image.png?size=64")
                .map_err(|error| error.to_string())?,
        )
    }

    #[test]
    fn reads_bounded_files_under_package_root() -> Result<(), String> {
        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let images = temp.path().join("assets");
        fs::create_dir(&images).map_err(|error| error.to_string())?;
        fs::write(images.join("icon.png"), [1_u8, 2, 3, 4]).map_err(|error| error.to_string())?;
        assert_eq!(
            read_contained_artwork(temp.path(), "assets/icon.png", 4)?,
            [1, 2, 3, 4]
        );
        assert!(read_contained_artwork(temp.path(), "assets/icon.png", 3).is_err());
        assert!(read_contained_artwork(temp.path(), "../outside.png", MAX_LOCAL_BYTES).is_err());
        assert!(
            read_contained_artwork(temp.path(), "assets/icon.png", MAX_LOCAL_BYTES + 1).is_err()
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn permits_internal_symlinks_and_refuses_escaping_symlinks() -> Result<(), String> {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
        let inside = temp.path().join("assets");
        fs::create_dir(&inside).map_err(|error| error.to_string())?;
        fs::write(inside.join("icon.png"), b"inside").map_err(|error| error.to_string())?;
        symlink(&inside, temp.path().join("internal-link")).map_err(|error| error.to_string())?;
        assert_eq!(
            read_contained_artwork(temp.path(), "internal-link/icon.png", MAX_LOCAL_BYTES)?,
            b"inside"
        );
        let outside = tempfile::tempdir().map_err(|error| error.to_string())?;
        fs::write(outside.path().join("secret.png"), b"secret")
            .map_err(|error| error.to_string())?;
        symlink(outside.path(), temp.path().join("linked")).map_err(|error| error.to_string())?;
        assert!(read_contained_artwork(temp.path(), "linked/secret.png", MAX_LOCAL_BYTES).is_err());
        Ok(())
    }

    #[test]
    fn enforces_remote_chunk_limit_without_overflow() {
        let mut bytes = vec![0; MAX_REMOTE_BYTES - 1];
        assert!(append_remote_chunk(&mut bytes, &[7]));
        assert!(!append_remote_chunk(&mut bytes, &[8]));
        assert_eq!(bytes.len(), MAX_REMOTE_BYTES);
    }

    #[tokio::test]
    async fn cancellation_stops_before_dns_or_socket_io() -> Result<(), String> {
        let (sender, closed) = tokio::sync::watch::channel(());
        drop(sender);
        let task = tokio::task::spawn_blocking(move || {
            fetch_public_artwork("https://art.example/icon.png", closed)
        });
        let result = task.await.map_err(|error| error.to_string())?;
        assert_eq!(result, Err("Artwork request cancelled.".into()));
        Ok(())
    }
}
