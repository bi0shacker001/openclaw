import { z } from "zod";
import { parseDurationMs } from "../cli/parse-duration.js";
import { workerWorkspaceDurabilitySchema } from "../plugins/worker-retention.js";
import { normalizeCloudRepo } from "./cloud-worker-project-profiles.js";
import { validateProviderSettings } from "./provider-settings.js";
import { validateRequiredAgentDeviceBindings } from "./required-agent-device-placement.js";
import { projectConfigFieldMetadata } from "./schema.field-metadata.js";
import { configUiMetadata } from "./zod-schema.sensitive.js";

const CloudWorkerSettingsSchema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  const message = validateProviderSettings(value, "Worker profile");
  if (message) {
    ctx.addIssue({ code: "custom", message });
  }
});

const CloudWorkerProfileSchema = z
  .strictObject({
    provider: z.string().trim().min(1).register(configUiMetadata, {
      label: "Cloud Worker Provider",
      help: "Worker provider id registered by a plugin. The configured plugin must expose this id before the gateway can provision environments from the profile.",
    }),
    install: z.enum(["bundle", "npm"]).optional().default("bundle").register(configUiMetadata, {
      label: "Cloud Worker Install Method",
      help: 'Worker installation method: "bundle" (default) transfers the gateway\'s content-hashed installed build and supports released, development, and unreleased versions; "npm" installs the exact gateway version and is available only when that version is released.',
    }),
    workspaceDurability: workerWorkspaceDurabilitySchema.optional().register(configUiMetadata, {
      label: "Repository Workspace Durability",
      help: "Mirrored by default. Retained-disk repositories require an exact-resource managed-node provider and an explicit finite compute window in seconds. The original disk remains authoritative between turns; Move to Gateway exports and retires it.",
    }),
    suspendAfter: z
      .string()
      .refine((value) => {
        try {
          return /(?:ms|s|m|h|d)$/i.test(value) && parseDurationMs(value) >= 60_000;
        } catch {
          return false;
        }
      }, "Worker profile suspendAfter must be a duration of at least 1m")
      .optional()
      .register(configUiMetadata, {
        label: "Cloud Worker Idle Suspend Duration",
        help: "Automatically reclaims an idle cloud worker after this duration, such as 45m or 2h; the next message provisions a replacement. Minimum: 1m. Leave unset to keep workers running.",
      }),
    readyWorkers: z.number().int().nonnegative().optional().register(configUiMetadata, {
      label: "Cloud Worker Ready Reserve Target",
      help: "Target unassigned prepared workers per eligible project using this profile (default: 1), subject to the Gateway-wide prepared pool cap. Set 0 to disable this profile's reserves while preserving snapshot reuse. Preparing workers and unconfirmed reserve cleanup count toward the target.",
    }),
    settings: CloudWorkerSettingsSchema.optional().register(configUiMetadata, {
      label: "Cloud Worker Provider Settings",
      help: "Provider-owned settings validated by the selected plugin. Use SecretRef objects for secret-bearing values; opaque settings do not gain automatic secret resolution.",
    }),
  })
  .register(configUiMetadata, {
    label: "Cloud Worker Profile",
    help: "One cloud worker profile selected by name when creating an environment. Keep provider credentials in supported references rather than embedding secret material in this block.",
  });
const CloudWorkerProfileIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value === value.trim(),
    "Worker profile ids must not contain outer whitespace",
  );
const CloudWorkerProjectKeySchema = z
  .string()
  .min(1)
  .refine(
    (value) => normalizeCloudRepo(`https://${value}`) === value,
    "Project profile keys must use lowercase host/owner/repo identities without trailing .git",
  );
const CloudWorkerProjectProfileSchema = CloudWorkerProfileIdSchema.register(configUiMetadata, {
  label: "Cloud Worker Project Profile",
  help: "Cloud worker profile name used by default when a session worktree's origin matches this repository identity.",
});

