import fs from "fs";
import os from "os";
import path from "path";
import { expect, test } from "vitest";
import {
  collectTsconfigFiles,
  devBuildCacheKey,
  fingerprintMatches,
  parseTsconfigExtends,
  resolveTsconfigExtends,
} from "../../src/runtime/handlers/nodeDevBuildCache.js";

test("cache key ignores object key order", () => {
  const left = devBuildCacheKey({ esbuild: "0.28.2", options: { banner: "a", minify: false } });
  const right = devBuildCacheKey({ options: { minify: false, banner: "a" }, esbuild: "0.28.2" });
  expect(left).toBe(right);
  expect(devBuildCacheKey({ esbuild: "0.28.2", options: { banner: "b" } })).not.toBe(left);
});

test("fingerprint requires the same mtime and size", () => {
  const recorded = { "/a.ts": { mtimeNs: "10", size: 4 } };
  expect(fingerprintMatches(recorded, { "/a.ts": { mtimeNs: "10", size: 4 } })).toBe(true);
  expect(fingerprintMatches(recorded, { "/a.ts": { mtimeNs: "11", size: 4 } })).toBe(false);
  expect(fingerprintMatches(recorded, { "/a.ts": { mtimeNs: "10", size: 5 } })).toBe(false);
  expect(fingerprintMatches(recorded, {})).toBe(false);
});

test("parses tsconfig extends strings and arrays", () => {
  expect(parseTsconfigExtends(`{\n  "extends": "@theymes/tsconfig"\n}`)).toEqual([
    "@theymes/tsconfig",
  ]);
  expect(parseTsconfigExtends(`{ "extends": ["./a.json", "./b.json"] }`)).toEqual([
    "./a.json",
    "./b.json",
  ]);
  expect(parseTsconfigExtends(`{ "compilerOptions": {} }`)).toEqual([]);
});

test("follows a package tsconfig extends chain", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sst-tsconfig-"));
  const pkgDir = path.join(root, "node_modules", "@acme", "tsconfig");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ tsconfig: "tsconfig.json" })
  );
  fs.writeFileSync(
    path.join(pkgDir, "tsconfig.json"),
    JSON.stringify({ extends: "./base.json" })
  );
  fs.writeFileSync(path.join(pkgDir, "base.json"), "{}");
  const entryDir = path.join(root, "src");
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(
    path.join(entryDir, "tsconfig.json"),
    JSON.stringify({ extends: "@acme/tsconfig" })
  );

  const real = (file: string) => fs.realpathSync(file);
  const files = await collectTsconfigFiles(entryDir, root, undefined);
  expect(files.map(real)).toEqual([
    real(path.join(entryDir, "tsconfig.json")),
    real(path.join(pkgDir, "tsconfig.json")),
    real(path.join(pkgDir, "base.json")),
  ]);
  expect(
    real(resolveTsconfigExtends(path.join(entryDir, "tsconfig.json"), "@acme/tsconfig")!)
  ).toBe(real(path.join(pkgDir, "tsconfig.json")));
});
