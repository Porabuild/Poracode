//! Private, synchronous scratch storage for the runtime write queue.
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;
use std::io::{self, Read, Write};

const MAX_FRAME_BYTES: usize = 24 * 1024 * 1024;
const MAX_EVENT_BATCH_RECORDS: usize = 8_192;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const REQUEST_HEADER_BYTES: usize = 13;
const RESPONSE_HEADER_BYTES: usize = 5;

const OP_PUT: u8 = 1;
const OP_GET: u8 = 2;
const OP_DELETE: u8 = 3;
const OP_CLOSE: u8 = 4;
const OP_EVENT_PUT: u8 = 5;
const OP_EVENT_GET: u8 = 6;
const OP_EVENT_DELETE: u8 = 7;
const OP_EVENT_PUT_BATCH: u8 = 8;

struct ScratchStore {
    connection: Connection,
    sizes: HashMap<u64, usize>,
    bytes: usize,
    writable: bool,
}

impl ScratchStore {
    fn open() -> Result<Self, String> {
        // An empty SQLite filename creates a temporary database file that is
        // removed by SQLite when the last connection closes.
        let connection = Connection::open("")
            .map_err(|error| format!("Cannot create runtime scratch store: {error}"))?;
        connection
            .execute_batch(
                "PRAGMA auto_vacuum = FULL;
                 PRAGMA journal_mode = MEMORY;
                 PRAGMA cache_size = -256;
                 CREATE TABLE stream_text (seq INTEGER PRIMARY KEY, text BLOB NOT NULL);
                 CREATE TABLE runtime_events (seq INTEGER PRIMARY KEY, event BLOB NOT NULL, origin TEXT, bytes INTEGER NOT NULL);",
            )
            .map_err(|error| format!("Cannot initialize runtime scratch store: {error}"))?;
        Ok(Self {
            connection,
            sizes: HashMap::new(),
            bytes: 0,
            writable: true,
        })
    }

    fn put(&mut self, seq: u64, data: &[u8]) -> Result<(), String> {
        if !self.writable {
            return Err("Runtime scratch store is unavailable.".into());
        }
        if !data.len().is_multiple_of(2) {
            return Err("Invalid UTF-16LE spill payload".into());
        }
        let size = data.len();
        let previous = self.sizes.get(&seq).copied().unwrap_or(0);
        let next_bytes = self
            .bytes
            .checked_sub(previous)
            .and_then(|bytes| bytes.checked_add(data.len()))
            .ok_or_else(|| "Runtime scratch byte count overflow".to_owned())?;
        let sqlite_seq = i64::try_from(seq).map_err(|_| "Invalid spill sequence".to_owned())?;
        self.connection
            .execute(
                "INSERT OR REPLACE INTO stream_text (seq, text) VALUES (?1, ?2)",
                params![sqlite_seq, data],
            )
            .map_err(|error| format!("Runtime scratch store is unavailable: {error}"))?;
        self.bytes = next_bytes;
        self.sizes.insert(seq, size);
        Ok(())
    }

    fn get(&self, seq: u64) -> Result<Vec<u8>, String> {
        let sqlite_seq = i64::try_from(seq).map_err(|_| "Invalid spill sequence".to_owned())?;
        let text: Option<Vec<u8>> = self
            .connection
            .query_row(
                "SELECT text FROM stream_text WHERE seq = ?1",
                [sqlite_seq],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| format!("Unable to read parked runtime text: {error}"))?;
        let Some(text) = text else {
            return Err(format!("Missing spilled runtime text for sequence {seq}."));
        };
        Ok(text)
    }

    fn delete(&mut self, seq: u64) {
        let Some(size) = self.sizes.remove(&seq) else {
            return;
        };
        let sqlite_seq = match i64::try_from(seq) {
            Ok(value) => value,
            Err(_) => {
                self.writable = false;
                self.bytes = self.bytes.saturating_sub(size);
                return;
            }
        };
        if self
            .connection
            .execute("DELETE FROM stream_text WHERE seq = ?1", [sqlite_seq])
            .is_err()
        {
            // Cleanup is optional. Once SQLite stops deleting rows, refuse
            // later puts so a failed vacuum cannot grow the scratch database.
            self.writable = false;
        }
        self.bytes = self.bytes.saturating_sub(size);
    }

