//! Reads and sets the pose of a foldable simulator.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::watch;
use uuid::Uuid;

use super::ios::IosDisplay;
#[cfg(target_os = "macos")]
use crate::http_v3::V3Response;

#[cfg(target_os = "macos")]
const ACTIONS: &[&str] = &["read", "fold"];
const UNSETTLED: &str = "The fold did not settle. Capture a fresh frame and retry.";
const CANCELLED: &str = "Device command cancelled";

/// What the host knows about one simulator boot. Simulators report no boot
/// id, so one is minted per observed boot and dropped once seen stopped.
struct Boot {
    id: Uuid,
    /// A new hub does not know the hinge until a fold goes through it.
    angle: Option<u16>,
}

fn boots() -> &'static Mutex<HashMap<String, Boot>> {
    static BOOTS: OnceLock<Mutex<HashMap<String, Boot>>> = OnceLock::new();
    BOOTS.get_or_init(Mutex::default)
}

/// The identity of the simulator's current boot.
pub(super) fn boot_id(udid: &str, running: bool) -> Option<Uuid> {
    let mut boots = boots().lock().unwrap_or_else(|p| p.into_inner());
    if !running {
        boots.remove(udid);
        return None;
    }
    Some(
        boots
            .entry(udid.to_owned())
            .or_insert_with(|| Boot {
                id: Uuid::new_v4(),
                angle: None,
            })
            .id,
    )
}

fn known_angle(udid: &str, boot: Uuid, seen: Option<u16>) -> Option<u16> {
    let mut boots = boots().lock().unwrap_or_else(|p| p.into_inner());
    let entry = boots.get_mut(udid).filter(|entry| entry.id == boot)?;
    entry.angle = seen.or(entry.angle);
    entry.angle
}

/// The hinge angle of a `read` (none) or `fold` request, whichever of its two
/// forms it came in.
pub(super) fn requested(body: &Value) -> Result<Option<u16>, ()> {
    let (control, fields) = if body["kind"] == "fold" {
        (body, "kind")
    } else {
        (&body["control"], "type")
    };
    let object = control.as_object().ok_or(())?;
    match (control[fields].as_str(), object.len()) {
        (Some("read"), 1) => Ok(None),
        (Some("fold"), 2) => control["angle"]
            .as_u64()
            .filter(|angle| *angle <= 180)
            .map(|angle| Some(angle as u16))
            .ok_or(()),
        _ => Err(()),
    }
}

/// The hinge and the panels of one simulator.
pub(super) trait Hinge {
    fn fold(&self, angle: u16) -> Result<(), String>;
    /// None while the helper cannot tell.
    fn angle(&self) -> Option<u16>;
    fn display(&self) -> Result<IosDisplay, String>;
}

pub(super) struct Timing {
    pub settle: Duration,
    pub poll: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            settle: Duration::from_secs(15),
            poll: Duration::from_millis(250),
        }
    }
}

fn pose(angle: Option<u16>, display: &IosDisplay) -> Value {
    let mut pose = json!({
        "version": 1, "activeDisplay": if display.outer { "outer" } else { "inner" },
    });
    if let Some(angle) = angle {
        pose["hingeAngle"] = json!(angle);
    }
    pose
}

/// Folds and waits until the hinge and the lit panel followed.
pub(super) fn fold(
    hinge: &impl Hinge,
    angle: u16,
    timing: &Timing,
    cancel: &watch::Receiver<bool>,
) -> Result<(u16, Value), String> {
    let pause = || {
        std::thread::sleep(timing.poll);
        if *cancel.borrow() {
            return Err(CANCELLED.to_owned());
        }
        Ok(())
    };
    hinge.fold(angle)?;
    let deadline = Instant::now() + timing.settle;
    // The helper already confirmed the fold, so an unknown angle is not a
    // failed one.
    while hinge.angle().is_some_and(|now| now != angle) {
        if Instant::now() >= deadline {
            return Err(UNSETTLED.to_owned());
        }
        pause()?;
    }
    // The lit panel switches after the hinge reports its angle. Between the
    // two poses it depends on where the fold came from.
    let outer = match angle {
        0 => Some(true),
        45.. => Some(false),
        _ => None,
    };
    let deadline = Instant::now() + timing.settle;
    let mut display = hinge.display()?;
    while outer.is_some_and(|outer| display.outer != outer) && Instant::now() < deadline {
        pause()?;
        display = hinge.display()?;
    }
    Ok((angle, pose(Some(angle), &display)))
}

#[cfg(target_os = "macos")]
struct Simulator<'a> {
    device_id: &'a str,
    hub: std::sync::Arc<super::ios_hub::Owner>,
    cancel: &'a watch::Receiver<bool>,
}

