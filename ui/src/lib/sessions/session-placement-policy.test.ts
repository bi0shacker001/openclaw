import { describe, expect, it } from "vitest";
import { requiredProfileForAgent } from "./session-placement-policy.ts";

describe("read-only required persona placement projection", () => {
  it("uses only the selected actor profile and never a scalar fallback in mapped mode", () => {
    const policy = {
      requiredAgentProfiles: {
        main: { id: "primary", providerId: "device" },
        secondary: { id: "secondary", providerId: "device" },
      },
      requiredProfile: { id: "must-not-use" },
    };
    expect(requiredProfileForAgent(policy, "main")?.id).toBe("primary");
    expect(requiredProfileForAgent(policy, "secondary")?.id).toBe("secondary");
    for (const id of [undefined, "other", "constructor"]) {
      expect(requiredProfileForAgent(policy, id)).toBeUndefined();
    }
    expect(requiredProfileForAgent({ requiredProfile: { id: "legacy" } }, "other")?.id).toBe(
      "legacy",
    );
  });
});
