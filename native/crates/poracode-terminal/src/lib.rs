//! Offset types and streaming primitives for terminal byte streams and
//! UTF-16 text consumers.
//!
//! The cursor contract matches
//! `.agents/docs/terminal-cursor-encoding.md`: terminal output is counted in
//! UTF-16 code units, not graphemes, Unicode scalar values, or UTF-8 bytes. A
//! non-BMP scalar advances two units. The ANSI/OSC parser and the status and
//! auto-response rules are provider-neutral; provider folders supply the rule
//! tables as data.

use regex::Regex;
use std::fmt;

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub struct ByteOffset(pub usize);

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub struct Utf16Offset(pub usize);

/// Independent positions in a raw byte stream and its decoded UTF-16 output.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TextCursor {
    pub bytes: ByteOffset,
    pub utf16: Utf16Offset,
}

impl TextCursor {
    /// Advance by the consumed byte count and produced UTF-16 code units.
    /// Units need not form valid Unicode scalar values.
    pub fn checked_advance(self, byte_len: usize, units: &[u16]) -> Option<Self> {
        Some(Self {
            bytes: ByteOffset(self.bytes.0.checked_add(byte_len)?),
            utf16: Utf16Offset(self.utf16.0.checked_add(units.len())?),
        })
    }
}

/// UTF-16 code units of a string, including one unit per surrogate half.
pub fn utf16_code_units(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}

/// UTF-16 length of a string in code units (a non-BMP scalar counts twice).
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

const REPLACEMENT_CHARACTER: u16 = 0xfffd;

/// Streaming UTF-8 decoder that counts raw bytes and emitted UTF-16 units.
///
/// One decoder belongs to one byte stream. An incomplete multibyte sequence is
/// held across pushes, including empty pushes, and contributes no units until
/// it completes. `finish` flushes the held tail with replacement characters,
/// matching the documented Node `StringDecoder` boundary behavior.
#[derive(Clone, Debug, Default)]
pub struct Utf8StreamDecoder {
    pending: Vec<u8>,
    cursor: TextCursor,
}

impl Utf8StreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_cursor(cursor: TextCursor) -> Self {
        Self {
            pending: Vec::new(),
            cursor,
        }
    }

    pub fn cursor(&self) -> TextCursor {
        self.cursor
    }

    /// Bytes held because they end in an incomplete multibyte sequence.
    pub fn pending_bytes(&self) -> &[u8] {
        &self.pending
    }

    /// Feed one chunk and return the UTF-16 units decoded from complete
    /// sequences. The byte offset includes every pushed byte, including bytes
    /// held for a later chunk.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<u16> {
        self.cursor.bytes = ByteOffset(self.cursor.bytes.0.saturating_add(chunk.len()));
        self.pending.extend_from_slice(chunk);
        let mut units = Vec::new();
        let mut consumed = 0;
        while consumed < self.pending.len() {
            let step = decode_step(&self.pending[consumed..], false, &mut units);
            if step == 0 {
                break;
            }
            consumed += step;
        }
        self.pending.drain(..consumed);
        self.advance_utf16(units.len());
        units
    }

    /// Flush the decoder at end of stream. Incomplete input can emit one
    /// replacement per held subpart, so callers must count the returned units.
    pub fn finish(&mut self) -> Vec<u16> {
        let pending = std::mem::take(&mut self.pending);
        let mut units = Vec::new();
        let mut consumed = 0;
        while consumed < pending.len() {
            let step = decode_step(&pending[consumed..], true, &mut units);
            if step == 0 {
                break;
            }
            consumed += step;
        }
        self.advance_utf16(units.len());
        units
    }

    fn advance_utf16(&mut self, units: usize) {
        self.cursor.utf16 = Utf16Offset(self.cursor.utf16.0.saturating_add(units));
    }
}

/// Decode one UTF-8 sequence from the front of `bytes`, append its UTF-16
/// units, and return the consumed byte count. Returns zero when the available
/// bytes are a prefix that can still complete a valid scalar.
///
/// The replacement counts follow the Node `StringDecoder` boundary documented
/// in `.agents/docs/terminal-cursor-encoding.md`: an interrupted sequence emits
/// one replacement for its valid prefix, while a sequence whose continuation
/// bytes are present but out of range emits one replacement per consumed byte.
fn decode_step(bytes: &[u8], at_end: bool, units: &mut Vec<u16>) -> usize {
    let Some(&lead) = bytes.first() else {
        return 0;
    };
    let length = match lead {
        0x00..=0x7f => {
            units.push(u16::from(lead));
            return 1;
        }
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => {
            units.push(REPLACEMENT_CHARACTER);
            return 1;
        }
    };
    let available = bytes.len().min(length);
    for (offset, &byte) in bytes[1..available].iter().enumerate() {
        if !(0x80..=0xbf).contains(&byte) {
            units.push(REPLACEMENT_CHARACTER);
            return offset + 1;
        }
    }
    if bytes.len() < length {
        if !at_end {
            return 0;
        }
        let replacements = if incomplete_prefix_is_invalid(lead, bytes.get(1).copied()) {
            bytes.len()
        } else {
            1
        };
        units.extend(std::iter::repeat_n(REPLACEMENT_CHARACTER, replacements));
        return bytes.len();
    }
    let in_range = match length {
        2 => true,
        3 => match lead {
            0xe0 => bytes[1] >= 0xa0,
            0xed => bytes[1] <= 0x9f,
            _ => true,
        },
        4 => match lead {
            0xf0 => bytes[1] >= 0x90,
            0xf4 => bytes[1] <= 0x8f,
            _ => true,
        },
        _ => false,
    };
    if !in_range {
        units.extend(std::iter::repeat_n(REPLACEMENT_CHARACTER, length));
        return length;
    }
    let scalar = match length {
        2 => (u32::from(lead & 0x1f) << 6) | u32::from(bytes[1] & 0x3f),
        3 => {
            (u32::from(lead & 0x0f) << 12)
                | (u32::from(bytes[1] & 0x3f) << 6)
                | u32::from(bytes[2] & 0x3f)
        }
        4 => {
            (u32::from(lead & 0x07) << 18)
                | (u32::from(bytes[1] & 0x3f) << 12)
                | (u32::from(bytes[2] & 0x3f) << 6)
                | u32::from(bytes[3] & 0x3f)
        }
        _ => return 0,
    };
    match char::from_u32(scalar) {
        Some(character) => {
            let mut buffer = [0u16; 2];
            let encoded = character.encode_utf16(&mut buffer);
            units.extend_from_slice(encoded);
        }
        None => {
            units.extend(std::iter::repeat_n(REPLACEMENT_CHARACTER, length));
        }
    }
    length
}

/// A held prefix that already violates its lead byte's range can never become
/// valid, so each held byte becomes a replacement at end of stream.
fn incomplete_prefix_is_invalid(lead: u8, second: Option<u8>) -> bool {
    let Some(second) = second else {
        return false;
    };
    match lead {
        0xe0 => second < 0xa0,
        0xed => second > 0x9f,
        0xf0 => second < 0x90,
        0xf4 => second > 0x8f,
        _ => false,
    }
}

const ESC: char = '\u{1b}';
const BEL: char = '\u{7}';

/// Defensive cap so a pathological PTY stream cannot grow an OSC body without
/// bound. The sequence is still consumed and stripped when it overflows.
pub const MAX_OSC_BODY_BYTES: usize = 64 * 1024;

