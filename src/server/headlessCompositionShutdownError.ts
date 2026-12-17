/** Partial construction failed and its runtime could not confirm shutdown. */
export class HeadlessCompositionShutdownError extends AggregateError {
  constructor(errors: unknown[]) {
    super(
      errors,
      "Headless startup failed and runtime shutdown is unconfirmed; ownership is retained.",
    );
  }
}
