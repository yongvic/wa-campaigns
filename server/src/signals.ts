/** Wake-up channel between the API (something changed) and the idle worker. */
let waiters: Array<() => void> = [];

export function wakeWorker(): void {
  const current = waiters;
  waiters = [];
  for (const resolve of current) resolve();
}

/** Resolves after `ms`, or earlier when wakeWorker() is called. */
export function waitForWake(ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      waiters = waiters.filter(w => w !== done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiters.push(done);
  });
}
