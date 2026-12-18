import assert from "node:assert/strict";
import { test } from "node:test";
import { notifyCredentialChange } from "../auth/credential-events.js";
import { claudeLimitObserver, withClaudeLimits } from "./claude-limits.js";

test("only fresh aggregate windows from the current shared login are published", t => {
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const event = (fields: object) => ({ type: "rate_limit_event", rate_limit_info: {
    rateLimitType: "five_hour", status: "allowed", resetsAt: now / 1000 + 60, ...fields,
  } });
  const observe = claudeLimitObserver(true);
  claudeLimitObserver(false)(event({ utilization: 0.4 }));
  observe({});
  for (const fields of [{}, { utilization: -1 }, { utilization: 2 }, { utilization: NaN },
    { rateLimitType: "seven_day_opus", utilization: 0.5 }, { resetsAt: 1, utilization: 0.5 },
    { resetsAt: 1e12, utilization: 0.5 }, { resetsAt: null, utilization: 0.5 }]) observe(event(fields));
  assert.equal(withClaudeLimits(), undefined);

  observe(event({ utilization: 0.322, account: "private" }));
  const api = { collectedAt: new Date(now - 1000).toISOString(), codex: { weekly: { remaining: 4 } } };
  assert.deepEqual(withClaudeLimits(api), { ...api,
    claude: { fiveHour: { remaining: 68, resetsAt: new Date(now + 60000).toISOString() } } });
  const newer = { ...api, collectedAt: new Date(now + 1).toISOString(), claude: { fiveHour: { remaining: 3 } } };
  assert.deepEqual(withClaudeLimits(newer), newer);
  observe(event({ rateLimitType: "seven_day", status: "rejected", resetsAt: now / 1000 + 3600 }));
  t.mock.timers.tick(60000);
  assert.equal(withClaudeLimits()?.claude?.fiveHour, undefined);
  assert.equal(withClaudeLimits()?.claude?.weekly?.remaining, 0);
  t.mock.timers.tick(29 * 60000);
  assert.equal(withClaudeLimits(), undefined);
  const live = event({ utilization: 0, resetsAt: now / 1000 + 7200 });
  observe(live);
  assert.equal(withClaudeLimits()?.claude?.fiveHour?.remaining, 100);
  notifyCredentialChange();
  observe(live);
  assert.equal(withClaudeLimits(), undefined);
});
