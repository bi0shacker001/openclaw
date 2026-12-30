import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const sourceRoot = resolve(import.meta.dirname, "..");
const nativeRoot = process.env.OPENCLAW_ROLE_TEST_SOURCE_ROOT ?? sourceRoot;
const runnable = process.platform === "linux" && (process.getuid?.() ?? 0) > 0;
const requestId = "93438421-154a-4107-9abe-77a1851b03ae";
function fixture() {
  const root = mkdtempSync(join(sourceRoot, "role-launcher-fixture-"));
  const state = join(root, "state"),
    workspace = join(root, "workspace"),
    entry = join(root, "entry.mjs"),
    attempt = join(root, "attempt");
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  chmodSync(workspace, 0o700);
  mkdirSync(join(root, "dist"));
  for (const file of ["node-host-launcher.mjs", "node-host-role.mjs"])
    copyFileSync(join(sourceRoot, file), join(root, file));
  for (const file of [
    "cli-invocation.mjs",
    "cli-parent-lifetime.mjs",
    "node-runtime-env.mjs",
    "gateway-shutdown-budget.mjs",
  ])
    copyFileSync(join(nativeRoot, file), join(root, file));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "openclaw",
      version: "2026.12.24-beta.3",
      type: "module",
      openclaw: { nodeLauncherTransport: "byte-pipe-v1", schemaVersions: { state: 43, agent: 50 } },
    }),
  );
  writeFileSync(
    join(root, "dist", "node-host-launcher-bootstrap.js"),
    `
export const resolveNodeHostLauncherStateDir=()=>process.env.FIXTURE_STATE;
export const compareOpenClawReleaseVersions=(a,b)=>a===b?0:(a>b?1:-1);
export const resolveOpenClawStateSqlitePath=()=>process.env.FIXTURE_STATE+"/state.sqlite";
export const watchNodeHostParentStdin=()=>()=>{};
export const holdPackageReleaseLease=()=>{};
`,
  );
  writeFileSync(
    entry,
    `
import {runNodeHostLauncher} from "./node-host-launcher.mjs";
import {existsSync,writeFileSync} from "node:fs";
if(await runNodeHostLauncher({entryPath:import.meta.filename,packageRoot:import.meta.dirname})) process.exit(process.exitCode??0);
const ch=process[Symbol.for("openclaw.node-host.launcher-channel")]??process;
const mode=process.env.OPENCLAW_PERSONA_WORKER_TYPE==="managed"?"managed":"ordinary";
const send=m=>new Promise((ok,fail)=>ch.send(m,e=>e?fail(e):ok()));
const waitType=type=>new Promise(ok=>{ch.ref?.();const handler=m=>{if(m.type===type){ch.off("message",handler);ok(m);}};ch.on("message",handler);});
const ready=()=>send({type:"openclaw.node.ready",version:"2026.12.24-beta.3"});
if(process.env.FIXTURE_FAIL==="yes"&&mode==="managed"){process.exit(2);}
if(!existsSync(process.env.FIXTURE_ATTEMPT)){
  writeFileSync(process.env.FIXTURE_ATTEMPT,"first");
  await ready();
  const role={mode:mode==="managed"?"ordinary":"managed",user:process.env.FIXTURE_USER,workspacePath:process.env.FIXTURE_WORKSPACE};
  if(role.mode==="managed")role.agentId="fixture";
  const wait=waitType("openclaw.node.role-result");
  await send({type:"openclaw.node.role",requestId:${JSON.stringify(requestId)},role});
  const result=await wait;
  if(!result.ok)throw new Error(result.error);
  process.exit(0);
}
const wait=waitType("openclaw.node.role-outcome");
await ready();
const result=await wait;
console.log(JSON.stringify({mode,role:result.mode,error:result.error,workspace:process.env.OPENCLAW_WORKSPACE_DIR,token:process.env.OPENCLAW_GATEWAY_TOKEN}));
process.exit(0);
`,
  );
  const run = (env = {}) => {
    const result = spawnSync(process.execPath, [entry, "node", "run"], {
      encoding: "utf8",
      timeout: 15000,
      env: {
        ...process.env,
        FIXTURE_STATE: state,
        FIXTURE_WORKSPACE: workspace,
        FIXTURE_ATTEMPT: attempt,
        FIXTURE_USER: userInfo().username,
        OPENCLAW_GATEWAY_TOKEN: "synthetic",
        ...env,
      },
    });
    assert.equal(result.status, 0, result.stderr + String(result.error));
    return JSON.parse(result.stdout.trim());
  };
  return {
    root,
    state,
    workspace,
    attempt,
    selector: join(state, "node-runtime", "role.json"),
    run,
  };
}
test(
  "native launcher conversion commits only after authenticated-ready protocol and persists role",
  { skip: !runnable },
  () => {
    const f = fixture();
    try {
      const result = f.run();
      assert.equal(result.mode, "managed");
      assert.equal(result.role, "managed");
      assert.equal(result.workspace, f.workspace);
      assert.equal(result.token, "synthetic");
      assert.equal(JSON.parse(readFileSync(f.selector, "utf8")).mode, "managed");
      assert.equal(statSync(f.selector).mode & 0o777, 0o600);
      rmSync(f.attempt);
      const back = f.run();
      assert.equal(back.mode, "ordinary");
      assert.equal(back.role, "ordinary");
      assert.equal(JSON.parse(readFileSync(f.selector, "utf8")).mode, "ordinary");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
test(
  "native launcher rolls failed candidate back without writing role selector",
  { skip: !runnable },
  () => {
    const f = fixture();
    try {
      const result = f.run({ FIXTURE_FAIL: "yes" });
      assert.equal(result.mode, "ordinary");
      assert.equal(result.role, "managed");
      assert.match(result.error, /failed to reconnect/);
      assert.equal(existsSync(f.selector), false);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
test(
  "native service refresh stages role in old child state and new launcher qualifies it",
  { skip: !runnable },
  () => {
    const f = fixture();
    try {
      mkdirSync(join(f.state, "node-runtime"));
      const pending = join(f.state, "node-runtime", "role.pending.json");
      writeFileSync(f.attempt, "old child staged");
      writeFileSync(
        pending,
        JSON.stringify({
          requestId,
          expectedMode: "ordinary",
          role: {
            mode: "managed",
            user: userInfo().username,
            workspacePath: f.workspace,
            agentId: "fixture",
          },
        }),
        { mode: 0o600 },
      );
      const result = f.run();
      assert.equal(result.mode, "managed");
      assert.equal(result.role, "managed");
      assert.equal(JSON.parse(readFileSync(f.selector, "utf8")).mode, "managed");
      assert(!existsSync(pending));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
test(
  "failed supervisor refresh role candidate rolls back without committing selector",
  { skip: !runnable },
  () => {
    const f = fixture();
    try {
      mkdirSync(join(f.state, "node-runtime"));
      const pending = join(f.state, "node-runtime", "role.pending.json");
      writeFileSync(f.attempt, "old child staged");
      writeFileSync(
        pending,
        JSON.stringify({
          requestId,
          expectedMode: "ordinary",
          role: {
            mode: "managed",
            user: userInfo().username,
            workspacePath: f.workspace,
            agentId: "fixture",
          },
        }),
        { mode: 0o600 },
      );
      const result = f.run({ FIXTURE_FAIL: "yes" });
      assert.equal(result.mode, "ordinary");
      assert.match(result.error, /failed to reconnect/);
      assert(!existsSync(pending));
      assert(!existsSync(f.selector));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
test(
  "changed local workspace before new supervisor startup restores old ordinary mode",
  { skip: !runnable },
  () => {
    const f = fixture();
    try {
      mkdirSync(join(f.state, "node-runtime"));
      const pending = join(f.state, "node-runtime", "role.pending.json");
      writeFileSync(f.attempt, "old child staged");
      writeFileSync(
        pending,
        JSON.stringify({
          requestId,
          expectedMode: "ordinary",
          role: {
            mode: "managed",
            user: userInfo().username,
            workspacePath: join(f.root, "missing"),
            agentId: "fixture",
          },
        }),
        { mode: 0o600 },
      );
      const result = f.run();
      assert.equal(result.mode, "ordinary");
      assert.match(result.error, /workspace changed/);
      assert(!existsSync(pending));
      assert(!existsSync(f.selector));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
