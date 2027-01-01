export interface JobOptions {
  priority?: 'high' | 'normal' | 'low';
  delay?: number;
  attempts?: number;
  backoff?: { type: 'exponential' | 'fixed'; delay: number };
}

export interface Job<T = unknown> {
  id: string;
  name: string;
  data: T;
  status: 'waiting' | 'active' | 'completed' | 'failed';
  /** 1-based delivery attempt of this run of the handler, when the runtime reports it. */
  attempt?: number;
  /** Deliveries the queue makes before the job lands in its failed set / DLQ, when known. */
  maxAttempts?: number;
}

export interface QueueProvider {
  /** Static routing check for runtimes with explicitly provisioned queues. */
  supportsQueue?(queueName: string): boolean;
  enqueue<T>(queueName: string, jobName: string, data: T, options?: JobOptions): Promise<string>;
  process<T>(queueName: string, handler: (job: Job<T>) => Promise<void>): void;
  getStatus(queueName: string, jobId: string): Promise<Job | null>;
  /**
   * Whether the queue answers, without adding a job. `false` or a rejection
   * means it does not. Absent when the runtime has no way to tell.
   */
  ping?(): Promise<boolean>;
}
