import fs from "fs/promises";
import path from "path";
import { Logger } from "../logger.js";
import { useProject } from "../project.js";

export const PREBUILD_RECENCY_MS = 5 * 24 * 60 * 60 * 1000;
const WRITE_DELAY_MS = 1000;
const FILE_NAME = "dev-invocations.json";

export type DevInvocations = Record<string, number>;

export function recentInvocationIds(
  records: DevInvocations,
  now: number,
  maxAge = PREBUILD_RECENCY_MS
) {
  const ids = new Set<string>();
  for (const [id, at] of Object.entries(records)) {
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    if (now - at <= maxAge) ids.add(id);
  }
  return ids;
}

export function pruneInvocations(
  records: DevInvocations,
  now: number,
  maxAge = PREBUILD_RECENCY_MS
): DevInvocations {
  const next: DevInvocations = {};
  for (const id of recentInvocationIds(records, now, maxAge)) {
    next[id] = records[id];
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseInvocations(text: string): DevInvocations {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const records: DevInvocations = {};
  for (const [id, at] of Object.entries(parsed)) {
    if (typeof at === "number" && Number.isFinite(at)) records[id] = at;
  }
  return records;
}

let records: DevInvocations | undefined;
let loading: Promise<DevInvocations> | undefined;
let writeTimer: ReturnType<typeof setTimeout> | undefined;
let writing = false;
let dirty = false;

function filePath() {
  return path.join(useProject().paths.out, FILE_NAME);
}

function load(): Promise<DevInvocations> {
  if (records) return Promise.resolve(records);
  if (loading) return loading;
  loading = fs
    .readFile(filePath(), "utf8")
    .then((text) => {
      records = pruneInvocations(parseInvocations(text), Date.now());
      return records;
    })
    .catch(() => {
      records = {};
      return records;
    });
  return loading;
}

function scheduleWrite() {
  dirty = true;
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = undefined;
    void flush();
  }, WRITE_DELAY_MS);
}

async function flush() {
  if (writing || !records) {
    if (dirty) scheduleWrite();
    return;
  }
  writing = true;
  dirty = false;
  const snapshot = pruneInvocations(records, Date.now());
  try {
    const dest = filePath();
    await fs.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snapshot));
    await fs.rename(tmp, dest);
  } catch (err) {
    dirty = true;
    Logger.debug("Failed to write dev invocations", err);
  } finally {
    writing = false;
    if (dirty) scheduleWrite();
  }
}

export async function recentInvokedFunctionIds() {
  const current = await load();
  return recentInvocationIds(current, Date.now());
}

export function noteDevInvocation(functionID: string) {
  const now = Date.now();
  void load()
    .then((current) => {
      current[functionID] = now;
      for (const [id, at] of Object.entries(current)) {
        if (now - at > PREBUILD_RECENCY_MS) delete current[id];
      }
      scheduleWrite();
    })
    .catch((err) => {
      Logger.debug("Failed to record dev invocation", functionID, err);
    });
}
