export class LoopbackIntakeStartup {
  private generation = 0;
  private pending: Promise<void> | null = null;

  constructor(private readonly onSettled?: () => void) {}

  isPending(): boolean {
    return this.pending !== null;
  }

  invalidate(): void {
    const hadPending = this.pending !== null;
    this.generation += 1;
    this.pending = null;
    if (hadPending) this.onSettled?.();
  }

  run(operation: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    if (this.pending) return this.pending;
    const generation = this.generation;
    const isCurrent = () => this.generation === generation;
    const pending = Promise.resolve()
      .then(() => operation(isCurrent))
      .then(
        () => {
          if (this.pending === pending) {
            this.pending = null;
            this.onSettled?.();
          }
        },
        (error: unknown) => {
          if (this.pending === pending) {
            this.pending = null;
            this.onSettled?.();
          }
          console.error(error);
        },
      );
    this.pending = pending;
    return pending;
  }
}
