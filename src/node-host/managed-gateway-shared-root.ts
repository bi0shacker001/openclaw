import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { MANAGED_GATEWAY_SHARED_ROOT_ENV } from "../infra/managed-gateway-mode.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
export { MANAGED_GATEWAY_SHARED_ROOT_ENV } from "../infra/managed-gateway-mode.js";

/**
 * An optional existing, separately provisioned directory visible to this service account.
 * The parent does not take ownership of it, pick another path, or change the private workspace.
 */
export function resolveManagedGatewaySharedRoot(params: {
  env: NodeJS.ProcessEnv;
  privatePaths: readonly string[];
}): string | undefined {
  const configured = params.env[MANAGED_GATEWAY_SHARED_ROOT_ENV];
  if (configured === undefined) {
    return undefined;
  }
  if (
    !path.isAbsolute(configured) ||
    path.resolve(configured) !== configured ||
    configured === path.parse(configured).root
  ) {
    throw new Error("Managed Gateway shared root must be a specific absolute directory");
  }
  try {
    const resolved = realpathSync(configured);
    if (resolved !== configured || !statSync(resolved).isDirectory()) {
      throw new Error();
    }
    for (const privatePath of params.privatePaths) {
      const privateReal = resolveIdentityPathViaExistingAncestorSync(privatePath);
      if (overlaps(resolved, privateReal)) {
        throw new Error();
      }
    }
    accessSync(resolved, constants.R_OK | constants.W_OK | constants.X_OK);
    return resolved;
  } catch {
    throw new Error(
      "Managed Gateway shared root must be accessible and separate from its private workspace and state",
    );
  }
}

function overlaps(a: string, b: string): boolean {
  const within = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
    );
  };
  return within(a, b) || within(b, a);
}
