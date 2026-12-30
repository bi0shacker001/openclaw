import { addAbortSignal, type Readable } from "node:stream";
import { readByteStreamWithLimit } from "@openclaw/media-core/read-byte-stream-with-limit";
import { decodeUtf8Input } from "../../infra/utf8-input.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";

export const GATEWAY_CALL_PARAMS_STDIN_MAX_BYTES = 1024 * 1024;

export function parseGatewayCallParams(value = "{}"): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error("--params must be valid JSON.");
  }
}

type ParamsStdinStream = Readable & { isTTY?: boolean };

/**
 * Resolves `gateway call` params. Raw stdin content is never echoed in errors, so secret values
 * piped through `--params-stdin` cannot leak through diagnostics.
 */
export async function resolveGatewayCallParams(
  opts: { params?: unknown; paramsStdin?: boolean },
  explicitParams: boolean,
  stdin: ParamsStdinStream = process.stdin,
): Promise<unknown> {
  if (!opts.paramsStdin) {
    return parseGatewayCallParams(String(opts.params ?? "{}"));
  }
  if (explicitParams) {
    throw new Error("--params and --params-stdin are mutually exclusive.");
  }
  if (stdin.isTTY) {
    throw new Error("--params-stdin refuses to read from an interactive terminal; pipe the JSON.");
  }
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const source = signal ? addAbortSignal(signal, stdin) : stdin;
  const bytes = await readByteStreamWithLimit(source, {
    maxBytes: GATEWAY_CALL_PARAMS_STDIN_MAX_BYTES,
    onOverflow: ({ maxBytes }) =>
      new Error(`--params-stdin input exceeds ${maxBytes} bytes.`),
  });
  signal?.throwIfAborted();
  return parseGatewayCallParams(decodeUtf8Input(bytes, "--params-stdin"));
}
