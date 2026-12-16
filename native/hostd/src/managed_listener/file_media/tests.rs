#![cfg(unix)]

use super::*;
use http_body_util::BodyExt;
use std::{error::Error, fs, os::unix::fs::MetadataExt, time::UNIX_EPOCH};
use tokio::{net::UnixStream, sync::Semaphore};

fn playback(
    path: &std::path::Path,
    project_root: Option<&std::path::Path>,
) -> Result<FilePlayback, Box<dyn Error>> {
    let metadata = fs::metadata(path)?;
    let modified = metadata
        .modified()?
        .duration_since(UNIX_EPOCH)?
        .as_nanos()
        .to_string();
    Ok(FilePlayback {
        path: path.canonicalize()?.to_string_lossy().into_owned(),
        project_root: project_root
            .map(std::path::Path::canonicalize)
            .transpose()?
            .map(|root| root.to_string_lossy().into_owned()),
        dev: metadata.dev().to_string(),
        ino: metadata.ino().to_string(),
        size: metadata.len(),
        mtime_ns: modified,
        start: None,
        end: None,
    })
}

fn channel() -> std::io::Result<(tokio::io::ReadHalf<UnixStream>, UnixStream)> {
    let (native, peer) = UnixStream::pair()?;
    Ok((tokio::io::split(native).0, peer))
}

async fn response(
    playback: FilePlayback,
    status: u16,
    lifetime: tokio::io::ReadHalf<UnixStream>,
) -> Result<hyper::Response<super::super::http1::Body>, Box<dyn Error>> {
    let permit = std::sync::Arc::new(Semaphore::new(1))
        .acquire_owned()
        .await?;
    Ok(http_response(playback, status, Vec::new(), lifetime, permit).await?)
}

#[tokio::test]
async fn streams_only_the_admitted_inclusive_range() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("media.bin");
    fs::write(&path, b"0123456789")?;
    let mut admitted = playback(&path, None)?;
    admitted.start = Some(2);
    admitted.end = Some(4);
    let (lifetime, _peer) = channel()?;

    let response = response(admitted, 206, lifetime).await?;
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers()[hyper::header::CONTENT_LENGTH], "3");
    let bytes = response.into_body().collect().await?.to_bytes();
    assert_eq!(&bytes[..], b"234");
    Ok(())
}

#[tokio::test]
async fn rejects_a_file_swapped_after_admission() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("media.bin");
    let old_path = directory.path().join("old.bin");
    fs::write(&path, b"original-authorized-bytes")?;
    let admitted = playback(&path, None)?;
    fs::rename(&path, &old_path)?;
    fs::write(&path, b"replacement-secret")?;
    let (lifetime, _peer) = channel()?;

    let response = response(admitted, 200, lifetime).await?;
    assert_eq!(response.status(), 409);
    let body = response.into_body().collect().await?.to_bytes();
    assert!(!String::from_utf8_lossy(&body).contains("replacement-secret"));
    Ok(())
}

#[tokio::test]
async fn rejects_files_outside_the_admitted_project_root() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let project = directory.path().join("project");
    let outside = directory.path().join("outside.bin");
    fs::create_dir(&project)?;
    fs::write(&outside, b"outside-secret")?;
    let admitted = playback(&outside, Some(&project))?;
    let (lifetime, _peer) = channel()?;

    let response = response(admitted, 200, lifetime).await?;
    // Containment failures must not disclose the existence of an outside file.
    assert_eq!(response.status(), 404);
    assert_eq!(
        response.headers()[hyper::header::CONTENT_TYPE],
        "application/json; charset=utf-8"
    );
    let body = response.into_body().collect().await?.to_bytes();
    assert!(!String::from_utf8_lossy(&body).contains("outside-secret"));
    Ok(())
}

#[tokio::test]
async fn channel_revocation_cancels_the_native_stream() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("large.bin");
    fs::write(&path, vec![b'x'; 1024 * 1024])?;
    let admitted = playback(&path, None)?;
    let (lifetime, peer) = channel()?;
    let response = response(admitted, 200, lifetime).await?;

    drop(peer);
    let result = response.into_body().collect().await;
    assert!(
        result.is_err(),
        "revoked channel must fail the pending stream"
    );
    Ok(())
}
