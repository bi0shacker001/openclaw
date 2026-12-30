import { afterEach, expect, it, vi } from "vitest";
import { parseForkDevQualification, readForkDevQualification } from "./fork-dev.js";

const pointer = "a".repeat(40);
const qualification = {
  sourceCommit: "b".repeat(40),
  sourceVersion: "2026.12.24-beta.3",
  version: "2026.12.24-beta.3.omw.34",
  runNumber: 34,
  workflowRunId: 1234,
  archiveSha256: "c".repeat(64),
};
afterEach(() => vi.unstubAllGlobals());

it("preserves exact full upstream provenance and the qualification run", () => {
  expect(parseForkDevQualification(qualification)).toEqual(qualification);
  expect(
    parseForkDevQualification({ ...qualification, version: "2026.12.24-omw.34" }),
  ).toMatchObject({
    sourceVersion: "2026.12.24-beta.3",
    version: "2026.12.24-omw.34",
  });
});

it.each([
  { sourceCommit: "main" },
  { sourceCommit: "b".repeat(7) },
  { version: "2026.12.24-beta.4.omw.34" },
  { version: "2026.12.24-beta.3" },
  { version: "2026.12.24-beta.3.omw.35" },
  { runNumber: 0 },
  { workflowRunId: 1.5 },
  { archiveSha256: "a" },
])("rejects substituted qualification fields %j", (change) => {
  expect(() => parseForkDevQualification({ ...qualification, ...change })).toThrow();
});

it("reads only the exact native fork qualification ref and its immutable metadata commit", async () => {
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("/ref/heads/omw/dev-qualified")
        ? { ref: "refs/heads/omw/dev-qualified", object: { type: "commit", sha: pointer } }
        : { sha: pointer, message: JSON.stringify(qualification) },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(readForkDevQualification()).resolves.toEqual(qualification);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/bi0shacker001/openclaw/git/ref/heads/omw/dev-qualified",
    `https://api.github.com/repos/bi0shacker001/openclaw/git/commits/${pointer}`,
  ]);
});

it("does not fall back to stock or arbitrary source when Dev is unqualified", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  await expect(readForkDevQualification()).rejects.toThrow("qualification unavailable");
  expect(fetch).toHaveBeenCalledTimes(1);
});