/// A parsed OSC sequence. Codes that are not listed here are stripped without
/// producing an event.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OscEvent {
    /// OSC 0 and 2 window/icon titles.
    Title { code: u8, text: String },
    /// OSC 7 current working directory. `path` is the URL payload with the
    /// `file://` scheme and authority removed when present; percent escaping is
    /// preserved.
    Cwd { path: String },
    /// OSC 9, OSC 777, and OSC 99 (Kitty) notifications. `payload` holds the
    /// raw JSON object text when the body is a JSON object, mirroring the
    /// shared extractor's `payload` field.
    Notification {
        code: u16,
        title: String,
        body: String,
        payload: Option<String>,
    },
    /// OSC 133 (FinalTerm/iTerm2) and OSC 633 (VS Code) shell-integration
    /// markers.
    Shell { code: u16, event: OscShellEvent },
    /// OSC 7501 Program Status Protocol update.
    ProgramStatus {
        code: u16,
        state: OscProgramState,
        kind: Option<String>,
        app: Option<String>,
    },
}

/// A shell-integration marker shared by OSC 133 and OSC 633.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OscShellEvent {
    /// Prompt start (marker `A`).
    PromptStart,
    /// Prompt end (marker `B`).
    PromptEnd,
    /// Command about to execute (marker `C`).
    CommandPreExec,
    /// Command finished (marker `D`).
    CommandFinished { exit_code: Option<i32> },
    /// VS Code command line (OSC 633 marker `E`).
    CommandLine {
        command: String,
        nonce: Option<String>,
    },
    /// VS Code shell property (OSC 633 marker `P`).
    Property { key: String, value: String },
}

/// Program state reported by an OSC 7501 status update.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OscProgramState {
    Idle,
    Working,
    Blocked,
    Done,
    Error,
    Clear,
}

impl OscProgramState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Working => "working",
            Self::Blocked => "blocked",
            Self::Done => "done",
            Self::Error => "error",
            Self::Clear => "clear",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "idle" => Some(Self::Idle),
            "working" => Some(Self::Working),
            "blocked" => Some(Self::Blocked),
            "done" => Some(Self::Done),
            "error" => Some(Self::Error),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }
}

/// Stripped text plus the OSC events encountered while producing it.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct AnsiChunk {
    pub text: String,
    pub events: Vec<OscEvent>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AnsiState {
    Ground,
    Escape,
    EscapeIntermediate,
    Csi,
    Osc,
    OscEscape,
    String,
    StringEscape,
}

/// Cap CUF-to-spaces expansion so hostile or buggy PTY output cannot force
/// huge allocations, matching `src/shared/ansi.ts`.
const MAX_CUF_SPACES: usize = 8192;

/// Streaming ANSI CSI/SGR stripper and OSC extractor.
///
/// State survives across pushes, so escape sequences split over arbitrary
/// chunk boundaries are handled as if the chunks were concatenated.
#[derive(Clone, Debug)]
pub struct AnsiStripper {
    state: AnsiState,
    osc_body: String,
    osc_overflowed: bool,
    csi_params: String,
    preserve_layout: bool,
}

impl Default for AnsiStripper {
    fn default() -> Self {
        Self::new()
    }
}

impl AnsiStripper {
    pub fn new() -> Self {
        Self::with_layout_preservation(false)
    }

    /// Stripper that translates CUP (`CSI ... H`/`f`) to newlines and CUF
    /// (`CSI ... C`) to spaces before stripping, matching the shared
    /// `stripAnsiPreservingLayout` helper.
    pub fn new_preserving_layout() -> Self {
        Self::with_layout_preservation(true)
    }

    pub fn with_layout_preservation(preserve_layout: bool) -> Self {
        Self {
            state: AnsiState::Ground,
            osc_body: String::new(),
            osc_overflowed: false,
            csi_params: String::new(),
            preserve_layout,
        }
    }

    pub fn preserve_layout(&self) -> bool {
        self.preserve_layout
    }

    pub fn set_preserve_layout(&mut self, preserve_layout: bool) {
        self.preserve_layout = preserve_layout;
        self.csi_params.clear();
    }

    /// Drop any partial sequence and return to plain-text parsing.
    pub fn reset(&mut self) {
        self.state = AnsiState::Ground;
        self.osc_body.clear();
        self.osc_overflowed = false;
        self.csi_params.clear();
    }

    pub fn push(&mut self, chunk: &str) -> AnsiChunk {
        let mut output = AnsiChunk::default();
        for character in chunk.chars() {
            self.push_char(character, &mut output);
        }
        output
    }

    fn push_char(&mut self, character: char, output: &mut AnsiChunk) {
        match self.state {
            AnsiState::Ground => {
                if character == ESC {
                    self.state = AnsiState::Escape;
                } else {
                    output.text.push(character);
                }
            }
            AnsiState::Escape => match character {
                '[' => {
                    self.csi_params.clear();
                    self.state = AnsiState::Csi;
                }
                ']' => {
                    self.osc_body.clear();
                    self.osc_overflowed = false;
                    self.state = AnsiState::Osc;
                }
                'P' | 'X' | '^' | '_' => self.state = AnsiState::String,
                c if ('\u{20}'..='\u{2f}').contains(&c) => {
                    self.state = AnsiState::EscapeIntermediate;
                }
                c if ('\u{30}'..='\u{7e}').contains(&c) => self.state = AnsiState::Ground,
                _ => {
                    self.state = AnsiState::Ground;
                    output.text.push(character);
                }
            },
            AnsiState::EscapeIntermediate => match character {
                c if ('\u{20}'..='\u{2f}').contains(&c) => {}
                c if ('\u{30}'..='\u{7e}').contains(&c) => self.state = AnsiState::Ground,
                _ => {
                    self.state = AnsiState::Ground;
                    output.text.push(character);
                }
            },
            AnsiState::Csi => match character {
                c if ('\u{30}'..='\u{3f}').contains(&c) => {
                    if self.preserve_layout {
                        self.csi_params.push(c);
                    }
                }
                c if ('\u{20}'..='\u{2f}').contains(&c) => {
                    if self.preserve_layout {
                        self.csi_params.push(c);
                    }
                }
                c if ('\u{40}'..='\u{7e}').contains(&c) => {
                    if self.preserve_layout {
                        self.apply_csi_layout(c, output);
                        self.csi_params.clear();
                    }
                    self.state = AnsiState::Ground;
                }
                _ => {
                    self.csi_params.clear();
                    self.state = AnsiState::Ground;
                    output.text.push(character);
                }
            },
            AnsiState::Osc => match character {
                BEL => self.finish_osc(output),
                ESC => self.state = AnsiState::OscEscape,
                c => self.push_osc_char(c),
            },
            AnsiState::OscEscape => {
                if character == '\\' {
                    self.finish_osc(output);
                } else {
                    // ESC not followed by `\` stays part of the OSC payload,
                    // matching the JavaScript extractor's terminator rule.
                    self.push_osc_char(ESC);
                    self.state = AnsiState::Osc;
                    self.push_char(character, output);
                }
            }
            AnsiState::String => match character {
                BEL => self.state = AnsiState::Ground,
                ESC => self.state = AnsiState::StringEscape,
                _ => {}
            },
            AnsiState::StringEscape => {
                self.state = if character == '\\' {
                    AnsiState::Ground
                } else {
                    AnsiState::String
                };
            }
        }
    }

    /// Translate a layout-carrying CSI final byte before stripping it. CUP
    /// (`H`/`f` with only numeric parameters) becomes a newline; CUF (`C` with
    /// only a numeric count) becomes spaces capped like the shared helper.
    fn apply_csi_layout(&self, final_byte: char, output: &mut AnsiChunk) {
        match final_byte {
            'H' | 'f'
                if self
                    .csi_params
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b == b';') =>
            {
                output.text.push('\n');
            }
            'C' if self.csi_params.bytes().all(|b| b.is_ascii_digit()) => {
                let count = if self.csi_params.is_empty() {
                    1
                } else {
                    self.csi_params
                        .parse::<u64>()
                        .map_or(MAX_CUF_SPACES, |value| {
                            usize::try_from(value).map_or(MAX_CUF_SPACES, |value| value)
                        })
                        .max(1)
                        .min(MAX_CUF_SPACES)
                };
                output.text.extend(std::iter::repeat_n(' ', count));
            }
            _ => {}
        }
    }

    fn push_osc_char(&mut self, character: char) {
        if self.osc_body.len() < MAX_OSC_BODY_BYTES {
            self.osc_body.push(character);
        } else {
            self.osc_overflowed = true;
        }
    }

    fn finish_osc(&mut self, output: &mut AnsiChunk) {
        let body = std::mem::take(&mut self.osc_body);
        if !self.osc_overflowed {
            if let Some(event) = parse_osc_body(&body) {
                output.events.push(event);
            }
        }
        self.osc_overflowed = false;
        self.state = AnsiState::Ground;
    }
}