/** Opt-in required persona device map. Interactive worker turns only. */
export const RequiredAgentDevicesSchema = z
  .record(
    z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    z.strictObject({
      workerType: z.enum(["persona", "managed"]).optional(),
      profileId: CloudWorkerProfileIdSchema,
      deviceId: z.string().regex(/^[a-f0-9]{64}$/),
      workspacePath: z.string().min(2).max(4096).optional(),
    }),
  )
  .refine((value) => Object.keys(value).length > 0, "Required agent device map must not be empty");

export const CloudWorkersConfigSchema = z
  .strictObject({
    requiredAgentDevices: RequiredAgentDevicesSchema.optional(),
    requiredAgentCronJobs: z
      .record(z.uuid(), z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/))
      .optional(),
    requiredProfile: CloudWorkerProfileIdSchema.optional().register(configUiMetadata, {
      label: "Required Worker Profile",
      help: "Require every session to execute on this worker profile. Sessions are placed automatically and cannot fall back to Gateway execution. Unavailable workers block turns, not Gateway startup.",
    }),
    desktop: z.boolean().optional().register(configUiMetadata, {
      label: "Cloud Worker Desktop (Labs)",
      help: "Enables the experimental worker.desktop.observe surface and web app Desktop panel for desktop-capable cloud worker environments.",
    }),
    preparedPool: z
      .strictObject({
        maxTotal: z.number().int().nonnegative().optional().register(configUiMetadata, {
          label: "Cloud Worker Ready Reserve Cap",
          help: "Gateway-wide cap on unassigned prepared cloud workers across projects and profiles (default: 4). Preparing workers and unconfirmed reserve cleanup count toward the cap. Set 0 to drain unassigned reserves and disable replenishment while preserving snapshot reuse and active sessions.",
        }),
      })
      .optional()
      .register(configUiMetadata, {
        label: "Cloud Worker Prepared Pool",
        help: "Limits for prepared cloud workers kept ready for later sessions. Reserves incur running-machine charges until provider cleanup completes; their fixed expiry follows actual project demand and the provider's existing idle policy.",
      }),
    projectProfiles: z
      .record(CloudWorkerProjectKeySchema, CloudWorkerProjectProfileSchema)
      .optional()
      .register(configUiMetadata, {
        label: "Cloud Worker Project Profiles",
        help: "Default cloud worker profile names keyed by normalized lowercase repository identity (host/owner/repo). Explicit dispatch profile ids take precedence.",
      }),
    profiles: z
      .record(CloudWorkerProfileIdSchema, CloudWorkerProfileSchema)
      .optional()
      .register(configUiMetadata, {
        label: "Cloud Worker Profiles",
        help: "Named cloud worker profiles. Each profile selects a worker provider registered by a plugin and carries provider-owned settings.",
      }),
  })
  .superRefine((value, context) => {
    if (
      value.requiredAgentCronJobs !== undefined &&
      (value.requiredAgentDevices === undefined ||
        Object.values(value.requiredAgentCronJobs).some(
          (id) => !Object.hasOwn(value.requiredAgentDevices!, id),
        ))
    ) {
      context.addIssue({
        code: "custom",
        path: ["requiredAgentCronJobs"],
        message: "Scheduled persona jobs require an exact mapped canonical owner.",
      });
    }
    if (value.requiredAgentDevices !== undefined) {
      if (value.requiredProfile !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["requiredAgentDevices"],
          message: "Per-agent device bindings cannot coexist with the global required profile.",
        });
        return;
      }
      try {
        validateRequiredAgentDeviceBindings(value.requiredAgentDevices, value.profiles ?? {});
        for (const binding of Object.values(value.requiredAgentDevices)) {
          if (value.profiles?.[binding.profileId]?.install !== "bundle") {
            throw new Error("Required persona profiles must use the exact Gateway worker bundle.");
          }
        }
      } catch (error) {
        context.addIssue({
          code: "custom",
          path: ["requiredAgentDevices"],
          message:
            error instanceof Error ? error.message : "Invalid required persona device bindings.",
        });
      }
    }
  })
  .optional();

export const { labels: CLOUD_WORKER_FIELD_LABELS, help: CLOUD_WORKER_FIELD_HELP } =
  projectConfigFieldMetadata(CloudWorkersConfigSchema, "cloudWorkers");
