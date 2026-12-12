interface Job {
  lane: string;
  label: string;
  priority: boolean;
  run: () => Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * One line ("lane") per conversation. Jobs in a lane run one at a time, in order, so a chat is never
 * answered out of order and its CLI session is never used twice at once. Different lanes run side by
 * side, up to `maxParallel`. Priority jobs (the Owner's) go first and don't count against the limit,
 * so the Owner never waits behind team groups.
 */
export class LaneQueue {
  private readonly waiting: Job[] = [];
  private readonly running = new Map<string, string>();
  private normalRunning = 0;

  constructor(private readonly maxParallel = 2) {}

  /** Jobs waiting to start. */
  public size(): number {
    return this.waiting.length;
  }

  public isProcessing(): boolean {
    return this.running.size > 0;
  }

  /** Label of the job running in this lane, if any. */
  public runningIn(lane: string): string | undefined {
    return this.running.get(lane);
  }

  public enqueue(lane: string, label: string, run: () => Promise<void>, opts: { priority?: boolean } = {}): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.waiting.push({ lane, label, priority: Boolean(opts.priority), run, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    for (const priorityPass of [true, false]) {
      for (let i = 0; i < this.waiting.length; ) {
        const job = this.waiting[i];
        const free = !this.running.has(job.lane);
        const allowed = job.priority ? priorityPass : !priorityPass && this.normalRunning < this.maxParallel;
        if (free && allowed) {
          this.waiting.splice(i, 1);
          this.start(job);
        } else {
          i++;
        }
      }
    }
  }

  private start(job: Job): void {
    this.running.set(job.lane, job.label);
    if (!job.priority) this.normalRunning++;
    Promise.resolve()
      .then(job.run)
      .then(job.resolve, job.reject)
      .finally(() => {
        this.running.delete(job.lane);
        if (!job.priority) this.normalRunning--;
        this.pump();
      });
  }
}
