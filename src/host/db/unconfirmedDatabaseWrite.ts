/** A write was submitted but the host could not verify its commit receipt. */
export class UnconfirmedDatabaseWrite extends Error {
  constructor(cause: unknown) {
    super("The native database write could not be confirmed.", { cause });
  }
}
