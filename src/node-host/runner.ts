import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readLocalNodeRole } from "../../node-host-role.mjs";
import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { ConnectErrorDetailCodes } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/schema/frames.js";
import { resolveDefaultAgentId, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { requestExitAfterOneShotOutput } from "../cli/one-shot-exit.js";
import { captureRuntimeConfigAsyncReader, type OpenClawConfig } from "../config/config.js";
import { copyConfigResolutionFactsExcept } from "../config/resolution-facts.js";
import { resolveStateDir } from "../config/state-dir.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import { resolveExplicitGatewayAuth } from "../gateway/credentials.js";
import {
  loadDeviceIdentityIfPresentAsync,
  loadOrCreateDeviceIdentityAsync,
} from "../infra/device-identity-async.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { parseForkDevSourcePin } from "../infra/fork-dev.js";
import { getMachineDisplayName } from "../infra/machine-name.js";
import {
  NODE_MANAGED_GATEWAY_ADMIN_COMMAND,
  NODE_MANAGED_GATEWAY_CONTROL_COMMAND,
  NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND,
  NODE_UPDATE_COMMAND,
  NODE_ROLE_CONVERT_COMMAND,
  NODE_LAUNCHER_REFRESH_COMMAND,
} from "../infra/node-commands.js";
import { logInfo } from "../logger.js";
import { redactRegisteredSecretValues } from "../logging/secret-redaction-registry.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveRuntimeServiceForkDevSourcePin, VERSION } from "../version.js";
import type { NodeHostAutoUpdater } from "./auto-update.js";
import { createNodeInvokeResponder } from "./client.js";
import {
  configureNodeHost,
  loadNodeHostConfig,
  refreshNodeHostOpenClawIdTarget,
  type NodeHostGatewayConfig,
} from "./config.js";
import { startNodeHostConnection } from "./connection.js";
import { canReuseNodeHostDeviceToken } from "./gateway-auth.js";
import {
  createNodeHostGatewayCandidateConnection,
  defaultNodeHostGatewayTls,
} from "./gateway-candidate-connection.js";
import {
  resolveNodeHostCloudflareAccess,
  type NodeHostCloudflareAccessConfig,
} from "./gateway-cloudflare-access.js";
import { resolveNodeHostGatewayPlatformIdentity } from "./gateway-platform-identity.js";
import {
  coerceNodeInvokeCancelPayload,
  coerceNodeInvokeInputPayload,
  coerceNodeInvokePayload,
} from "./invoke-payload.js";
import type { NodeInvokeRequestPayload } from "./invoke-types.js";
import {
  isNodeHostLauncherChild,
  supportsNodeHostLauncherForceReinstall,
  supportsNodeHostLauncherRoleConversion,
  supportsNodeHostLauncherSourceTransition,
  requestNodeHostLauncherRoleConversion,
  onNodeHostLauncherRoleOutcome,
  notifyNodeHostLauncherReady,
  onNodeHostLauncherUpdateOutcome,
  setNodeHostLauncherRestartArguments,
  watchNodeHostParentStdin,
} from "./launcher-client.js";
import {
  ManagedGatewayAdminError,
  parseManagedGatewayAdminRequest,
  runManagedGatewayAdmin,
} from "./managed-gateway-admin.js";
import { parseManagedGatewayControlParams } from "./managed-gateway-control-params.js";
import { createManagedGatewayControl } from "./managed-gateway-control.js";
import { resolveManagedGatewayLaunch } from "./managed-gateway-process.js";
import {
  callManagedGatewayLocalRpc,
  listManagedGatewaySessions,
} from "./managed-gateway-sessions.js";
import { createManagedGatewaySharedRootConfig } from "./managed-gateway-shared-root-config.js";
import {
  prepareManagedNodeConversion,
  parseManagedNodeConversionRequest,
} from "./managed-node-conversion.js";
import { buildNodeEventParams } from "./node-event-params.js";
import {
  dialableNodeHostOpenClawIdTarget,
  sameNodeHostOpenClawIdScope,
} from "./openclaw-id-target.js";
import { readPersonaWorker } from "./persona-worker.js";
import { prepareNodeHostRuntime } from "./runtime.js";
import { ensureNodeHostStateReady } from "./startup-state-readiness.js";

type NodeHostRunOptions = {
  /** The command used up its target file or join link, so repeating it cannot connect. */
  targetConsumed?: boolean;
  preparedRuntime?: Awaited<ReturnType<typeof prepareNodeHostRuntime>>;
  gatewayTarget?: NodeHostGatewayConfig;
  gatewayHost: string;
  gatewayPort: number;
  gatewayTls?: boolean;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: NodeHostCloudflareAccessConfig;
  gatewayCandidates?: NodeHostGatewayConfig[];
  gatewayBootstrapToken?: string;
  gatewayBootstrapExpiresAtMs?: number;
  preferGatewayBootstrapToken?: boolean;
  stopAfterFirstConnect?: boolean;
  forceWorkerRuns?: boolean;
  ephemeral?: boolean;
  resumeDeviceId?: string;
  gatewayContextPath?: string;
  nodeId?: string;
  displayName?: string;
  installedAppsSharing?: boolean;
  desktopSharingEnabled?: boolean;
  gatewayAuthFromEnv?: boolean;
  parentStdin?: boolean;
  commands?: string[];
  allCommands?: boolean;
};

function writeStderrLine(message: string): void {
  process.stderr.write(`${redactRegisteredSecretValues(message, () => "[private]")}\n`);
}

const NODE_HOST_EXIT_ON_RECONNECT_PAUSE_CODES: ReadonlySet<string> = new Set([
  ConnectErrorDetailCodes.AUTH_TOKEN_MISSING,
  ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH,
  ConnectErrorDetailCodes.AUTH_BOOTSTRAP_TOKEN_INVALID,
  ConnectErrorDetailCodes.AUTH_PASSWORD_MISSING,
  ConnectErrorDetailCodes.AUTH_PASSWORD_MISMATCH,
  ConnectErrorDetailCodes.AUTH_IDENTITY_HEADER_REQUIRED,
  ConnectErrorDetailCodes.CLIENT_VERSION_MISMATCH,
]);

async function resolveNodeHostGatewayCredentials(params: {
  config: OpenClawConfig;
  savedGateway?: NodeHostGatewayConfig;
  gatewayCandidates: readonly NodeHostGatewayConfig[];
  deviceId: string;
  envOnly?: boolean;
}): Promise<{ token?: string; password?: string }> {
  const env = process.env;
  const canReuseDeviceToken = await canReuseNodeHostDeviceToken(params);
  if (params.envOnly) {
    const auth = resolveExplicitGatewayAuth({
      token: env.OPENCLAW_GATEWAY_TOKEN,
      password: env.OPENCLAW_GATEWAY_PASSWORD,
    });
    if (canReuseDeviceToken && (auth.token || auth.password)) {
      const sources = [
        ...(auth.token ? ["OPENCLAW_GATEWAY_TOKEN"] : []),
        ...(auth.password ? ["OPENCLAW_GATEWAY_PASSWORD"] : []),
      ];
      writeStderrLine(
        `node host: --auth-from-env selects ${sources.join(" and ")} instead of the paired device token`,
      );
    }
    return auth;
  }
  if (canReuseDeviceToken) {
    return {};
  }
  const mode = params.config.gateway?.mode === "remote" ? "remote" : "local";
  const configForResolution =
    mode === "local" ? buildNodeHostLocalAuthConfig(params.config) : params.config;
  return await resolveGatewayCredentialsWithSecretInputs({
    config: configForResolution,
    env,
    localPrecedence: "env-first",
    remoteTokenPrecedence: "env-first",
    remotePasswordPrecedence: "env-first", // pragma: allowlist secret
  });
}

function buildNodeHostLocalAuthConfig(config: OpenClawConfig): OpenClawConfig {
  if (!config.gateway?.remote?.token && !config.gateway?.remote?.password) {
    return config;
  }
  const nextConfig = structuredClone(config);
  copyConfigResolutionFactsExcept(config, nextConfig, [
    "gateway.remote.token",
    "gateway.remote.password",
  ]);
  if (nextConfig.gateway?.remote) {
    nextConfig.gateway.remote.token = undefined;
    nextConfig.gateway.remote.password = undefined;
  }
  return nextConfig;
}

export async function loadResumableNodeHostGateway(): Promise<NodeHostGatewayConfig | undefined> {
  const gateway = (await loadNodeHostConfig())?.gateway;
  if (gateway?.kind === "openclaw-id") {
    return gateway;
  }
  const identity = gateway ? await loadDeviceIdentityIfPresentAsync() : null;
  return gateway &&
    identity &&
    (await canReuseNodeHostDeviceToken({
      savedGateway: gateway,
      gatewayCandidates: [gateway],
      deviceId: identity.deviceId,
    }))
    ? gateway
    : undefined;
}

export async function runNodeHost(opts: NodeHostRunOptions): Promise<{ connected: true } | void> {
  const workSignal = getAsyncWorkSignal();
  if (workSignal?.aborted) {
    return;
  }
  // Validate the service-owned opt-in before any node state is touched.
  const managedGatewayLaunch = resolveManagedGatewayLaunch();
  if (managedGatewayLaunch && (opts.ephemeral || opts.stopAfterFirstConnect)) {
    throw new Error("A managed Gateway process requires a long-running, persistent node host");
  }
  const managedPersona = managedGatewayLaunch ? readPersonaWorker() : undefined;
  const managedGateway = managedGatewayLaunch
    ? createManagedGatewayControl({
        launch: managedGatewayLaunch,
        ...(managedPersona?.workerType === "managed"
          ? {
              sharedRootConfig: createManagedGatewaySharedRootConfig({
                launch: managedGatewayLaunch,
                agentId: managedPersona.agentId,
                workspacePath: managedPersona.workspacePath,
              }),
            }
          : {}),
        onFailure: (error) => {
          writeStderrLine(`Managed Gateway process failed: ${formatErrorMessage(error)}`);
        },
      })
    : undefined;
  const { initializeSqliteRuntimeCapabilities } = await import("../infra/bun-sqlite-library.js");
  await initializeSqliteRuntimeCapabilities();
  await ensureNodeHostStateReady();
  const cfg = await captureRuntimeConfigAsyncReader()();
  if (
    !isNodeHostLauncherChild() &&
    !opts.ephemeral &&
    /[/\\]dist[/\\]index\.(?:js|mjs)$/.test(process.argv[1] ?? "") &&
    cfg.nodeHost?.autoUpdate?.enabled !== false &&
    cfg.update?.checkOnStart !== false &&
    !isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE) &&
    !isTruthyEnvValue(process.env.OPENCLAW_NO_RESPAWN)
  ) {
    writeStderrLine(
      "node auto-update unavailable: this process bypasses the node launcher. Run openclaw doctor --fix to repair the installed node service, or start openclaw node run through the package CLI.",
    );
  }
  const savedConfig = await loadNodeHostConfig();
  const resuming = opts.resumeDeviceId !== undefined;
  const resumeConfig = resuming ? savedConfig : undefined;
  const resumeIdentity = resuming ? await loadDeviceIdentityIfPresentAsync() : undefined;
  if (
    resuming &&
    (!resumeConfig?.gateway ||
      !resumeIdentity ||
      resumeIdentity.deviceId !== opts.resumeDeviceId ||
      opts.gatewayBootstrapToken ||
      opts.gatewayAuthFromEnv ||
      !(await canReuseNodeHostDeviceToken({
        savedGateway: resumeConfig.gateway,
        gatewayCandidates: [resumeConfig.gateway],
        deviceId: resumeIdentity.deviceId,
      })))
  ) {
    throw new Error("Saved node pairing is missing or changed; same-device resume refused");
  }
  const plannedGateway: NodeHostGatewayConfig = resumeConfig?.gateway ??
    opts.gatewayTarget ?? {
      host: opts.gatewayHost,
      port: opts.gatewayPort,
      tls: opts.gatewayTls ?? defaultNodeHostGatewayTls(cfg),
      tlsFingerprint: opts.gatewayTlsFingerprint,
      contextPath: opts.gatewayContextPath,
      cloudflareAccess: opts.gatewayCloudflareAccess,
    };
  if (
    plannedGateway.kind === "openclaw-id" &&
    (opts.gatewayBootstrapToken || opts.gatewayAuthFromEnv || opts.gatewayCandidates?.length)
  ) {
    throw new Error(
      "OpenClaw ID node targets use their enrolled key, not Gateway credentials or fallback endpoints",
    );
  }
  let gatewayBootstrapToken = opts.gatewayBootstrapToken;
  let reuseDeviceTokenOnly = Boolean(resumeConfig);
  if (
    gatewayBootstrapToken &&
    opts.gatewayBootstrapExpiresAtMs !== undefined &&
    opts.gatewayBootstrapExpiresAtMs <= Date.now()
  ) {
    const identity = await loadDeviceIdentityIfPresentAsync();
    if (
      opts.preferGatewayBootstrapToken ||
      opts.gatewayAuthFromEnv ||
      !identity ||
      !(await canReuseNodeHostDeviceToken({
        savedGateway: savedConfig?.gateway,
        gatewayCandidates: opts.gatewayCandidates?.length
          ? opts.gatewayCandidates
          : [plannedGateway],
        deviceId: identity.deviceId,
      }))
    ) {
      throw new Error("Pairing setup code has expired.");
    }
    gatewayBootstrapToken = undefined;
    reuseDeviceTokenOnly = true;
  }
  const fallbackDisplayName = await getMachineDisplayName();
  const config =
    resumeConfig ??
    (await configureNodeHost({
      nodeId: opts.nodeId,
      displayName: opts.displayName,
      fallbackDisplayName,
      gateway: plannedGateway,
      installedAppsSharing: opts.installedAppsSharing,
      commands: opts.commands,
      allCommands: opts.allCommands,
    }));
  const nodeId = config.nodeId;
  const displayName = config.displayName ?? fallbackDisplayName;
  const gateway = config.gateway ?? plannedGateway;
  const gatewayCandidates =
    !resumeConfig && opts.gatewayCandidates?.length
      ? opts.gatewayCandidates.map((candidate, index) =>
          index === 0 && gateway.cloudflareAccess && !candidate.cloudflareAccess
            ? { ...candidate, cloudflareAccess: gateway.cloudflareAccess }
            : candidate,
        )
      : [gateway];

  const plaintextAccessCandidate = gatewayCandidates.find(
    (candidate) => candidate.cloudflareAccess && candidate.tls !== true,
  );
  if (plaintextAccessCandidate) {
    throw new Error("Cloudflare Access credentials require a TLS Gateway connection");
  }

  const resolvedCloudflareAccess = await Promise.all(
    gatewayCandidates.map(
      async (candidate) =>
        await resolveNodeHostCloudflareAccess({
          value: candidate.cloudflareAccess,
          config: cfg,
          env: process.env,
        }),
    ),
  );
  const cloudflareAccessByCandidate = new Map<NodeHostGatewayConfig, CloudflareAccessCredentials>();
  gatewayCandidates.forEach((candidate, index) => {
    const credentials = resolvedCloudflareAccess[index];
    if (credentials) {
      cloudflareAccessByCandidate.set(candidate, credentials);
    }
  });
  const preparedRuntime =
    opts.preparedRuntime ??
    (await prepareNodeHostRuntime({
      config: cfg,
      env: process.env,
      enableAgentRuns: true,
      receivesLocalMcpPolicy: true,
      forceWorkerRuns:
        opts.forceWorkerRuns ||
        (process.env.OPENCLAW_NODE_CONVERTED_ROLE === "managed" &&
          readPersonaWorker()?.workerType === "managed"),
      ephemeral: opts.ephemeral,
      installedAppsSharingEnabled: config.installedAppsSharing,
      desktopSharingEnabled: opts.desktopSharingEnabled,
      commands: config.commands,
      managedGatewayControl: managedGateway !== undefined,
    }));
  if (
    process.env.OPENCLAW_NODE_CONVERTED_ROLE === "managed" &&
    !preparedRuntime.workerHostingEnabled
  ) {
    throw new Error(
      "Managed node workspace could not be admitted; role conversion cannot complete.",
    );
  }
  let isolatedDesktopWarningShown = false;
  const warnAboutIsolatedDesktop = (manifest: typeof preparedRuntime.manifest) => {
    if (
      isolatedDesktopWarningShown ||
      process.platform !== "win32" ||
      process.env.CLAWCTL_GATEWAY_ISOLATION !== "enabled" ||
      !manifest.commands.some(
        (command) => command === "computer.act" || command === "screen.snapshot",
      )
    ) {
      return;
    }
    isolatedDesktopWarningShown = true;
    writeStderrLine(
      "node host warning: the Windows MSIX CLI runs computer control and screenshots on an isolated agent desktop, not your signed-in Windows desktop, even when started from your terminal. Windows Hub is the supported interactive Windows desktop node route, but its computer.act support is pending: https://github.com/openclaw/openclaw-windows-node/issues/1871\nThis node will continue with its existing command surface.",
    );
  };
  warnAboutIsolatedDesktop(preparedRuntime.manifest);
  logInfo(`node-host: advertised commands: ${preparedRuntime.manifest.commands.join(", ")}`);
  const deviceIdentity = resumeIdentity ?? (await loadOrCreateDeviceIdentityAsync());
  const { token, password } =
    gateway.kind === "openclaw-id" || gatewayBootstrapToken || reuseDeviceTokenOnly
      ? {}
      : await resolveNodeHostGatewayCredentials({
          config: cfg,
          envOnly: opts.gatewayAuthFromEnv,
          savedGateway: savedConfig?.gateway,
          gatewayCandidates,
          deviceId: deviceIdentity.deviceId,
        });

  let consecutivePermanentGatewayRejections = 0;
  const autoUpdateAbort = new AbortController();
  let autoUpdateStart: Promise<void> | undefined;
  let canRepeatCommand = !opts.targetConsumed;
  let autoUpdater: NodeHostAutoUpdater | undefined;
  const persistWinningGateway = (winningGateway: NodeHostGatewayConfig) => {
    if (resumeConfig || gateway.kind === "openclaw-id") {
      return;
    }
    void configureNodeHost({
      nodeId,
      displayName,
      fallbackDisplayName,
      gateway: winningGateway,
      installedAppsSharing: config.installedAppsSharing,
    }).catch((error: unknown) => {
      writeStderrLine(`node host gateway endpoint persistence failed: ${String(error)}`);
    });
  };

  const tunnel =
    gateway.kind === "openclaw-id" && gateway.openclawId
      ? await import("./openclaw-id-transport.js").then(({ startNodeTunnelTransport }) =>
          startNodeTunnelTransport({
            target: dialableNodeHostOpenClawIdTarget(gateway.openclawId!),
            readTarget: async () => {
              const current = await loadNodeHostConfig();
              if (
                current?.nodeId !== nodeId ||
                current.gateway?.kind !== "openclaw-id" ||
                !current.gateway.openclawId
              ) {
                throw new Error("OpenClaw ID node target changed; restart the node host");
              }
              const target = current.gateway.openclawId;
              const initial = gateway.openclawId!;
              if (!sameNodeHostOpenClawIdScope(target, initial)) {
                throw new Error("OpenClaw ID node target changed; restart the node host");
              }
              return dialableNodeHostOpenClawIdTarget(target);
            },
            persistTarget: (target, expected) =>
              refreshNodeHostOpenClawIdTarget({ nodeId, expected, target }),
            onTerminal: (error) => {
              writeStderrLine(error.message);
              void finish(1);
            },
            onRefusal: (error) =>
              writeStderrLine(`OpenClaw ID connection refused: ${error.message}`),
          }),
        )
      : undefined;
  if (tunnel && gatewayCandidates.length !== 1) {
    await tunnel.close();
    throw new Error("OpenClaw ID node targets cannot fall back to another transport");
  }
  let firstHelloReceived = false;
  let gatewayForkSourceReceipts = false;
  let stoppedSuccessfully = false;
  const client = createNodeHostGatewayCandidateConnection({
    candidates: gatewayCandidates,
    candidateUrls: tunnel ? new Map([[gateway, tunnel.url]]) : undefined,
    cloudflareAccessByCandidate,
    clientOptions: {
      ...(tunnel
        ? {
            hostDeps: {
              loadDeviceAuthToken: () => null,
              storeDeviceAuthToken: () => {},
              clearDeviceAuthToken: () => {},
            },
          }
        : {}),
      token: token || undefined,
      bootstrapToken: gatewayBootstrapToken,
      preferBootstrapToken: opts.preferGatewayBootstrapToken,
      password: password || undefined,
      instanceId: nodeId,
      clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
      clientDisplayName: displayName,
      clientVersion: VERSION,
      ...resolveNodeHostGatewayPlatformIdentity(process.platform),
      mode: GATEWAY_CLIENT_MODES.NODE,
      role: "node",
      scopes: [],
      caps: preparedRuntime.manifest.caps,
      commands: preparedRuntime.manifest.commands,
      computerUse: preparedRuntime.manifest.computerUse,
      pathEnv: preparedRuntime.manifest.pathEnv,
      permissions: undefined,
      deviceIdentity,
    },
    onEvent: (evt) => {
      if (evt.event === "node.pair.resolved") {
        if (
          isRecord(evt.payload) &&
          evt.payload.nodeId === deviceIdentity.deviceId &&
          evt.payload.decision === "approved"
        ) {
          activeRuntime.refreshRunnerInventory();
        }
        return;
      }
      if (evt.event === "node.worker.localMcpPolicy") {
        if (isRecord(evt.payload) && typeof evt.payload.allowed === "boolean") {
          activeRuntime.setLocalMcpAllowed(evt.payload.allowed);
        }
        return;
      }
      if (evt.event === "node.invoke.cancel") {
        const payload = coerceNodeInvokeCancelPayload(evt.payload);
        if (payload) {
          activeRuntime.cancel(payload.invokeId);
        }
        return;
      }
      if (evt.event === "node.invoke.input") {
        const payload = coerceNodeInvokeInputPayload(evt.payload);
        if (payload) {
          activeRuntime.handleInput(payload.invokeId, payload.seq, payload.payloadJSON);
        }
        return;
      }
      if (evt.event !== "node.invoke.request") {
        return;
      }
      const payload = coerceNodeInvokePayload(evt.payload);
      if (
        payload?.command === NODE_UPDATE_COMMAND &&
        preparedRuntime.manifest.commands.includes(NODE_UPDATE_COMMAND)
      ) {
        void requestUpdate(payload);
        return;
      }
      if (payload?.command === NODE_LAUNCHER_REFRESH_COMMAND) {
        void requestLauncherRefresh(payload);
        return;
      }
      if (payload?.command === NODE_ROLE_CONVERT_COMMAND) {
        void requestRoleConversion(payload);
        return;
      }
      if (payload?.command === NODE_MANAGED_GATEWAY_CONTROL_COMMAND) {
        void requestManagedGatewayControl(payload);
        return;
      }
      if (payload?.command === NODE_MANAGED_GATEWAY_ADMIN_COMMAND) {
        void requestManagedGatewayAdmin(payload);
        return;
      }
      if (payload?.command === NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND) {
        void requestManagedGatewaySessions(payload);
        return;
      }
      if (payload) {
        void activeRuntime.invoke(payload);
      }
    },
    onHelloOk: (hello, url, tlsFingerprint, cloudflareAccess) => {
      firstHelloReceived = true;
      gatewayForkSourceReceipts =
        hello.features?.capabilities?.includes(GATEWAY_SERVER_CAPS.NODE_WORKER_FORK_DEV_SOURCE) ??
        false;
      consecutivePermanentGatewayRejections = 0;
      writeStderrLine(
        `node host gateway connected: ${tunnel ? tunnel.formatDiagnostic(url) : url}`,
      );
      if (opts.stopAfterFirstConnect) {
        void finish(0);
        return;
      }
      managedGateway?.parentConnected();
      activeRuntime.connect({
        url,
        protocol: hello.protocol,
        bootId: hello.server?.bootId,
        capabilities: hello.features?.capabilities ?? [],
        ...(tlsFingerprint ? { tlsFingerprint } : {}),
        ...(cloudflareAccess ? { cloudflareAccess } : {}),
      });
      void announceLauncherReady(url, tlsFingerprint).catch((error: unknown) => {
        writeStderrLine(`node host update supervisor readiness failed: ${String(error)}`);
      });
    },
    onConnectError: (error) => {
      writeStderrLine(
        `node host gateway connect failed: ${tunnel ? tunnel.formatDiagnostic(error.message) : error.message}`,
      );
      const rejection =
        error instanceof GatewayClientRequestError && isRecord(error.details)
          ? error.details
          : undefined;
      if (
        rejection?.reason !== "websocket-upgrade-rejected" ||
        rejection.httpStatus !== 403 ||
        rejection.gatewayErrorType !== "proxy_attribution_required"
      ) {
        consecutivePermanentGatewayRejections = 0;
        return;
      }
      if (++consecutivePermanentGatewayRejections < 3) {
        return;
      }
      writeStderrLine(
        "node host gateway permanently rejected connection (proxy_attribution_required): check gateway.trustedProxies and forwarded client headers; exiting",
      );
      void finish(1);
    },
    onReconnectPaused: (info) => {
      const shouldExit =
        info.detailCode !== null && NODE_HOST_EXIT_ON_RECONNECT_PAUSE_CODES.has(info.detailCode);
      const detail = info.detailCode ? ` detail=${info.detailCode}` : "";
      const reason = info.reason.trim() || "no close reason";
      // The Gateway no longer speaks this node's protocol; only a newer release can reconnect.
      const updating =
        info.detailCode === ConnectErrorDetailCodes.PROTOCOL_MISMATCH &&
        canAutoUpdate() &&
        (canRepeatCommand || tunnel !== undefined);
      const action = shouldExit
        ? "exiting for supervisor restart"
        : updating
          ? "checking for a compatible release"
          : "waiting for operator action";
      writeStderrLine(
        `node host gateway reconnect paused after close (${info.code}): ${reason}${detail}; ${action}`,
      );
      if (shouldExit) {
        void finish(1).finally(() => requestExitAfterOneShotOutput(undefined, 1));
      } else if (updating) {
        void updateRefusedNode().catch((error: unknown) => {
          writeStderrLine(`node host update check failed: ${String(error)}`);
        });
      }
    },
    onClose: (code, reason) => {
      void managedGateway
        ?.parentDisconnected()
        .catch((error: unknown) =>
          writeStderrLine(
            `Managed Gateway disconnect cleanup failed: ${formatErrorMessage(error)}`,
          ),
        );
      activeRuntime.disconnect();
      writeStderrLine(`node host gateway closed (${code}): ${reason}`);
    },
    onWinningCandidate: persistWinningGateway,
  });
  const activeRuntime = startNodeHostConnection({
    prepared: preparedRuntime,
    client,
    writeStderrLine,
    onManifestChanged: (manifest) => {
      warnAboutIsolatedDesktop(manifest);
      client.updateNodeManifest(manifest);
    },
  });

  function canAutoUpdate(): boolean {
    return (
      isNodeHostLauncherChild() &&
      !opts.ephemeral &&
      !opts.stopAfterFirstConnect &&
      !autoUpdateAbort.signal.aborted
    );
  }

  async function updateRefusedNode(): Promise<void> {
    // An OpenClaw ID target is saved before the first connection, and joining again is refused.
    // Other targets may still need the pairing code in their original command.
    if (tunnel) {
      await saveRestartArguments();
    }
    await startAutoUpdate();
  }

  async function announceLauncherReady(url: string, tlsFingerprint?: string) {
    if (!canAutoUpdate()) {
      return;
    }
    await saveRestartArguments(tunnel ? undefined : new URL(url), tlsFingerprint);
    if (autoUpdateAbort.signal.aborted) {
      return;
    }
    await notifyNodeHostLauncherReady(VERSION);
    await startAutoUpdate();
  }

  async function saveRestartArguments(endpoint?: URL, tlsFingerprint?: string): Promise<void> {
    const args = [
      "node",
      "run",
      ...(endpoint
        ? [
            "--host",
            endpoint.hostname.replace(/^\[|\]$/g, ""),
            "--port",
            endpoint.port || (endpoint.protocol === "wss:" ? "443" : "80"),
          ]
        : []),
      "--node-id",
      nodeId,
      "--display-name",
      displayName,
      ...(endpoint ? [endpoint.protocol === "wss:" ? "--tls" : "--no-tls"] : []),
      config.installedAppsSharing ? "--share-installed-apps" : "--no-share-installed-apps",
    ];
    if (endpoint && endpoint.pathname !== "/") {
      args.push("--context-path", endpoint.pathname);
    }
    if (tlsFingerprint) {
      args.push("--tls-fingerprint", tlsFingerprint);
    }
    if (config.commands) {
      args.push("--commands", config.commands.join(","));
    }
    if (opts.forceWorkerRuns) {
      args.push("--session-host");
    }
    if (opts.desktopSharingEnabled !== undefined) {
      args.push(opts.desktopSharingEnabled ? "--desktop-sharing" : "--no-desktop-sharing");
    }
    if (opts.gatewayAuthFromEnv) {
      args.push("--auth-from-env");
    }
    if (opts.parentStdin) {
      args.push("--parent-stdin");
    }
    await setNodeHostLauncherRestartArguments(args);
    canRepeatCommand = true;
  }

  async function requestManagedGatewayControl(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    const params = parseManagedGatewayControlParams(safeParseJsonRecord(frame.paramsJSON ?? ""));
    if (
      !managedGateway ||
      stopping ||
      !preparedRuntime.manifest.commands.includes(NODE_MANAGED_GATEWAY_CONTROL_COMMAND)
    ) {
      await responder.error("UNAVAILABLE", "Managed Gateway control is unavailable");
      return;
    }
    try {
      const persona = readPersonaWorker();
      if (!params || persona?.workerType !== "managed" || params.agentId !== persona.agentId) {
        await responder.error(
          "INVALID_REQUEST",
          "Managed Gateway control requires the exact bound persona and lifecycle action",
        );
        return;
      }
      await responder.json(
        await managedGateway.request(
          params.action,
          params.action === "setSharedRoot" ? params.sharedRoot : undefined,
        ),
      );
    } catch {
      await responder.error(
        "UNAVAILABLE",
        "Managed Gateway lifecycle request failed or parent authority changed",
      );
    }
  }

  async function requestManagedGatewaySessions(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    const params = safeParseJsonRecord(frame.paramsJSON ?? "");
    if (
      !managedGateway ||
      !managedGatewayLaunch ||
      stopping ||
      !preparedRuntime.manifest.commands.includes(NODE_MANAGED_GATEWAY_SESSIONS_LIST_COMMAND)
    ) {
      await responder.error("UNAVAILABLE", "Managed Gateway session discovery is unavailable");
      return;
    }
    try {
      const persona = readPersonaWorker();
      const agentId = params?.agentId;
      if (
        !params ||
        Object.keys(params).length !== 1 ||
        persona?.workerType !== "managed" ||
        typeof agentId !== "string" ||
        agentId !== persona.agentId
      ) {
        await responder.error(
          "INVALID_REQUEST",
          "Managed Gateway session discovery requires the exact bound persona",
        );
        return;
      }
      const launch = managedGatewayLaunch;
      await responder.json(
        await managedGateway.query((signal, expectedServingPort, launchToken) =>
          listManagedGatewaySessions({
            launch,
            agentId,
            signal,
            expectedServingPort,
            token: launchToken,
          }),
        ),
      );
    } catch {
      await responder.error(
        "UNAVAILABLE",
        "Managed Gateway session discovery failed or the child is not ready under the current parent",
      );
    }
  }

  async function requestManagedGatewayAdmin(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    const body = safeParseJsonRecord(frame.paramsJSON ?? "");
    if (
      !managedGateway ||
      !managedGatewayLaunch ||
      stopping ||
      !preparedRuntime.manifest.commands.includes(NODE_MANAGED_GATEWAY_ADMIN_COMMAND)
    ) {
      await responder.error("UNAVAILABLE", "Managed Gateway administration is unavailable");
      return;
    }
    try {
      const persona = readPersonaWorker();
      const request = parseManagedGatewayAdminRequest(body);
      if (persona?.workerType !== "managed" || persona.agentId !== request.agentId) {
        await responder.error(
          "INVALID_REQUEST",
          "Managed Gateway administration requires the exact bound persona",
        );
        return;
      }
      const launch = managedGatewayLaunch;
      const result = await managedGateway.query((signal, expectedServingPort, launchToken) =>
        runManagedGatewayAdmin(
          body,
          (method, rpcParams) =>
            callManagedGatewayLocalRpc({
              launch,
              token: launchToken,
              method,
              rpcParams,
              signal,
              expectedServingPort,
              useStdin: true,
              admin: true,
              ...(method === "plugins.install" ? { timeoutMs: 120_000 } : {}),
            }),
          { signal },
        ),
      );
      await responder.json(result);
    } catch (error) {
      await responder.error(
        error instanceof ManagedGatewayAdminError && error.code === "invalid-request"
          ? "INVALID_REQUEST"
          : "UNAVAILABLE",
        error instanceof ManagedGatewayAdminError
          ? error.message
          : "Managed Gateway administration failed or outcome is unconfirmed; re-read child state before retrying",
      );
    }
  }

  let roleConversionInProgress = false;

  async function pauseForLauncherControl(): Promise<void> {
    await autoUpdateStart?.catch(() => undefined);
    await autoUpdater?.stop();
    autoUpdater = undefined;
    autoUpdateStart = undefined;
    if (stopping || !(await activeRuntime.tryPauseForUpdate())) {
      throw new Error("Wait for active work on this device to finish, then retry.");
    }
  }

  async function requestLauncherRefresh(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    const payload = safeParseJsonRecord(frame.paramsJSON ?? "");
    const requestId = payload?.requestId;
    if (
      !payload ||
      Object.keys(payload).length !== 1 ||
      typeof requestId !== "string" ||
      !/^[a-f0-9-]{36}$/u.test(requestId)
    ) {
      await responder.error("INVALID_REQUEST", "An exact launcher refresh request ID is required.");
      return;
    }
    if (
      stopping ||
      roleConversionInProgress ||
      (supportsNodeHostLauncherRoleConversion() &&
        supportsNodeHostLauncherSourceTransition() &&
        supportsNodeHostLauncherForceReinstall()) ||
      !preparedRuntime.manifest.commands.includes(NODE_LAUNCHER_REFRESH_COMMAND)
    ) {
      await responder.error(
        "UNAVAILABLE",
        "The existing node launcher is not refreshable or is already current.",
      );
      return;
    }
    roleConversionInProgress = true;
    let accepted = false;
    try {
      // Prevent an ordinary automatic update racing the native service rebind.
      await pauseForLauncherControl();
      const { refreshOwnedNodeLauncher } = await import("./managed-node-launcher-refresh.js");
      await refreshOwnedNodeLauncher({
        beforeRestart: async () => {
          accepted = true;
          await responder.json({ requestId, phase: "restarting" });
        },
      });
      void finish(0);
    } catch (error) {
      roleConversionInProgress = false;
      if (accepted) {
        await client
          .request(
            "node.event",
            buildNodeEventParams("node.update.status", {
              requestId,
              phase: "failed",
              targetVersion: VERSION,
              reason:
                "The existing service launcher could not be refreshed; previous service retained.",
            }),
          )
          .catch(() => undefined);
      } else await responder.error("UNAVAILABLE", formatErrorMessage(error));
      if (!stopping) {
        activeRuntime.resumeAfterUpdate();
        void startAutoUpdate().catch(() => undefined);
      }
    }
  }
  async function requestRoleConversion(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    if (
      stopping ||
      roleConversionInProgress ||
      !preparedRuntime.manifest.commands.includes(NODE_ROLE_CONVERT_COMMAND)
    ) {
      await responder.error(
        "UNAVAILABLE",
        "This device does not have a conversion-capable active node service.",
      );
      return;
    }
    roleConversionInProgress = true;
    let accepted = false;
    let request: ReturnType<typeof parseManagedNodeConversionRequest> | undefined;
    try {
      request = parseManagedNodeConversionRequest(safeParseJsonRecord(frame.paramsJSON ?? ""));
      if (request.mode === "managed") {
        const { assertManagedGatewayAllowed } = await import("../infra/managed-gateway-mode.js");
        assertManagedGatewayAllowed(cfg);
      }
      const role = prepareManagedNodeConversion(request, {
        env: process.env,
        localWorkspacePath: resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg)),
        previousLocalRole: readLocalNodeRole(
          path.join(resolveStateDir(process.env), "node-runtime"),
        ),
      });
      await pauseForLauncherControl();
      if (role.mode === "managed") {
        const { commissionManagedGatewayProfile } =
          await import("./managed-gateway-profile-commission.js");
        role.gatewayProfile = await commissionManagedGatewayProfile({
          agentId: role.agentId!,
          workspacePath: role.workspacePath,
          preferredProfile: role.gatewayProfile,
          env: process.env,
        });
      }
      const acknowledge = async () => {
        accepted = true;
        await responder.json({ requestId: request!.requestId, phase: "restarting" });
      };
      if (supportsNodeHostLauncherRoleConversion()) {
        await requestNodeHostLauncherRoleConversion({ requestId: request.requestId, role });
        // Acknowledgment means accepted, not converted; supervisor commits on authenticated ready.
        try {
          await acknowledge();
        } finally {
          void finish(0);
        }
      } else {
        const { refreshOwnedNodeLauncherForRole } =
          await import("./managed-node-launcher-refresh.js");
        await refreshOwnedNodeLauncherForRole({ request, role, beforeRestart: acknowledge });
        void finish(0);
      }
    } catch (error) {
      roleConversionInProgress = false;
      if (accepted && request) {
        await client
          .request(
            "node.event",
            buildNodeEventParams("node.role.status", {
              requestId: request.requestId,
              mode: request.mode,
              error:
                "The existing service launcher could not be refreshed; previous mode retained.",
            }),
          )
          .catch(() => undefined);
      } else await responder.error("UNAVAILABLE", formatErrorMessage(error));
      if (!stopping) {
        activeRuntime.resumeAfterUpdate();
        void startAutoUpdate().catch(() => undefined);
      }
    }
  }

  async function requestUpdate(frame: NodeInvokeRequestPayload): Promise<void> {
    const responder = createNodeInvokeResponder(client, frame);
    if (roleConversionInProgress) {
      await responder.error(
        "UNAVAILABLE",
        "The node launcher is restarting; retry after it reconnects.",
      );
      return;
    }
    const payload = safeParseJsonRecord(frame.paramsJSON ?? "");
    const targetVersion = payload?.targetVersion;
    const devSource =
      payload?.devSource === undefined
        ? undefined
        : payload.devSource === null
          ? null
          : parseForkDevSourcePin(payload.devSource);
    if (
      payload?.devSource !== undefined &&
      ((payload.devSource !== null && !devSource) || !activeRuntime.managedWorker)
    ) {
      await responder.error(
        "INVALID_REQUEST",
        "A fork Dev source pin requires an exact managed node update.",
      );
      return;
    }
    const target = typeof targetVersion === "string" ? targetVersion : undefined;
    if (payload?.force !== undefined && (payload.force !== true || target !== VERSION)) {
      await responder.error(
        "INVALID_REQUEST",
        "A forced update can only reinstall the exact version this node is running.",
      );
      return;
    }
    const force = payload?.force === true;
    if (force && !supportsNodeHostLauncherForceReinstall()) {
      await responder.error(
        "UNAVAILABLE",
        "This device's node launcher cannot reinstall the running version. Refresh the launcher first.",
      );
      return;
    }
    const requestId = force
      ? autoUpdater?.request(target, devSource, true)
      : devSource !== undefined
        ? autoUpdater?.request(target, devSource)
        : autoUpdater?.request(target);
    if (requestId) {
      await responder.json({ requestId, ...(force ? { force: true } : {}) });
    } else {
      await responder.error(
        "UNAVAILABLE",
        "This device is starting, restarting or stopping. Try again in a moment.",
      );
    }
  }

  async function startAutoUpdate(): Promise<void> {
    if (roleConversionInProgress) return;
    autoUpdateStart ??= import("./auto-update.js").then(({ startNodeHostAutoUpdate }) => {
      if (!autoUpdateAbort.signal.aborted) {
        autoUpdater = startNodeHostAutoUpdate({
          runtime: activeRuntime,
          managed: activeRuntime.managedWorker,
          signal: autoUpdateAbort.signal,
          log: writeStderrLine,
          sendStatus: (status) => {
            const { devSource, ...legacyStatus } = status;
            return client.request(
              "node.event",
              buildNodeEventParams(
                "node.update.status",
                gatewayForkSourceReceipts && devSource !== undefined ? status : legacyStatus,
              ),
            );
          },
          onRestartAccepted: () => {
            void finish(0);
          },
        });
      }
    });
    await autoUpdateStart;
    autoUpdater?.wake();
  }

  if (supportsNodeHostLauncherRoleConversion()) {
    onNodeHostLauncherRoleOutcome((outcome) => {
      void client
        .request("node.event", buildNodeEventParams("node.role.status", outcome))
        .catch((error: unknown) => {
          writeStderrLine(`node host role outcome failed: ${formatErrorMessage(error)}`);
        });
    });
  }
  if (canAutoUpdate()) {
    onNodeHostLauncherUpdateOutcome(({ requestId, version, error, devSource, restored }) => {
      void startAutoUpdate().then(
        () =>
          autoUpdater?.reportOutcome({
            requestId,
            phase:
              (devSource !== undefined &&
                !isDeepStrictEqual(resolveRuntimeServiceForkDevSourcePin(), devSource)) ||
              restored ||
              (error && version !== VERSION)
                ? "failed"
                : "done",
            targetVersion: version,
            ...(devSource !== undefined ? { devSource } : {}),
            ...(error ? { reason: error } : {}),
          }),
        (cause: unknown) =>
          writeStderrLine(`node host update result failed: ${formatErrorMessage(cause)}`),
      );
    });
  }

  let stopping = false;
  const { promise: stopped, resolve: resolveStopped } = createDeferredCore();
  const lifetimeInterval = setInterval(() => {}, 1_000_000);
  let stopWatchingParent = () => {};
  const removeSignalHandlers = () => {
    stopWatchingParent();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    workSignal?.removeEventListener("abort", onWorkAbort);
  };
  const stopClientAndMcp = async () => {
    stopping = true;
    const managedGatewayClose = managedGateway?.close();
    try {
      autoUpdateAbort.abort();
      await autoUpdateStart?.catch(() => undefined);
      await autoUpdater?.stop();
      const failures: unknown[] = [];
      for (const close of [
        () => managedGatewayClose,
        () => client.stop(),
        () => activeRuntime.close(),
        () => tunnel?.close(),
      ]) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
      throwCollectedErrors(failures, "node host shutdown cleanup failed");
    } finally {
      clearInterval(lifetimeInterval);
    }
  };
  const finish = async (exitCode: number) => {
    if (stopping) {
      return;
    }
    stopping = true;
    let finalExitCode = exitCode;
    try {
      await stopClientAndMcp();
    } catch (error) {
      finalExitCode = 1;
      writeStderrLine(`node host shutdown failed: ${formatErrorMessage(error)}`);
    } finally {
      removeSignalHandlers();
      stoppedSuccessfully = finalExitCode === 0;
      process.exitCode = finalExitCode;
      resolveStopped();
    }
  };
  const onSigint = AsyncLocalStorage.bind(() => void finish(130));
  const onSigterm = AsyncLocalStorage.bind(() => void finish(143));
  const onWorkAbort = AsyncLocalStorage.bind(() => void finish(0));
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  workSignal?.addEventListener("abort", onWorkAbort, { once: true });
  if (opts.parentStdin && !isNodeHostLauncherChild()) {
    stopWatchingParent = watchNodeHostParentStdin(onSigterm);
  }
  if (workSignal?.aborted) {
    await finish(0);
    return;
  }

  const readinessPromise = startGatewayClientWhenEventLoopReady(client);
  try {
    const readiness = await readinessPromise;
    if (!readiness.ready) {
      throw new Error("node host gateway event loop readiness timeout");
    }
  } catch (error) {
    if (stopping) {
      await stopped;
      return;
    }
    removeSignalHandlers();
    await stopClientAndMcp();
    throw error;
  }
  await stopped;
  if (
    opts.stopAfterFirstConnect &&
    firstHelloReceived &&
    stoppedSuccessfully &&
    !workSignal?.aborted
  ) {
    return { connected: true };
  }
}
