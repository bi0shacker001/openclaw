import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
// One-time qualification of the three genuine released/CI package source roots.
// The calling workflow verifies each archive's SHA-256 before extracting it.
// No production node, Gateway, credentials or systemd service are accessed.
const [oldArg, carrierArg, modernArg, dependenciesArg] = process.argv.slice(2);
assert.equal(
  process.argv.length,
  6,
  "Usage: node check-legacy-node-launcher-transition.mjs OLD_PACKAGE CARRIER_PACKAGE MODERN_PACKAGE NODE_MODULES",
);
const oldSource = fs.realpathSync(oldArg);
const carrierPackage = fs.realpathSync(carrierArg);
const modernPackage = fs.realpathSync(modernArg);
const dependencies = fs.realpathSync(dependenciesArg);
const legacy = "2026.12.21-omw.7";
const manifestAt = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
const oldManifest = manifestAt(oldSource);
const carrierManifest = manifestAt(carrierPackage);
const modernManifest = manifestAt(modernPackage);
assert.equal(oldManifest.version, legacy);
const carrier = carrierManifest.version;
const modern = modernManifest.version;
assert.match(carrier, /^\d{4}\.\d{1,2}\.\d{1,2}-omw\.\d+$/);
assert.match(modern, /^\d{4}\.\d{1,2}\.\d{1,2}-beta\.\d+\.omw\.\d+$/);
assert.equal(
  carrier.split("-")[0],
  modern.split("-")[0],
  "carrier and modern packages must share the exact upstream date core",
);
assert.equal(
  Number(carrier.split(".").at(-1)) + 1,
  Number(modern.split(".").at(-1)),
  "carrier must precede modern revision by one",
);
for (const pkg of [oldManifest, carrierManifest, modernManifest]) {
  for (const dep of ["@openclaw/fs-safe", "@openclaw/proc-safe", "semver", "dotenv"]) {
    const expected = pkg.dependencies?.[dep];
    const actual = JSON.parse(
      fs.readFileSync(path.join(dependencies, dep, "package.json"), "utf8"),
    ).version;
    assert.ok(expected, "package manifest must declare " + dep);
    // The two OpenClaw helpers are exact pinned; official semver/dotenv may use caret ranges.
    assert.equal(
      actual,
      expected.replace(/^\^/, ""),
      "launcher dependency mismatch for " + dep + " in " + pkg.version,
    );
  }
}
assert.notEqual(process.getuid?.(), 0, "Run the fixture under the normal non-root build runner");
const root = fs.mkdtempSync(path.join(tmpdir(), "openclaw-legacy-node-transition-"));
const state = path.join(root, "state"),
  runtime = path.join(state, "node-runtime"),
  workspace = path.join(root, "workspace");
const marker = path.join(root, "phase"),
  agentId = "fixture",
  user = userInfo().username,
  requestId = "93438421-154a-4107-9abe-77a1851b03ae";
const carrierPrefix = path.join(runtime, "releases", "carrier"),
  modernPrefix = path.join(runtime, "releases", "modern");
fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
fs.mkdirSync(state, { recursive: true, mode: 0o700 });
const old = path.join(root, "old"),
  bridge = path.join(carrierPrefix, "lib/node_modules/openclaw"),
  current = path.join(modernPrefix, "lib/node_modules/openclaw");
