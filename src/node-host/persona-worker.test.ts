import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPersonaWorker } from "./persona-worker.js";

const keys = [
  "OPENCLAW_PERSONA_ID",
  "OPENCLAW_PERSONA_USER",
  "OPENCLAW_PERSONA_WORKSPACE",
  "OPENCLAW_PERSONA_WORKER_TYPE",
  "OPENCLAW_PERSONA_ISOLATION",
  "OPENCLAW_PERSONA_CONTEXT",
  "OPENCLAW_PERSONA_WORKSPACE_CONTEXT",
] as const;

describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "managed Linux account persona isolation",
  () => {
    let workspace: string;
    beforeEach(() => {
      for (const key of keys) vi.stubEnv(key, undefined);
      workspace = fs.mkdtempSync(path.join(os.tmpdir(), "managed-persona-account-"));
      vi.stubEnv("OPENCLAW_PERSONA_ID", "purrcilla");
      vi.stubEnv("OPENCLAW_PERSONA_USER", os.userInfo().username);
      vi.stubEnv("OPENCLAW_PERSONA_WORKSPACE", workspace);
      vi.stubEnv("OPENCLAW_PERSONA_WORKER_TYPE", "managed");
      vi.stubEnv("OPENCLAW_PERSONA_ISOLATION", "account");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(workspace, { force: true, recursive: true });
    });

    it("accepts the real dedicated account and private existing workspace without SELinux policy", () => {
      expect(readPersonaWorker()).toEqual({
        workerType: "managed",
        agentId: "purrcilla",
        workspacePath: workspace,
      });
    });

    it("refuses another service account", () => {
      vi.stubEnv("OPENCLAW_PERSONA_USER", "not-this-linux-account");
      expect(() => readPersonaWorker()).toThrow(/identity or workspace/);
    });

    it("refuses a world-readable workspace and does not alter it", () => {
      fs.chmodSync(workspace, 0o755);
      expect(() => readPersonaWorker()).toThrow(/private/);
      expect(fs.statSync(workspace).mode & 0o777).toBe(0o755);
    });

    it("does not silently downgrade configured SELinux or legacy persona workers", () => {
      vi.stubEnv("OPENCLAW_PERSONA_CONTEXT", "system_u:system_r:some_t:s0");
      expect(() => readPersonaWorker()).toThrow(/without SELinux context/);
      vi.stubEnv("OPENCLAW_PERSONA_CONTEXT", undefined);
      vi.stubEnv("OPENCLAW_PERSONA_WORKSPACE_CONTEXT", "system_u:object_r:some_data_t:s0");
      expect(() => readPersonaWorker()).toThrow(/without SELinux context/);
      vi.stubEnv("OPENCLAW_PERSONA_WORKSPACE_CONTEXT", undefined);
      vi.stubEnv("OPENCLAW_PERSONA_WORKER_TYPE", "persona");
      expect(() => readPersonaWorker()).toThrow(/requires a managed persona/);
    });

    it("rejects unknown isolation modes and leaves ordinary nodes ordinary", () => {
      vi.stubEnv("OPENCLAW_PERSONA_ISOLATION", "anything");
      expect(() => readPersonaWorker()).toThrow(/Invalid persona worker isolation/);
      for (const key of keys) vi.stubEnv(key, undefined);
      expect(readPersonaWorker()).toBeUndefined();
    });
  },
);