fn parse_osc_body(body: &str) -> Option<OscEvent> {
    let (code, payload) = body.split_once(';')?;
    match code {
        "0" | "2" => Some(OscEvent::Title {
            code: code.parse::<u8>().ok()?,
            text: payload.to_string(),
        }),
        "7" => Some(OscEvent::Cwd {
            path: cwd_path(payload),
        }),
        "9" => Some(notification(9, String::new(), payload.to_string())),
        "99" => parse_kitty_notification(payload),
        "777" => {
            let remainder = payload.strip_prefix("notify;")?;
            let (title, notification_body) = match remainder.split_once(';') {
                Some((title, notification_body)) => (title, notification_body),
                None => (remainder, ""),
            };
            Some(notification(
                777,
                title.to_string(),
                notification_body.to_string(),
            ))
        }
        "133" => Some(OscEvent::Shell {
            code: 133,
            event: parse_shell_marker(133, payload)?,
        }),
        "633" => Some(OscEvent::Shell {
            code: 633,
            event: parse_shell_marker(633, payload)?,
        }),
        "7501" => parse_program_status(payload),
        _ => None,
    }
}

fn notification(code: u16, title: String, body: String) -> OscEvent {
    let payload = json_object(&body);
    OscEvent::Notification {
        code,
        title,
        body,
        payload,
    }
}

/// Parse a Kitty OSC 99 parameter string. The `p=<type>:<value>` parameter
/// carries the payload; title payloads become the title, everything else
/// (body, subtitle, untyped) becomes the body.
fn parse_kitty_notification(raw: &str) -> Option<OscEvent> {
    let mut payload_type = "";
    let mut payload_value = "";
    for part in raw.split(';') {
        if let Some(rest) = part.strip_prefix("p=") {
            match rest.split_once(':') {
                Some((kind, value)) => {
                    payload_type = kind;
                    payload_value = value;
                }
                None => {
                    payload_type = "";
                    payload_value = rest;
                }
            }
        }
    }
    if payload_value.is_empty() {
        return None;
    }
    let (title, body) = if payload_type == "title" {
        (payload_value.to_string(), String::new())
    } else {
        (String::new(), payload_value.to_string())
    };
    Some(notification(99, title, body))
}

/// Parse an OSC 133 or 633 body into its shell-integration marker. `E` and `P`
/// exist only in the VS Code (633) vocabulary; anything else is stripped
/// without an event, matching the shared extractor.
fn parse_shell_marker(code: u16, body: &str) -> Option<OscShellEvent> {
    if body.is_empty() {
        return None;
    }
    let (marker, rest) = match body.split_once(';') {
        Some((marker, rest)) => (marker, rest),
        None => (body, ""),
    };
    if marker.len() != 1 {
        return None;
    }
    match marker {
        "A" => Some(OscShellEvent::PromptStart),
        "B" => Some(OscShellEvent::PromptEnd),
        "C" => Some(OscShellEvent::CommandPreExec),
        "D" => Some(OscShellEvent::CommandFinished {
            exit_code: if rest.is_empty() {
                None
            } else {
                parse_leading_decimal(rest)
            },
        }),
        "E" if code == 633 => {
            let (command, nonce) = match rest.split_once(';') {
                Some((command, nonce)) => (
                    decode_osc633_argument(command),
                    (!nonce.is_empty()).then(|| nonce.to_string()),
                ),
                None => (decode_osc633_argument(rest), None),
            };
            Some(OscShellEvent::CommandLine { command, nonce })
        }
        "P" if code == 633 => {
            let separator = rest.find('=')?;
            if separator == 0 {
                return None;
            }
            Some(OscShellEvent::Property {
                key: rest[..separator].to_string(),
                value: decode_osc633_argument(&rest[separator + 1..]),
            })
        }
        _ => None,
    }
}

/// Decode a VS Code OSC 633 argument: `\\` is a literal backslash and `\xHH`
/// is the byte with that hex code. Unrecognized escapes pass through.
fn decode_osc633_argument(value: &str) -> String {
    if !value.contains('\\') {
        return value.to_string();
    }
    let characters: Vec<char> = value.chars().collect();
    let mut decoded = String::with_capacity(value.len());
    let mut index = 0;
    while index < characters.len() {
        let character = characters[index];
        if character == '\\'
            && let Some(&next) = characters.get(index + 1)
        {
            if next == '\\' {
                decoded.push('\\');
                index += 2;
                continue;
            }
            if next == 'x'
                && let (Some(high), Some(low)) = (
                    characters.get(index + 2).and_then(|c| c.to_digit(16)),
                    characters.get(index + 3).and_then(|c| c.to_digit(16)),
                )
            {
                if let Some(byte) = char::from_u32(high * 16 + low) {
                    decoded.push(byte);
                }
                index += 4;
                continue;
            }
        }
        decoded.push(character);
        index += 1;
    }
    decoded
}

/// Parse `Number.parseInt(value, 10)` for the numeric part: leading
/// whitespace, one sign, and the leading decimal digits.
fn parse_leading_decimal(value: &str) -> Option<i32> {
    let trimmed = value.trim_start();
    let (negative, digits) = match trimmed.strip_prefix('-') {
        Some(digits) => (true, digits),
        None => (false, trimmed.strip_prefix('+').unwrap_or(trimmed)),
    };
    let end = digits
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(digits.len());
    if end == 0 {
        return None;
    }
    let magnitude = digits[..end].parse::<i32>().ok()?;
    Some(if negative { -magnitude } else { magnitude })
}

/// Parse an OSC 7501 body of `:`-separated `key=value` fields. Unknown keys
/// are ignored and an unrecognized or missing `state` drops the update.
fn parse_program_status(body: &str) -> Option<OscEvent> {
    let mut state = None;
    let mut kind = None;
    let mut app = None;
    for field in body.split(':') {
        let Some((key, value)) = field.split_once('=') else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        match key {
            "state" => state = Some(value),
            "kind" => kind = Some(value),
            "app" => app = Some(value),
            _ => {}
        }
    }
    Some(OscEvent::ProgramStatus {
        code: 7501,
        state: OscProgramState::parse(state?)?,
        kind: kind.filter(|value| !value.is_empty()).map(str::to_string),
        app: app.filter(|value| !value.is_empty()).map(str::to_string),
    })
}

/// Return the raw text when it is one syntactically valid JSON object,
/// matching the shared extractor's `tryParseJson` object requirement without
/// adding a JSON dependency to this crate.
fn json_object(text: &str) -> Option<String> {
    let mut parser = JsonObjectParser {
        bytes: text.as_bytes(),
        index: 0,
    };
    parser.skip_whitespace();
    if parser.peek() != Some(b'{') {
        return None;
    }
    parser.value(0)?;
    parser.skip_whitespace();
    (parser.index == parser.bytes.len()).then(|| text.to_string())
}

struct JsonObjectParser<'a> {
    bytes: &'a [u8],
    index: usize,
}

