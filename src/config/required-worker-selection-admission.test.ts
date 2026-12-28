import { describe, expect, it } from "vitest";
import {
  assertRequiredMappedCronJob,
  captureRequiredWorkerSelectionAdmission,
  assertRequiredWorkerSelectionWithAdmission,
} from "./required-worker-selection-admission.js";
import type { OpenClawConfig } from "./types.openclaw.js";
const a = "a".repeat(64),
  b = "b".repeat(64);
const make = (): OpenClawConfig => ({
  cloudWorkers: {
    profiles: {
      first: { provider: "device", settings: { device: a } },
      second: { provider: "device", settings: { device: b } },
    },
    requiredAgentDevices: {
      main: { profileId: "first", deviceId: a },
      secondary: { profileId: "second", deviceId: b },
    },
  },
});
const prospective = {
  kind: "new",
  rosterAgentId: "secondary",
  canonicalKey: "agent:secondary:dashboard:test",
} as const;
const existing = {
  kind: "existing",
  owner: { agentId: "main", sessionKey: "agent:main:dashboard:test", storageOwnerAgentId: "main" },
} as const;

describe("required worker model selection authority", () => {
  it("authorizes prospective roster model selection without a fabricated row", () => {
    const cfg = make();
    const admission = captureRequiredWorkerSelectionAdmission({
      cfg,
      getConfig: () => cfg,
      source: prospective,
      assertSource() {},
    });
    expect(() =>
      assertRequiredWorkerSelectionWithAdmission(
        cfg,
        { agentRuntime: "openclaw", profileId: "second" },
        admission,
      ),
    ).not.toThrow();
    expect(() =>
      assertRequiredWorkerSelectionWithAdmission(cfg, { agentRuntime: "codex" }, admission),
    ).toThrow();
    expect(() =>
      assertRequiredWorkerSelectionWithAdmission(cfg, { profileId: "first" }, admission),
    ).toThrow();
  });
  it("requires retained existing canonical row and rechecks lifetime", () => {
    const cfg = make();
    let active = true;
    const admission = captureRequiredWorkerSelectionAdmission({
      cfg,
      getConfig: () => cfg,
      source: existing,
      assertSource() {
        if (!active) {
          throw new Error("source released");
        }
      },
    });
    expect(() => admission!.assertSelection({ agentRuntime: "openclaw" })).not.toThrow();
    active = false;
    expect(() => admission!.assertSelection({})).toThrow(/released/);
  });
  it("rejects changed profile/map and missing or mixed proofs", () => {
    const cfg = make();
    let current = make();
    const admission = captureRequiredWorkerSelectionAdmission({
      cfg,
      getConfig: () => current,
      source: prospective,
      assertSource() {},
    });
    current.cloudWorkers!.profiles!.second!.settings = { device: a };
    expect(() => admission!.assertSelection({})).toThrow();
    current = {};
    expect(() => admission!.assertSelection({})).toThrow();
    expect(() => assertRequiredWorkerSelectionWithAdmission(cfg, {})).toThrow();
    expect(() =>
      captureRequiredWorkerSelectionAdmission({
        cfg,
        getConfig: () => cfg,
        source: { ...prospective, canonicalKey: "agent:main:main" },
        assertSource() {},
      }),
    ).toThrow();
    expect(() =>
      captureRequiredWorkerSelectionAdmission({
        cfg,
        getConfig: () => cfg,
        source: {
          kind: "existing",
          owner: { ...existing.owner, storageOwnerAgentId: "secondary" },
        },
        assertSource() {},
      }),
    ).toThrow();
  });
  it("preserves absent-map legacy scalar", () => {
    const cfg: OpenClawConfig = { cloudWorkers: { requiredProfile: "first" } };
    expect(
      captureRequiredWorkerSelectionAdmission({
        cfg,
        getConfig: () => cfg,
        source: prospective,
        assertSource() {
          throw new Error("unused");
        },
      }),
    ).toBeUndefined();
    expect(() =>
      assertRequiredWorkerSelectionWithAdmission(cfg, { profileId: "first" }),
    ).not.toThrow();
    expect(() =>
      assertRequiredWorkerSelectionWithAdmission(cfg, { profileId: "second" }),
    ).toThrow();
  });
});

describe("required worker cron exact job owner", () => {
  const id = "6f3767cb-5df7-4a25-8c7e-9b31e76a2179";
  const job = {
    id,
    agentId: "main",
    enabled: true,
    sessionTarget: "isolated",
    payload: { kind: "agentTurn" },
    delivery: { mode: "none" },
  };
  const config = () => {
    const cfg = make();
    cfg.cloudWorkers!.requiredAgentCronJobs = { [id]: "main" };
    return cfg;
  };
  it("allows only exact persisted owner and canonical session", () => {
    expect(() =>
      assertRequiredMappedCronJob(config(), job, "main", "agent:main:cron:fixture"),
    ).not.toThrow();
  });
  it.each([
    { id: "unlisted" },
    { agentId: "secondary" },
    { agentId: undefined },
    { enabled: false },
    { sessionTarget: "main" },
    { sessionKey: "agent:main:main" },
    { delivery: { mode: "announce" } },
    { payload: { kind: "script" } },
    { payload: { kind: "command" } },
    { payload: { kind: "systemEvent" } },
  ])("refuses unsupported scheduled job %j", (changes) => {
    expect(() =>
      assertRequiredMappedCronJob(
        config(),
        { ...job, ...changes },
        "main",
        "agent:main:cron:fixture",
      ),
    ).toThrow();
  });
  it("refuses wrong resolved owner, wrong key, no allowlist, and wrong paired profile", () => {
    expect(() => assertRequiredMappedCronJob(config(), job, "secondary")).toThrow();
    expect(() =>
      assertRequiredMappedCronJob(config(), job, "main", "agent:secondary:cron:fixture"),
    ).toThrow();
    expect(() => assertRequiredMappedCronJob(make(), job, "main")).toThrow();
    const cfg = config();
    cfg.cloudWorkers!.profiles!.first!.settings = { device: b };
    expect(() => assertRequiredMappedCronJob(cfg, job, "main")).toThrow();
  });
});
