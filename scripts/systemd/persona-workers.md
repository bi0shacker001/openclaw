# Dedicated Linux persona workers

The system unit instance name is the dedicated Linux account and group. The
agent ID is independent. The system manager runs the account prerequisite,
then launches the node with the account's permissions. The gateway never
needs root. Install both unit templates from this directory in the system
unit directory on the worker host. Use a system-wide, administrator-owned
OpenClaw installation with the persona worker feature on both ends.

## Host policy

Declare one instance per persona. For example, for an unused account named
`example-worker`, supply these three root-owned files beneath
`/etc/openclaw/personas/example-worker/`. Neither the account nor the
gateway may write these files or their parent directories. Review existing
account names, groups and paths before adoption. Sysusers preserves existing
identities and tmpfiles can change the ownership and mode of an existing
directory. Never point two instances at the same home or workspace.

`sysusers.conf` requests a persistent system account and matching group.

```text
u example-worker - "Example persona" /var/lib/example-worker /usr/sbin/nologin
```

`tmpfiles.conf` creates persistent directories. These entries have no expiry.

```text
d /var/lib/example-worker 0700 example-worker example-worker -
d /var/lib/example-worker/workspace 0700 example-worker example-worker -
```

`worker.env` identifies the persona and the expected local SELinux contexts.
Replace both placeholders with the exact contexts from the site's policy.

```text
OPENCLAW_PERSONA_ID=example
OPENCLAW_PERSONA_WORKSPACE=/var/lib/example-worker/workspace
OPENCLAW_PERSONA_CONTEXT=<process-context>
OPENCLAW_PERSONA_WORKSPACE_CONTEXT=<workspace-context>
```

Configure the confined domain transition and persistent file labels through
the host's SELinux policy. Use an instance drop-in with `SELinuxContext=` if
the policy requires an explicit transition. The worker checks enforcing mode,
its process context, and the workspace label and private ownership at startup.
It does not install policy, relabel existing data, or prove confinement remotely.
Check cross-account access denials on the deployment host.

## Enrollment and activation

The unit `openclaw-persona-account@example-worker.service` can run separately
before enrollment. Pair the node under that identity using normal OpenClaw
device enrollment. Keep its state and credentials in the private home.
Use the paired device ID in the gateway's existing device profile with
bundle installation and gateway inference. Set the corresponding
`cloudWorkers.requiredAgentDevices.example` binding to that profile ID,
device ID, `workerType` of `persona` and the exact absolute workspace path.
Required placement needs a binding for every admitted agent.

Enable the system unit `openclaw-persona@example-worker.service` after
enrollment. Do not run a second user service for the same identity. The
worker advertises its persona and workspace on the paired connection.
A missing or mismatched declaration blocks typed turn admission. The
declaration is a routing check. Linux permissions, device key protection
and SELinux enforce isolation on the host.

Stopping either service preserves the account, state and workspace.

## Managed nodes

For a parent-managed persona host, add `OPENCLAW_PERSONA_WORKER_TYPE=managed`
to its existing service-owned configuration and use `workerType: "managed"`
in the matching Gateway persona binding. A dedicated Linux service account may
explicitly select `OPENCLAW_PERSONA_ISOLATION=account` instead of the SELinux
context mode. This requires the real nonroot account and group, canonical
workspace with private 0700 ownership, and no SELinux context settings in
that service environment. The default remains `selinux` and existing strict
persona workers keep their SELinux requirements. Account isolation is Linux
account permissions, not a claim of SELinux confinement.

For an existing dedicated user-systemd node service, adopt **in place** using
a normal drop-in on its existing unit (retain the configured state directory,
profile, existing paired device identity and current workspace):

```ini
[Service]
Environment=OPENCLAW_PERSONA_ID=<existing-agent-id>
Environment=OPENCLAW_PERSONA_USER=<existing-service-account>
Environment=OPENCLAW_PERSONA_WORKSPACE=<existing-absolute-private-workspace>
Environment=OPENCLAW_PERSONA_WORKER_TYPE=managed
Environment=OPENCLAW_PERSONA_ISOLATION=account
```

For this explicit account mode, remove any obsolete persona SELinux context
settings from the existing service environment (do not change OS policy or
workspace data). Apply the drop-in and restart the same existing node through
its normal service owner or host management path once, then set the matching
Gateway binding to `managed`. Do not install another unit, recreate the account,
or re-pair the node. Its signed live managed identity must match before the
Gateway can schedule it. Subsequent managed updates use the Gateway's native
on-use update and WebUI, not repeated host-side manual updates.
A legacy persona worker or ordinary node cannot satisfy that binding, and a missing or disconnected managed node
does not move the persona to the Gateway.

