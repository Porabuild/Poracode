use criterion::{Criterion, criterion_group, criterion_main};
use poracode_quality::round_trip;

fn framing(c: &mut Criterion) {
    for size in [4096, 65536] {
        let data = vec![42; size];
        c.bench_function(&format!("pty_round_trip_{size}"), |b| {
            b.iter(|| round_trip(&data))
        });
    }
}

criterion_group!(benches, framing);
criterion_main!(benches);
