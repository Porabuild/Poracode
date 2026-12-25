use loom::sync::{Arc, Mutex};
use loom::thread;

struct Execution {
    next: Mutex<usize>,
    queue: Mutex<Vec<usize>>,
}

impl Execution {
    fn write(&self, chunks: usize) -> bool {
        let mut next = self.next.lock().unwrap();
        let batch: Vec<_> = (*next..*next + chunks).collect();
        let mut queue = self.queue.lock().unwrap();
        if queue.len() + batch.len() > 2 {
            return false;
        }
        queue.extend(batch);
        *next += chunks;
        true
    }
}

#[test]
fn admission_preserves_order_and_failed_batches_do_not_consume_sequences() {
    let mut model = loom::model::Builder::new();
    model.preemption_bound = Some(2);
    model.check(|| {
        // Model the production lock order and commit-after-admission behavior.
        let execution = Arc::new(Execution {
            next: Mutex::new(1),
            queue: Mutex::new(Vec::new()),
        });
        let workers: Vec<_> = [2, 1]
            .into_iter()
            .map(|chunks| {
                let execution = Arc::clone(&execution);
                thread::spawn(move || {
                    let accepted = execution.write(chunks);
                    (chunks, accepted)
                })
            })
            .collect();
        let accepted: usize = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .filter_map(|(chunks, accepted)| accepted.then_some(chunks))
            .sum();
        let queue = execution.queue.lock().unwrap();
        assert_eq!(*queue, (1..=accepted).collect::<Vec<_>>());
        drop(queue);
        assert_eq!(*execution.next.lock().unwrap(), accepted + 1);
    });
}
