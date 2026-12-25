//! Third-party plugin artwork: a small PNG data URL from a picture the package
//! names, read from the package or fetched over HTTPS.
//!
//! Only decoded and re-encoded pixels leave this module. SVG is never passed on
//! as markup; it is skipped until a rasterizer is bundled.

use std::fs;
use std::io::Read;
use std::path::Path;

use base64::Engine as _;
use serde_json::Value;

use super::{compat, read_bounded};

const MAX_ARTWORK_BYTES: u64 = 256 * 1024;
const MAX_ENCODED_BYTES: usize = 24_000;
const MAX_DECLARATIONS: usize = 3;
const ARTWORK_PX: u32 = 64;
const REMOTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// The first picture the package's manifest names that is a PNG or JPEG, in the
/// package or at a public HTTPS address, as a small PNG.
pub(super) fn package_artwork(root: &Path) -> Option<String> {
    let manifest = compat::MANIFEST_PATHS
        .iter()
        .map(|path| root.join(path))
        .find(|path| path.is_file())?;
    let manifest: Value = serde_json::from_slice(&read_bounded(&manifest).ok()??).ok()?;
    let root = root.canonicalize().ok()?;
    [
        &manifest["extensions"]["com.poracode.client"]["icon"],
        &manifest["interface"]["logo"],
        &manifest["interface"]["composerIcon"],
        &manifest["icon"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .filter(|declared| !declared.is_empty() && declared.len() <= 2048)
    .take(MAX_DECLARATIONS)
    .find_map(|declared| artwork_data_url(&root, declared))
}

fn artwork_data_url(root: &Path, declared: &str) -> Option<String> {
    let bytes = if declared
        .get(..6)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https:"))
    {
        download_artwork(declared)?
    } else {
        read_package_file(root, declared)?
    };
    scaled_png_data_url(&bytes)
}

fn read_package_file(root: &Path, declared: &str) -> Option<Vec<u8>> {
    let file = root.join(declared).canonicalize().ok()?;
    if !file.starts_with(root) || !file.is_file() {
        return None;
    }
    read_limited(fs::File::open(&file).ok()?)
}

/// The whole stream, or `None` past the size limit.
fn read_limited(reader: impl Read) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(MAX_ARTWORK_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_ARTWORK_BYTES).then_some(bytes)
}

fn scaled_png_data_url(bytes: &[u8]) -> Option<String> {
    let mut image = crate::local_image_thumb::decode_still(bytes).ok()?;
    if image.width() > ARTWORK_PX || image.height() > ARTWORK_PX {
        image = image.thumbnail(ARTWORK_PX, ARTWORK_PX);
    }
    let mut png = std::io::Cursor::new(Vec::new());
    image.write_to(&mut png, image::ImageFormat::Png).ok()?;
    let png = png.into_inner();
    (png.len() <= MAX_ENCODED_BYTES).then(|| {
        format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        )
    })
}

/// A plain `https://host/path` address: no credentials, port, fragment or IP
/// literal, so the host name is resolved and checked for public addresses.
fn artwork_url_allowed(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
        && matches!(url.host(), Some(url::Host::Domain(_)))
}

/// One request with no cookies, redirects or proxy, connecting only to public
/// addresses and stopping at the size limit.
fn download_artwork(value: &str) -> Option<Vec<u8>> {
    if !artwork_url_allowed(value) {
        return None;
    }
    let agent = crate::web_push::build_public_http_agent(REMOTE_TIMEOUT);
    let response = agent.get(value).call().ok()?;
    if response.status().as_u16() != 200 {
        return None;
    }
    read_limited(response.into_body().into_reader())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_https_host_names_are_fetched() {
        assert!(artwork_url_allowed("https://example.com/logo.png"));
        for refused in [
            "http://example.com/logo.png",
            "https://user:pw@example.com/logo.png",
            "https://example.com:8443/logo.png",
            "https://example.com/logo.png#frag",
            "https://127.0.0.1/logo.png",
            "https://[::1]/logo.png",
            "https://10.0.0.5/logo.png",
            "ftp://example.com/logo.png",
            "not a url",
        ] {
            assert!(!artwork_url_allowed(refused), "{refused}");
        }
    }

    #[test]
    fn a_host_that_resolves_to_a_private_address_is_never_contacted() {
        // `localhost` passes the URL checks and resolves to loopback.
        assert_eq!(download_artwork("https://localhost/logo.png"), None);
    }

    #[test]
    fn oversized_pictures_are_refused() {
        let big = vec![0_u8; MAX_ARTWORK_BYTES as usize + 1];
        assert_eq!(read_limited(big.as_slice()), None);
        let fits = vec![0_u8; MAX_ARTWORK_BYTES as usize];
        assert_eq!(
            read_limited(fits.as_slice()).map(|b| b.len()),
            Some(fits.len())
        );
    }

    #[test]
    fn svg_is_never_served_as_markup() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><script>x</script></svg>"#;
        assert_eq!(scaled_png_data_url(svg), None);
    }

    #[test]
    fn a_remote_declaration_is_not_read_as_a_package_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        image::RgbImage::new(8, 8).save(root.join("https:")).ok();
        assert_eq!(artwork_data_url(&root, "https://localhost/x.png"), None);
    }
}
