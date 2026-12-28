import { expect, test } from "vitest";
import {
  PREBUILD_RECENCY_MS,
  parseInvocations,
  pruneInvocations,
  recentInvocationIds,
} from "../../src/runtime/devInvocations.js";

const now = 1_000_000_000_000;

test("keeps invocations from the last 5 days", () => {
  const records = {
    recent: now - PREBUILD_RECENCY_MS,
    stale: now - PREBUILD_RECENCY_MS - 1,
    future: now + 1_000,
  };
  expect([...recentInvocationIds(records, now)].sort()).toEqual(["future", "recent"]);
  expect(pruneInvocations(records, now)).toEqual({
    recent: now - PREBUILD_RECENCY_MS,
    future: now + 1_000,
  });
});

test("ignores a missing or malformed history file", () => {
  expect(parseInvocations("")).toEqual({});
  expect(parseInvocations("[]")).toEqual({});
  expect(parseInvocations(`{"ok": 1, "bad": "no", "nan": null}`)).toEqual({ ok: 1 });
});
