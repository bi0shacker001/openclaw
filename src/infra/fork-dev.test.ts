import { afterEach, expect, it, vi } from "vitest";
import {
  parseForkDevQualification,
  parseForkDevSourcePin,
  readForkDevQualification,
} from "./fork-dev.js";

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
      url.endsWith("/ref/notes/omw/dev-qualified")
        ? { ref: "refs/notes/omw/dev-qualified", object: { type: "commit", sha: pointer } }
        : { sha: pointer, message: JSON.stringify(qualification) },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(readForkDevQualification()).resolves.toEqual({
    ...qualification,
    metadataCommit: pointer,
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/bi0shacker001/openclaw/git/ref/notes/omw/dev-qualified",
    `https://api.github.com/repos/bi0shacker001/openclaw/git/commits/${pointer}`,
  ]);
});

it("does not fall back to stock or arbitrary source when Dev is unqualified", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  await expect(readForkDevQualification()).rejects.toThrow("qualification unavailable");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("retains the running historical qualification pin after the Dev metadata head advances", async () => {
  const head = "d".repeat(40);
  const pin = { metadataCommit: pointer, sourceCommit: qualification.sourceCommit };
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("/ref/notes/omw/dev-qualified")
        ? { ref: "refs/notes/omw/dev-qualified", object: { type: "commit", sha: head } }
        : url.includes("/compare/")
          ? { status: "ahead", merge_base_commit: { sha: pointer } }
          : { sha: pointer, message: JSON.stringify(qualification) },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  expect(parseForkDevSourcePin(pin)).toEqual(pin);
  await expect(readForkDevQualification(undefined, pin)).resolves.toEqual({
    ...qualification,
    metadataCommit: pointer,
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/bi0shacker001/openclaw/git/ref/notes/omw/dev-qualified",
    `https://api.github.com/repos/bi0shacker001/openclaw/compare/${pointer}...${head}?per_page=1`,
    `https://api.github.com/repos/bi0shacker001/openclaw/git/commits/${pointer}`,
  ]);
});

it.each(["diverged", "ahead"])(
  "rejects an unproven qualification ancestry (%s)",
  async (status) => {
    const head = "d".repeat(40);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.endsWith("/ref/notes/omw/dev-qualified")
            ? { ref: "refs/notes/omw/dev-qualified", object: { type: "commit", sha: head } }
            : { status, merge_base_commit: { sha: "e".repeat(40) } },
        ),
      ),
    );
    await expect(
      readForkDevQualification(undefined, {
        metadataCommit: pointer,
        sourceCommit: qualification.sourceCommit,
      }),
    ).rejects.toThrow("qualification history");
  },
);

it("rejects a metadata pin whose record names another source commit", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/ref/notes/omw/dev-qualified")
          ? { ref: "refs/notes/omw/dev-qualified", object: { type: "commit", sha: pointer } }
          : { sha: pointer, message: JSON.stringify(qualification) },
      ),
    ),
  );
  await expect(
    readForkDevQualification(undefined, { metadataCommit: pointer, sourceCommit: "e".repeat(40) }),
  ).rejects.toThrow("does not match its source");
  expect(
    parseForkDevSourcePin({ metadataCommit: "main", sourceCommit: qualification.sourceCommit }),
  ).toBeNull();
});

it("preserves legacy qualification history while the canonical notes ref is absent", async () => {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/ref/notes/omw/dev-qualified")) {
      return new Response(null, { status: 404 });
    }
    if (url.endsWith("/ref/heads/omw/dev-qualified")) {
      return Response.json({
        ref: "refs/heads/omw/dev-qualified",
        object: { type: "commit", sha: pointer },
      });
    }
    return Response.json({ sha: pointer, message: JSON.stringify(qualification) });
  });
  vi.stubGlobal("fetch", fetch);
  await expect(readForkDevQualification()).resolves.toEqual({
    ...qualification,
    metadataCommit: pointer,
  });
});
