#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;
#[cfg(test)]
mod tests {
    use poracode_quality::round_trip;

    #[test]
    fn allocation_budget() {
        let _profiler = dhat::Profiler::builder().testing().build();
        let data = vec![42; 4096];
        for _ in 0..100 {
            round_trip(&data);
        }
        let stats = dhat::HeapStats::get();
        dhat::assert!(stats.total_blocks <= 101);
        dhat::assert!(stats.total_bytes <= 100 * 4200 + 4096);
    }
}