function pkg(destination, version, source, isOld = false) {
  fs.mkdirSync(path.join(destination, "dist"), { recursive: true });
  for (const f of [
    "node-host-launcher.mjs",
    "cli-invocation.mjs",
    "cli-parent-lifetime.mjs",
    "node-runtime-env.mjs",
    "gateway-shutdown-budget.mjs",
  ])
    fs.copyFileSync(path.join(source, f), path.join(destination, f));
  if (!isOld)
    fs.copyFileSync(
      path.join(source, "node-host-role.mjs"),
      path.join(destination, "node-host-role.mjs"),
    );
  fs.copyFileSync(
    path.join(source, "dist/node-host-launcher-bootstrap.js"),
    path.join(destination, "dist/node-host-launcher-bootstrap.js"),
  );
  fs.writeFileSync(path.join(destination, "dist/entry.js"), "// synthetic entry fixture");
  fs.symlinkSync(dependencies, path.join(destination, "node_modules"), "dir");
  const manifest = fs.readFileSync(path.join(source, "package.json"));
  fs.writeFileSync(path.join(destination, "package.json"), manifest);
  fs.writeFileSync(
    path.join(destination, "openclaw.mjs"),
    `
import {runNodeHostLauncher} from "./node-host-launcher.mjs";
import fs from "node:fs";
if(await runNodeHostLauncher({entryPath:import.meta.filename,packageRoot:import.meta.dirname}))process.exit(process.exitCode??0);
const version=${JSON.stringify(version)};
const ch=process[Symbol.for("openclaw.node-host.launcher-channel")]??process;
const waitType=type=>new Promise(ok=>{ch.ref?.();const handler=m=>{if(m.type===type){ch.off("message",handler);ok(m);}};ch.on("message",handler);});
const send=m=>new Promise((ok,fail)=>ch.send(m,e=>e?fail(e):ok()));
const ready=()=>send({type:"openclaw.node.ready",version});
const update=async(runtimeRoot,version)=>{const answer=waitType("openclaw.node.restart-result");await send({type:"openclaw.node.restart",runtimeRoot,version,requestId:process.env.FIXTURE_ID});return await answer;};
const requestRole=async(mode)=>{const role={mode,user:process.env.FIXTURE_USER,workspacePath:process.env.FIXTURE_WORKSPACE};if(mode==="managed")role.agentId="fixture";const answer=waitType("openclaw.node.role-result");await send({type:"openclaw.node.role",requestId:process.env.FIXTURE_ID,role});return await answer;};
const marker=process.env.FIXTURE_MARKER;
const capability=process.env.OPENCLAW_NODE_ROLE_CONVERSION_V1==="1";
if(version===${JSON.stringify(legacy)}){
 await ready();const result=await update(process.env.FIXTURE_CARRIER,${JSON.stringify(carrier)});if(!result.ok)throw new Error(result.error);process.exit(0);
}
if(version===${JSON.stringify(carrier)}){
 await ready();const modern=await update(process.env.FIXTURE_MODERN,${JSON.stringify(modern)});
 if(!capability){console.log(JSON.stringify({step:"old-supervisor",version,capability,modern}));process.exit(modern.ok?9:0);}
 if(!modern.ok)throw new Error(modern.error);
 fs.writeFileSync(marker,"upgrading");process.exit(0);
}
const actual=process.env.OPENCLAW_PERSONA_WORKER_TYPE==="managed"?"managed":"ordinary";
const stage=fs.readFileSync(marker,"utf8");
if(stage==="upgrading"){
 const outcomePromise=waitType("openclaw.node.update-outcome");await ready();const outcome=await outcomePromise;
 if(outcome.error)throw new Error(outcome.error);
 console.log(JSON.stringify({step:"modern",version,capability,actual}));
 fs.writeFileSync(marker,"promoting");
 const role=await requestRole("managed");if(!role.ok)throw new Error(role.error);process.exit(0);
}
const roleOutcome=waitType("openclaw.node.role-outcome");await ready();const role=await roleOutcome;
 if(role.error)throw new Error(role.error);
 console.log(JSON.stringify({step:stage,actual,role:role.mode,token:process.env.OPENCLAW_GATEWAY_TOKEN}));
 if(stage==="promoting"){fs.writeFileSync(marker,"demoting");const back=await requestRole("ordinary");if(!back.ok)throw new Error(back.error);process.exit(0);}
 process.exit(actual==="ordinary"?0:10);
`,
  );
}
function run(entry) {
  const r = spawnSync(process.execPath, [entry, "node", "run"], {
    encoding: "utf8",
    timeout: 45000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_GATEWAY_TOKEN: "synthetic",
      FIXTURE_ID: requestId,
      FIXTURE_USER: user,
      FIXTURE_WORKSPACE: workspace,
      FIXTURE_CARRIER: carrierPrefix,
      FIXTURE_MODERN: modernPrefix,
      FIXTURE_MARKER: marker,
    },
  });
  assert.equal(r.status, 0, r.stderr + String(r.error));
  return r.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
try {
  pkg(old, legacy, oldSource, true);
  pkg(bridge, carrier, carrierPackage);
  pkg(current, modern, modernPackage);
  const a = run(path.join(old, "openclaw.mjs"));
  assert.deepEqual(
    a.map((x) => x.step),
    ["old-supervisor"],
  );
  assert.equal(a[0].capability, false);
  assert.equal(a[0].modern.ok, false);
  assert.match(a[0].modern.error, /invalid OpenClaw release version/);
  assert.equal(fs.realpathSync(path.join(runtime, "current")), carrierPrefix);
  // Rebinding the actual same native service ExecStart to the exact selected carrier launcher is
  // separately exercised by managed-node-launcher-refresh.test.ts. Here execute that new entry
  // with the same state, account, args and credentials as the old service.
  const b = run(path.join(bridge, "openclaw.mjs"));
  assert.deepEqual(
    b.map((x) => x.step),
    ["modern", "promoting", "demoting"],
  );
  assert.equal(b[0].capability, true);
  assert.equal(b[1].actual, "managed");
  assert.equal(b[2].actual, "ordinary");
  assert.equal(b[1].token, "synthetic");
  assert.equal(b[2].token, "synthetic");
  assert.equal(fs.realpathSync(path.join(runtime, "current")), modernPrefix);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(runtime, "role.json"), "utf8")).mode,
    "ordinary",
  );
  console.log(
    JSON.stringify(
      {
        legacyArchive: legacy,
        carrierArchive: carrier,
        modernArchive: modern,
        originalSupervisor: a,
        reboundSupervisor: b,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
