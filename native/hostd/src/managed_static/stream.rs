//! Native static file preparation and backpressured HTTP streaming.
use super::representation::Encoding;
use flate2::{Compression, read::GzEncoder};
use futures_util::stream;
use http_body_util::{BodyExt, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Response, StatusCode,
    body::{Bytes, Frame},
    header::{HeaderName, HeaderValue},
};
use serde_json::{Value, json};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

type Body = Box<dyn Read + Send>;
const CHUNK: usize = 64 * 1024;
pub(crate) type HttpBody = UnsyncBoxBody<Bytes, io::Error>;

/// Select the representation of one allowlisted asset: head rewrite, cache
/// policy, compression or byte range. A null head means nothing servable is there.
pub(crate) fn prepare(request: Value) -> io::Result<(Value, Body)> {
    let root = request["webRoot"]
        .as_str()
        .filter(|r| !r.is_empty())
        .ok_or_else(|| io::Error::other("Missing web root"))?;
    let method = request["method"]
        .as_str()
        .filter(|m| matches!(*m, "GET" | "HEAD"))
        .ok_or_else(|| io::Error::other("Invalid asset method"))?;
    let relative = request["relativePath"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing asset"))?;
    if super::allowed_relative_path(&format!("/{relative}")).as_deref() != Some(relative) {
        return Err(io::Error::other("Invalid asset"));
    }
    let Some((mut file, asset)) = super::lookup(Path::new(root), relative) else {
        return Ok((Value::Null, Box::new(io::empty())));
    };
    let prefix = if relative == "index.html" {
        let mut bytes = Vec::new();
        (&mut file)
            .take(super::SCAN_BYTES as u64)
            .read_to_end(&mut bytes)?;
        super::html::rewrite(&bytes)
    } else {
        None
    };
    let plan = super::representation::plan(
        method,
        request["range"].as_str(),
        request["acceptEncoding"].as_str(),
        &asset,
        prefix,
    )
    .map_err(io::Error::other)?;
    file.seek(SeekFrom::Start(plan.offset))?;
    let total = (plan.prefix.len() as u64).saturating_add(plan.length);
    let body = io::Cursor::new(plan.prefix).chain(ExactFile(file.take(plan.length)));
    let reader: Body = match plan.encoding {
        Some(Encoding::Brotli) => {
            // Each slow reader retains its encoder. Brotli's usable history is
            // 2^lgwin - 16 bytes. Cap the window at 256 KiB even for big assets.
            let lgwin = (u64::BITS - total.saturating_add(15).leading_zeros()).clamp(10, 18);
            let buffer = usize::try_from(total).unwrap_or(CHUNK).clamp(4096, CHUNK);
            Box::new(brotli::CompressorReader::new(body, buffer, 4, lgwin))
        }
        Some(Encoding::Gzip) => Box::new(GzEncoder::new(body, Compression::new(6))),
        None => Box::new(body),
    };
    Ok((json!({"status":plan.status,"headers":plan.headers}), reader))
}
struct ExactFile(io::Take<std::fs::File>);
impl Read for ExactFile {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        if n == 0 && !buf.is_empty() && self.0.limit() != 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(n)
    }
}

/// Prepare and stream an admitted static asset directly into the public HTTP
/// response. The reader remains owned by one blocking task at a time, so a
/// slow HTTP peer applies backpressure to file reads instead of buffering the
/// complete asset in memory.
pub(crate) async fn http_response(
    web_root: String,
    mut request: Value,
    application_headers: Vec<String>,
    // Dropping the body on completion or cancellation returns both permits.
    lease: (tokio::sync::OwnedSemaphorePermit, impl Send + 'static),
) -> io::Result<Option<Response<HttpBody>>> {
    request["webRoot"] = json!(web_root);
    let (head, reader) = tokio::task::spawn_blocking(move || prepare(request))
        .await
        .map_err(io::Error::other)??;
    if head.is_null() {
        return Ok(None);
    }
    let status = head["status"]
        .as_u64()
        .and_then(|status| u16::try_from(status).ok())
        .ok_or_else(|| io::Error::other("Invalid native static response status"))?;
    let headers = head["headers"]
        .as_object()
        .ok_or_else(|| io::Error::other("Invalid native static response headers"))?;
    let frames = stream::try_unfold((reader, lease), |(mut reader, lease)| async move {
        let (reader, bytes, length) = tokio::task::spawn_blocking(move || {
            let mut bytes = vec![0; CHUNK];
            let length = reader.read(&mut bytes)?;
            bytes.truncate(length);
            Ok::<_, io::Error>((reader, bytes, length))
        })
        .await
        .map_err(io::Error::other)??;
        if length == 0 {
            return Ok::<_, io::Error>(None);
        }
        Ok(Some((Frame::data(Bytes::from(bytes)), (reader, lease))))
    });
    let mut response = Response::new(StreamBody::new(frames).boxed_unsync());
    *response.status_mut() = StatusCode::from_u16(status).map_err(io::Error::other)?;
    for (key, value) in headers {
        let name = HeaderName::from_bytes(key.as_bytes()).map_err(io::Error::other)?;
        let value = value
            .as_str()
            .ok_or_else(|| io::Error::other("Invalid native static response header value"))?;
        response.headers_mut().insert(
            name,
            HeaderValue::from_str(value).map_err(io::Error::other)?,
        );
    }
    let (pairs, remainder) = application_headers.as_chunks::<2>();
    if !remainder.is_empty() {
        return Err(io::Error::other("Invalid application response headers"));
    }
    for pair in pairs {
        let name = HeaderName::from_bytes(pair[0].as_bytes()).map_err(io::Error::other)?;
        if response.headers().contains_key(&name) {
            continue;
        }
        let value = pair[1]
            .chars()
            .map(|character| u8::try_from(character).map_err(io::Error::other))
            .collect::<io::Result<Vec<_>>>()?;
        response.headers_mut().append(
            name,
            HeaderValue::from_bytes(&value).map_err(io::Error::other)?,
        );
    }
    Ok(Some(response))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::Semaphore;

    #[tokio::test]
    async fn wasm_streams_brotli_without_an_uncompressed_content_length()
    -> Result<(), Box<dyn std::error::Error>> {
        let root = tempfile::tempdir()?;
        std::fs::create_dir(root.path().join("assets"))?;
        let mut bytes = vec![0; 256 * 1024];
        getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
        bytes[..4].copy_from_slice(b"\0asm");
        std::fs::write(root.path().join("assets/module.wasm"), &bytes)?;
        let permits = Arc::new(Semaphore::new(1));
        let response = http_response(
            root.path().to_string_lossy().into_owned(),
            json!({"method":"GET", "relativePath":"assets/module.wasm", "acceptEncoding":"br"}),
            Vec::new(),
            (Arc::clone(&permits).acquire_owned().await?, ()),
        )
        .await?
        .ok_or("missing Wasm response")?;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "application/wasm");
        assert_eq!(response.headers()["content-encoding"], "br");
        assert!(!response.headers().contains_key("content-length"));
        assert_eq!(permits.available_permits(), 0);
        let encoded = response.into_body().collect().await?.to_bytes();
        assert!(encoded.len() > CHUNK);
        assert_eq!(permits.available_permits(), 1);
        let mut decoded = vec![0; bytes.len()];
        let mut reader = brotli::Decompressor::new(encoded.as_ref(), 4096);
        reader.read_exact(&mut decoded)?;
        assert_eq!(reader.read(&mut [0])?, 0);
        assert_eq!(decoded, bytes);
        Ok(())
    }
}
