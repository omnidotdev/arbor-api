import { describeError } from "lib/idp/deletionTransaction";

/** How often a sweep runs unless told otherwise */
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Run background cleanup now and then on an interval, in process, on every
 * replica. A failed pass is logged and retried on the next tick, a tick never
 * starts while the previous pass still runs, and the timer never holds the
 * process open
 * @param name - Tag for its log lines
 * @param pass - One pass, answering what it did, or null for nothing
 * @returns A function that stops the sweep
 */
export const startSweep = (
  name: string,
  pass: () => Promise<string | null>,
  intervalMs: number = SWEEP_INTERVAL_MS,
): (() => void) => {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const done = await pass();
      if (done) console.info(`[${name}] ${done}`);
    } catch (err) {
      console.warn(`[${name}] Sweep failed:`, describeError(err));
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
};
