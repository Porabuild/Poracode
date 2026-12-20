use serde_json::{Value, json};

pub(super) const ACTIONS: &[&str] = &[
    "read",
    "appearance",
    "textSize",
    "orientation",
    "reduceMotion",
    "network",
    "location",
    "permission",
    "openUrl",
    "launchApp",
    "powerOff",
];

fn invoke(
    run: &mut impl FnMut(&[String]) -> Result<Vec<u8>, String>,
    args: &[&str],
) -> Result<String, String> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    run(&args).map(|out| String::from_utf8_lossy(&out).trim().to_owned())
}

fn exact_keys(control: &Value, keys: &[&str]) -> bool {
    control
        .as_object()
        .is_some_and(|obj| obj.len() == keys.len() && keys.iter().all(|key| obj.contains_key(*key)))
}

fn application_id(value: &Value) -> Option<&str> {
    let id = value.as_str()?;
    let mut parts = id.split('.');
    let valid = |part: &str| {
        part.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    (id.len() <= 255 && id.contains('.') && parts.all(valid)).then_some(id)
}

fn safe_url(value: &Value) -> Option<&str> {
    let url = value.as_str()?;
    let (scheme, rest) = url.split_once("://")?;
    let mut bytes = scheme.bytes();
    if url.len() > 4096
        || !bytes.next().is_some_and(|b| b.is_ascii_alphabetic())
        || !bytes.all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
        || ["javascript", "data", "file", "content", "intent", "about"]
            .iter()
            .any(|blocked| scheme.eq_ignore_ascii_case(blocked))
        || rest.is_empty()
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    Some(url)
}

pub(super) fn execute(
    control: &Value,
    advertised: &Value,
    mut run: impl FnMut(&[String]) -> Result<Vec<u8>, String>,
) -> Result<Option<Value>, String> {
    let kind = control
        .get("type")
        .and_then(Value::as_str)
        .ok_or("Invalid Android control")?;
    if !ACTIONS.contains(&kind)
        || !advertised
            .as_array()
            .is_some_and(|items| items.iter().any(|v| v.as_str() == Some(kind)))
    {
        return Err("Android control is unavailable".into());
    }
    let invalid = || "Invalid Android control".to_owned();
    match kind {
        "read" => {
            if !exact_keys(control, &["type"]) {
                return Err(invalid());
            }
            let night = invoke(&mut run, &["shell", "cmd", "uimode", "night"])?;
            let font = invoke(
                &mut run,
                &["shell", "settings", "get", "system", "font_scale"],
            )?;
            let mut motion = Vec::new();
            for setting in [
                "animator_duration_scale",
                "transition_animation_scale",
                "window_animation_scale",
            ] {
                motion.push(invoke(
                    &mut run,
                    &["shell", "settings", "get", "global", setting],
                )?);
            }
            let wifi = invoke(&mut run, &["shell", "settings", "get", "global", "wifi_on"])?;
            let data = invoke(
                &mut run,
                &["shell", "settings", "get", "global", "mobile_data"],
            )?;
            let mut state = json!({"version": 1});
            if let Some((_, mode)) = night.split_once("Night mode:")
                && let Some(mode) = mode.split_whitespace().next()
            {
                let appearance = match mode.to_ascii_lowercase().as_str() {
                    "yes" => Some("dark"),
                    "no" => Some("light"),
                    "auto" => Some("system"),
                    _ => None,
                };
                if let Some(appearance) = appearance {
                    state["appearance"] = json!(appearance);
                }
            }
            if let Ok(scale) = font.parse::<f64>()
                && scale.is_finite()
                && scale > 0.0
                && scale <= 10.0
            {
                state["fontScale"] = json!(scale);
            }
            if motion.iter().all(|v| v.parse::<f64>().ok() == Some(0.0)) {
                state["reduceMotion"] = json!(true);
            } else if motion.iter().all(|v| v.parse::<f64>().ok() == Some(1.0)) {
                state["reduceMotion"] = json!(false);
            }
            if matches!(wifi.as_str(), "0" | "1") && matches!(data.as_str(), "0" | "1") {
                state["networkEnabled"] = json!(wifi == "1" || data == "1");
            }
            return Ok(Some(state));
        }
        "appearance" => {
            if !exact_keys(control, &["type", "value"]) {
                return Err(invalid());
            }
            let mode = match control["value"].as_str() {
                Some("dark") => "yes",
                Some("light") => "no",
                _ => return Err(invalid()),
            };
            invoke(&mut run, &["shell", "cmd", "uimode", "night", mode])?;
        }
        "textSize" => {
            if !exact_keys(control, &["type", "value"]) {
                return Err(invalid());
            }
            let scale = match control["value"].as_str() {
                Some("small") => "0.85",
                Some("standard") => "1.0",
                Some("large") => "1.15",
                Some("extraLarge") => "1.3",
                _ => return Err(invalid()),
            };
            invoke(
                &mut run,
                &["shell", "settings", "put", "system", "font_scale", scale],
            )?;
        }
        "orientation" => {
            if !exact_keys(control, &["type", "value"]) {
                return Err(invalid());
            }
            let acceleration = match control["value"].as_str() {
                Some("portrait") => "0:9.81:0",
                Some("landscapeLeft") => "9.81:0:0",
                Some("upsideDown") => "0:-9.81:0",
                Some("landscapeRight") => "-9.81:0:0",
                _ => return Err(invalid()),
            };
            invoke(
                &mut run,
                &[
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "accelerometer_rotation",
                    "1",
                ],
            )?;
            invoke(
                &mut run,
                &["shell", "cmd", "window", "user-rotation", "free"],
            )?;
            invoke(
                &mut run,
                &["emu", "sensor", "set", "acceleration", acceleration],
            )?;
        }
        "reduceMotion" => {
            if !exact_keys(control, &["type", "enabled"]) {
                return Err(invalid());
            }
            let scale = if control["enabled"].as_bool().ok_or_else(invalid)? {
                "0"
            } else {
                "1"
            };
            for setting in [
                "animator_duration_scale",
                "transition_animation_scale",
                "window_animation_scale",
            ] {
                invoke(
                    &mut run,
                    &["shell", "settings", "put", "global", setting, scale],
                )?;
            }
        }
        "network" => {
            if !exact_keys(control, &["type", "enabled"]) {
                return Err(invalid());
            }
            let mode = if control["enabled"].as_bool().ok_or_else(invalid)? {
                "enable"
            } else {
                "disable"
            };
            invoke(&mut run, &["shell", "svc", "wifi", mode])?;
            invoke(&mut run, &["shell", "svc", "data", mode])?;
        }
        "location" => {
            if !exact_keys(control, &["type", "latitude", "longitude"]) {
                return Err(invalid());
            }
            let lat = control["latitude"]
                .as_f64()
                .filter(|n| n.is_finite() && (-90.0..=90.0).contains(n))
                .ok_or_else(invalid)?;
            let lon = control["longitude"]
                .as_f64()
                .filter(|n| n.is_finite() && (-180.0..=180.0).contains(n))
                .ok_or_else(invalid)?;
            invoke(
                &mut run,
                &["emu", "geo", "fix", &lon.to_string(), &lat.to_string()],
            )?;
        }
        "permission" => {
            if !exact_keys(
                control,
                &["type", "applicationId", "permission", "decision"],
            ) {
                return Err(invalid());
            }
            let app = application_id(&control["applicationId"]).ok_or_else(invalid)?;
            let decision = match control["decision"].as_str() {
                Some("grant") => "grant",
                Some("revoke") => "revoke",
                _ => return Err(invalid()),
            };
            let permission = control["permission"].as_str().ok_or_else(invalid)?;
            if !matches!(
                permission,
                "camera"
                    | "microphone"
                    | "photos"
                    | "contacts"
                    | "calendar"
                    | "location"
                    | "notifications"
                    | "motion"
            ) {
                return Err(invalid());
            }
            let api = invoke(&mut run, &["shell", "getprop", "ro.build.version.sdk"])?
                .parse::<u32>()
                .map_err(|_| invalid())?;
            if api < 23
                || (permission == "notifications" && api < 33)
                || (permission == "motion" && api < 29)
            {
                return Err("Permission is unavailable on this Android version".into());
            }
            let permissions: &[&str] = match permission {
                "camera" => &["android.permission.CAMERA"],
                "microphone" => &["android.permission.RECORD_AUDIO"],
                "photos" if api >= 33 => &["android.permission.READ_MEDIA_IMAGES"],
                "photos" => &["android.permission.READ_EXTERNAL_STORAGE"],
                "contacts" => &[
                    "android.permission.READ_CONTACTS",
                    "android.permission.WRITE_CONTACTS",
                ],
                "calendar" => &[
                    "android.permission.READ_CALENDAR",
                    "android.permission.WRITE_CALENDAR",
                ],
                "location" => &[
                    "android.permission.ACCESS_COARSE_LOCATION",
                    "android.permission.ACCESS_FINE_LOCATION",
                ],
                "notifications" => &["android.permission.POST_NOTIFICATIONS"],
                "motion" => &["android.permission.ACTIVITY_RECOGNITION"],
                _ => return Err(invalid()),
            };
            for permission in permissions {
                invoke(&mut run, &["shell", "pm", decision, app, permission])?;
            }
        }
        "openUrl" => {
            if !exact_keys(control, &["type", "url"]) {
                return Err(invalid());
            }
            let url = safe_url(&control["url"]).ok_or_else(invalid)?;
            // adb joins shell arguments into a command, so quote for the device shell.
            let quoted = format!("'{}'", url.replace('\'', "'\\''"));
            invoke(
                &mut run,
                &[
                    "shell",
                    "am",
                    "start",
                    "-a",
                    "android.intent.action.VIEW",
                    "-d",
                    &quoted,
                ],
            )?;
        }
        "launchApp" => {
            if !exact_keys(control, &["type", "applicationId"]) {
                return Err(invalid());
            }
            let app = application_id(&control["applicationId"]).ok_or_else(invalid)?;
            invoke(
                &mut run,
                &[
                    "shell",
                    "monkey",
                    "-p",
                    app,
                    "-c",
                    "android.intent.category.LAUNCHER",
                    "1",
                ],
            )?;
        }
        "powerOff" => {
            if !exact_keys(control, &["type"]) {
                return Err(invalid());
            }
            invoke(&mut run, &["emu", "kill"])?;
        }
        _ => return Err(invalid()),
    }
    Ok(None)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn read_reports_only_observed_state() {
        let advertised = json!(["read"]);
        let result = execute(&json!({"type":"read"}), &advertised, |args| {
            let last = args.last().unwrap().as_str();
            Ok(match last {
                "night" => b"Night mode: yes".to_vec(),
                "font_scale" => b"1.15".to_vec(),
                "wifi_on" => b"1".to_vec(),
                _ => b"0".to_vec(),
            })
        })
        .unwrap();
        assert_eq!(
            result,
            Some(json!({
                "version":1, "appearance":"dark", "fontScale":1.15,
                "reduceMotion":true, "networkEnabled":true
            }))
        );
        let unknown = execute(&json!({"type":"read"}), &advertised, |_| {
            Ok(b"unknown".to_vec())
        })
        .unwrap();
        assert_eq!(unknown, Some(json!({"version":1})));
    }

    #[test]
    fn rejects_unadvertised_invalid_and_unsafe_controls_before_effects() {
        let advertised = json!(ACTIONS);
        let mut calls = 0;
        let mut record = |_: &[String]| {
            calls += 1;
            Ok(Vec::new())
        };
        for control in [
            json!({"type":"fold","angle":90}),
            json!({"type":"appearance","value":"dark","extra":true}),
            json!({"type":"openUrl","url":"file://private"}),
            json!({"type":"openUrl","url":"https://example.test/a\nid"}),
            json!({"type":"launchApp","applicationId":"com.example;id"}),
            json!({"type":"location","latitude":91,"longitude":0}),
            json!({"type":"permission","applicationId":"com.example","permission":"unknown","decision":"grant"}),
        ] {
            assert!(execute(&control, &advertised, &mut record).is_err());
        }
        assert!(
            execute(
                &json!({"type":"appearance","value":"dark"}),
                &json!(["read"]),
                &mut record
            )
            .is_err()
        );
        assert_eq!(calls, 0);
    }

    #[test]
    fn commands_match_android_and_quote_urls_for_the_device_shell() {
        let mut calls = Vec::new();
        let advertised = json!(ACTIONS);
        execute(
            &json!({"type":"orientation","value":"landscapeLeft"}),
            &advertised,
            |args| {
                calls.push(args.to_vec());
                Ok(Vec::new())
            },
        )
        .unwrap();
        assert_eq!(
            calls,
            vec![
                [
                    "shell",
                    "settings",
                    "put",
                    "system",
                    "accelerometer_rotation",
                    "1"
                ]
                .map(str::to_owned)
                .to_vec(),
                ["shell", "cmd", "window", "user-rotation", "free"]
                    .map(str::to_owned)
                    .to_vec(),
                ["emu", "sensor", "set", "acceleration", "9.81:0:0"]
                    .map(str::to_owned)
                    .to_vec(),
            ]
        );
        calls.clear();
        execute(
            &json!({"type":"openUrl","url":"https://example.test/a'b?x=$HOME"}),
            &advertised,
            |args| {
                calls.push(args.to_vec());
                Ok(Vec::new())
            },
        )
        .unwrap();
        assert_eq!(
            calls[0].last().unwrap(),
            "'https://example.test/a'\\''b?x=$HOME'"
        );
    }

    #[test]
    fn permissions_check_android_version_and_propagate_failures() {
        let control = json!({"type":"permission","applicationId":"com.example.app","permission":"notifications","decision":"grant"});
        let advertised = json!(ACTIONS);
        let mut calls = Vec::new();
        assert!(
            execute(&control, &advertised, |args| {
                calls.push(args.to_vec());
                Ok(b"32".to_vec())
            })
            .is_err()
        );
        assert_eq!(calls.len(), 1);
        assert!(
            execute(&control, &advertised, |args| {
                if args.last().is_some_and(|arg| arg == "ro.build.version.sdk") {
                    Ok(b"33".to_vec())
                } else {
                    Err("denied".into())
                }
            })
            .is_err()
        );
    }
}
