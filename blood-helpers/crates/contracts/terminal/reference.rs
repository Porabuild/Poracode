use poracode_terminal::{
    AnsiStripper, AutoResponseRuleSpec, AutoResponseTable, ByteOffset, OscEvent, OscShellEvent,
    PatternKind, StatusAttention, StatusCondition, StatusHints, StatusMatcher, StatusRuleSpec,
    StatusRuleTable, TerminalStatus, TextCursor, Utf8StreamDecoder, Utf16Offset,
};
use serde_json::{Value, json};

fn step(units: Vec<u16>, d: &Utf8StreamDecoder) -> Value {
    json!({
        "units": units, "bytes": d.cursor().bytes.0, "utf16": d.cursor().utf16.0,
        "pending": d.pending_bytes()
    })
}

fn decode(input: &Value, chunks: &[Value]) -> Value {
    let mut d = Utf8StreamDecoder::with_cursor(TextCursor {
        bytes: ByteOffset(input["bytes"].as_u64().unwrap_or_default() as usize),
        utf16: Utf16Offset(input["utf16"].as_u64().unwrap_or_default() as usize),
    });
    let mut output = Vec::new();
    for chunk in chunks {
        let Ok(raw) = serde_json::from_value::<Vec<u8>>(chunk.clone()) else {
            return Value::Null;
        };
        output.push(step(d.push(&raw), &d));
    }
    output.push(step(d.finish(), &d));
    Value::Array(output)
}

fn advance(input: &Value, chunks: &[Value]) -> Value {
    let mut cursor = TextCursor {
        bytes: ByteOffset(input["bytes"].as_u64().unwrap_or_default() as usize),
        utf16: Utf16Offset(input["utf16"].as_u64().unwrap_or_default() as usize),
    };
    let mut output = Vec::new();
    for chunk in chunks {
        let delta = chunk["delta"].as_u64().unwrap_or_default() as usize;
        let Ok(units) = serde_json::from_value::<Vec<u16>>(chunk["units"].clone()) else {
            return Value::Null;
        };
        if let Some(next) = cursor.checked_advance(delta, &units) {
            cursor = next;
            output.push(json!([cursor.bytes.0, cursor.utf16.0]));
        } else {
            output.push(Value::Null);
        }
    }
    Value::Array(output)
}

fn osc(event: OscEvent) -> Value {
    match event {
        OscEvent::Title { code, text } => json!(["title", code, text]),
        OscEvent::Cwd { path } => json!(["cwd", path]),
        OscEvent::Notification {
            code,
            title,
            body,
            payload,
        } => json!(["notification", code, title, body, payload]),
        OscEvent::Shell { code, event } => match event {
            OscShellEvent::PromptStart => json!(["shell", code, "A"]),
            OscShellEvent::PromptEnd => json!(["shell", code, "B"]),
            OscShellEvent::CommandPreExec => json!(["shell", code, "C"]),
            OscShellEvent::CommandFinished { exit_code } => json!(["shell", code, "D", exit_code]),
            OscShellEvent::CommandLine { command, nonce } => {
                json!(["shell", code, "E", command, nonce])
            }
            OscShellEvent::Property { key, value } => json!(["shell", code, "P", key, value]),
        },
        OscEvent::ProgramStatus {
            code,
            state,
            kind,
            app,
        } => json!(["program", code, state.as_str(), kind, app]),
    }
}

fn strip(input: &Value, chunks: &[Value]) -> Value {
    let mut s = AnsiStripper::with_layout_preservation(input["layout"].as_bool().unwrap_or(false));
    let mut output = Vec::new();
    for chunk in chunks {
        let result = s.push(chunk.as_str().unwrap_or_default());
        let events: Vec<_> = result.events.into_iter().map(osc).collect();
        output.push(json!({"text": result.text, "events": events}));
    }
    Value::Array(output)
}

fn rules(input: &Value, chunks: &[Value]) -> Value {
    let pattern = input["pattern"].as_str().unwrap_or_default().to_owned();
    let kind = if input["kind"] == "regex" {
        PatternKind::Regex
    } else {
        PatternKind::Substring
    };
    let table = match StatusRuleTable::try_new(vec![StatusRuleSpec {
        id: "read".to_owned(),
        status: TerminalStatus::NeedsReply,
        attention: StatusAttention::NeedsReply,
        priority: 0,
        condition: StatusCondition::Always,
        kind,
        pattern: pattern.clone(),
        hints: StatusHints::default(),
    }]) {
        Ok(table) => table,
        Err(e) => return json!([e.rule_id, e.pattern]),
    };
    let replies = match AutoResponseTable::try_new(vec![AutoResponseRuleSpec {
        id: "reply".to_owned(),
        response: "yes".to_owned(),
        priority: 0,
        condition: StatusCondition::CurrentStatus(TerminalStatus::NeedsReply),
        kind,
        pattern,
    }]) {
        Ok(table) => table,
        Err(e) => return json!([e.rule_id, e.pattern]),
    };
    let mut m = StatusMatcher::new(table);
    let mut output = Vec::new();
    for chunk in chunks {
        let text = chunk.as_str().unwrap_or_default();
        let line = m.evaluate(text).map(|hit| hit.line);
        let reply = replies
            .first_match(text, m.status())
            .map(|hit| hit.response);
        output.push(json!([
            line,
            m.status().as_str(),
            m.attention().as_str(),
            reply
        ]));
    }
    Value::Array(output)
}

pub fn run(input: &Value) -> Value {
    let Some(chunks) = input["chunks"].as_array() else {
        return Value::Null;
    };
    match input["op"].as_str() {
        Some("decode") => decode(input, chunks),
        Some("advance") => advance(input, chunks),
        Some("strip") => strip(input, chunks),
        Some("rules") => rules(input, chunks),
        _ => Value::Null,
    }
}
