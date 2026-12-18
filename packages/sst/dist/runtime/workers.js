import { useBus } from "../bus.js";
import { useFunctions } from "../constructs/Function.js";
import { Logger } from "../logger.js";
import { Semaphore } from "../util/semaphore.js";
import { lazy } from "../util/lazy.js";
import { useFunctionBuilder, useRuntimeHandlers } from "./handlers.js";
import { ACK_BUDGET_MS, currentGeneration, deliver, discardPoll, expiryReason, failFunction, failHeld, hold, isHeld, watchFailure, whenPollingAfter, workerError, } from "./invocations.js";
import { noteDevInvocation } from "./devInvocations.js";
import { useRuntimeServerConfig } from "./server.js";
const IMPORT_SLOTS = 4;
export const useRuntimeWorkers = lazy(async () => {
    const workers = new Map();
    const starting = new Map();
    const epochs = new Map();
    const restarting = new Set();
    const lastRequestId = new Map();
    const tails = new Map();
    const importSlots = new Semaphore(IMPORT_SLOTS);
    const bus = useBus();
    const handlers = useRuntimeHandlers();
    const builder = useFunctionBuilder();
    const server = await useRuntimeServerConfig();
    function stringEnv(env) {
        const result = {};
        for (const [key, value] of Object.entries(env)) {
            if (typeof value === "string")
                result[key] = value;
        }
        return result;
    }
    function beginWorker(functionID, env, requestID) {
        if (workers.has(functionID))
            return Promise.resolve();
        const current = starting.get(functionID);
        if (current)
            return current;
        const pending = startOnce(functionID, env, requestID).finally(() => {
            if (starting.get(functionID) === pending)
                starting.delete(functionID);
        });
        starting.set(functionID, pending);
        return pending;
    }
    async function startOnce(functionID, env, requestID) {
        const epoch = (epochs.get(functionID) ?? 0) + 1;
        epochs.set(functionID, epoch);
        const props = useFunctions().fromID(functionID);
        if (!props?.runtime) {
            throw new Error("Function is not registered for live development");
        }
        const handler = handlers.for(props.runtime);
        const build = await builder.artifact(functionID);
        if (epochs.get(functionID) !== epoch)
            return;
        if (!build)
            throw new Error("Function build failed");
        const unlock = await importSlots.lock();
        try {
            if (epochs.get(functionID) !== epoch)
                return;
            workers.set(functionID, { workerID: functionID, functionID, env });
            if (requestID)
                lastRequestId.set(functionID, requestID);
            discardPoll(functionID);
            const seen = currentGeneration(functionID);
            const failure = watchFailure(functionID);
            const polling = whenPollingAfter(functionID, seen);
            const started = handler
                .startWorker({
                ...build,
                workerID: functionID,
                functionID,
                environment: env,
                url: `${server.url}/${functionID}/${server.API_VERSION}`,
                runtime: props.runtime,
            })
                .catch((err) => {
                if (epochs.get(functionID) !== epoch)
                    return;
                const message = err instanceof Error ? err.message : String(err);
                failFunction(functionID, workerError(message));
            });
            try {
                await Promise.race([polling, failure.promise]);
                void started;
                if (epochs.get(functionID) !== epoch)
                    return;
                bus.publish("worker.started", { workerID: functionID, functionID });
            }
            catch (err) {
                if (epochs.get(functionID) !== epoch)
                    return;
                workers.delete(functionID);
                throw err instanceof Error
                    ? err
                    : new Error("Worker exited before it started polling");
            }
            finally {
                failure.cancel();
            }
        }
        finally {
            unlock();
        }
    }
    async function waitForPoll(functionID, seen, tracked) {
        const remaining = Math.min(tracked.receivedAt + ACK_BUDGET_MS - Date.now(), tracked.deadlineAt - Date.now());
        if (remaining <= 0)
            return undefined;
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve(undefined), remaining);
        });
        const generation = await Promise.race([
            whenPollingAfter(functionID, seen),
            timeout,
        ]);
        if (timer)
            clearTimeout(timer);
        return generation;
    }
    async function handleInvocation(evt) {
        const tracked = hold(evt);
        try {
            await beginWorker(evt.functionID, stringEnv(evt.env), evt.requestID);
            let seen = 0;
            while (isHeld(tracked)) {
                const generation = await waitForPoll(evt.functionID, seen, tracked);
                if (!isHeld(tracked))
                    return;
                if (generation === undefined) {
                    const reason = expiryReason(tracked) ??
                        "Live lambda acknowledgement budget elapsed";
                    failHeld(tracked, workerError(reason));
                    return;
                }
                seen = generation;
                if (deliver(tracked)) {
                    lastRequestId.set(evt.functionID, evt.requestID);
                    return;
                }
            }
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            failHeld(tracked, workerError(message));
        }
    }
    handlers.subscribe("function.build.success", async (evt) => {
        const functionID = evt.properties.functionID;
        const worker = workers.get(functionID);
        if (!worker)
            return;
        epochs.set(functionID, (epochs.get(functionID) ?? 0) + 1);
        failFunction(functionID, workerError("Function was rebuilt"));
        const env = worker.env;
        workers.delete(functionID);
        starting.delete(functionID);
        const props = useFunctions().fromID(functionID);
        const runtime = props?.runtime ? handlers.for(props.runtime) : undefined;
        restarting.add(functionID);
        try {
            await runtime?.stopWorker(functionID);
        }
        finally {
            restarting.delete(functionID);
        }
        bus.publish("worker.stopped", { workerID: functionID, functionID });
        void beginWorker(functionID, env, lastRequestId.get(functionID) ?? "").catch((err) => {
            Logger.debug("Failed to restart worker", functionID, err);
        });
    });
    handlers.subscribe("function.build.failed", async (evt) => {
        const message = evt.properties.errors.join("\n") || "Function build failed";
        failFunction(evt.properties.functionID, workerError(message));
    });
    bus.subscribe("function.invoked", (evt) => {
        const functionID = evt.properties.functionID;
        noteDevInvocation(functionID);
        const prev = tails.get(functionID) ?? Promise.resolve();
        const run = prev
            .catch(() => undefined)
            .then(() => handleInvocation(evt.properties));
        tails.set(functionID, run);
    });
    return {
        fromID(workerID) {
            return workers.get(workerID);
        },
        getCurrentRequestID(workerID) {
            return lastRequestId.get(workerID);
        },
        stdout(workerID, message) {
            const worker = workers.get(workerID);
            if (!worker)
                return;
            bus.publish("worker.stdout", {
                ...worker,
                message: message.trim(),
                requestID: lastRequestId.get(workerID) ?? "",
            });
        },
        exited(workerID) {
            if (restarting.has(workerID))
                return;
            const existing = workers.get(workerID);
            if (!existing)
                return;
            epochs.set(workerID, (epochs.get(workerID) ?? 0) + 1);
            workers.delete(workerID);
            starting.delete(workerID);
            failFunction(workerID, workerError("Worker exited"));
            bus.publish("worker.exited", {
                workerID,
                functionID: existing.functionID,
            });
        },
        subscribe: bus.forward("worker.started", "worker.stopped", "worker.exited", "worker.stdout"),
    };
});