impl JsonObjectParser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.index).copied()
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.index += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Option<()> {
        if depth > 64 {
            return None;
        }
        self.skip_whitespace();
        match self.peek()? {
            b'{' => self.object(depth + 1),
            b'[' => self.array(depth + 1),
            b'"' => self.string(),
            b't' => self.literal(b"true"),
            b'f' => self.literal(b"false"),
            b'n' => self.literal(b"null"),
            b'-' | b'0'..=b'9' => self.number(),
            _ => None,
        }
    }

    fn object(&mut self, depth: usize) -> Option<()> {
        self.index += 1;
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.index += 1;
            return Some(());
        }
        loop {
            self.skip_whitespace();
            if self.peek() != Some(b'"') {
                return None;
            }
            self.string()?;
            self.skip_whitespace();
            if self.peek() != Some(b':') {
                return None;
            }
            self.index += 1;
            self.value(depth)?;
            self.skip_whitespace();
            match self.peek()? {
                b',' => self.index += 1,
                b'}' => {
                    self.index += 1;
                    return Some(());
                }
                _ => return None,
            }
        }
    }

    fn array(&mut self, depth: usize) -> Option<()> {
        self.index += 1;
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.index += 1;
            return Some(());
        }
        loop {
            self.value(depth)?;
            self.skip_whitespace();
            match self.peek()? {
                b',' => self.index += 1,
                b']' => {
                    self.index += 1;
                    return Some(());
                }
                _ => return None,
            }
        }
    }

    fn string(&mut self) -> Option<()> {
        if self.peek() != Some(b'"') {
            return None;
        }
        self.index += 1;
        loop {
            match self.peek()? {
                b'"' => {
                    self.index += 1;
                    return Some(());
                }
                b'\\' => {
                    self.index += 1;
                    match self.peek()? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.index += 1,
                        b'u' => {
                            self.index += 1;
                            for _ in 0..4 {
                                if !self.peek()?.is_ascii_hexdigit() {
                                    return None;
                                }
                                self.index += 1;
                            }
                        }
                        _ => return None,
                    }
                }
                byte if byte < 0x20 => return None,
                _ => self.index += 1,
            }
        }
    }

    fn number(&mut self) -> Option<()> {
        if self.peek() == Some(b'-') {
            self.index += 1;
        }
        match self.peek()? {
            b'0' => self.index += 1,
            b'1'..=b'9' => {
                self.index += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.index += 1;
                }
            }
            _ => return None,
        }
        if self.peek() == Some(b'.') {
            self.index += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.index += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.index += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.index += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return None;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.index += 1;
            }
        }
        Some(())
    }

    fn literal(&mut self, literal: &[u8]) -> Option<()> {
        if self
            .bytes
            .get(self.index..self.index.checked_add(literal.len())?)?
            == literal
        {
            self.index += literal.len();
            Some(())
        } else {
            None
        }
    }
}

fn cwd_path(payload: &str) -> String {
    match payload.strip_prefix("file://") {
        Some(rest) => match rest.find('/') {
            Some(index) => rest[index..].to_string(),
            None => rest.to_string(),
        },
        None => payload.to_string(),
    }
}

/// Provider-neutral thread status values, matching the shared contract names.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TerminalStatus {
    Inactive,
    Launching,
    Working,
    Idle,
    Finished,
    NeedsApproval,
    NeedsReply,
    Error,
}

impl TerminalStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inactive => "inactive",
            Self::Launching => "launching",
            Self::Working => "working",
            Self::Idle => "idle",
            Self::Finished => "finished",
            Self::NeedsApproval => "needs_approval",
            Self::NeedsReply => "needs_reply",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StatusAttention {
    None,
    Working,
    NeedsApproval,
    NeedsReply,
    Error,
}

impl StatusAttention {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Working => "working",
            Self::NeedsApproval => "needs_approval",
            Self::NeedsReply => "needs_reply",
            Self::Error => "error",
        }
    }
}

/// A state table entry applies only while the matcher is in the given status.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StatusCondition {
    Always,
    CurrentStatus(TerminalStatus),
}

impl StatusCondition {
    fn matches(self, status: TerminalStatus) -> bool {
        match self {
            Self::Always => true,
            Self::CurrentStatus(expected) => expected == status,
        }
    }
}

/// How a rule matches a single stripped terminal line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PatternKind {
    Substring,
    Regex,
}

#[derive(Clone, Debug)]
enum CompiledPattern {
    Substring(String),
    Regex(Regex),
}

impl CompiledPattern {
    fn compile(kind: PatternKind, pattern: &str) -> Result<Self, regex::Error> {
        match kind {
            PatternKind::Substring => Ok(Self::Substring(pattern.to_string())),
            PatternKind::Regex => Regex::new(pattern).map(Self::Regex),
        }
    }

    fn is_match(&self, line: &str) -> bool {
        match self {
            Self::Substring(needle) => line.contains(needle),
            Self::Regex(regex) => regex.is_match(line),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RuleError {
    pub rule_id: String,
    pub pattern: String,
    pub message: String,
}

impl fmt::Display for RuleError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "invalid rule {} pattern {:?}: {}",
            self.rule_id, self.pattern, self.message
        )
    }
}

impl std::error::Error for RuleError {}

/// Optional terminal-status hints a rule carries alongside its status and
/// attention, mirroring the shared `TerminalStatusHint` fields.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StatusHints {
    pub plan_mode: Option<bool>,
    pub approval_policy: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub corroborated: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct StatusRuleSpec {
    pub id: String,
    pub status: TerminalStatus,
    pub attention: StatusAttention,
    pub priority: i32,
    pub condition: StatusCondition,
    pub kind: PatternKind,
    pub pattern: String,
    pub hints: StatusHints,
}

#[derive(Clone, Debug)]
pub struct StatusRule {
    pub id: String,
    pub status: TerminalStatus,
    pub attention: StatusAttention,
    pub priority: i32,
    pub condition: StatusCondition,
    hints: StatusHints,
    pattern: CompiledPattern,
}

impl StatusRule {
    pub fn matches(&self, line: &str) -> bool {
        self.pattern.is_match(line)
    }
}

/// Data-driven status table. Rules are evaluated in table order; a higher
/// `priority` wins across lines, and table order breaks priority ties.
#[derive(Clone, Debug, Default)]
pub struct StatusRuleTable {
    rules: Vec<StatusRule>,
}

impl StatusRuleTable {
    pub fn try_new(specs: Vec<StatusRuleSpec>) -> Result<Self, RuleError> {
        let mut rules = Vec::with_capacity(specs.len());
        for spec in specs {
            let pattern =
                CompiledPattern::compile(spec.kind, &spec.pattern).map_err(|error| RuleError {
                    rule_id: spec.id.clone(),
                    pattern: spec.pattern.clone(),
                    message: error.to_string(),
                })?;
            rules.push(StatusRule {
                id: spec.id,
                status: spec.status,
                attention: spec.attention,
                priority: spec.priority,
                condition: spec.condition,
                hints: spec.hints,
                pattern,
            });
        }
        Ok(Self { rules })
    }