    fn put_event(&mut self, seq: u64, payload: &[u8]) -> Result<(), String> {
        if !self.writable {
            return Err("Runtime scratch store is unavailable.".into());
        }
        if payload.len() < 13 {
            return Err("Invalid runtime event spill payload".into());
        }
        let bytes = u64::from_be_bytes(
            payload[..8]
                .try_into()
                .map_err(|_| "Invalid event byte count")?,
        );
        if bytes > MAX_SAFE_INTEGER {
            return Err("Invalid event byte count".into());
        }
        let origin_len = u32::from_be_bytes(
            payload[8..12]
                .try_into()
                .map_err(|_| "Invalid event origin size")?,
        );
        let (origin, event) = if origin_len == u32::MAX {
            (None, &payload[12..])
        } else {
            let origin_len =
                usize::try_from(origin_len).map_err(|_| "Invalid event origin size")?;
            let end = 12usize
                .checked_add(origin_len)
                .ok_or("Invalid event origin size")?;
            let raw_origin = payload.get(12..end).ok_or("Truncated event origin")?;
            let origin = std::str::from_utf8(raw_origin).map_err(|_| "Invalid event origin")?;
            (
                Some(origin),
                payload.get(end..).ok_or("Truncated event body")?,
            )
        };
        if event.is_empty() {
            return Err("Invalid runtime event body".into());
        }
        let sqlite_seq = i64::try_from(seq).map_err(|_| "Invalid spill sequence".to_owned())?;
        let sqlite_bytes =
            i64::try_from(bytes).map_err(|_| "Invalid event byte count".to_owned())?;
        self.connection
            .execute(
                "INSERT INTO runtime_events (seq, event, origin, bytes) VALUES (?1, ?2, ?3, ?4)",
                params![sqlite_seq, event, origin, sqlite_bytes],
            )
            .map_err(|error| format!("Runtime scratch store is unavailable: {error}"))?;
        Ok(())
    }

    fn put_event_batch(&mut self, start_seq: u64, payload: &[u8]) -> Result<(), String> {
        if !self.writable {
            return Err("Runtime scratch store is unavailable.".into());
        }
        if payload.len() < 4 {
            return Err("Invalid runtime event batch payload".into());
        }
        let count = usize::try_from(u32::from_be_bytes(
            payload[..4]
                .try_into()
                .map_err(|_| "Invalid runtime event batch count")?,
        ))
        .map_err(|_| "Invalid runtime event batch count")?;
        if count == 0 || count > MAX_EVENT_BATCH_RECORDS {
            return Err("Invalid runtime event batch count".into());
        }
        start_seq
            .checked_add(u64::try_from(count - 1).map_err(|_| "Invalid event sequence")?)
            .filter(|seq| *seq <= MAX_SAFE_INTEGER)
            .ok_or("Invalid event sequence")?;

        let mut offset = 4usize;
        let mut rows = Vec::with_capacity(count);
        for index in 0..count {
            let header_end = offset.checked_add(16).ok_or("Invalid event batch size")?;
            let header = payload
                .get(offset..header_end)
                .ok_or("Truncated event batch row")?;
            let bytes = u64::from_be_bytes(
                header[..8]
                    .try_into()
                    .map_err(|_| "Invalid event byte count")?,
            );
            if bytes > MAX_SAFE_INTEGER {
                return Err("Invalid event byte count".into());
            }
            let origin_len = u32::from_be_bytes(
                header[8..12]
                    .try_into()
                    .map_err(|_| "Invalid event origin size")?,
            );
            let event_len = usize::try_from(u32::from_be_bytes(
                header[12..16]
                    .try_into()
                    .map_err(|_| "Invalid event body size")?,
            ))
            .map_err(|_| "Invalid event body size")?;
            if event_len == 0 {
                return Err("Invalid runtime event body".into());
            }
            offset = header_end;
            let origin = if origin_len == u32::MAX {
                None
            } else {
                let origin_len =
                    usize::try_from(origin_len).map_err(|_| "Invalid event origin size")?;
                let end = offset
                    .checked_add(origin_len)
                    .ok_or("Invalid event batch size")?;
                let raw = payload.get(offset..end).ok_or("Truncated event origin")?;
                offset = end;
                Some(std::str::from_utf8(raw).map_err(|_| "Invalid event origin")?)
            };
            let end = offset
                .checked_add(event_len)
                .ok_or("Invalid event batch size")?;
            let event = payload.get(offset..end).ok_or("Truncated event body")?;
            offset = end;
            let seq = start_seq
                .checked_add(u64::try_from(index).map_err(|_| "Invalid event sequence")?)
                .ok_or("Invalid event sequence")?;
            let sqlite_seq = i64::try_from(seq).map_err(|_| "Invalid event sequence")?;
            let sqlite_bytes = i64::try_from(bytes).map_err(|_| "Invalid event byte count")?;
            rows.push((sqlite_seq, sqlite_bytes, origin, event));
        }
        if offset != payload.len() {
            return Err("Unexpected runtime event batch payload".into());
        }

        let transaction = self
            .connection
            .transaction()
            .map_err(|error| format!("Runtime scratch store is unavailable: {error}"))?;
        for (seq, bytes, origin, event) in rows {
            transaction
                .execute(
                    "INSERT INTO runtime_events (seq, event, origin, bytes) VALUES (?1, ?2, ?3, ?4)",
                    params![seq, event, origin, bytes],
                )
                .map_err(|error| format!("Runtime scratch store is unavailable: {error}"))?;
        }
        transaction
            .commit()
            .map_err(|error| format!("Runtime scratch store is unavailable: {error}"))?;
        Ok(())
    }