The parent Gateway requests its exact release when it attempts to use
a managed persona. A qualified OMW Dev parent supplies its immutable source
qualification so the node can build the native package locally. Old managed
nodes first take the marked legacy compatibility bridge, then the exact
requested version. Administrators can also use the existing node update action.
Managed nodes do not independently discover channel updates;
they accept only the explicit matching release and still honor the host's
update policy, verified package preparation, idle handoff and launcher
rollback. An accepted update can finish during a disconnected Gateway; the
node reports its recorded result when it reconnects. A node that cannot
connect to its parent at all has to be recovered on the host. The connected node catalog reports its managed agent ID. This mode
uses the existing node-host worker runtime by default.

To make a subordinate Gateway available for parent control, set
`OPENCLAW_MANAGED_GATEWAY_PROFILE=<name>` in the same managed persona service
environment. Prepare that nondefault native OpenClaw profile under the existing
service account with its own state, Gateway configuration, authentication, and
unused port. The child uses the node's installed release, binds only to loopback
with Tailscale exposure disabled, and does not inherit the parent Gateway
credentials. The profile alone never starts it. The central Gateway administrator may use
the existing `node.invoke` method with command `gateway.lifecycle.v1` and
parameters `{ "agentId": "<bound agent>", "action": "start" }` (or `stop` /
`status`) for the exact signed managed persona node. The child stops when the
parent connection closes; reconnecting never starts it without another explicit
parent command. The node supervises the process and reports failure without
restarting it. Child channel ingress, cron and Gmail watcher are disabled via
native runtime options. Unconfigured profiles and port collisions fail normally.
The launch sets the runtime marker `OPENCLAW_MANAGED_GATEWAY_CHILD=1` (never
inherited from the node environment). A fresh parent-issued credential authenticates
only that child generation; the child rejects its old profile token, device tokens,
and ingress credentials. The token is not written to configuration or command
arguments. The service account remains the OS trust boundary. Set
`gateway.unmanageable: true` in the child's own profile to refuse managed takeover.
The parent can still stop a child it started. Runtime mode: at startup the child skips restart-marker recovery,
durable process registration, startup observers (session resume, agent deletion,
subagent recovery, hooks), pending delivery and upstream monitoring recovery, the
`gateway:startup` internal hook and the restart-sentinel wake, while database
preparation, model preparation, health and readiness stay normal. Limitations:
this does not change plugin loading or command admission, and work queued
elsewhere in the profile is neither recovered nor discarded until a normal
Gateway runs that profile.
The existing `node.invoke` command
`gateway.sessions.list.v1` accepts the exact bound `{ "agentId": "<agent>" }`
and returns compact discovery metadata from the currently commanded child
profile. It uses the child's native local Gateway authentication, does not
copy session history, and refuses a child that is stopped or has lost its
current parent binding. A central administrator can use `gateway.admin.v1`
with the exact bound `{ "agentId": "<agent>", "operation": "<native action>",
"params": {} }` for native plugin list, enable, update, and secret-store
metadata list, set, delete operations. Secret values travel through native
child CLI stdin, not argv or the returned result. Plugin update uses only the
child's own tracked native update action. The child must already be running;
this operation does not start it.

An administrator can open an interactive terminal on the exact bound managed
persona through the native `terminal.open` method with `{ "nodeId": "<node>",
"agentId": "<bound agent>", "cols": <n>, "rows": <n> }`. The node starts the
persona account's own shell in its private workspace; the request cannot carry
a command or path, cannot be combined with `sessionKey` or `catalog`, and never
falls back to a Gateway-local terminal. The existing terminal enablement and
launch policy still apply, and the binding is checked again just before the
relay is dispatched. `gateway.terminal.v1` is advertised only for this
purpose and is refused by generic `node.invoke`.

A managed persona may also use a separately provisioned existing shared directory.
On a single VM, use an ordinary group-owned directory or ACL shared with the
selected service accounts (for example, provision a dedicated setgid `2770`
directory under `/srv` with the existing Foreman/Ansible account management).
In Devices, select the exact managed persona, stop the subordinate Gateway,
check its status, enter the canonical absolute shared workspace directory,
and save. Select the same underlying storage for each participating persona.
Start the child explicitly when ready. Clearing the setting removes only the
profile selection, not the directory or its files. The older service-owned
`OPENCLAW_MANAGED_GATEWAY_SHARED_ROOT` setting remains the default until a
profile selection or explicit clear supersedes it. The directory must be
accessible to that account, separate from its private workspace, home and
profile state. The setting neither provisions storage across machines nor
changes existing file-tool or sandbox restrictions; the private workspace is
unchanged.
