import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

const RequiredWorkerProfileProjectionSchema = closedObject({
  id: NonEmptyString,
  providerId: Type.Optional(NonEmptyString),
  executionModes: Type.Optional(
    Type.Array(Type.Union([Type.Literal("worker-turn"), Type.Literal("remote-exec")])),
  ),
  inference: Type.Optional(Type.Literal("worker")),
  persistentWorkspace: Type.Optional(Type.Literal(true)),
});

export const AgentsListPlacementProperties = {
  sessionPlacement: Type.Optional(
    closedObject({
      hasDispatchableCloudProfile: Type.Optional(Type.Literal(true)),
      requiredProfile: Type.Optional(RequiredWorkerProfileProjectionSchema),
      // Display-only, roster-filtered policy. No device IDs or admission claims.
      requiredAgentProfiles: Type.Optional(
        Type.Record(NonEmptyString, RequiredWorkerProfileProjectionSchema),
      ),
    }),
  ),
};

export const AgentsListParamsSchema = closedObject({
  includeSessionPlacement: Type.Optional(Type.Boolean()),
});

export type AgentsListParams = Static<typeof AgentsListParamsSchema>;