    fn get_event(&self, after: u64) -> Result<Vec<u8>, String> {
        let sqlite_after = i64::try_from(after).map_err(|_| "Invalid spill sequence".to_owned())?;
        let row: Option<(i64, Vec<u8>, Option<String>, i64)> = self
            .connection
            .query_row(
                "SELECT seq, event, origin, bytes FROM runtime_events WHERE seq > ?1 ORDER BY seq LIMIT 1",
                [sqlite_after],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(|error| format!("Unable to read parked runtime event: {error}"))?;
        let Some((seq, event, origin, bytes)) = row else {
            return Err("Runtime event spool is empty".into());
        };
        let mut result =
            Vec::with_capacity(16 + origin.as_ref().map_or(0, String::len) + event.len());
        result.extend_from_slice(
            &u64::try_from(seq)
                .map_err(|_| "Invalid event sequence")?
                .to_be_bytes(),
        );
        result.extend_from_slice(
            &u64::try_from(bytes)
                .map_err(|_| "Invalid event byte count")?
                .to_be_bytes(),
        );
        match origin {
            Some(origin) => {
                let origin = origin.as_bytes();
                let origin_len =
                    u32::try_from(origin.len()).map_err(|_| "Invalid event origin size")?;
                result.extend_from_slice(&origin_len.to_be_bytes());
                result.extend_from_slice(origin);
            }
            None => result.extend_from_slice(&u32::MAX.to_be_bytes()),
        }
        result.extend_from_slice(&event);
        Ok(result)
    }

    fn delete_event(&mut self, seq: u64) -> Result<(), String> {
        let sqlite_seq = i64::try_from(seq).map_err(|_| "Invalid spill sequence".to_owned())?;
        if let Err(error) = self
            .connection
            .execute("DELETE FROM runtime_events WHERE seq = ?1", [sqlite_seq])
        {
            self.writable = false;
            return Err(format!("Unable to reclaim runtime event: {error}"));
        }
        Ok(())
    }
}

/// Serve one anonymous scratch store over bounded binary frames. Each request
/// body is `[op:u8][id:u32 BE][seq:u64 BE][payload...]`; each response is
/// `[status:u8][id:u32 BE][payload...]`. Ops 1-4 store UTF-16LE stream text;
/// ops 5, 6, 7, and 8 store/read opaque runtime-event JSON plus trusted-origin metadata.
/// EOF or `close` drops the temporary SQLite database.
pub fn serve() -> Result<(), String> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    serve_streams(stdin.lock(), stdout.lock())
}

fn serve_streams<R: Read, W: Write>(mut input: R, mut output: W) -> Result<(), String> {
    let mut store = ScratchStore::open()?;
    while let Some(frame) = read_frame(&mut input).map_err(|e| e.to_string())? {
        let (id, result, should_close) = handle_request(&mut store, &frame)?;
        let response = result.as_ref().map(Vec::as_slice).map_err(String::as_str);
        write_frame(&mut output, id, response).map_err(|error| error.to_string())?;
        if should_close {
            break;
        }
    }
    Ok(())
}

type ScratchReply = (u32, Result<Vec<u8>, String>, bool);

