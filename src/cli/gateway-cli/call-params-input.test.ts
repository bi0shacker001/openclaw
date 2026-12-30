import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  GATEWAY_CALL_PARAMS_STDIN_MAX_BYTES,
  resolveGatewayCallParams,
} from "./call-params-input.js";

const SECRET = "synthetic-secret-value";

function stdin(chunks: Array<string | Buffer>, isTTY = false) {
  return Object.assign(Readable.from(chunks), { isTTY });
}

describe("resolveGatewayCallParams", () => {
  it("parses --params when stdin is not requested", async () => {
    await expect(resolveGatewayCallParams({ params: '{"a":1}' }, true)).resolves.toEqual({ a: 1 });
    await expect(resolveGatewayCallParams({}, false)).resolves.toEqual({});
  });

  it("reads JSON params from piped stdin", async () => {
    const params = await resolveGatewayCallParams(
      { params: "{}", paramsStdin: true },
      false,
      stdin([`{"name":"API_KEY",`, `"value":"${SECRET}"}`]),
    );
    expect(params).toEqual({ name: "API_KEY", value: SECRET });
  });

  it("is mutually exclusive with an explicit --params", async () => {
    await expect(
      resolveGatewayCallParams({ params: "{}", paramsStdin: true }, true, stdin(["{}"])),
    ).rejects.toThrow("mutually exclusive");
  });

  it("refuses an interactive terminal", async () => {
    await expect(
      resolveGatewayCallParams({ paramsStdin: true }, false, stdin([], true)),
    ).rejects.toThrow("interactive terminal");
  });

  it("does not leak input in invalid JSON errors", async () => {
    const error = await resolveGatewayCallParams(
      { paramsStdin: true },
      false,
      stdin([`{"value":"${SECRET}`]),
    ).catch((e: unknown) => e as Error);
    expect(error.message).toBe("--params must be valid JSON.");
    expect(error.message).not.toContain(SECRET);
  });

  it("rejects invalid UTF-8 without echoing bytes", async () => {
    const error = await resolveGatewayCallParams(
      { paramsStdin: true },
      false,
      stdin([Buffer.from([0x7b, 0xff, 0x7d])]),
    ).catch((e: unknown) => e as Error);
    expect(error.message).toContain("valid UTF-8");
  });

  it("bounds the input size", async () => {
    const error = await resolveGatewayCallParams(
      { paramsStdin: true },
      false,
      stdin([Buffer.alloc(GATEWAY_CALL_PARAMS_STDIN_MAX_BYTES + 1, 0x20)]),
    ).catch((e: unknown) => e as Error);
    expect(error.message).toContain("exceeds");
  });
});
