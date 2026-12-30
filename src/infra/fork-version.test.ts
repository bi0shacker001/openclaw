import { describe, expect, it } from "vitest";
import { formatForkVersion, isForkVersion, parseForkVersion } from "./fork-version.js";
import { compareOpenClawReleaseVersions as cmp, parseOpenClawReleaseVersion } from "./semver.js";

describe("formatForkVersion", () => {
  it.each([
    ["2026.12.24-beta.3", "2026.12.24-beta.3.omw.32"],
    ["2026.12.24-alpha.2", "2026.12.24-alpha.2.omw.32"],
    ["2026.12.24-1", "2026.12.24-1.omw.32"],
    ["2026.12.24", "2026.12.24-omw.32"],
  ])("preserves upstream %s", (upstream, expected) => {
    expect(formatForkVersion(upstream, 32)).toBe(expected);
    expect(parseForkVersion(expected)?.revision).toBe(32);
  });
  it("emits the legacy form only for the explicit bridge option", () => {
    const bridge = formatForkVersion("2026.12.24-beta.3", 33, { legacyBridge: true });
    expect(bridge).toBe("2026.12.24-omw.33");
  });
  it.each([
    "v2026.12.24",
    "2026.12.24-rc.1",
    "2026.12.24-omw.1",
    "2026.12.24-beta.3.omw.1",
    " 2026.12.24",
  ])("rejects upstream %s", (upstream) => {
    expect(() => formatForkVersion(upstream, 1)).toThrow("Invalid upstream");
  });
  it.each([0, -1, 1.5, Number.NaN, 2 ** 53])("rejects revision %s", (revision) => {
    expect(() => formatForkVersion("2026.12.24", revision)).toThrow("Invalid OMW revision");
  });
});

describe("parseForkVersion", () => {
  it("keeps the full upstream identifier", () => {
    expect(parseForkVersion("2026.12.24-beta.3.omw.32")).toEqual({
      version: "2026.12.24-beta.3.omw.32",
      dateCore: "2026.12.24",
      year: 2026,
      month: 12,
      day: 24,
      upstream: "2026.12.24-beta.3",
      revision: 32,
      legacy: false,
    });
  });
  it("recognizes legacy versions without claiming a stable upstream", () => {
    expect(parseForkVersion("2026.12.24-omw.32")).toMatchObject({
      upstream: null,
      legacy: true,
      revision: 32,
    });
  });
  it.each([
    "2026.12.24-beta.3.omw.0",
    "2026.12.24-beta.3.omw.01",
    "2026.12.24-beta.3.omw.9007199254740993",
    "2026.12.24-beta.3.omw",
    "2026.12.24-beta.omw.1",
    "2026.12.24-rc.1.omw.1",
    "2026.12.24-0.omw.1",
    "2026.12.24-omw.1+build",
    "2026.13.24-omw.1",
    "2026.12.32-omw.1",
    "v2026.12.24-omw.1",
    " 2026.12.24-omw.1",
    "2026.12.24",
    "2026.12.24-beta.3",
  ])("rejects malformed or non-fork version %s", (value) => {
    expect(parseForkVersion(value)).toBeNull();
    expect(isForkVersion(value)).toBe(false);
  });
});

describe("OpenClaw release comparison with fork versions", () => {
  it("recognizes modern fork versions in the native release parser", () => {
    expect(parseOpenClawReleaseVersion("2026.12.24-beta.3.omw.32")?.version).toBe(
      "2026.12.24-beta.3.omw.32",
    );
    expect(parseOpenClawReleaseVersion("2026.12.24-1.omw.32")?.version).toBe("2026.12.24-1.omw.32");
    expect(parseOpenClawReleaseVersion("2026.12.24-beta.3.omw.0")).toBeNull();
    expect(parseOpenClawReleaseVersion("2026.12.24-rc.1.omw.1")).toBeNull();
  });
  it("lets a modern release update a legacy release without a downgrade", () => {
    expect(cmp("2026.12.24-beta.3.omw.34", "2026.12.24-omw.33")).toBe(1);
    expect(cmp("2026.12.24-omw.33", "2026.12.24-beta.3.omw.34")).toBe(-1);
  });
  it("orders old, bridge, and modern releases", () => {
    const bridge = formatForkVersion("2026.12.24-beta.3", 34, { legacyBridge: true });
    const modern = formatForkVersion("2026.12.24-beta.3", 35);
    expect(cmp(bridge, "2026.12.24-omw.33")).toBe(1);
    expect(cmp(modern, bridge)).toBe(1);
    expect(cmp(bridge, modern)).toBe(-1);
    expect(cmp(formatForkVersion("2026.12.24-beta.3", 34), bridge)).toBe(0);
  });
  it("orders same-date forks transitively by revision", () => {
    const ordered = [
      "2026.12.24-omw.33",
      "2026.12.24-alpha.1.omw.34",
      "2026.12.24-beta.3.omw.35",
      "2026.12.24-1.omw.36",
    ];
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        expect(cmp(a, b)).toBe(Math.sign(i - j));
      }
    }
  });
  it("prioritizes the date over the revision", () => {
    expect(cmp("2026.12.25-omw.1", "2026.12.24-beta.3.omw.99")).toBe(1);
    expect(cmp("2026.11.30-beta.3.omw.99", "2026.12.1-omw.1")).toBe(-1);
  });
  it("keeps stock semver behavior unchanged", () => {
    expect(cmp("2026.6.6", "2026.6.6-beta.1")).toBe(1);
    expect(cmp("2026.6.6-beta.2", "2026.6.6-beta.1")).toBe(1);
    expect(cmp("2026.5.3-1", "2026.5.3")).toBe(1);
    expect(cmp("2026.5.3-2", "2026.5.3-1")).toBe(1);
    expect(cmp("2026.12.24-beta.3.omw.1", "2026.12.24")).toBe(-1);
    expect(cmp("2026.12.24-beta.3.omw.1", "2026.12.24-beta.3")).toBe(1);
  });
});
