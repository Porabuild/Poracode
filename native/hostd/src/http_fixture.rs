#![allow(clippy::unwrap_used)]
use std::io::BufRead;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;

pub(crate) fn fixture(status: u16, headers: &str, body: &[u8]) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let headers = headers.to_owned();
    let body = body.to_vec();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        // A POST's body can arrive in a separate packet. Closing with
        // unread bytes resets the socket and loses the response.
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(2)))
            .unwrap();
        let mut input = std::io::BufReader::new(&stream);
        let mut length = 0;
        for line in input.by_ref().lines() {
            let line = line.unwrap();
            if line.is_empty() {
                break;
            }
            if let Some((key, value)) = line.split_once(':')
                && key.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse::<u64>().unwrap();
            }
        }
        assert!(length <= 8192);
        assert_eq!(
            std::io::copy(&mut input.take(length), &mut std::io::sink()).unwrap(),
            length
        );
        write!(
            stream,
            "HTTP/1.1 {status} Fixture\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .unwrap();
        stream.write_all(&body).unwrap();
    });
    format!("http://{address}")
}
