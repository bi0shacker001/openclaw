import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import { runManagedPersonaTerminal } from "./managed-terminal.js";

const mocks = vi.hoisted(() => ({
  readPersonaWorker: vi.fn(),
  runNodePtyCommand: vi.fn(),
  shell: "/usr/bin/fish" as string | null,
}));

vi.mock("./persona-worker.js", () => ({ readPersonaWorker: mocks.readPersonaWorker }));
vi.mock("./pty-command.js", () => ({ runNodePtyCommand: mocks.runNodePtyCommand }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  userInfo: () => ({ shell: mocks.shell }),
}));

const io = {
  signal: new AbortController().signal,
  emitChunk: vi.fn(),
  onInput: vi.fn(),
} as unknown as OpenClawPluginNodeHostCommandIo;
const request = JSON.stringify({ agentId: "persona", cols: 100, rows: 30 });

afterEach(() => {
  mocks.readPersonaWorker.mockReset();
  mocks.runNodePtyCommand.mockReset();
  mocks.shell = "/usr/bin/fish";
});

describe("runManagedPersonaTerminal", () => {
  it("runs the persona account shell in the trusted workspace through the native PTY", async () => {
    mocks.readPersonaWorker.mockReturnValue({
      workerType: "managed",
      agentId: "persona",
      workspacePath: "/srv/persona",
    });
    mocks.runNodePtyCommand.mockResolvedValue({ exitCode: 0 });

    await expect(runManagedPersonaTerminal(request, io)).resolves.toBe('{"exitCode":0}');

    expect(mocks.runNodePtyCommand).toHaveBeenCalledExactlyOnceWith(
      {
        file: "/usr/bin/fish",
        args: [],
        cwd: "/srv/persona",
        requiredCwd: true,
        cols: 100,
        rows: 30,
      },
      io,
    );
  });

  it.each([null, "/usr/sbin/nologin", "/bin/false"])(
    "uses /bin/sh for a service account without an interactive login shell: %s",
    async (shell) => {
      mocks.shell = shell;
      mocks.readPersonaWorker.mockReturnValue({
        workerType: "managed",
        agentId: "persona",
        workspacePath: "/srv/persona",
      });
      mocks.runNodePtyCommand.mockResolvedValue({ exitCode: 0 });

      await runManagedPersonaTerminal(request, io);

      expect(mocks.runNodePtyCommand.mock.calls[0]?.[0]).toMatchObject({ file: "/bin/sh" });
    },
  );

  it.each([
    ["an ordinary node", undefined],
    ["a non-managed persona", { workerType: "persona", agentId: "persona", workspacePath: "/w" }],
    ["another persona", { workerType: "managed", agentId: "other", workspacePath: "/w" }],
  ])("refuses %s without spawning", async (_label, persona) => {
    mocks.readPersonaWorker.mockReturnValue(persona);
    await expect(runManagedPersonaTerminal(request, io)).rejects.toThrow(
      "INVALID_REQUEST: managed terminal requires the exact bound persona",
    );
    expect(mocks.runNodePtyCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["a caller command", { agentId: "persona", cols: 80, rows: 24, command: "sh" }],
    ["a caller cwd", { agentId: "persona", cols: 80, rows: 24, cwd: "/etc" }],
    ["missing dimensions", { agentId: "persona" }],
    ["an invalid size", { agentId: "persona", cols: 0, rows: 24 }],
  ])("rejects %s", async (_label, params) => {
    await expect(runManagedPersonaTerminal(JSON.stringify(params), io)).rejects.toThrow(
      "INVALID_REQUEST",
    );
    expect(mocks.readPersonaWorker).not.toHaveBeenCalled();
    expect(mocks.runNodePtyCommand).not.toHaveBeenCalled();
  });

  it("requires the duplex transport", async () => {
    await expect(runManagedPersonaTerminal(request, undefined)).rejects.toThrow("duplex");
    expect(mocks.runNodePtyCommand).not.toHaveBeenCalled();
  });
});
