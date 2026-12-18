import { useBus } from "../bus.js";
import { Logger } from "../logger.js";
// The live lambda stub waits this long for function.ack after its publish is accepted.
export const ACK_BUDGET_MS = 30_000;
const held = new Map();
const inflight = new Map();
const waiting = new Map();
const pollGeneration = new Map();
const pollingWaiters = new Map();
const failureWaiters = new Map();
export function workerError(message, errorType = "Error", trace = []) {
    return {
        errorType,
        errorMessage: message,
        trace,
    };
}
export function hold(evt) {
    const receivedAt = Date.now();
    const tracked = {
        ...evt,
        receivedAt,
        deadlineAt: receivedAt + evt.deadline,
    };
    held.set(evt.requestID, tracked);
    return tracked;
}
export function isHeld(invocation) {
    return held.get(invocation.requestID) === invocation;
}
export function expiryReason(invocation) {
    const now = Date.now();
    if (now >= invocation.deadlineAt) {
        return "Lambda deadline passed before the local handler started";
    }
    if (now - invocation.receivedAt >= ACK_BUDGET_MS) {
        return "Live lambda acknowledgement budget elapsed";
    }
    return undefined;
}
export function currentGeneration(functionID) {
    return pollGeneration.get(functionID) ?? 0;
}
export function discardPoll(functionID) {
    waiting.delete(functionID);
}
export function whenPollingAfter(functionID, generation) {
    const current = waiting.get(functionID);
    if (current && current.generation > generation) {
        return Promise.resolve(current.generation);
    }
    return new Promise((resolve) => {
        const list = pollingWaiters.get(functionID) ?? [];
        list.push(resolve);
        pollingWaiters.set(functionID, list);
    });
}
export function pull(functionID) {
    const generation = (pollGeneration.get(functionID) ?? 0) + 1;
    pollGeneration.set(functionID, generation);
    Logger.debug("Worker", functionID, "is waiting for next invocation");
    return new Promise((resolve) => {
        waiting.set(functionID, { generation, resolve });
        const list = pollingWaiters.get(functionID);
        pollingWaiters.delete(functionID);
        if (!list)
            return;
        for (const notify of list)
            notify(generation);
    });
}
// Ack and hand the event to the polling worker in the same turn. The user's
// handler does not run until the runtime API response is sent.
export function deliver(invocation) {
    if (held.get(invocation.requestID) !== invocation)
        return false;
    const reason = expiryReason(invocation);
    if (reason) {
        failHeld(invocation, workerError(reason));
        return false;
    }
    const waiter = waiting.get(invocation.functionID);
    if (!waiter)
        return false;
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
export function complete(requestID) {
    const invocation = inflight.get(requestID);
    if (!invocation)
        return;
    inflight.delete(requestID);
    return invocation;
}
export function failHeld(invocation, error) {
    if (held.get(invocation.requestID) !== invocation)
        return;
    held.delete(invocation.requestID);
    publishError(invocation, error);
}
export function failInflight(invocation, error) {
    if (inflight.get(invocation.requestID) !== invocation)
        return;
    inflight.delete(invocation.requestID);
    publishError(invocation, error);
}
export function failFunction(functionID, error) {
    for (const invocation of [...held.values()]) {
        if (invocation.functionID !== functionID)
            continue;
        held.delete(invocation.requestID);
        publishError(invocation, error);
    }
    for (const invocation of [...inflight.values()]) {
        if (invocation.functionID !== functionID)
            continue;
        inflight.delete(invocation.requestID);
        publishError(invocation, error);
    }
    waiting.delete(functionID);
    const rejects = failureWaiters.get(functionID) ?? [];
    failureWaiters.delete(functionID);
    const reason = new Error(error.errorMessage);
    for (const reject of rejects)
        reject(reason);
}
export function watchFailure(functionID) {
    let rejectFn = () => { };
    const promise = new Promise((_, reject) => {
        rejectFn = reject;
    });
    const list = failureWaiters.get(functionID) ?? [];
    list.push(rejectFn);
    failureWaiters.set(functionID, list);
    return {
        promise,
        cancel() {
            const current = failureWaiters.get(functionID);
            if (!current)
                return;
            const next = current.filter((item) => item !== rejectFn);
            if (next.length === 0)
                failureWaiters.delete(functionID);
            else
                failureWaiters.set(functionID, next);
        },
    };
}
function publishError(invocation, error) {
    Logger.debug("Failing live invoke", invocation.functionID, invocation.requestID, error.errorMessage);
    useBus().publish("function.error", {
        workerID: invocation.workerID,
        functionID: invocation.functionID,
        requestID: invocation.requestID,
        errorType: error.errorType,
        errorMessage: error.errorMessage,
        trace: error.trace,
    });
}
