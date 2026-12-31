use poracode_custody::{
    ExecutionGeneration, ExecutorId, FencingEpoch, HostRootId, LeaseId, LeaseIdentity,
};
use poracode_framing::{
    Frame, FrameDecoder, FrameLimit, encode_json_frame, encode_pty_output_frame,
};
use poracode_json_fields::JsonFields;
use serde_json::{Value, json};

#[path = "../../../../native/crates/poracode-supervisor/src/json_lines.rs"]
mod json_lines;

fn parse_fields(input: &Value) -> Value {
    let paths = input["paths"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str);
    let mut fields = JsonFields::new(paths);
    if let Some(tree) = input["tree"].as_str() {
        fields = fields.with_subtree(tree);
    }
    let text = input["text"].as_str().unwrap();
    let result = if input["reader"] == true {
        fields.parse_reader(text.as_bytes())
    } else {
        fields.parse_str(text)
    };
    match result {
        Ok(v) => json!({"value":v}),
        Err(_) => json!({"invalid":true}),
    }
}

fn frames(input: &Value, limit: FrameLimit) -> Value {
    let mut d = FrameDecoder::new(limit);
    let mut out = Vec::new();
    for piece in input["chunks"].as_array().unwrap() {
        d.push(&serde_json::from_value::<Vec<u8>>(piece.clone()).unwrap());
        loop {
            let item = match d.next() {
                Ok(Some(Frame::Json(bytes))) => json!({"json":bytes}),
                Ok(Some(Frame::PtyOutput(msg))) => json!({
                    "id":msg.exec_id, "from":msg.from_byte, "to":msg.to_byte, "data":msg.data
                }),
                Ok(None) => break,
                Err(e) => {
                    out.push(json!({"error":e.to_string()}));
                    return json!(out);
                }
            };
            out.push(item);
        }
        out.push(json!(d.buffered_len()));
    }
    json!(out)
}

fn lines(input: &Value) -> Value {
    let data: Vec<u8> = serde_json::from_value(input["data"].clone()).unwrap();
    let mut reader = &data[..];
    let mut result = Vec::new();
    while !reader.is_empty() {
        let row: Result<Option<Value>, std::io::Error> = if input["objects"] == true {
            json_lines::read_object_line(&mut reader, |s, _| std::io::Error::other(s)).map(|x| {
                match x {
                    json_lines::ObjectLine::Object(v) => Some(v),
                    _ => None,
                }
            })
        } else {
            json_lines::read_single_message(&mut reader, std::io::Error::other("closed"), |s, _| {
                std::io::Error::other(s)
            })
        };
        result.push(match row {
            Ok(Some(value)) => json!({"value":value}),
            Ok(None) => json!({"skip":true}),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => json!({"invalidUtf8":true}),
            Err(e) => json!({"malformed":e.to_string()}),
        });
    }
    json!(result)
}

fn oob(input: &Value) -> Value {
    let waiters: json_lines::OobResponseWaiters = Default::default();
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(key) = input["register"].as_str() {
        waiters.lock().unwrap().insert(key.to_owned(), tx);
    }
    let delivered = json_lines::try_deliver_oob_response(&waiters, &input["id"], Ok(json!(true)));
    json!([
        delivered,
        matches!(rx.try_recv(), Ok(Ok(Value::Bool(true))))
    ])
}

fn first(input: &Value) -> Value {
    let data: Vec<u8> = serde_json::from_value(input["data"].clone()).unwrap();
    let mut reader = &data[..];
    let closed = std::io::Error::other("closed");
    let bad = |line: String, _: String| std::io::Error::other(line);
    let result = if input["objects"] == true {
        json_lines::read_object_message(&mut reader, closed, bad)
    } else {
        json_lines::read_message(&mut reader, closed, bad)
    };
    match result {
        Ok(v) => json!({"value":v}),
        Err(e) => json!({"error":e.to_string()}),
    }
}

fn lease(input: &Value) -> LeaseIdentity {
    LeaseIdentity {
        root: HostRootId([input[0].as_u64().unwrap() as u8; 32]),
        epoch: FencingEpoch(input[1].as_u64().unwrap()),
        execution: ExecutionGeneration([input[2].as_u64().unwrap() as u8; 16]),
        executor: ExecutorId([input[3].as_u64().unwrap() as u8; 16]),
        lease: LeaseId([input[4].as_u64().unwrap() as u8; 32]),
    }
}

pub fn run(input: &Value) -> Value {
    let limit = FrameLimit::new(input["limit"].as_u64().unwrap_or(1024) as usize);
    let data = || serde_json::from_value::<Vec<u8>>(input["data"].clone()).unwrap();
    let bytes = match input["op"].as_str().unwrap() {
        "fields" => return parse_fields(input),
        "frames" => return frames(input, limit),
        "lines" => return lines(input),
        "oob" => return oob(input),
        "first" => return first(input),
        "encode" => {
            let mut out = Vec::new();
            json_lines::write_message(&mut out, &input["message"]).unwrap();
            return json!(out);
        }
        "lease" => return json!(lease(&input["left"]) == lease(&input["right"])),
        "epoch" => {
            return json!(
                FencingEpoch(input["epoch"].as_u64().unwrap())
                    .checked_next()
                    .map(|n| n.0)
            );
        }
        "json" => encode_json_frame(limit, &data()),
        "pty" => encode_pty_output_frame(
            limit,
            input["id"].as_str().unwrap(),
            input["from"].as_u64().unwrap(),
            input["to"].as_u64().unwrap(),
            &data(),
        ),
        _ => panic!("unknown operation"),
    };
    match bytes {
        Ok(bytes) => json!(bytes),
        Err(e) => json!({"error":e.to_string()}),
    }
}
