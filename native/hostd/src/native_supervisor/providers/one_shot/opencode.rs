use super::{OneShotProvider, OneShotRun};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    default_model: None,
    title: None,
    implicit_model: false,
    effort: true,
    fast: false,
    text_only: true,
    resume: None,
    detached: false,
    run: OneShotRun::Server(super::super::opencode::generate_once),
};
