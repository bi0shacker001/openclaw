import type { ManagedNodeRole } from "./src/node-host/managed-node-conversion.js";
export function applyManagedNodeRole(
  env: NodeJS.ProcessEnv,
  role: ManagedNodeRole,
): NodeJS.ProcessEnv;
export function assertLocalNodeRole(role: unknown): ManagedNodeRole;
export function readLocalNodeRole(runtimeDirectory: string): ManagedNodeRole | undefined;
export function commitLocalNodeRole(runtimeDirectory: string, role: ManagedNodeRole): void;
