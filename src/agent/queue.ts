export class SequentialQueue {
  private readonly items: Array<{
    label: string;
    run: () => Promise<void>;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];
  private active = false;

  public size(): number {
    return this.items.length;
  }

  public isProcessing(): boolean {
    return this.active;
  }

  public enqueue(label: string, run: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.items.push({ label, run, resolve, reject });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      while (this.items.length > 0) {
        const next = this.items.shift()!;
        try {
          await next.run();
          next.resolve();
        } catch (err) {
          next.reject(err);
        }
      }
    } finally {
      this.active = false;
    }
  }
}
