import { Events, useBus } from "../bus.js";
import { Logger } from "../logger.js";

// The live lambda stub waits this long for function.ack after its publish is accepted.
export const ACK_BUDGET_MS = 30_000;

export type TrackedInvocation = Events["function.invoked"] & {
  receivedAt: number;
  deadlineAt: number;
};

export interface WorkerError {
  errorType: string;
  errorMessage: string;
  trace: string[];
}

interface PollWaiter {
  generation: number;
  resolve: (invocation: TrackedInvocation) => void;
}

const held = new Map<string, TrackedInvocation>();
const inflight = new Map<string, TrackedInvocation>();
const waiting = new Map<string, PollWaiter>();
const pollGeneration = new Map<string, number>();
const pollingWaiters = new Map<string, Array<(generation: number) => void>>();
const failureWaiters = new Map<string, Array<(error: Error) => void>>();

export function workerError(
  message: string,
  errorType = "Error",
  trace: string[] = []
): WorkerError {
  return {
    errorType,
    errorMessage: message,
    trace,
  };
}

export function hold(evt: Events["function.invoked"]): TrackedInvocation {
  const receivedAt = Date.now();
  const tracked: TrackedInvocation = {
    ...evt,
    receivedAt,
    deadlineAt: receivedAt + evt.deadline,
  };
  held.set(evt.requestID, tracked);
  return tracked;
}

export function isHeld(invocation: TrackedInvocation) {
  return held.get(invocation.requestID) === invocation;
}

export function expiryReason(invocation: TrackedInvocation) {
  const now = Date.now();
  if (now >= invocation.deadlineAt) {
    return "Lambda deadline passed before the local handler started";
  }
  if (now - invocation.receivedAt >= ACK_BUDGET_MS) {
    return "Live lambda acknowledgement budget elapsed";
  }
  return undefined;
}

export function currentGeneration(functionID: string) {
  return pollGeneration.get(functionID) ?? 0;
}

export function discardPoll(functionID: string) {
  waiting.delete(functionID);
}

export function whenPollingAfter(functionID: string, generation: number) {
  const current = waiting.get(functionID);
  if (current && current.generation > generation) {
    return Promise.resolve(current.generation);
  }
  return new Promise<number>((resolve) => {
    const list = pollingWaiters.get(functionID) ?? [];
    list.push(resolve);
    pollingWaiters.set(functionID, list);
  });
}

export function pull(functionID: string) {
  const generation = (pollGeneration.get(functionID) ?? 0) + 1;
  pollGeneration.set(functionID, generation);
  Logger.debug("Worker", functionID, "is waiting for next invocation");
  return new Promise<TrackedInvocation>((resolve) => {
    waiting.set(functionID, { generation, resolve });
    const list = pollingWaiters.get(functionID);
    pollingWaiters.delete(functionID);
    if (!list) return;
    for (const notify of list) notify(generation);
  });
}

// Ack and hand the event to the polling worker in the same turn. The user's
// handler does not run until the runtime API response is sent.
export function deliver(invocation: TrackedInvocation) {
  if (held.get(invocation.requestID) !== invocation) return false;
  const reason = expiryReason(invocation);
  if (reason) {
    failHeld(invocation, workerError(reason));
    return false;
  }
  const waiter = waiting.get(invocation.functionID);
  if (!waiter) return false;
  useBus().publish("function.ack", {
    workerID: invocation.workerID,
    functionID: invocation.functionID,
    requestID: invocation.requestID,
  });
  waiting.delete(invocation.functionID);
  held.delete(invocation.requestID);
  inflight.set(invocation.requestID, invocation);
  waiter.resolve(invocation);
  return true;
}

export function complete(requestID: string) {
  const invocation = inflight.get(requestID);
  if (!invocation) return;
  inflight.delete(requestID);
  return invocation;
}

export function failHeld(invocation: TrackedInvocation, error: WorkerError) {
  if (held.get(invocation.requestID) !== invocation) return;
  held.delete(invocation.requestID);
  publishError(invocation, error);
}

export function failInflight(
  invocation: TrackedInvocation,
  error: WorkerError
) {
  if (inflight.get(invocation.requestID) !== invocation) return;
  inflight.delete(invocation.requestID);
  publishError(invocation, error);
}

export function failFunction(functionID: string, error: WorkerError) {
  for (const invocation of [...held.values()]) {
    if (invocation.functionID !== functionID) continue;
    held.delete(invocation.requestID);
    publishError(invocation, error);
  }
  for (const invocation of [...inflight.values()]) {
    if (invocation.functionID !== functionID) continue;
    inflight.delete(invocation.requestID);
    publishError(invocation, error);
  }
  waiting.delete(functionID);
  const rejects = failureWaiters.get(functionID) ?? [];
  failureWaiters.delete(functionID);
  const reason = new Error(error.errorMessage);
  for (const reject of rejects) reject(reason);
}

export function watchFailure(functionID: string) {
  let rejectFn: (error: Error) => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    rejectFn = reject;
  });
  const list = failureWaiters.get(functionID) ?? [];
  list.push(rejectFn);
  failureWaiters.set(functionID, list);
  return {
    promise,
    cancel() {
      const current = failureWaiters.get(functionID);
      if (!current) return;
      const next = current.filter((item) => item !== rejectFn);
      if (next.length === 0) failureWaiters.delete(functionID);
      else failureWaiters.set(functionID, next);
    },
  };
}

function publishError(invocation: TrackedInvocation, error: WorkerError) {
  Logger.debug(
    "Failing live invoke",
    invocation.functionID,
    invocation.requestID,
    error.errorMessage
  );
  useBus().publish("function.error", {
    workerID: invocation.workerID,
    functionID: invocation.functionID,
    requestID: invocation.requestID,
    errorType: error.errorType,
    errorMessage: error.errorMessage,
    trace: error.trace,
  });
}
