export class TabActionLock {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(threadId, nextTail);

    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.tails.get(threadId) === nextTail) {
        this.tails.delete(threadId);
      }
    }
  }
}
