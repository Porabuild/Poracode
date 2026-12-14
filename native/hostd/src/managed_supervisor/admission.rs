//! Generation-local admission checks for private supervisor requests.
use tokio::sync::watch;

/// A request receiver is admitted only while its authenticated relay still
/// owns the watch sender. Dropping the relay future closes every outstanding
/// receiver, including jobs already moved to Tokio's blocking pool.
pub(super) fn is_open(receiver: &watch::Receiver<()>) -> bool {
    receiver.has_changed().is_ok()
}

#[cfg(test)]
mod tests {
    use super::is_open;

    #[test]
    fn generation_is_open_until_its_owner_is_dropped() {
        let (owner, receiver) = tokio::sync::watch::channel(());
        assert!(is_open(&receiver));
        drop(owner);
        assert!(!is_open(&receiver));
    }
}
