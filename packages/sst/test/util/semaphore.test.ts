import { expect, test } from "vitest";
import { Semaphore } from "../../src/util/semaphore.js";

test("queued lock callers run after a slot is released", async () => {
  const sem = new Semaphore(2);
  let active = 0;
  let maxActive = 0;
  let ran = 0;

  async function run() {
    const unlock = await sem.lock();
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    unlock();
    ran++;
  }

  await Promise.all(Array.from({ length: 8 }, () => run()));
  expect(ran).toBe(8);
  expect(maxActive).toBe(2);
}, 2000);
