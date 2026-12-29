use crate::{Run, Totals, json_lines};
use poracode_supervisor::{
    ProviderClass, ProviderRuntimeDispatcher, RuntimeEventBuffer, RuntimeLane,
};
use std::io;

fn drain(buffer: &RuntimeEventBuffer, out: &mut Totals) -> Run<()> {
    for batch in buffer.drain_ready(1000, 1 << 20) {
        out.sample(batch.thread_id().as_bytes());
        for item in batch.events() {
            out.mix(item.seq());
            out.mix(item.estimated_bytes() as u64);
            out.sample(
                item.event()["delta"]
                    .as_str()
                    .ok_or("missing delta")?
                    .as_bytes(),
            );
            out.items += 1;
        }
        out.bytes += batch.estimated_bytes() as u64;
    }
    if !buffer.is_empty() {
        return Err("pending events".into());
    }
    Ok(())
}

pub fn route(mut input: &[u8], passes: usize, mode: &str) -> Run<Totals> {
    let root = json_lines::read_single_message(
        &mut input,
        io::Error::from(io::ErrorKind::UnexpectedEof),
        |_, error| io::Error::other(error),
    )?
    .ok_or("missing fixture")?;
    let dispatcher = ProviderRuntimeDispatcher::from_manifests_json(
        root["manifests"].as_str().ok_or("missing manifests")?,
    )?;
    let targets: Vec<String> = serde_json::from_value(root["targets"].clone())?;
    let events = root["events"].as_array().ok_or("missing events")?;
    if targets.len() != 64 || events.len() != 64 {
        return Err("expected 64 threads".into());
    }
    let mut out = Totals::default();
    let subscriptions = match mode {
        "dispatch" => 0,
        "ring" => 1,
        _ => 4,
    };
    let buffers: Vec<_> = (0..subscriptions)
        .map(|_| RuntimeEventBuffer::default())
        .collect();
    for round in 0..passes {
        for index in 0..1000 {
            let slot = (round * 1000 + index) % 64;
            let name = &targets[slot];
            if mode != "ring" {
                let plan = dispatcher.resolve(name)?;
                out.sample(plan.provider_id.as_bytes());
                out.sample(
                    plan.instance_id
                        .as_deref()
                        .ok_or("missing instance")?
                        .as_bytes(),
                );
                out.mix(match plan.class {
                    ProviderClass::Class1Acp => 1,
                    ProviderClass::Class2Native => 2,
                    ProviderClass::Class3NodeSidecar => 3,
                });
                out.mix(match plan.lane {
                    RuntimeLane::Acp => 1,
                    RuntimeLane::NodeSidecar => 3,
                    _ => 2,
                });
                if let Some(manifest) = plan.manifest {
                    out.sample(manifest.display_name.as_bytes());
                }
            }
            if mode == "dispatch" {
                out.items += 1;
            }
            for buffer in &buffers {
                let mut event = events[slot].clone();
                buffer.enqueue(name, &mut event)?;
                if !event.is_null() {
                    return Err("event not consumed".into());
                }
            }
        }
        for buffer in &buffers {
            drain(buffer, &mut out)?;
        }
    }
    Ok(out)
}
