import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";

// Identity, paths, credentials and Gateway authentication are deliberately not writable.
const text = z.string().min(1).max(512);
const list = z.array(text).max(256);
const model = z.union([
  text,
  z.strictObject({ primary: text.optional(), fallbacks: list.optional() }),
]);
const toolPolicy = z.strictObject({
  allow: list.nullable().optional(),
  alsoAllow: list.nullable().optional(),
  deny: list.nullable().optional(),
});
const settingsSchema = z.strictObject({
  model: model.nullable().optional(),
  modelProfile: text.nullable().optional(),
  utilityModel: model.nullable().optional(),
  decisionModel: z.string().max(512).nullable().optional(),
  thinkingDefault: z.enum(ALL_THINKING_LEVELS).nullable().optional(),
  verboseDefault: z.enum(["off", "on", "full"]).nullable().optional(),
  reasoningDefault: z.enum(["on", "off", "stream"]).nullable().optional(),
  fastModeDefault: z
    .union([z.boolean(), z.literal("auto"), z.literal("ultrafast")])
    .nullable()
    .optional(),
  skills: list.nullable().optional(),
  tools: toolPolicy.optional(),
});
const keys = Object.keys(settingsSchema.shape);
const revisionSchema = z.string().min(1).max(256);
export const managedAgentSettingsUpdateSchema = z.strictObject({
  revision: revisionSchema,
  settings: settingsSchema.refine((value) => Object.keys(value).length > 0),
});

export function readManagedAgentSettings(reply: unknown, agentId: string) {
  if (
    !isRecord(reply) ||
    !revisionSchema.safeParse(reply.hash).success ||
    !isRecord(reply.config) ||
    !isRecord(reply.config.agents) ||
    !isRecord(reply.config.agents.entries) ||
    !Object.hasOwn(reply.config.agents.entries, agentId)
  ) {
    throw new Error("Invalid managed agent configuration");
  }
  const entry = reply.config.agents.entries[agentId];
  if (!isRecord(entry)) {
    throw new Error("Invalid managed agent configuration");
  }
  const projected: Record<string, unknown> = {};
  for (const key of keys) {
    if (!Object.hasOwn(entry, key)) {
      continue;
    }
    if (key === "tools") {
      if (!isRecord(entry.tools)) {
        throw new Error("Invalid managed agent tool policy");
      }
      const tools = entry.tools;
      projected.tools = Object.fromEntries(
        ["allow", "alsoAllow", "deny"]
          .filter((name) => Object.hasOwn(tools, name))
          .map((name) => [name, tools[name]]),
      );
    } else {
      projected[key] = entry[key];
    }
  }
  return { revision: reply.hash as string, settings: settingsSchema.parse(projected) };
}

export function buildManagedAgentSettingsPatch(
  agentId: string,
  input: z.infer<typeof managedAgentSettingsUpdateSchema>,
) {
  return {
    raw: JSON.stringify({ agents: { entries: { [agentId]: input.settings } } }),
    baseHash: input.revision,
    response: "summary" as const,
  };
}