    pub fn rules(&self) -> &[StatusRule] {
        &self.rules
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StatusMatch {
    pub rule_id: String,
    pub status: TerminalStatus,
    pub attention: StatusAttention,
    pub line: String,
    /// Optional hints carried by the winning rule, matching
    /// `TerminalStatusHint`'s optional fields.
    pub plan_mode: Option<bool>,
    pub approval_policy: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub corroborated: Option<bool>,
}

/// Stateful matcher: evaluates a table against stripped terminal lines and
/// records the winning status. Conditions are read from the state at the start
/// of each `evaluate` call, so a single chunk cannot chain state transitions.
#[derive(Clone, Debug)]
pub struct StatusMatcher {
    table: StatusRuleTable,
    status: TerminalStatus,
    attention: StatusAttention,
}

impl StatusMatcher {
    pub fn new(table: StatusRuleTable) -> Self {
        Self {
            table,
            status: TerminalStatus::Inactive,
            attention: StatusAttention::None,
        }
    }

    pub fn with_state(
        table: StatusRuleTable,
        status: TerminalStatus,
        attention: StatusAttention,
    ) -> Self {
        Self {
            table,
            status,
            attention,
        }
    }

    pub fn status(&self) -> TerminalStatus {
        self.status
    }

    pub fn attention(&self) -> StatusAttention {
        self.attention
    }

    pub fn set_state(&mut self, status: TerminalStatus, attention: StatusAttention) {
        self.status = status;
        self.attention = attention;
    }

    pub fn evaluate(&mut self, text: &str) -> Option<StatusMatch> {
        let current = self.status;
        let mut best: Option<(&StatusRule, &str)> = None;
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            for rule in &self.table.rules {
                if !rule.condition.matches(current) || !rule.pattern.is_match(line) {
                    continue;
                }
                let better = match best {
                    Some((winner, _)) => rule.priority > winner.priority,
                    None => true,
                };
                if better {
                    best = Some((rule, line));
                }
            }
        }
        let (rule, line) = best?;
        let matched = StatusMatch {
            rule_id: rule.id.clone(),
            status: rule.status,
            attention: rule.attention,
            line: line.to_string(),
            plan_mode: rule.hints.plan_mode,
            approval_policy: rule.hints.approval_policy.clone(),
            model: rule.hints.model.clone(),
            effort: rule.hints.effort.clone(),
            corroborated: rule.hints.corroborated,
        };
        self.status = matched.status;
        self.attention = matched.attention;
        Some(matched)
    }
}

#[derive(Clone, Debug)]
pub struct AutoResponseRuleSpec {
    pub id: String,
    pub response: String,
    pub priority: i32,
    pub condition: StatusCondition,
    pub kind: PatternKind,
    pub pattern: String,
}

#[derive(Clone, Debug)]
pub struct AutoResponseRule {
    pub id: String,
    pub response: String,
    pub priority: i32,
    pub condition: StatusCondition,
    pattern: CompiledPattern,
}

impl AutoResponseRule {
    pub fn matches(&self, line: &str) -> bool {
        self.pattern.is_match(line)
    }
}

/// Data-driven auto-response table. The highest-priority matching rule wins;
/// table order breaks priority ties.
#[derive(Clone, Debug, Default)]
pub struct AutoResponseTable {
    rules: Vec<AutoResponseRule>,
}

impl AutoResponseTable {
    pub fn try_new(specs: Vec<AutoResponseRuleSpec>) -> Result<Self, RuleError> {
        let mut rules = Vec::with_capacity(specs.len());
        for spec in specs {
            let pattern =
                CompiledPattern::compile(spec.kind, &spec.pattern).map_err(|error| RuleError {
                    rule_id: spec.id.clone(),
                    pattern: spec.pattern.clone(),
                    message: error.to_string(),
                })?;
            rules.push(AutoResponseRule {
                id: spec.id,
                response: spec.response,
                priority: spec.priority,
                condition: spec.condition,
                pattern,
            });
        }
        Ok(Self { rules })
    }

    pub fn rules(&self) -> &[AutoResponseRule] {
        &self.rules
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    pub fn first_match(&self, text: &str, status: TerminalStatus) -> Option<AutoResponseMatch> {
        let mut best: Option<(&AutoResponseRule, &str)> = None;
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            for rule in &self.rules {
                if !rule.condition.matches(status) || !rule.pattern.is_match(line) {
                    continue;
                }
                let better = match best {
                    Some((winner, _)) => rule.priority > winner.priority,
                    None => true,
                };
                if better {
                    best = Some((rule, line));
                }
            }
        }
        let (rule, line) = best?;
        Some(AutoResponseMatch {
            rule_id: rule.id.clone(),
            response: rule.response.clone(),
            line: line.to_string(),
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutoResponseMatch {
    pub rule_id: String,
    pub response: String,
    pub line: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn advances_raw_bytes_and_arbitrary_utf16_units_independently() {
        let cursor = TextCursor::default().checked_advance(7, &[b'a' as u16, 0xd83d, 0xde00, 0xe9]);
        assert_eq!(
            cursor,
            Some(TextCursor {
                bytes: ByteOffset(7),
                utf16: Utf16Offset(4)
            })
        );
        assert_eq!(
            cursor.and_then(|value| value.checked_advance(1, &[0xd800, 0x61, 0xdc00])),
            Some(TextCursor {
                bytes: ByteOffset(8),
                utf16: Utf16Offset(7)
            })
        );
        assert_eq!(
            TextCursor::default().checked_advance(3, &[]),
            Some(TextCursor {
                bytes: ByteOffset(3),
                utf16: Utf16Offset(0)
            })
        );
    }

    #[test]
    fn rejects_offset_overflow() {
        let cursor = TextCursor {
            bytes: ByteOffset(usize::MAX),
            utf16: Utf16Offset(0),
        };
        assert_eq!(cursor.checked_advance(1, &[]), None);
        let cursor = TextCursor {
            bytes: ByteOffset(0),
            utf16: Utf16Offset(usize::MAX),
        };
        assert_eq!(cursor.checked_advance(0, &[0xd800]), None);
    }

    #[test]
    fn utf16_helpers_count_surrogate_pairs_as_two_units() {
        assert_eq!(utf16_len("A👩\u{200d}💻B"), 7);
        assert_eq!(
            utf16_code_units("👩"),
            vec![0xd83d, 0xdc69],
            "an astral scalar must produce a surrogate pair"
        );
        assert_eq!(utf16_code_units(""), Vec::<u16>::new());
    }

    #[test]
    fn decoder_counts_ascii_empty_and_control_chunks() {
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.push(b"Hello"), vec![72, 101, 108, 108, 111]);
        assert_eq!(decoder.push(b""), Vec::<u16>::new());
        assert_eq!(decoder.push(b"\r\n"), vec![13, 10]);
        assert_eq!(decoder.push(&[0xef, 0xbb, 0xbf, 0x00]), vec![0xfeff, 0]);
        assert_eq!(
            decoder.cursor(),
            TextCursor {
                bytes: ByteOffset(11),
                utf16: Utf16Offset(9)
            }
        );
        assert!(decoder.pending_bytes().is_empty());
    }

    #[test]
    fn decoder_holds_multibyte_sequences_across_chunks() {
        let bytes = "中".as_bytes();
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.push(&bytes[..1]), Vec::<u16>::new());
        assert_eq!(decoder.pending_bytes(), &bytes[..1]);
        assert_eq!(decoder.push(&bytes[1..2]), Vec::<u16>::new());
        assert_eq!(decoder.push(&bytes[2..]), vec![20013]);
        assert_eq!(
            decoder.cursor(),
            TextCursor {
                bytes: ByteOffset(3),
                utf16: Utf16Offset(1)
            }
        );

        let combining = "e\u{301}".as_bytes();
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.push(&combining[..2]), vec![101]);
        assert_eq!(decoder.push(&combining[2..]), vec![769]);
        assert_eq!(decoder.cursor().utf16, Utf16Offset(2));
    }

    #[test]
    fn decoder_counts_astral_scalars_as_two_units() {
        let text = "👩🏽\u{200d}💻";
        let mut decoder = Utf8StreamDecoder::new();
        let units = decoder.push(text.as_bytes());
        assert_eq!(
            units,
            vec![0xd83d, 0xdc69, 0xd83c, 0xdffd, 0x200d, 0xd83d, 0xdcbb]
        );
        assert_eq!(decoder.cursor().utf16, Utf16Offset(7));
        assert_eq!(decoder.cursor().bytes, ByteOffset(text.len()));
    }

    #[test]
    fn decoder_replaces_malformed_utf8_like_node() {
        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(
            decoder.push(&[0xe2, 0x82, 0x41]),
            vec![0xfffd, 0x41],
            "an interrupted sequence emits one replacement before ASCII"
        );

        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(
            decoder.push(&[0xed, 0xa0, 0x80]),
            vec![0xfffd, 0xfffd, 0xfffd],
            "a surrogate-encoded scalar emits one replacement per byte"
        );

        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.push(&[0xe2, 0x82]), Vec::<u16>::new());
        assert_eq!(decoder.finish(), vec![0xfffd]);
        assert_eq!(decoder.cursor().utf16, Utf16Offset(1));

        let mut decoder = Utf8StreamDecoder::new();
        assert_eq!(decoder.push(&[0xed, 0xa0]), Vec::<u16>::new());
        assert_eq!(decoder.finish(), vec![0xfffd, 0xfffd]);
    }

