import crypto from "crypto";
import { createRequire } from "module";
import fs from "fs";
import fsPromises from "fs/promises";
import path from "path";
import type { Metafile } from "esbuild";

export const DEV_BUILD_CACHE_FILE = ".sst-dev-build.json";

export interface FileStamp {
  mtimeNs: string;
  size: number;
}

export interface DevBuildCache {
  key: string;
  handler: string;
  sourcemap?: string;
  metafile: Metafile;
  files: Record<string, FileStamp>;
}

export function devBuildCacheKey(identity: unknown) {
  return crypto.createHash("sha256").update(stableStringify(identity)).digest("hex");
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function containsFunction(value: unknown): boolean {
  if (typeof value === "function") return true;
  if (!value || typeof value !== "object") return false;
  for (const child of Object.values(value)) {
    if (containsFunction(child)) return true;
  }
  return false;
}

export function fingerprintMatches(
  recorded: Record<string, FileStamp>,
  current: Record<string, FileStamp>
) {
  const keys = Object.keys(recorded);
  if (keys.length !== Object.keys(current).length) return false;
  for (const key of keys) {
    const next = current[key];
    const prev = recorded[key];
    if (!next || next.mtimeNs !== prev.mtimeNs || next.size !== prev.size) {
      return false;
    }
  }
  return true;
}

export function metafilePaths(
  files: Record<string, unknown>,
  root: string
) {
  return Object.keys(files).map((file) =>
    path.isAbsolute(file) ? file : path.resolve(root, file)
  );
}

export async function stampFiles(
  files: readonly string[],
  read: (file: string) => Promise<FileStamp | null>
) {
  const stamps: Record<string, FileStamp> = {};
  const unique = [...new Set(files)];
  const results = await Promise.all(
    unique.map(async (file) => ({ file, stamp: await read(file) }))
  );
  for (const { file, stamp } of results) {
    if (!stamp) return undefined;
    stamps[file] = stamp;
  }
  return stamps;
}

export function parseTsconfigExtends(source: string) {
  const match = source.match(/"extends"\s*:\s*(\[[\s\S]*?\]|"[^"]+")/);
  if (!match) return [];
  const value = match[1];
  if (value.startsWith("[")) {
    return [...value.matchAll(/"([^"]+)"/g)].map((item) => item[1]);
  }
  return [value.slice(1, -1)];
}

export function resolveTsconfigExtends(fromFile: string, spec: string) {
  if (spec.startsWith(".") || path.isAbsolute(spec)) {
    const resolved = path.resolve(path.dirname(fromFile), spec);
    if (resolved.endsWith(".json")) return resolved;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return path.join(resolved, "tsconfig.json");
    }
    return `${resolved}.json`;
  }
  const req = createRequire(fromFile);
  try {
    const pkgJsonPath = req.resolve(`${spec}/package.json`);
    const dir = path.dirname(pkgJsonPath);
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      tsconfig?: string;
    };
    if (typeof pkg.tsconfig === "string") return path.resolve(dir, pkg.tsconfig);
    return path.join(dir, "tsconfig.json");
  } catch {
    try {
      const resolved = req.resolve(spec);
      return resolved.endsWith(".json") ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
}

// esbuild reads tsconfig.json (and its extends chain) while bundling, but does
// not list those files in the metafile. Track them or a tsconfig edit is ignored.
export async function collectTsconfigFiles(
  entryDir: string,
  projectRoot: string,
  explicit: string | undefined
) {
  const start = explicit
    ? path.isAbsolute(explicit)
      ? explicit
      : path.resolve(projectRoot, explicit)
    : await nearestTsconfig(entryDir, projectRoot);
  if (!start) return [];
  const found: string[] = [];
  const pending = [start];
  const seen = new Set<string>();
  while (pending.length > 0 && found.length < 16) {
    const file = path.resolve(pending.pop()!);
    if (seen.has(file)) continue;
    seen.add(file);
    found.push(file);
    let text: string;
    try {
      text = await fsPromises.readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of parseTsconfigExtends(text)) {
      const next = resolveTsconfigExtends(file, spec);
      if (next) pending.push(next);
    }
  }
  return found;
}

async function nearestTsconfig(dir: string, projectRoot: string) {
  let current = path.resolve(dir);
  const root = path.resolve(projectRoot);
  while (true) {
    const candidate = path.join(current, "tsconfig.json");
    try {
      await fsPromises.stat(candidate);
      return candidate;
    } catch {
      if (current === root || current === path.dirname(current)) return undefined;
      current = path.dirname(current);
    }
  }
}

export function isDevBuildCache(value: unknown): value is DevBuildCache {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.key !== "string" || typeof record.handler !== "string") {
    return false;
  }
  if (!record.metafile || typeof record.metafile !== "object") return false;
  if (!record.files || typeof record.files !== "object") return false;
  if (record.sourcemap !== undefined && typeof record.sourcemap !== "string") {
    return false;
  }
  return true;
}

export async function readDevBuildCache(file: string) {
  try {
    const parsed = JSON.parse(await fsPromises.readFile(file, "utf8")) as unknown;
    return isDevBuildCache(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
