import crypto from "crypto";
import { createRequire } from "module";
import fs from "fs";
import fsPromises from "fs/promises";
import path from "path";
export const DEV_BUILD_CACHE_FILE = ".sst-dev-build.json";
export function devBuildCacheKey(identity) {
    return crypto.createHash("sha256").update(stableStringify(identity)).digest("hex");
}
export function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map((item) => stableStringify(item)).join(",")}]`;
    }
    if (value && typeof value === "object") {
        const entries = Object.entries(value)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        return `{${entries
            .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}
export function containsFunction(value) {
    if (typeof value === "function")
        return true;
    if (!value || typeof value !== "object")
        return false;
    for (const child of Object.values(value)) {
        if (containsFunction(child))
            return true;
    }
    return false;
}
export function fingerprintMatches(recorded, current) {
    const keys = Object.keys(recorded);
    if (keys.length !== Object.keys(current).length)
        return false;
    for (const key of keys) {
        const next = current[key];
        const prev = recorded[key];
        if (!next || next.mtimeNs !== prev.mtimeNs || next.size !== prev.size) {
            return false;
        }
    }
    return true;
}
export function metafilePaths(files, root) {
    return Object.keys(files).map((file) => path.isAbsolute(file) ? file : path.resolve(root, file));
}
export async function stampFiles(files, read) {
    const stamps = {};
    const unique = [...new Set(files)];
    const results = await Promise.all(unique.map(async (file) => ({ file, stamp: await read(file) })));
    for (const { file, stamp } of results) {
        if (!stamp)
            return undefined;
        stamps[file] = stamp;
    }
    return stamps;
}
export function parseTsconfigExtends(source) {
    const match = source.match(/"extends"\s*:\s*(\[[\s\S]*?\]|"[^"]+")/);
    if (!match)
        return [];
    const value = match[1];
    if (value.startsWith("[")) {
        return [...value.matchAll(/"([^"]+)"/g)].map((item) => item[1]);
    }
    return [value.slice(1, -1)];
}
export function resolveTsconfigExtends(fromFile, spec) {
    if (spec.startsWith(".") || path.isAbsolute(spec)) {
        const resolved = path.resolve(path.dirname(fromFile), spec);
        if (resolved.endsWith(".json"))
            return resolved;
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
            return path.join(resolved, "tsconfig.json");
        }
        return `${resolved}.json`;
    }
    const req = createRequire(fromFile);
    try {
        const pkgJsonPath = req.resolve(`${spec}/package.json`);
        const dir = path.dirname(pkgJsonPath);
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
        if (typeof pkg.tsconfig === "string")
            return path.resolve(dir, pkg.tsconfig);
        return path.join(dir, "tsconfig.json");
    }
    catch {
        try {
            const resolved = req.resolve(spec);
            return resolved.endsWith(".json") ? resolved : undefined;
        }
        catch {
            return undefined;
        }
    }
}
// esbuild reads tsconfig.json (and its extends chain) while bundling, but does
// not list those files in the metafile. Track them or a tsconfig edit is ignored.
export async function collectTsconfigFiles(entryDir, projectRoot, explicit) {
    const start = explicit
        ? path.isAbsolute(explicit)
            ? explicit
            : path.resolve(projectRoot, explicit)
        : await nearestTsconfig(entryDir, projectRoot);
    if (!start)
        return [];
    const found = [];
    const pending = [start];
    const seen = new Set();
    while (pending.length > 0 && found.length < 16) {
        const file = path.resolve(pending.pop());
        if (seen.has(file))
            continue;
        seen.add(file);
        found.push(file);
        let text;
        try {
            text = await fsPromises.readFile(file, "utf8");
        }
        catch {
            continue;
        }
        for (const spec of parseTsconfigExtends(text)) {
            const next = resolveTsconfigExtends(file, spec);
            if (next)
                pending.push(next);
        }
    }
    return found;
}
async function nearestTsconfig(dir, projectRoot) {
    let current = path.resolve(dir);
    const root = path.resolve(projectRoot);
    while (true) {
        const candidate = path.join(current, "tsconfig.json");
        try {
            await fsPromises.stat(candidate);
            return candidate;
        }
        catch {
            if (current === root || current === path.dirname(current))
                return undefined;
            current = path.dirname(current);
        }
    }
}
export function isDevBuildCache(value) {
    if (!value || typeof value !== "object")
        return false;
    const record = value;
    if (typeof record.key !== "string" || typeof record.handler !== "string") {
        return false;
    }
    if (!record.metafile || typeof record.metafile !== "object")
        return false;
    if (!record.files || typeof record.files !== "object")
        return false;
    if (record.sourcemap !== undefined && typeof record.sourcemap !== "string") {
        return false;
    }
    return true;
}
export async function readDevBuildCache(file) {
    try {
        const parsed = JSON.parse(await fsPromises.readFile(file, "utf8"));
        return isDevBuildCache(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