    #[test]
    fn decoder_resumes_from_a_nonzero_cursor() {
        let mut decoder = Utf8StreamDecoder::with_cursor(TextCursor {
            bytes: ByteOffset(10),
            utf16: Utf16Offset(5),
        });
        assert_eq!(decoder.push("é".as_bytes()), vec![233]);
        assert_eq!(
            decoder.cursor(),
            TextCursor {
                bytes: ByteOffset(12),
                utf16: Utf16Offset(6)
            }
        );
    }

    #[test]
    fn stripper_removes_sgr_and_csi_sequences() {
        let mut stripper = AnsiStripper::new();
        assert_eq!(stripper.push("\x1b[31mred\x1b[0m").text, "red");
        assert_eq!(
            stripper.push("\x1b[1;32mbold\x1b[2K\n").text,
            "bold\n",
            "cursor movement and erase sequences are stripped"
        );
    }

    #[test]
    fn stripper_handles_sequences_split_across_chunks() {
        let mut stripper = AnsiStripper::new();
        assert_eq!(stripper.push("\x1b[3").text, "");
        assert_eq!(stripper.push("1mred\x1b").text, "red");
        assert_eq!(stripper.push("[0m").text, "");
        assert_eq!(stripper.push("\x1b[2Jdone").text, "done");
    }

    #[test]
    fn stripper_preserves_plain_text_and_control_characters() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("plain\ntext\u{7}\tend");
        assert_eq!(chunk.text, "plain\ntext\u{7}\tend");
        assert!(chunk.events.is_empty());
    }

    #[test]
    fn extracts_titles_terminated_by_bel_and_st_across_chunks() {
        let mut stripper = AnsiStripper::new();
        let first = stripper.push("\x1b]0;hello");
        assert_eq!(first.text, "");
        assert!(first.events.is_empty(), "an unterminated OSC waits");
        let second = stripper.push(" world\x07after");
        assert_eq!(second.text, "after");
        assert_eq!(
            second.events,
            vec![OscEvent::Title {
                code: 0,
                text: "hello world".to_string()
            }]
        );

        let mut stripper = AnsiStripper::new();
        assert_eq!(stripper.push("\x1b]2;window").text, "");
        let second = stripper.push("\x1b");
        assert!(second.events.is_empty());
        let third = stripper.push("\\tail");
        assert_eq!(third.text, "tail");
        assert_eq!(
            third.events,
            vec![OscEvent::Title {
                code: 2,
                text: "window".to_string()
            }]
        );
    }

