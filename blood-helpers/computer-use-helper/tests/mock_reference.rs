//! Test-only implementation of the Rust Backend trait with no desktop effects.
//! The Rust host, dispatcher, argument codecs, renderer and snapshot cache are
//! the originals. The same small window fixture drives the Blood FFI mock.
use std::sync::Arc;

use poracode_computer_use::backend::{
    Backend, CancelToken, HelloInfo, InputOptions, KeyboardAction, PointerAction, SnapshotOutcome,
};
use poracode_computer_use::capture::CaptureResult;
use poracode_computer_use::elements::{
    MAX_TREE_BYTES, Snapshot, SnapshotCache, advertise_ancestor_scroll, render_tree,
};
use poracode_computer_use::protocol::actions::{
    AccessibilityState, Capabilities, Delivery, DeliveryTarget, ElementAction, ElementBounds,
    ElementInfo, FindElementsInput, FindElementsResult, InputMode, InteractiveResult, LaunchResult,
    PermissionState, Permissions, Refusal, Route,
};
use poracode_computer_use::protocol::window::{WindowInfo, WindowRef, WindowSource};
use poracode_computer_use::protocol::{HelperError, Result};

#[derive(Default)]
struct Fixture(SnapshotCache<()>);

fn window(id: i64) -> WindowInfo {
    WindowInfo {
        app: "/Applications/Fixture.app".into(),
        display_name: Some("Fixture".into()),
        id,
        pid: Some(30),
        source: Some(WindowSource::Cg),
        minimized: Some(false),
        title: if id == 17 { "Editor" } else { "Other" }.into(),
        x: -40,
        y: 7,
        width: 320,
        height: 180,
    }
}

fn snapshot(w: &WindowInfo, limit: usize) -> Snapshot<()> {
    let mut result = Snapshot::new(w.id);
    for (role, name, depth, x, y, width, height, actions) in [
        ("window", w.title.as_str(), 0, 0, 0, 320, 180, vec![]),
        (
            "button",
            "Send",
            1,
            10,
            10,
            70,
            30,
            vec![ElementAction::Invoke, ElementAction::Click],
        ),
        (
            "edit",
            "Search",
            1,
            10,
            60,
            120,
            30,
            vec![ElementAction::SetValue],
        ),
    ] {
        if result.elements.len() == limit {
            result.truncated = true;
            break;
        }
        result.push(
            ElementInfo {
                id: String::new(),
                role: role.into(),
                name: Some(name.into()),
                depth,
                value: (role == "edit").then(|| "initial".into()),
                automation_id: (role == "edit").then(|| "query".into()),
                bounds: ElementBounds {
                    x,
                    y,
                    width,
                    height,
                },
                enabled: true,
                focused: false,
                offscreen: false,
                actions,
            },
            (),
        );
    }
    result
}

fn sent(w: &WindowInfo, options: InputOptions) -> InteractiveResult {
    let delivery = if options.mode == InputMode::Background {
        Delivery::background(Route::Event).with_target(DeliveryTarget {
            kind: "cg".into(),
            id: w.id.to_string(),
            role: None,
            name: None,
        })
    } else {
        Delivery::foreground(Route::Input)
    };
    InteractiveResult::delivered(w.clone(), delivery)
}

impl Backend for Fixture {
    fn hello(&self) -> HelloInfo {
        HelloInfo {
            platform: "darwin",
            display_server: None,
            capabilities: Capabilities::default(),
            permissions: Permissions {
                accessibility: PermissionState::Granted,
                screen_recording: PermissionState::Granted,
            },
            notes: vec![],
            screen_locked: false,
        }
    }

    fn list_windows(&self) -> Result<Vec<WindowInfo>> {
        Ok(vec![window(17), window(18)])
    }

    fn resolve_window(&self, target: &WindowRef) -> Result<WindowInfo> {
        self.list_windows()?
            .into_iter()
            .find(|row| row.id == target.id && row.matches_app(target.app.as_deref()))
            .ok_or_else(HelperError::window_unavailable)
    }

    fn capture(&self, _: &WindowInfo, _: &CancelToken) -> Result<CaptureResult> {
        Err(HelperError::capture_failed("fixture could not capture"))
    }

    fn snapshot_tree(
        &self,
        w: &WindowInfo,
        limit: usize,
        cancel: &CancelToken,
    ) -> Result<SnapshotOutcome> {
        cancel.check()?;
        let tree = snapshot(w, limit);
        let (text, cut) = render_tree(&tree.elements, MAX_TREE_BYTES);
        let state = AccessibilityState {
            source: "ax".into(),
            tree: text,
            snapshot_id: tree.id.clone(),
            element_count: tree.elements.len(),
            truncated: cut || tree.truncated,
        };
        self.0.insert(tree);
        Ok(SnapshotOutcome {
            state,
            notes: vec![],
        })
    }

    fn find_elements(
        &self,
        w: &WindowInfo,
        i: &FindElementsInput,
        cancel: &CancelToken,
    ) -> Result<FindElementsResult> {
        cancel.check()?;
        let id = i.snapshot_id.clone().unwrap_or_else(|| {
            let tree = snapshot(w, 2000);
            let name = tree.id.clone();
            self.0.insert(tree);
            name
        });
        Ok(self
            .0
            .with_snapshot(&id, |tree| {
                if w.id != tree.window_id {
                    return None;
                }
                let (mut nodes, cut) = tree.find(i);
                advertise_ancestor_scroll(&mut nodes);
                Some(FindElementsResult::found(
                    id.clone(),
                    cut || tree.truncated,
                    nodes,
                ))
            })
            .flatten()
            .unwrap_or_else(|| FindElementsResult::refused(w.clone(), Refusal::stale_snapshot())))
    }

    fn activate(&self, w: &WindowInfo) -> Result<InteractiveResult> {
        Ok(InteractiveResult::delivered(
            w.clone(),
            Delivery::foreground(Route::Input),
        ))
    }

    fn pointer(
        &self,
        w: &WindowInfo,
        _: PointerAction,
        options: InputOptions,
        cancel: &CancelToken,
    ) -> Result<InteractiveResult> {
        cancel.check()?;
        Ok(sent(w, options))
    }

    fn keyboard(
        &self,
        w: &WindowInfo,
        _: KeyboardAction,
        options: InputOptions,
        cancel: &CancelToken,
    ) -> Result<InteractiveResult> {
        cancel.check()?;
        Ok(sent(w, options))
    }

    fn launch_app(&self, _: &str, _: InputMode, _: &CancelToken) -> Result<LaunchResult> {
        Err(HelperError::internal("launch disabled in fixture"))
    }
}

pub fn run() {
    poracode_computer_use::host::run(
        std::io::stdin().lock(),
        std::io::stdout(),
        Arc::new(Fixture::default()),
    )
    .unwrap();
}
