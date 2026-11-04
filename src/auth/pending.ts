/** Share a credential check across concurrent requests with the same header. */
export class PendingChecks<T> {
  private pending = new Map<string, Promise<T>>();

  run(key: string, check: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const result = Promise.resolve().then(check).finally(() => this.pending.delete(key));
    this.pending.set(key, result);
    return result;
  }
}
