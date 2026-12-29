//! Test-only driver linked to the unchanged release rlib. Never staged.
mod mock_reference;

use std::hint::black_box;
use std::io::{self, Read};
use std::time::Instant;

use poracode_computer_use::capture::{EncodeOptions, Frame, downscale_note, encode_screenshot};
use poracode_computer_use::elements::{
    Snapshot, canonical_role, render_tree, render_tree_preferring_page,
};
use poracode_computer_use::protocol::actions::{
    ElementAction as Action, ElementBounds, ElementInfo, FindElementsInput, ImageFormat,
};
use poracode_computer_use::protocol::window::WindowInfo;
use serde_json::json;

fn fixture_tree(count: usize) -> Snapshot<()> {
    let mut snap = Snapshot::new(1);
    for i in 0..count {
        let role = match i {
            0 => "AXWindow",
            1 => "AXToolbar",
            2 => "AXWebArea",
            _ if i % 4 == 0 => "AXButton",
            _ if i % 4 == 1 => "AXTextField",
            _ => "AXStaticText",
        };
        let actions = match i % 4 {
            0 => vec![Action::Invoke, Action::Click],
            1 => vec![Action::SetValue, Action::ContextMenu],
            _ => vec![],
        };
        snap.push(
            ElementInfo {
                id: String::new(),
                role: canonical_role(role),
                name: Some(format!("Test {i} \"語\" 🙂")),
                value: (i % 5 == 0).then(|| format!("value\n{i}")),
                automation_id: (i % 3 == 0).then(|| format!("field-{i}")),
                bounds: ElementBounds {
                    x: 10,
                    y: i as i32 * 15,
                    width: 83,
                    height: if i % 16 < 4 { 1 } else { 14 },
                },
                enabled: i % 13 != 0,
                focused: i == 4,
                offscreen: i > 50,
                actions,
                depth: if i == 0 {
                    0
                } else if i <= 2 {
                    1
                } else {
                    2
                },
            },
            (),
        );
    }
    snap
}

fn frame(width: u32, height: u32) -> Frame {
    let mut bgra = Vec::with_capacity((width * height * 4) as usize);
    for y in 0..height {
        for x in 0..width {
            bgra.extend_from_slice(&[x as u8, y as u8, 128, 0]);
        }
    }
    Frame::new(width, height, bgra).unwrap()
}

fn run(mut task: impl FnMut() -> String, count: usize) {
    let sample = task();
    if count == 0 {
        println!("{sample}");
        return;
    }
    let bytes = sample.len();
    drop(sample);
    let mut times = Vec::new();
    for _ in 0..count {
        let start = Instant::now();
        let data = black_box(task());
        times.push(start.elapsed().as_nanos());
        assert_eq!(data.len(), bytes);
    }
    println!("{}", json!({"times":times,"bytes":bytes}));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args[0] == "mock" {
        return mock_reference::run();
    }
    if args[0] == "decode" {
        let mut bytes = vec![];
        io::stdin().read_to_end(&mut bytes).unwrap();
        let image = image::load_from_memory(&bytes).unwrap().to_rgb8();
        let (w, h) = image.dimensions();
        use std::io::Write;
        let mut out = io::stdout().lock();
        writeln!(out, "{w} {h}").unwrap();
        out.write_all(image.as_raw()).unwrap();
        return;
    }
    let size: u32 = args[1].parse().unwrap();
    let runs = args[2].parse().unwrap();
    match args[0].as_str() {
        "tree" => {
            let tree = fixture_tree(size as usize);
            run(|| serde_json::to_string(&tree.elements).unwrap(), runs)
        }
        "render" | "prefer" => {
            let tree = fixture_tree(size as usize);
            let f = if args[0] == "render" {
                render_tree
            } else {
                render_tree_preferring_page
            };
            run(
                || {
                    let (text, cut) = f(&tree.elements, 40960);
                    json!([text, cut]).to_string()
                },
                runs,
            )
        }
        "find" => {
            let tree = fixture_tree(size as usize);
            let query: FindElementsInput = serde_json::from_value(json!({
                "window":{"id":1},"role":"push button","text":"語","max_results":50
            }))
            .unwrap();
            run(
                || {
                    let (nodes, cut) = tree.find(&query);
                    json!({"snapshotId":tree.id,"elements":nodes,"truncated":cut}).to_string()
                },
                runs,
            )
        }
        format => {
            let pixels = frame(size, size * 9 / 16);
            let window = WindowInfo {
                app: "fixture".into(),
                id: 1,
                title: "Test".into(),
                x: -40,
                y: 7,
                width: (size / 2) as i32,
                height: (size * 9 / 32) as i32,
                pid: None,
                display_name: None,
                minimized: None,
                source: None,
            };
            let options = EncodeOptions {
                max_dimension: args[3].parse().unwrap(),
                format: if format == "png" {
                    ImageFormat::Png
                } else {
                    ImageFormat::Jpeg
                },
            };
            run(
                || {
                    let shot = encode_screenshot(&pixels, &window, "test", &options).unwrap();
                    let note = downscale_note(&shot).unwrap_or_default();
                    format!(
                        "[{},{}]",
                        serde_json::to_string(&shot).unwrap(),
                        serde_json::to_string(&note).unwrap()
                    )
                },
                runs,
            )
        }
    }
}