#[cfg(target_os = "macos")]
impl Hinge for Simulator<'_> {
    fn fold(&self, angle: u16) -> Result<(), String> {
        self.hub.set_hinge(angle)
    }

    fn angle(&self) -> Option<u16> {
        // Degrees are compared whole: mid-fold readings carry fractions.
        self.hub.screen(Duration::from_secs(15)).ok()?["hingeAngle"]
            .as_f64()
            .map(|angle| angle.round() as u16)
    }

    fn display(&self) -> Result<IosDisplay, String> {
        super::ios::active_display(self.device_id, Some(self.cancel))
    }
}

/// Offers the pose controls of a running foldable simulator. They ride the
/// live-preview hub, so a host without one offers none.
#[cfg(target_os = "macos")]
pub(super) fn advertise(device: &mut Value) {
    let Some(udid) = device["id"].as_str().and_then(|id| id.strip_prefix("ios:")) else {
        return;
    };
    let boot = boot_id(udid, device["state"] == "running");
    if let Some(boot) = boot
        && device["foldable"] == true
        && super::live_preview_available()
    {
        device["controls"] = json!({
            "version": 1, "bootId": boot.to_string(), "actions": ACTIONS,
        });
    }
}

/// Answers a `read` or `fold` request for the boot that `controls` names.
#[cfg(target_os = "macos")]
pub(super) fn respond(
    device_id: &str,
    controls: &Value,
    body: &Value,
    cancel: &watch::Receiver<bool>,
    authorize: impl Fn() -> Result<(), V3Response>,
) -> V3Response {
    if body["kind"] == "control"
        && (body["version"] != 1 || body.as_object().is_none_or(|fields| fields.len() != 3))
    {
        return V3Response::error(400, "invalid_request", "Invalid device control.");
    }
    let kind = if body["kind"] == "fold" {
        &body["kind"]
    } else {
        &body["control"]["type"]
    };
    let boot = controls["bootId"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .filter(|_| {
            controls["actions"]
                .as_array()
                .is_some_and(|actions| actions.contains(kind))
        });
    let (Some(boot), Some(udid)) = (boot, device_id.strip_prefix("ios:")) else {
        return V3Response::error(
            501,
            "device_control_unavailable",
            "Refresh and attach to a host that supports this control.",
        );
    };
    let Ok(angle) = requested(body) else {
        return V3Response::error(400, "invalid_request", "Invalid device control.");
    };
    let run = || -> Result<Value, V3Response> {
        authorize()?;
        let failed = |message: String| V3Response::error(503, "device_fold_failed", &message);
        let current = super::ios_running_boot(device_id, cancel)
            .map_err(failed)?
            .ok_or_else(|| {
                V3Response::error(
                    409,
                    "device_not_running",
                    "Start the simulator, then refresh and attach.",
                )
            })?;
        if current != boot {
            return Err(V3Response::error(
                409,
                "device_identity_changed",
                "The simulator restarted. Refresh and attach again.",
            ));
        }
        authorize()?;
        control(device_id, udid, boot, angle, cancel).map_err(failed)
    };
    match run() {
        Ok(controls) => V3Response::json(
            200,
            json!({"version": 1, "delivered": true, "controls": controls}),
        ),
        Err(response) => response,
    }
}

/// Sets the hinge to `angle`, or only reads the pose.
#[cfg(target_os = "macos")]
fn control(
    device_id: &str,
    udid: &str,
    boot: Uuid,
    angle: Option<u16>,
    cancel: &watch::Receiver<bool>,
) -> Result<Value, String> {
    let simulator = || {
        super::ios_hub::acquire(udid, boot, cancel).map(|hub| Simulator {
            device_id,
            hub,
            cancel,
        })
    };
    if let Some(angle) = angle {
        let (angle, pose) = fold(&simulator()?, angle, &Timing::default(), cancel)?;
        known_angle(udid, boot, Some(angle));
        return Ok(pose);
    }
    let display = super::ios::active_display(device_id, Some(cancel))?;
    let seen = if super::ios_hub::active(udid, boot) {
        simulator().ok().and_then(|simulator| simulator.angle())
    } else {
        None
    };
    if *cancel.borrow() {
        return Err(CANCELLED.to_owned());
    }
    Ok(pose(known_angle(udid, boot, seen), &display))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    const OUTER: IosDisplay = IosDisplay {
        id: 1,
        width: 466,
        height: 678,
        outer: true,
    };
    const INNER: IosDisplay = IosDisplay {
        id: 3,
        width: 669,
        height: 951,
        outer: false,
    };

    /// Answers each reading in turn, then repeats the last.
    struct Script {
        folds: RefCell<Vec<u16>>,
        angles: RefCell<Vec<Option<u16>>>,
        displays: RefCell<Vec<IosDisplay>>,
    }

    fn next<T: Copy>(values: &RefCell<Vec<T>>) -> T {
        let mut values = values.borrow_mut();
        if values.len() > 1 {
            values.remove(0)
        } else {
            values[0]
        }
    }

    impl Hinge for Script {
        fn fold(&self, angle: u16) -> Result<(), String> {
            self.folds.borrow_mut().push(angle);
            Ok(())
        }
        fn angle(&self) -> Option<u16> {
            next(&self.angles)
        }
        fn display(&self) -> Result<IosDisplay, String> {
            Ok(next(&self.displays))
        }
    }

    fn run(angle: u16, angles: &[Option<u16>], displays: &[IosDisplay]) -> Result<Value, String> {
        let script = Script {
            folds: RefCell::default(),
            angles: RefCell::new(angles.to_vec()),
            displays: RefCell::new(displays.to_vec()),
        };
        let timing = Timing {
            settle: Duration::from_millis(40),
            poll: Duration::from_millis(1),
        };
        let (_cancel, receiver) = watch::channel(false);
        let result = fold(&script, angle, &timing, &receiver).map(|(_, pose)| pose);
        assert_eq!(*script.folds.borrow(), [angle]);
        result
    }

    #[test]
    fn a_fold_waits_for_the_hinge_and_then_for_the_lit_panel() {
        assert_eq!(
            run(180, &[Some(0), Some(90), Some(180)], &[OUTER, OUTER, INNER]).unwrap(),
            json!({"version":1,"hingeAngle":180,"activeDisplay":"inner"})
        );
        assert_eq!(
            run(0, &[Some(0)], &[INNER, OUTER]).unwrap(),
            json!({"version":1,"hingeAngle":0,"activeDisplay":"outer"})
        );
    }

    #[test]
    fn a_fold_reports_the_panel_that_is_really_lit() {
        // Either panel may stay lit at a small angle.
        assert_eq!(
            run(30, &[Some(30)], &[OUTER, INNER]).unwrap()["activeDisplay"],
            "outer"
        );
        // The hinge moved but the panel never followed.
        assert_eq!(
            run(180, &[None], &[OUTER]).unwrap(),
            json!({"version":1,"hingeAngle":180,"activeDisplay":"outer"})
        );
    }

    #[test]
    fn a_hinge_that_stops_halfway_is_an_error() {
        assert_eq!(run(180, &[Some(90)], &[INNER]), Err(UNSETTLED.into()));
    }

    #[test]
    fn detaching_ends_the_wait_for_a_fold() {
        let script = Script {
            folds: RefCell::default(),
            angles: RefCell::new(vec![Some(1)]),
            displays: RefCell::new(vec![OUTER]),
        };
        let (cancel, receiver) = watch::channel(false);
        cancel.send_replace(true);
        assert_eq!(
            fold(&script, 90, &Timing::default(), &receiver),
            Err(CANCELLED.into())
        );
    }

    #[test]
    fn requests_accept_both_forms_and_whole_degrees_only() {
        let control = |control: Value| json!({"kind":"control","version":1,"control":control});
        assert_eq!(requested(&json!({"kind":"fold","angle":90})), Ok(Some(90)));
        assert_eq!(
            requested(&control(json!({"type":"fold","angle":0}))),
            Ok(Some(0))
        );
        assert_eq!(requested(&control(json!({"type":"read"}))), Ok(None));
        for bad in [
            json!({"kind":"fold"}),
            json!({"kind":"fold","angle":181}),
            json!({"kind":"fold","angle":1.5}),
            json!({"kind":"fold","angle":1,"extra":1}),
            control(json!({"type":"read","angle":1})),
            control(json!({"type":"powerOff"})),
        ] {
            assert_eq!(requested(&bad), Err(()), "{bad}");
        }
    }

    #[test]
    fn a_boot_keeps_its_identity_and_angle_until_it_stops() {
        let udid = Uuid::new_v4().to_string();
        let first = boot_id(&udid, true).unwrap();
        assert_eq!(boot_id(&udid, true), Some(first));
        assert_eq!(known_angle(&udid, first, None), None);
        assert_eq!(known_angle(&udid, first, Some(90)), Some(90));
        assert_eq!(known_angle(&udid, first, None), Some(90));
        assert_eq!(boot_id(&udid, false), None);
        let second = boot_id(&udid, true).unwrap();
        assert_ne!(first, second);
        assert_eq!(known_angle(&udid, second, None), None);
        assert_eq!(known_angle(&udid, first, Some(1)), None);
    }
}
