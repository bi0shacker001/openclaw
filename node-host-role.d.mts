import type { ManagedNodeRole } from "./src/node-host/managed-node-conversion.js";
export function applyManagedNodeRole(
  env: NodeJS.ProcessEnv,
  role: ManagedNodeRole,
): NodeJS.ProcessEnv;
export function assertLocalNodeRole(role: unknown): ManagedNodeRole;
export function readLocalNodeRole(runtimeDirectory: string): ManagedNodeRole | undefined;
export function commitLocalNodeRole(runtimeDirectory: string, role: ManagedNodeRole): void;
export type PendingLocalNodeRole = {
  requestId: string;
  expectedMode: "ordinary" | "managed";
  role: ManagedNodeRole;
};
export function readPendingLocalNodeRole(
  runtimeDirectory: string,
): PendingLocalNodeRole | undefined;
export function stagePendingLocalNodeRole(
  runtimeDirectory: string,
  pending: PendingLocalNodeRole,
): void;
export function clearPendingLocalNodeRole(runtimeDirectory: string, requestId: string): void;
