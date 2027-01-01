import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedGatewayControl } from "./managed-gateway-control.js";
import { startManagedGatewayProcess } from "./managed-gateway-process.js";

const launch = { profile: "managed" };

type Fake = {
  stop: ReturnType<typeof vi.fn>;
  verifyServing: ReturnType<typeof vi.fn>;
  exit: (error: Error) => void;
};

function fakeStarter(gate?: () => Promise<void>) {
  const fakes: Fake[] = [];
  const startProcess = vi.fn(async (p: { onUnexpectedExit: (error: Error) => void }) => {
    await gate?.();
    const stop = vi.fn(async () => {});
    const verifyServing = vi.fn(async () => ({ pid: 123, createdAt: "fixture-time", port: 19123 }));
    fakes.push({ stop, verifyServing, exit: p.onUnexpectedExit });
    return { stop, verifyServing };
  });
  return { startProcess: startProcess as never, spy: startProcess, fakes };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createManagedGatewayControl (injected start)", () => {
  it("never starts from construction, connection, or status", async () => {
    const { startProcess, spy } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    expect(await control.request("status")).toEqual({ state: "stopped" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects start before any parent connection and after disconnect", async () => {
    const { startProcess, spy } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    await expect(control.request("start")).rejects.toThrow(/no connected parent/);
    control.parentConnected();
    await control.parentDisconnected();
    await expect(control.request("start")).rejects.toThrow(/no connected parent/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("starts once on explicit request and does not duplicate", async () => {
    const { startProcess, spy } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    const results = await Promise.all([control.request("start"), control.request("start")]);
    expect(results).toEqual([{ state: "started" }, { state: "started" }]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toMatchObject({ launch });
  });

  it("stops on disconnect and never resumes on reconnect", async () => {
    const { startProcess, spy, fakes } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    await control.request("start");
    await control.parentDisconnected();
    expect(fakes[0]!.stop).toHaveBeenCalledTimes(1);
    expect(await control.request("status")).toEqual({ state: "stopped" });
    control.parentConnected();
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await control.request("status")).toEqual({ state: "stopped" });
  });

  it("stops a child whose spawn was pending when the parent was lost", async () => {
    const gate = deferred();
    const { startProcess, spy, fakes } = fakeStarter(() => gate.promise);
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    const start = control.request("start");
    const startOutcome = start.then(
      () => "ok",
      (error: Error) => error.message,
    );
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const disconnected = control.parentDisconnected();
    gate.resolve();
    await disconnected;
    expect(await startOutcome).toMatch(/connection was lost/);
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.stop).toHaveBeenCalled();
    expect(await control.request("status")).toEqual({ state: "stopped" });
  });

  it("rejects a queued old-generation start after disconnect and reconnect", async () => {
    const gate = deferred();
    const { startProcess, spy, fakes } = fakeStarter(() => gate.promise);
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    const first = control.request("start").catch((e: Error) => e.message);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const queued = control.request("start").catch((e: Error) => e.message);
    const disconnected = control.parentDisconnected();
    control.parentConnected(); // reconnect before the old work drains
    gate.resolve();
    await disconnected;
    expect(await first).toMatch(/connection was lost/);
    expect(await queued).toMatch(/not current/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fakes[0]!.stop).toHaveBeenCalled();
    expect(await control.request("status")).toEqual({ state: "stopped" });
  });

  it("serializes explicit stop and allows a fresh explicit start", async () => {
    const { startProcess, spy, fakes } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    await control.request("start");
    expect(await control.request("stop")).toEqual({ state: "stopped" });
    expect(fakes[0]!.stop).toHaveBeenCalledTimes(1);
    expect(await control.request("start")).toEqual({ state: "started" });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("records unexpected exit as failed, reports once, and does not restart", async () => {
    const { startProcess, spy, fakes } = fakeStarter();
    const onFailure = vi.fn();
    const control = createManagedGatewayControl({ launch, startProcess, onFailure });
    control.parentConnected();
    await control.request("start");
    const error = new Error("boom");
    fakes[0]!.exit(error);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(error);
    expect(await control.request("status")).toEqual({ state: "failed" });
    await control.parentDisconnected();
    expect(fakes[0]!.stop).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("records a spawn failure as failed without throwing", async () => {
    const onFailure = vi.fn();
    const startProcess = vi.fn(async () => {
      throw new Error("spawn failed");
    });
    const control = createManagedGatewayControl({
      launch,
      startProcess: startProcess as never,
      onFailure,
    });
    control.parentConnected();
    expect(await control.request("start")).toEqual({ state: "failed" });
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("close is permanent: stops the child and rejects later starts and reconnects", async () => {
    const { startProcess, spy, fakes } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    await control.request("start");
    await control.close();
    expect(fakes[0]!.stop).toHaveBeenCalledTimes(1);
    control.parentConnected();
    await expect(control.request("start")).rejects.toThrow(/no connected parent/);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("createManagedGatewayControl query", () => {
  it("does not query a profile owned by another process and rejects an owner change", async () => {
    const { startProcess, fakes } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    await control.request("start");
    const run = vi.fn(async () => "result");
    fakes[0]!.verifyServing.mockRejectedValueOnce(new Error("profile owned by another process"));
    await expect(control.query(run)).rejects.toThrow(/another process/);
    expect(run).not.toHaveBeenCalled();
    fakes[0]!.verifyServing
      .mockResolvedValueOnce({ pid: 123, createdAt: "fixture-time", port: 19123 })
      .mockResolvedValueOnce({ pid: 456, createdAt: "new-owner", port: 19123 });
    await expect(control.query(run)).rejects.toThrow(/discarded/);
    expect(run).toHaveBeenCalledOnce();
  });

  it("never starts the child and rejects before an explicit start", async () => {
    const { startProcess, spy } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    const run = vi.fn(async () => "ok");
    await expect(control.query(run)).rejects.toThrow(/not started/);
    control.parentConnected();
    await expect(control.query(run)).rejects.toThrow(/not started/);
    expect(run).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns the result while the same started child and parent generation stay current", async () => {
    const { startProcess } = fakeStarter();
    const control = createManagedGatewayControl({ launch, startProcess });
    control.parentConnected();
    await control.request("start");
    await expect(control.query(async () => "ok")).resolves.toBe("ok");
  });

  it.each(["stop", "disconnect", "reconnect", "exit", "replaced", "close"])(
    "aborts and discards a late result on %s",
    async (event) => {
      const { startProcess, fakes } = fakeStarter();
      const control = createManagedGatewayControl({ launch, startProcess });
      control.parentConnected();
      await control.request("start");
      const gate = deferred();
      let signal!: AbortSignal;
      const outcome = control
        .query(async (s) => {
          signal = s;
          await gate.promise;
          return "late";
        })
        .then(
          (value) => value,
          (error: Error) => error.message,
        );
      await vi.waitFor(() => expect(signal).toBeDefined());
      if (event === "stop") {
        await control.request("stop");
      } else if (event === "disconnect") {
        await control.parentDisconnected();
      } else if (event === "reconnect") {
        await control.parentDisconnected();
        control.parentConnected();
      } else if (event === "exit") {
        fakes[0]!.exit(new Error("boom"));
      } else if (event === "replaced") {
        await control.request("stop");
        await control.request("start");
      } else {
        await control.close();
      }
      expect(signal.aborted).toBe(true);
      gate.resolve();
      expect(await outcome).toMatch(/discarded/);
    },
  );
});

describe("createManagedGatewayControl (real synthetic subprocess)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "managed-gateway-control-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const realStart = ((p: Parameters<typeof startManagedGatewayProcess>[0]) =>
    startManagedGatewayProcess({
      ...p,
      resolveInvocation: (() => ({
        command: process.execPath,
        args: [
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(path.join(dir, "pid"))}, String(process.pid)); setInterval(() => {}, 1000)`,
        ],
        cwd: dir,
      })) as never,
    })) as typeof startManagedGatewayProcess;
  const readPid = async () => {
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "pid"))).toBe(true));
    await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "pid"), "utf8")).not.toBe(""));
    return Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
  };

  it("kills the real child on parent disconnect", async () => {
    const control = createManagedGatewayControl({ launch, startProcess: realStart });
    control.parentConnected();
    await control.request("start");
    const pid = await readPid();
    expect(alive(pid)).toBe(true);
    await control.parentDisconnected();
    expect(alive(pid)).toBe(false);
  });

  it("reports failure without restarting when the real child is killed", async () => {
    const onFailure = vi.fn();
    const control = createManagedGatewayControl({ launch, startProcess: realStart, onFailure });
    control.parentConnected();
    await control.request("start");
    const pid = await readPid();
    process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    expect(await control.request("status")).toEqual({ state: "failed" });
    await control.close();
  });
});

it("refuses to start or change shared roots when the owner opts out", async () => {
  const { startProcess, spy } = fakeStarter();
  const write = vi.fn(async () => undefined);
  const control = createManagedGatewayControl({
    launch,
    startProcess,
    sharedRootConfig: { read: async () => ({ editable: false, unmanageable: true }), write },
  });
  control.parentConnected();
  expect(await control.request("start")).toEqual({ state: "failed", unmanageable: true });
  expect(spy).not.toHaveBeenCalled();
  await expect(control.request("setSharedRoot", "/srv/shared")).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  await control.close();
});

it("issues a new private credential for each explicit child generation", async () => {
  const { startProcess, spy } = fakeStarter();
  const control = createManagedGatewayControl({ launch, startProcess });
  control.parentConnected();
  await control.request("start");
  const first = await control.query(async (_signal, _port, token) => token);
  await control.request("stop");
  await control.request("start");
  const second = await control.query(async (_signal, _port, token) => token);
  expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(second).not.toBe(first);
  expect(spy.mock.calls[0]?.[0]).toMatchObject({ token: first });
  expect(spy.mock.calls[1]?.[0]).toMatchObject({ token: second });
  await control.close();
});