fn handle_request(store: &mut ScratchStore, request: &[u8]) -> Result<ScratchReply, String> {
    if request.len() < REQUEST_HEADER_BYTES {
        return Err("Truncated runtime scratch request header".into());
    }
    let op = request[0];
    let id = u32::from_be_bytes(request[1..5].try_into().map_err(|_| "Invalid request ID")?);
    let seq = u64::from_be_bytes(request[5..13].try_into().map_err(|_| "Invalid sequence")?);
    let payload = &request[REQUEST_HEADER_BYTES..];
    if seq > MAX_SAFE_INTEGER {
        return Ok((id, Err("Invalid spill sequence".into()), false));
    }
    let result = match op {
        OP_PUT => store.put(seq, payload).map(|()| Vec::new()),
        OP_GET if payload.is_empty() => store.get(seq),
        OP_GET => Err("Unexpected payload for spill get".into()),
        OP_DELETE if payload.is_empty() => {
            store.delete(seq);
            Ok(Vec::new())
        }
        OP_DELETE => Err("Unexpected payload for spill delete".into()),
        OP_EVENT_PUT => store.put_event(seq, payload).map(|()| Vec::new()),
        OP_EVENT_GET if payload.is_empty() => store.get_event(seq),
        OP_EVENT_GET => Err("Unexpected payload for runtime event get".into()),
        OP_EVENT_DELETE if payload.is_empty() => store.delete_event(seq).map(|()| Vec::new()),
        OP_EVENT_DELETE => Err("Unexpected payload for runtime event delete".into()),
        OP_EVENT_PUT_BATCH => store.put_event_batch(seq, payload).map(|()| Vec::new()),
        OP_CLOSE if payload.is_empty() => Ok(Vec::new()),
        OP_CLOSE => Err("Unexpected payload for spill close".into()),
        _ => Err("Unknown runtime scratch operation".into()),
    };
    let should_close = op == OP_CLOSE && result.is_ok();
    Ok((id, result, should_close))
}

fn read_frame<R: Read>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 4];
    let mut offset = 0;
    while offset < header.len() {
        match input.read(&mut header[offset..])? {
            0 if offset == 0 => return Ok(None),
            0 => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Truncated runtime scratch frame header",
                ));
            }
            count => offset += count,
        }
    }
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Runtime scratch frame exceeds its size limit",
        ));
    }
    let mut frame = vec![0u8; length];
    input.read_exact(&mut frame)?;
    Ok(Some(frame))
}

fn write_frame<W: Write>(output: &mut W, id: u32, result: Result<&[u8], &str>) -> io::Result<()> {
    let (status, payload) = match result {
        Ok(payload) => (0, payload),
        Err(message) => (1, message.as_bytes()),
    };
    let frame_len = RESPONSE_HEADER_BYTES + payload.len();
    if frame_len > MAX_FRAME_BYTES || frame_len > u32::MAX as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Runtime scratch response exceeds its size limit",
        ));
    }
    output.write_all(&(frame_len as u32).to_be_bytes())?;
    output.write_all(&[status])?;
    output.write_all(&id.to_be_bytes())?;
    output.write_all(payload)?;
    output.flush()
}

#[cfg(test)]
mod tests {
    use super::ScratchStore;
    use std::error::Error;

    #[test]
    fn replacement_keeps_exact_utf16le_counts_and_delete_reclaims_rows()
    -> Result<(), Box<dyn Error>> {
        let mut store = ScratchStore::open().map_err(std::io::Error::other)?;
        let first = [0x41, 0x00, 0x3d, 0xd8];
        store.put(8, &first).map_err(std::io::Error::other)?;
        assert_eq!(store.bytes, 4);
        assert_eq!(store.sizes.len(), 1);
        let replaced = [0x41, 0x00, 0x42, 0x00, 0x43, 0x00];
        store.put(8, &replaced).map_err(std::io::Error::other)?;
        assert_eq!(store.bytes, 6);
        assert_eq!(store.sizes.get(&8), Some(&6));
        assert_eq!(
            store.get(8).map_err(std::io::Error::other)?,
            replaced.as_slice()
        );
        store.delete(8);
        assert_eq!(store.bytes, 0);
        assert!(store.sizes.is_empty());
        assert!(store.get(8).is_err());
        Ok(())
    }

    #[test]
    fn sqlite_full_is_reported_without_corrupting_scratch_metadata() -> Result<(), Box<dyn Error>> {
        let mut store = ScratchStore::open().map_err(std::io::Error::other)?;
        store
            .connection
            .execute_batch("PRAGMA max_page_count = 2;")?;
        let payload = [0x41, 0x00].repeat(256 * 1024);
        let result = store.put(1, &payload);
        assert!(result.is_err());
        assert_eq!(store.bytes, 0);
        assert!(store.sizes.is_empty());
        Ok(())
    }

    #[test]
    fn full_auto_vacuum_reclaims_pages_after_delete() -> Result<(), Box<dyn Error>> {
        let mut store = ScratchStore::open().map_err(std::io::Error::other)?;
        let auto_vacuum: i64 = store
            .connection
            .query_row("PRAGMA auto_vacuum", [], |row| row.get(0))?;
        assert_eq!(auto_vacuum, 1);
        let payload = [0x41, 0x00].repeat(256 * 1024);
        store.put(1, &payload).map_err(std::io::Error::other)?;
        let before: i64 = store
            .connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        store.delete(1);
        let after: i64 = store
            .connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        assert!(
            after < before,
            "auto-vacuum retained pages: {after} >= {before}"
        );
        Ok(())
    }

