use super::{OneShotProvider, OneShotRun, TitleModel};

pub(super) const PROVIDER: OneShotProvider = OneShotProvider {
    default_model: None,
    title: Some(TitleModel {
        model: "opencode/big-pickle",
        effort: "",
    }),
    implicit_model: false,
    effort: true,
    fast: false,
    variant_controls: false,
    text_only: true,
    read_only_workspace: false,
    resume: None,
    detached: false,
    retries_any_failure: true,
    run: OneShotRun::Server(super::super::opencode::generate_once),
};