    #[test]
    fn extracts_osc7_cwd_urls() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]7;file://host/work/project\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Cwd {
                path: "/work/project".to_string()
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]7;/plain/path\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Cwd {
                path: "/plain/path".to_string()
            }]
        );
    }

    #[test]
    fn extracts_osc9_and_osc777_notifications() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]9;Build finished\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 9,
                title: String::new(),
                body: "Build finished".to_string(),
                payload: None
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]777;notify;Title;Body text\x1b\\");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 777,
                title: "Title".to_string(),
                body: "Body text".to_string(),
                payload: None
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]777;notify;Only title\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 777,
                title: "Only title".to_string(),
                body: String::new(),
                payload: None
            }]
        );
    }

    #[test]
    fn strips_unknown_osc_and_string_sequences_without_events() {
        let mut stripper = AnsiStripper::new();
        assert_eq!(
            stripper.push("\x1b]8;;https://example.com\x07link").text,
            "link"
        );
        assert_eq!(stripper.push("\x1bPqdcs payload\x1b\\text").text, "text");
        let chunk = stripper.push("\x1b]7501;state=working\x07");
        assert_eq!(chunk.text, "");
        assert_eq!(
            chunk.events,
            vec![OscEvent::ProgramStatus {
                code: 7501,
                state: OscProgramState::Working,
                kind: None,
                app: None
            }],
            "OSC 7501 is parsed instead of silently stripped"
        );
    }

    #[test]
    fn extracts_osc99_kitty_notifications() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]99;i=1;e=1;d=0;p=title:Build Complete\x1b\\");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 99,
                title: "Build Complete".to_string(),
                body: String::new(),
                payload: None
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]99;i=1;d=1;p=body:All tests passed\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 99,
                title: String::new(),
                body: "All tests passed".to_string(),
                payload: None
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]99;i=1;p=subtitle:Project X\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 99,
                title: String::new(),
                body: "Project X".to_string(),
                payload: None
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]99;i=1;e=1\x07");
        assert!(
            chunk.events.is_empty(),
            "an OSC 99 without a p= payload produces no event"
        );
    }

    #[test]
    fn extracts_json_notification_payloads() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]9;{\"event\":\"stop\",\"agent\":\"claude\"}\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 9,
                title: String::new(),
                body: "{\"event\":\"stop\",\"agent\":\"claude\"}".to_string(),
                payload: Some("{\"event\":\"stop\",\"agent\":\"claude\"}".to_string())
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]777;notify;Title;{broken json\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 777,
                title: "Title".to_string(),
                body: "{broken json".to_string(),
                payload: None
            }],
            "malformed JSON stays on the body without a payload"
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]777;notify;T;[1,2,3]\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Notification {
                code: 777,
                title: "T".to_string(),
                body: "[1,2,3]".to_string(),
                payload: None
            }],
            "JSON arrays are not object payloads"
        );
    }

    #[test]
    fn extracts_osc133_shell_integration_markers() {
        let cases = [
            ("\x1b]133;A\x07", OscShellEvent::PromptStart),
            ("\x1b]133;B\x1b\\", OscShellEvent::PromptEnd),
            ("\x1b]133;C\x07", OscShellEvent::CommandPreExec),
            (
                "\x1b]133;D;137\x07",
                OscShellEvent::CommandFinished {
                    exit_code: Some(137),
                },
            ),
            (
                "\x1b]133;D\x07",
                OscShellEvent::CommandFinished { exit_code: None },
            ),
            (
                "\x1b]133;D;abc\x07",
                OscShellEvent::CommandFinished { exit_code: None },
            ),
        ];
        for (sequence, event) in cases {
            let mut stripper = AnsiStripper::new();
            let chunk = stripper.push(sequence);
            assert_eq!(
                chunk.events,
                vec![OscEvent::Shell { code: 133, event }],
                "OSC 133 sequence {sequence:?}"
            );
        }

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]133;E;echo\x07\x1b]133;P;Cwd=/tmp\x07");
        assert!(chunk.events.is_empty(), "E and P markers are OSC 633-only");
    }

    #[test]
    fn extracts_osc633_shell_integration_markers() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper
            .push("\x1b]633;A\x07\x1b]633;B\x1b\\\x1b]633;C\x07\x1b]633;D;0\x07\x1b]633;D\x07");
        assert_eq!(
            chunk.events,
            vec![
                OscEvent::Shell {
                    code: 633,
                    event: OscShellEvent::PromptStart
                },
                OscEvent::Shell {
                    code: 633,
                    event: OscShellEvent::PromptEnd
                },
                OscEvent::Shell {
                    code: 633,
                    event: OscShellEvent::CommandPreExec
                },
                OscEvent::Shell {
                    code: 633,
                    event: OscShellEvent::CommandFinished { exit_code: Some(0) }
                },
                OscEvent::Shell {
                    code: 633,
                    event: OscShellEvent::CommandFinished { exit_code: None }
                },
            ]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]633;E;echo a\\x3bb;nonce-1\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Shell {
                code: 633,
                event: OscShellEvent::CommandLine {
                    command: "echo a;b".to_string(),
                    nonce: Some("nonce-1".to_string())
                }
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]633;P;Cwd=/path/with\\x20space\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::Shell {
                code: 633,
                event: OscShellEvent::Property {
                    key: "Cwd".to_string(),
                    value: "/path/with space".to_string()
                }
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]633;Z;ignored\x07\x1b]633;P;NoEqualsHere\x07");
        assert!(chunk.events.is_empty(), "unknown or malformed markers drop");
    }

    #[test]
    fn extracts_osc7501_program_status_variants() {
        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]7501;state=blocked:kind=question:app=demo\x07");
        assert_eq!(
            chunk.events,
            vec![OscEvent::ProgramStatus {
                code: 7501,
                state: OscProgramState::Blocked,
                kind: Some("question".to_string()),
                app: Some("demo".to_string())
            }]
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper
            .push("\x1b]7501;state=done:app=:extra=ignored:kind=permission:state=error\x1b\\");
        assert_eq!(
            chunk.events,
            vec![OscEvent::ProgramStatus {
                code: 7501,
                state: OscProgramState::Error,
                kind: Some("permission".to_string()),
                app: None
            }],
            "later duplicate fields win and empty values become absent"
        );

        let mut stripper = AnsiStripper::new();
        let chunk = stripper.push("\x1b]7501;state=sleeping:app=demo\x07");
        assert!(chunk.events.is_empty(), "unknown states drop the update");
    }

    #[test]
    fn preserves_layout_for_cup_and_cuf_when_enabled() {
        let mut stripper = AnsiStripper::new_preserving_layout();
        let chunk = stripper.push("\x1b[3;3HDo you trust\x1b[4;3Hthe contents");
        assert_eq!(chunk.text, "\nDo you trust\nthe contents");
        assert!(chunk.events.is_empty());

        let chunk = stripper.push(">\x1b[1C1.\x1b[1CYes\x1b[C.\x1b[4Cdone");
        assert_eq!(chunk.text, "> 1. Yes .    done");

        let mut stripper = AnsiStripper::new_preserving_layout();
        assert_eq!(
            stripper.push(">\x1b[0Czero").text,
            "> zero",
            "CUF 0 advances one space like the shared helper"
        );

        let mut stripper = AnsiStripper::new_preserving_layout();
        assert_eq!(stripper.push("\x1b[1;1Hfoo\x1b[2;1fbar").text, "\nfoo\nbar");
        assert_eq!(
            stripper.push("\x1b[?25lhidden\x1b[2K").text,
            "hidden",
            "private-mode CSI sequences are stripped without layout output"
        );
        assert_eq!(
            stripper.push(&format!("\x1b[{}C", MAX_CUF_SPACES * 4)).text,
            " ".repeat(MAX_CUF_SPACES),
            "CUF expansion is capped like the shared helper"
        );

        let mut stripper = AnsiStripper::new();
        assert_eq!(
            stripper.push("\x1b[3;3HDo you trust\x1b[1C now").text,
            "Do you trust now",
            "layout preservation stays opt-in"
        );
    }

    #[test]
    fn status_match_carries_extended_terminal_status_hints() {
        let mut spec = status_spec(
            "copilot-plan",
            TerminalStatus::Idle,
            StatusAttention::None,
            10,
            StatusCondition::Always,
            PatternKind::Substring,
            "plan mode",
        );
        spec.hints = StatusHints {
            plan_mode: Some(true),
            approval_policy: Some("autopilot".to_string()),
            model: Some("gpt-5".to_string()),
            effort: Some("high".to_string()),
            corroborated: Some(true),
        };
        let mut matcher = StatusMatcher::new(status_table(vec![spec]));
        let matched = matcher.evaluate("plan mode").expect("rule matches");
        assert_eq!(matched.plan_mode, Some(true));
        assert_eq!(matched.approval_policy.as_deref(), Some("autopilot"));
        assert_eq!(matched.model.as_deref(), Some("gpt-5"));
        assert_eq!(matched.effort.as_deref(), Some("high"));
        assert_eq!(matched.corroborated, Some(true));

        let mut matcher = StatusMatcher::new(status_table(vec![status_spec(
            "plain",
            TerminalStatus::Idle,
            StatusAttention::None,
            0,
            StatusCondition::Always,
            PatternKind::Substring,
            "ready",
        )]));
        let matched = matcher.evaluate("ready").expect("rule matches");
        assert_eq!(matched.plan_mode, None);
        assert_eq!(matched.approval_policy, None);
        assert_eq!(matched.model, None);
        assert_eq!(matched.effort, None);
        assert_eq!(matched.corroborated, None);
    }

    #[test]
    fn drops_oversized_osc_bodies_and_recovers() {
        let mut stripper = AnsiStripper::new();
        let oversized = "a".repeat(MAX_OSC_BODY_BYTES + 1);
        let first = stripper.push(&format!("\x1b]0;{oversized}"));
        assert!(first.events.is_empty());
        let second = stripper.push("\x07recovered");
        assert_eq!(second.text, "recovered");
        assert!(second.events.is_empty());
    }

    fn status_spec(
        id: &str,
        status: TerminalStatus,
        attention: StatusAttention,
        priority: i32,
        condition: StatusCondition,
        kind: PatternKind,
        pattern: &str,
    ) -> StatusRuleSpec {
        StatusRuleSpec {
            id: id.to_string(),
            status,
            attention,
            priority,
            condition,
            kind,
            pattern: pattern.to_string(),
            hints: StatusHints::default(),
        }
    }

    fn status_table(specs: Vec<StatusRuleSpec>) -> StatusRuleTable {
        match StatusRuleTable::try_new(specs) {
            Ok(table) => table,
            Err(error) => panic!("test rule table must compile: {error}"),
        }
    }

    #[test]
    fn status_rules_match_substrings_and_regexes() {
        let table = status_table(vec![
            status_spec(
                "approval",
                TerminalStatus::NeedsApproval,
                StatusAttention::NeedsApproval,
                10,
                StatusCondition::Always,
                PatternKind::Substring,
                "Do you want to proceed?",
            ),
            status_spec(
                "working",
                TerminalStatus::Working,
                StatusAttention::Working,
                10,
                StatusCondition::Always,
                PatternKind::Regex,
                "(?i)esc to interrupt",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        let approval = matcher
            .evaluate("Do you want to proceed?")
            .expect("substring rule matches");
        assert_eq!(approval.rule_id, "approval");
        assert_eq!(approval.status, TerminalStatus::NeedsApproval);
        assert_eq!(matcher.status(), TerminalStatus::NeedsApproval);
        assert_eq!(matcher.attention(), StatusAttention::NeedsApproval);

        let working = matcher
            .evaluate("Thinking… ESC TO INTERRUPT")
            .expect("case-insensitive regex matches");
        assert_eq!(working.rule_id, "working");
        assert_eq!(matcher.status(), TerminalStatus::Working);
    }

    #[test]
    fn status_priority_wins_across_lines_and_table_order_breaks_ties() {
        let table = status_table(vec![
            status_spec(
                "low",
                TerminalStatus::Idle,
                StatusAttention::None,
                1,
                StatusCondition::Always,
                PatternKind::Substring,
                "done",
            ),
            status_spec(
                "first-high",
                TerminalStatus::Error,
                StatusAttention::Error,
                5,
                StatusCondition::Always,
                PatternKind::Substring,
                "done",
            ),
            status_spec(
                "second-high",
                TerminalStatus::NeedsReply,
                StatusAttention::NeedsReply,
                5,
                StatusCondition::Always,
                PatternKind::Substring,
                "done",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        let matched = matcher.evaluate("done").expect("a rule matches");
        assert_eq!(matched.rule_id, "first-high");
        assert_eq!(matched.status, TerminalStatus::Error);

        let table = status_table(vec![
            status_spec(
                "line-one",
                TerminalStatus::Working,
                StatusAttention::Working,
                1,
                StatusCondition::Always,
                PatternKind::Substring,
                "alpha",
            ),
            status_spec(
                "line-two",
                TerminalStatus::Error,
                StatusAttention::Error,
                2,
                StatusCondition::Always,
                PatternKind::Substring,
                "beta",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        let matched = matcher
            .evaluate("alpha\nbeta")
            .expect("the higher-priority later line wins");
        assert_eq!(matched.rule_id, "line-two");
        assert_eq!(matched.line, "beta");
    }

    #[test]
    fn status_state_rules_require_the_current_status() {
        let table = status_table(vec![
            status_spec(
                "finish-working",
                TerminalStatus::Idle,
                StatusAttention::None,
                10,
                StatusCondition::CurrentStatus(TerminalStatus::Working),
                PatternKind::Substring,
                "turn complete",
            ),
            status_spec(
                "fail-idle",
                TerminalStatus::Error,
                StatusAttention::Error,
                10,
                StatusCondition::CurrentStatus(TerminalStatus::Idle),
                PatternKind::Substring,
                "fatal:",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        assert!(
            matcher.evaluate("turn complete").is_none(),
            "the state rule is inert before the matcher is working"
        );
        assert_eq!(matcher.status(), TerminalStatus::Inactive);

        matcher.set_state(TerminalStatus::Working, StatusAttention::Working);
        assert_eq!(
            matcher
                .evaluate("turn complete")
                .map(|matched| matched.status),
            Some(TerminalStatus::Idle)
        );
        assert_eq!(matcher.status(), TerminalStatus::Idle);
        assert_eq!(
            matcher
                .evaluate("fatal: disk error")
                .map(|matched| matched.status),
            Some(TerminalStatus::Error)
        );
    }

    #[test]
    fn status_conditions_read_one_state_snapshot_per_evaluation() {
        let table = status_table(vec![
            status_spec(
                "enter-working",
                TerminalStatus::Working,
                StatusAttention::Working,
                1,
                StatusCondition::CurrentStatus(TerminalStatus::Inactive),
                PatternKind::Substring,
                "working",
            ),
            status_spec(
                "enter-error",
                TerminalStatus::Error,
                StatusAttention::Error,
                2,
                StatusCondition::CurrentStatus(TerminalStatus::Inactive),
                PatternKind::Substring,
                "error",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        let matched = matcher
            .evaluate("working\nerror")
            .expect("both lines see the initial state");
        assert_eq!(matched.rule_id, "enter-error");
        assert_eq!(matcher.status(), TerminalStatus::Error);
    }

    #[test]
    fn status_evaluation_ignores_empty_lines_and_reports_invalid_regexes() {
        let table = status_table(vec![status_spec(
            "idle",
            TerminalStatus::Idle,
            StatusAttention::None,
            0,
            StatusCondition::Always,
            PatternKind::Substring,
            "ready",
        )]);
        let mut matcher = StatusMatcher::new(table);
        assert!(matcher.evaluate("").is_none());
        assert!(matcher.evaluate("\n\n").is_none());
        assert_eq!(matcher.status(), TerminalStatus::Inactive);

        let invalid = StatusRuleTable::try_new(vec![status_spec(
            "broken",
            TerminalStatus::Idle,
            StatusAttention::None,
            0,
            StatusCondition::Always,
            PatternKind::Regex,
            "(",
        )]);
        let error = invalid.expect_err("an invalid regex must be rejected");
        assert_eq!(error.rule_id, "broken");
        assert_eq!(error.pattern, "(");
        assert!(!error.to_string().is_empty());
    }

    #[test]
    fn status_rules_match_ansi_stripped_terminal_output() {
        let table = status_table(vec![
            status_spec(
                "working",
                TerminalStatus::Working,
                StatusAttention::Working,
                10,
                StatusCondition::Always,
                PatternKind::Regex,
                "^Thinking",
            ),
            status_spec(
                "approval",
                TerminalStatus::NeedsApproval,
                StatusAttention::NeedsApproval,
                10,
                StatusCondition::Always,
                PatternKind::Substring,
                "Do you want to proceed?",
            ),
        ]);
        let mut matcher = StatusMatcher::new(table);
        let mut stripper = AnsiStripper::new();
        let first = stripper.push("\x1b[1mThinking\x1b[0m");
        assert_eq!(first.text, "Thinking");
        assert_eq!(
            matcher.evaluate(&first.text).map(|matched| matched.rule_id),
            Some("working".to_string())
        );
        let second = stripper.push("\x1b]0;title\x07Do you want to proceed?");
        assert_eq!(second.text, "Do you want to proceed?");
        assert_eq!(
            matcher.evaluate(&second.text).map(|matched| matched.status),
            Some(TerminalStatus::NeedsApproval)
        );
    }

    fn response_spec(
        id: &str,
        response: &str,
        priority: i32,
        condition: StatusCondition,
        kind: PatternKind,
        pattern: &str,
    ) -> AutoResponseRuleSpec {
        AutoResponseRuleSpec {
            id: id.to_string(),
            response: response.to_string(),
            priority,
            condition,
            kind,
            pattern: pattern.to_string(),
        }
    }

    #[test]
    fn auto_response_uses_priority_and_state_conditions() {
        let table = match AutoResponseTable::try_new(vec![
            response_spec(
                "rate-limit",
                "2",
                10,
                StatusCondition::Always,
                PatternKind::Regex,
                "(?i)rate limit",
            ),
            response_spec(
                "approval",
                "y",
                10,
                StatusCondition::CurrentStatus(TerminalStatus::NeedsApproval),
                PatternKind::Substring,
                "Approve?",
            ),
        ]) {
            Ok(table) => table,
            Err(error) => panic!("test response table must compile: {error}"),
        };
        assert_eq!(
            table
                .first_match("Rate limit reached. Retry?", TerminalStatus::Working)
                .map(|matched| matched.response),
            Some("2".to_string())
        );
        assert!(
            table
                .first_match("Approve?", TerminalStatus::Working)
                .is_none(),
            "the state rule needs the matching status"
        );
        assert_eq!(
            table
                .first_match("Approve?", TerminalStatus::NeedsApproval)
                .map(|matched| matched.rule_id),
            Some("approval".to_string())
        );

        let invalid = AutoResponseTable::try_new(vec![response_spec(
            "broken",
            "y",
            0,
            StatusCondition::Always,
            PatternKind::Regex,
            "[",
        )]);
        assert_eq!(
            invalid.expect_err("invalid regex").rule_id,
            "broken".to_string()
        );
    }

    #[test]
    fn auto_response_prefers_higher_priority_and_table_order_for_ties() {
        let table = match AutoResponseTable::try_new(vec![
            response_spec(
                "low",
                "1",
                1,
                StatusCondition::Always,
                PatternKind::Substring,
                "retry",
            ),
            response_spec(
                "first-high",
                "2",
                5,
                StatusCondition::Always,
                PatternKind::Substring,
                "retry",
            ),
            response_spec(
                "second-high",
                "3",
                5,
                StatusCondition::Always,
                PatternKind::Substring,
                "retry",
            ),
        ]) {
            Ok(table) => table,
            Err(error) => panic!("test response table must compile: {error}"),
        };
        let matched = table
            .first_match("retry now", TerminalStatus::Working)
            .expect("a response rule matches");
        assert_eq!(matched.rule_id, "first-high");
        assert_eq!(matched.response, "2");
    }
}
