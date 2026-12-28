import { AsyncLocalStorage } from "node:async_hooks";
import type { TrustedSessionOwner } from "../../config/required-agent-device-placement.js";
import { RequiredWorkerProfileError } from "../../config/required-worker-profile-error.js";

type Identity = { sessionId: string; sessionKey: string; agentId: string };
type Scope = {
  identity: Identity;
  owner: TrustedSessionOwner;
  assertCurrent: () => void;
  active: boolean;
};
const dispatchScope = new AsyncLocalStorage<Scope>();

/** Only call after the Gateway has captured canonical session storage authority. */
export async function withRequiredDeviceDispatchOwner<T>(
  identity: Identity,
  owner: TrustedSessionOwner,
  assertCurrent: () => void,
  run: () => Promise<T>,
): Promise<T> {
  if (
    !identity.sessionId ||
    identity.agentId !== owner.agentId ||
    identity.sessionKey !== owner.sessionKey ||
    owner.storageOwnerAgentId !== owner.agentId
  ) {
    throw new RequiredWorkerProfileError("Persona dispatch storage identity does not match.");
  }
  assertCurrent();
  const scope = {
    identity: { ...identity },
    owner: { ...owner },
    assertCurrent,
    active: true,
  };
  try {
    return await dispatchScope.run(scope, run);
  } finally {
    scope.active = false;
  }
}

/**
 * Capture the exact operation's canonical owner before asynchronous transport
 * settlement crosses into an independently created websocket callback.
 * The returned assertion cannot outlive that operation's source authority.
 */
export function captureRequiredDeviceDispatchOwner(
  identity: Identity,
): () => TrustedSessionOwner | undefined {
  const scope = dispatchScope.getStore();
  if (
    !scope?.active ||
    scope.identity.sessionId !== identity.sessionId ||
    scope.identity.agentId !== identity.agentId ||
    scope.identity.sessionKey !== identity.sessionKey
  ) {
    return () => undefined;
  }
  return () => {
    if (!scope.active) {
      throw new RequiredWorkerProfileError("Persona dispatch owner scope was released.");
    }
    scope.assertCurrent();
    return { ...scope.owner };
  };
}
