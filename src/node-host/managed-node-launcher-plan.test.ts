import assert from "node:assert/strict";
import test from "node:test";
import {
  planNodeLauncherRefresh,
  resolveCurrentNodeUserUnit,
} from "./managed-node-launcher-plan.ts";
test("same running user-manager cgroup is authoritative, custom service name preserved", () => {
  assert.equal(
    resolveCurrentNodeUserUnit(
      "0::/user.slice/user-2003.slice/user@2003.service/app.slice/openclaw-persona-node.service",
      2003,
    ),
    "openclaw-persona-node.service",
  );
  assert.equal(resolveCurrentNodeUserUnit("0::/system.slice/openclaw.service", 2003), undefined);
  assert.equal(
    resolveCurrentNodeUserUnit(
      "0::/user.slice/user-2000.slice/user@2000.service/app.slice/openclaw-node.service",
      2003,
    ),
    undefined,
  );
});
test("launcher refresh preserves existing node arguments and rejects arbitrary wrappers", () => {
  const source = [
    "/usr/bin/node",
    "/opt/openclaw/old/openclaw.mjs",
    "--profile",
    "persona",
    "node",
    "run",
    "--host",
    "fixture.local",
    "--port",
    "443",
    "--tls",
  ];
  assert.deepEqual(
    planNodeLauncherRefresh(source, "/home/fixture/node-runtime/new/openclaw.mjs", "/usr/bin/node"),
    ["/usr/bin/node", "/home/fixture/node-runtime/new/openclaw.mjs", ...source.slice(2)],
  );
  assert.throws(() =>
    planNodeLauncherRefresh(
      ["/usr/bin/bash", "/custom/operator-wrapper", "node", "run"],
      "/qualified/openclaw.mjs",
      "/usr/bin/node",
    ),
  );
});
