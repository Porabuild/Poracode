//! Bounded response compression for the managed HTTP listener.
use std::io::{self, Write};

use tokio::sync::Semaphore;

// Compression is CPU-heavy for large responses. Keep it off Tokio's reactor
// and cap simultaneous jobs independently of the blocking pool's global size.
static COMPRESSION_SLOTS: Semaphore = Semaphore::const_new(4);

/// Compresses a response when the selected encoding is supported and the
/// result is smaller. Compression failures preserve the original response.
pub(super) async fn compress(encoding: String, bytes: Vec<u8>) -> io::Result<(Vec<u8>, bool)> {
    if encoding != "gzip" && encoding != "br" {
        return Ok((bytes, false));
    }

    let permit = COMPRESSION_SLOTS
        .acquire()
        .await
        .map_err(|error| io::Error::other(format!("compression semaphore closed: {error}")))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let result = match encoding.as_str() {
            "gzip" => gzip(&bytes),
            "br" => brotli(&bytes),
            _ => return Ok((bytes, false)),
        };
        Ok(match result {
            Ok(compressed) if compressed.len() < bytes.len() => (compressed, true),
            _ => (bytes, false),
        })
    })
    .await
    .map_err(|error| io::Error::other(format!("compression task failed: {error}")))?
}

fn gzip(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    encoder.write_all(bytes)?;
    encoder.finish()
}

fn brotli(bytes: &[u8]) -> io::Result<Vec<u8>> {
    let mut output = Vec::new();
    {
        let mut encoder = brotli::CompressorWriter::new(&mut output, 4096, 4, 22);
        encoder.write_all(bytes)?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[tokio::test]
    async fn gzip_compresses_only_when_smaller_and_round_trips() -> io::Result<()> {
        let original = b"managed response compression ".repeat(4096);
        let (encoded, did_compress) = compress("gzip".into(), original.clone()).await?;
        assert!(did_compress);
        assert!(encoded.len() < original.len());
        let mut decoded = Vec::new();
        flate2::read::GzDecoder::new(encoded.as_slice()).read_to_end(&mut decoded)?;
        assert_eq!(decoded, original);
        Ok(())
    }

    #[tokio::test]
    async fn brotli_compresses_only_when_smaller_and_round_trips() -> io::Result<()> {
        let original = b"managed response compression ".repeat(4096);
        let (encoded, did_compress) = compress("br".into(), original.clone()).await?;
        assert!(did_compress);
        assert!(encoded.len() < original.len());
        let mut decoded = Vec::new();
        brotli::Decompressor::new(encoded.as_slice(), 4096).read_to_end(&mut decoded)?;
        assert_eq!(decoded, original);
        Ok(())
    }

    #[tokio::test]
    async fn unsupported_encoding_returns_original() -> io::Result<()> {
        let original = b"unchanged".to_vec();
        let (result, did_compress) = compress("identity".into(), original.clone()).await?;
        assert!(!did_compress);
        assert_eq!(result, original);
        Ok(())
    }

    #[tokio::test]
    async fn small_payload_is_not_replaced_by_larger_output() -> io::Result<()> {
        let original = vec![0x9d, 0x17, 0x42, 0xe3, 0x08, 0xaf, 0x50, 0x31];
        let (result, did_compress) = compress("gzip".into(), original.clone()).await?;
        assert!(!did_compress);
        assert_eq!(result, original);
        Ok(())
    }
}
