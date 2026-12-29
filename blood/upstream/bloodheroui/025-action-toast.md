# Give the body of a toast an independent action

[Porabuild/BloodHeroUI](https://github.com/Porabuild/BloodHeroUI/tree/9ba142db506c52d034abbe92f3d2b79d4418cfe3) · `UPSTREAM(bloodheroui/action-toast)`

Version `0.2.0` · Platforms Blood Desktop and Wasm · Status API gap

## Root cause

[`toast`](https://github.com/Porabuild/BloodHeroUI/blob/9ba142db506c52d034abbe92f3d2b79d4418cfe3/packages/components/overlays/toast.blood) labels the whole row read-only with the title. It accepts a dismiss message and provides no distinct body action. Attaching a second input handler to that row cannot provide a separate named button for opening the target.

## Minimal repro

Emit a card with title `Thread`, detail `Finished · Repo` and dismiss message 2. Try to reach the message body with Tab and activate it with Enter to send message 1. Only the close action has an accessible button.

## Proposed fix

[The patch](025-action-toast.patch) adds an opt-in `action_toast` with a separate body label and activation message. Keep `toast` and `toast_region` source-compatible. The body press must not intercept the built-in close control.

## Poracode workarounds

<!-- sites -->

- [`packages/ui_app/dialog_controls.blood`](../../packages/ui_app/dialog_controls.blood) — Give a toast body its own named, keyboard-accessible press target.

<!-- /sites -->

## Cleanup and verification

Run the [guard](action-toast-repro.blood) on the patched package with `python3 blood/upstream/exercise_hero.py`. Replace the local adapter with `hero.action_toast` on upgrade. Verify the live notification body, independent dismissal and expiry in `packages/ui_app/notices_tests.blood`, then remove the marker and proposal.
