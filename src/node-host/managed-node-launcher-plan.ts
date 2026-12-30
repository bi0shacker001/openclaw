import path from "node:path";

/** Derive the running, local user unit from the process cgroup, never remote parameters. */
export function resolveCurrentNodeUserUnit(cgroup: string, uid: number): string | undefined {
  const match = cgroup
    .split("\n")
    .find((line) => line.startsWith("0::"))
    ?.slice(3);
  const components = match?.split("/") ?? [];
  const managerIndex = components.indexOf(`user@${uid}.service`);
  const unit = components.at(-1);
  if (
    managerIndex < 0 ||
    managerIndex === components.length - 1 ||
    !unit ||
    !/^[a-zA-Z0-9_.@-]+\.service$/u.test(unit)
  )
    return;
  return unit;
}

/** Preserve the native node arguments (including profile and gateway endpoint) and change only its executable package. */
export function planNodeLauncherRefresh(
  previous: readonly string[],
  entry: string,
  executable: string,
): string[] {
  const start = previous.findIndex((v, i) => v === "node" && previous[i + 1] === "run");
  if (start < 1 || !path.isAbsolute(entry) || !path.isAbsolute(executable))
    throw new Error(
      "The existing node service does not have a recognizable native launch command.",
    );
  const launcher = previous.slice(0, start);
  // Native installed launcher, either CLI executable or Node plus the package CLI. Never bypass arbitrary wrappers.
  const direct = launcher.findIndex((arg) =>
    /[/\\](?:openclaw|openclaw\.(?:mjs|js)|dist[/\\]index\.(?:mjs|js))$/u.test(arg),
  );
  if (
    direct < 0 ||
    direct > 1 ||
    (direct === 1 && !/[/\\](?:node|bun)(?:\.exe)?$/u.test(launcher[0]!))
  )
    throw new Error(
      "The existing node supervisor uses an operator-owned launcher wrapper; no changes were made.",
    );
  return [executable, entry, ...previous.slice(direct + 1)];
}