    #[test]
    fn runtime_event_rows_preserve_fifo_origin_and_reclaim_pages() -> Result<(), Box<dyn Error>> {
        let mut store = ScratchStore::open().map_err(std::io::Error::other)?;
        let encode =
            |bytes: u64, origin: Option<&str>, event: &[u8]| -> Result<_, Box<dyn Error>> {
                let mut payload = Vec::with_capacity(12 + origin.map_or(0, str::len) + event.len());
                payload.extend_from_slice(&bytes.to_be_bytes());
                match origin {
                    Some(origin) => {
                        payload.extend_from_slice(&u32::try_from(origin.len())?.to_be_bytes());
                        payload.extend_from_slice(origin.as_bytes());
                    }
                    None => payload.extend_from_slice(&u32::MAX.to_be_bytes()),
                }
                payload.extend_from_slice(event);
                Ok(payload)
            };
        let event = b"{\"x\":\"";
        let origin = "trusted/runtime-origin/v1";
        for seq in 1..=128 {
            let mut body = event.to_vec();
            body.extend_from_slice(&[b'v'; 32 * 1024]);
            body.extend_from_slice(b"\"}");
            store
                .put_event(seq, &encode(96_000, Some(origin), &body)?)
                .map_err(std::io::Error::other)?;
        }
        let first = store.get_event(0).map_err(std::io::Error::other)?;
        assert_eq!(u64::from_be_bytes(first[..8].try_into()?), 1);
        assert_eq!(u64::from_be_bytes(first[8..16].try_into()?), 96_000);
        let origin_len = u32::from_be_bytes(first[16..20].try_into()?) as usize;
        assert_eq!(&first[20..20 + origin_len], origin.as_bytes());
        let next = store.get_event(17).map_err(std::io::Error::other)?;
        assert_eq!(u64::from_be_bytes(next[..8].try_into()?), 18);
        let before: i64 = store
            .connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        for seq in 1..=128 {
            store.delete_event(seq).map_err(std::io::Error::other)?;
        }
        let after: i64 = store
            .connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        assert!(
            after < before,
            "auto-vacuum retained event pages: {after} >= {before}"
        );
        assert!(store.get_event(0).is_err());
        Ok(())
    }

    #[test]
    fn runtime_event_batch_is_atomic_and_commits_contiguous_sequences() -> Result<(), Box<dyn Error>>
    {
        let mut store = ScratchStore::open().map_err(std::io::Error::other)?;
        let mut existing = Vec::new();
        existing.extend_from_slice(&5u64.to_be_bytes());
        existing.extend_from_slice(&u32::MAX.to_be_bytes());
        existing.extend_from_slice(b"{\"id\":2}");
        store
            .put_event(2, &existing)
            .map_err(std::io::Error::other)?;

        let mut batch = Vec::new();
        batch.extend_from_slice(&2u32.to_be_bytes());
        for id in [1u64, 2] {
            let event = format!("{{\"id\":{id}}}");
            batch.extend_from_slice(&id.to_be_bytes());
            batch.extend_from_slice(&u32::MAX.to_be_bytes());
            batch.extend_from_slice(&u32::try_from(event.len())?.to_be_bytes());
            batch.extend_from_slice(event.as_bytes());
        }
        assert!(store.put_event_batch(1, &batch).is_err());
        assert_eq!(
            u64::from_be_bytes(store.get_event(0).map_err(std::io::Error::other)?[..8].try_into()?),
            2,
            "the first row of a failed batch must be rolled back"
        );

        let mut valid_batch = Vec::new();
        valid_batch.extend_from_slice(&2u32.to_be_bytes());
        for id in [3u64, 4] {
            let event = format!("{{\"id\":{id}}}");
            valid_batch.extend_from_slice(&id.to_be_bytes());
            valid_batch.extend_from_slice(&u32::MAX.to_be_bytes());
            valid_batch.extend_from_slice(&u32::try_from(event.len())?.to_be_bytes());
            valid_batch.extend_from_slice(event.as_bytes());
        }
        store
            .put_event_batch(3, &valid_batch)
            .map_err(std::io::Error::other)?;
        assert_eq!(
            u64::from_be_bytes(store.get_event(2).map_err(std::io::Error::other)?[..8].try_into()?),
            3
        );
        assert_eq!(
            u64::from_be_bytes(store.get_event(3).map_err(std::io::Error::other)?[..8].try_into()?),
            4
        );
        Ok(())
    }
}
