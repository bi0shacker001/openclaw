import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { Check } from "typebox/value";
import { readCapabilityConsentErrorDetails } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { PluginsInspectResultSchema } from "../../../../packages/gateway-protocol/src/schema/plugins.js";
import type { ManagedGatewayPluginReview } from "../../../../src/node-host/managed-gateway-admin.js";
import { SettingsSection } from "../../components/solid/settings-ui.tsx";
import { registerDevicesEnglish } from "../../i18n/locales/en-devices.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { renderPluginConsentDialog as PluginConsentDialog } from "../plugins/consent-dialog.tsx";
import "../../styles/plugins.css";
import {
  MANAGED_GATEWAY_ADMIN_COMMAND,
  MANAGED_GATEWAY_LIFECYCLE_COMMAND,
  parseLifecycleState,
  parsePluginList,
  parseSecretList,
  type ManagedGatewayInvokeRequest,
  type ManagedLifecycleState,
  type ManagedPlugin,
  type ManagedSecret,
} from "./managed-gateway-model.ts";

registerEnglishCatalog(registerDevicesEnglish);

const SECRET_INPUT_PROPS = {
  autocomplete: "off",
  autocapitalize: "off",
  spellcheck: false,
  "data-1p-ignore": "",
  "data-lpignore": "true",
} as const;

type Notice = "done" | "failed" | "unconfirmed" | "reviewUnavailable" | undefined;

/**
 * Explicit-action panel for one exact managed subordinate Gateway. All local state; the page model
 * callback re-checks the current node/agent/admin before and after every node.invoke.
 */
export function ManagedGatewayPanel(props: {
  nodeId: string;
  agentId: string;
  lifecycle: boolean;
  admin: boolean;
  /** Present only when the exact persona advertises a terminal; resolves false when it did not open. */
  openTerminal?: () => Promise<boolean>;
  invoke: (request: ManagedGatewayInvokeRequest) => Promise<unknown | undefined>;
}) {
  const [state, setState] = createSignal<ManagedLifecycleState>();
  const [sharedRoot, setSharedRoot] = createSignal<string>();
  const [sharedRootEditable, setSharedRootEditable] = createSignal(false);
  const [unmanageable, setUnmanageable] = createSignal(false);
  const [sharedRootDraft, setSharedRootDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<Notice>();
  const [restartRequired, setRestartRequired] = createSignal(false);
  const [plugins, setPlugins] = createSignal<{ mutationAllowed: boolean; list: ManagedPlugin[] }>();
  const [secrets, setSecrets] = createSignal<{ ownerId?: string; list: ManagedSecret[] }>();
  const [agentSettings, setAgentSettings] = createSignal<{
    revision: string;
    settings: Record<string, unknown>;
  }>();
  const [confirmDelete, setConfirmDelete] = createSignal<string>();
  const [review, setReview] = createSignal<
    ManagedGatewayPluginReview & { nodeId: string; agentId: string }
  >();
  let generation = 0;
  onCleanup(() => {
    generation += 1;
  });

  /** One call at a time; a response from a superseded panel/generation is dropped. */
  async function run(request: ManagedGatewayInvokeRequest): Promise<unknown | undefined> {
    if (busy()) {
      return undefined;
    }
    const mine = ++generation;
    setBusy(true);
    setNotice(undefined);
    try {
      const payload = await props.invoke(request);
      return mine === generation ? payload : undefined;
    } catch {
      return undefined;
    } finally {
      if (mine === generation) {
        setBusy(false);
      }
    }
  }

  async function terminal(open: () => Promise<boolean>) {
    setReview(undefined);
    if (busy()) {
      return;
    }
    const mine = ++generation;
    setBusy(true);
    setNotice(undefined);
    try {
      if (!(await open()) && mine === generation) {
        setNotice("failed");
      }
    } catch {
      if (mine === generation) {
        setNotice("failed");
      }
    } finally {
      if (mine === generation) {
        setBusy(false);
      }
    }
  }

  async function lifecycle(
    action: "start" | "stop" | "status" | "setSharedRoot",
    root?: string | null,
  ) {
    setReview(undefined);
    const payload = await run({
      nodeId: props.nodeId,
      agentId: props.agentId,
      command: MANAGED_GATEWAY_LIFECYCLE_COMMAND,
      params: {
        agentId: props.agentId,
        action,
        ...(action === "setSharedRoot" ? { sharedRoot: root } : {}),
      },
    });
    const next = parseLifecycleState(payload);
    if (!next) {
      setAgentSettings(undefined);
      setState(undefined);
      setSharedRoot(undefined);
      setSharedRootEditable(false);
      setUnmanageable(false);
      setPlugins(undefined);
      setSecrets(undefined);
      setConfirmDelete(undefined);
      // A disposed/superseded panel also lands here; setting its local notice is harmless.
      setNotice(action === "status" ? "failed" : "unconfirmed");
      return;
    }
    setState(next);
    const selectedRoot =
      isRecord(payload) && typeof payload.sharedRoot === "string" ? payload.sharedRoot : undefined;
    setSharedRoot(selectedRoot);
    setSharedRootEditable(isRecord(payload) && payload.sharedRootEditable === true);
    setUnmanageable(isRecord(payload) && payload.unmanageable === true);
    setSharedRootDraft(selectedRoot ?? "");
    if (next !== "started") {
      setPlugins(undefined);
      setSecrets(undefined);
      setAgentSettings(undefined);
      setConfirmDelete(undefined);
    }
    if (action === "start" && next === "started") {
      setRestartRequired(false);
    }
    setNotice(undefined);
  }

  function admin(operation: string, params: Record<string, unknown>) {
    return run({
      nodeId: props.nodeId,
      agentId: props.agentId,
      command: MANAGED_GATEWAY_ADMIN_COMMAND,
      params: { agentId: props.agentId, operation, params },
    });
  }

  function acceptAgentSettings(payload: unknown): boolean {
    if (
      !isRecord(payload) ||
      payload.agentId !== props.agentId ||
      typeof payload.revision !== "string" ||
      !isRecord(payload.settings)
    ) {
      return false;
    }
    setAgentSettings({ revision: payload.revision, settings: payload.settings });
    return true;
  }

  async function saveAgentSettings(settings: Record<string, unknown>) {
    const current = agentSettings();
    const agentId = props.agentId;
    if (!current || !started() || busy()) {
      return;
    }
    const payload = await admin("agent.settings.update", { revision: current.revision, settings });
    if (agentId !== props.agentId) {
      return;
    }
    if (!isRecord(payload) || payload.ok !== true || !acceptAgentSettings(payload)) {
      setAgentSettings(undefined);
      setNotice("unconfirmed");
      return;
    }
    setNotice("done");
  }

  async function refresh() {
    setReview(undefined);
    setPlugins(undefined);
    setSecrets(undefined);
    setAgentSettings(undefined);
    setConfirmDelete(undefined);
    const pluginResult = parsePluginList(await admin("plugins.list", {}));
    if (!pluginResult) {
      setNotice("failed");
      return;
    }
    const secretResult = parseSecretList(await admin("secrets.store.list", {}));
    if (!secretResult) {
      setPlugins({ mutationAllowed: pluginResult.mutationAllowed, list: pluginResult.plugins });
      setNotice("failed");
      return;
    }
    setPlugins({ mutationAllowed: pluginResult.mutationAllowed, list: pluginResult.plugins });
    setSecrets({ ownerId: secretResult.ownerId, list: secretResult.entries });
    if (!acceptAgentSettings(await admin("agent.settings.get", {}))) {
      setNotice("failed");
    }
  }

  /** Mutations report only the verified receipt; the user explicitly refreshes to re-read. */
  async function mutate(
    operation:
      | "plugins.setEnabled"
      | "plugins.update"
      | "secrets.store.set"
      | "secrets.store.delete",
    params: Record<string, unknown>,
  ): Promise<boolean> {
    const selected = { nodeId: props.nodeId, agentId: props.agentId };
    const payload = await admin(operation, params);
    if (props.nodeId !== selected.nodeId || props.agentId !== selected.agentId) return false;
    if (operation === "plugins.update" && isRecord(payload) && payload.ok === false) {
      const incoming = payload.review;
      if (isRecord(incoming)) {
        const details = readCapabilityConsentErrorDetails(incoming.details);
        const inspection = incoming.inspection;
        if (
          details &&
          details.pluginId === params.pluginId &&
          Check(PluginsInspectResultSchema, inspection) &&
          inspection.plugin.id === details.pluginId &&
          inspection.reviewToken === details.reviewToken
        ) {
          setReview({ details, inspection, ...selected });
          return false;
        }
      }
      if (payload.reviewUnavailable === true || incoming !== undefined) {
        // The child explicitly refused the update before installing it; do not
        // misreport that native review requirement as an uncertain mutation.
        setReview(undefined);
        setNotice("reviewUnavailable");
        return false;
      }
    }
    setReview(undefined);
    if (!isRecord(payload) || payload.ok !== true) {
      if (operation.startsWith("plugins.")) {
        setPlugins(undefined);
      } else {
        setSecrets(undefined);
      }
      setNotice("unconfirmed");
      return false;
    }
    // A successful or uncertain change needs a fresh native inventory before another mutation.
    if (payload.restartRequired === true) {
      setRestartRequired(true);
    }
    if (operation.startsWith("plugins.")) {
      setPlugins(undefined);
    } else {
      setSecrets(undefined);
    }
    setNotice("done");
    return true;
  }

  const started = () => state() === "started";
  const stateLabel = () => {
    switch (state()) {
      case "stopped":
        return t("devices.managedGateway.stateStopped");
      case "started":
        return t("devices.managedGateway.stateStarted");
      case "failed":
        return t("devices.managedGateway.stateFailed");
      default:
        return t("devices.managedGateway.stateUnknown");
    }
  };

  return (
    <SettingsSection title={t("devices.managedGateway.title")}>
      <div class="settings-row" data-settings-info>
        <div class="settings-row__text">
          <span class="settings-row__title" role="status">
            {t("devices.managedGateway.state", { state: stateLabel() })}
          </span>
          <Show when={unmanageable()}>
            <span class="settings-row__desc" role="status">
              {t("devices.managedGateway.unmanageable")}
            </span>
          </Show>
          <Show when={sharedRoot()}>
            <span class="settings-row__desc">
              {t("devices.managedGateway.sharedRoot", { path: sharedRoot() ?? "" })}
            </span>
          </Show>
          <Show when={restartRequired()}>
            <span class="settings-row__desc">{t("devices.managedGateway.restartRequired")}</span>
          </Show>
          <Show when={notice()}>
            {(current) => (
              <span class="settings-row__desc" role="alert">
                {current() === "reviewUnavailable"
                  ? `${t("pluginConsent.reviewRequired")}. ${t("pluginConsent.fallback")}`
                  : t(`devices.managedGateway.${current()}`)}
              </span>
            )}
          </Show>
        </div>
        <div class="settings-row__control">
          <Show when={props.lifecycle}>
            <button class="btn btn--sm" disabled={busy()} onClick={() => void lifecycle("status")}>
              {t("devices.managedGateway.status")}
            </button>
            <button
              class="btn btn--sm"
              disabled={busy() || started() || unmanageable()}
              onClick={() => void lifecycle("start")}
            >
              {t("devices.managedGateway.start")}
            </button>
            <button
              class="btn btn--sm"
              disabled={busy() || state() === "stopped"}
              onClick={() => void lifecycle("stop")}
            >
              {t("devices.managedGateway.stop")}
            </button>
          </Show>
          <Show when={props.openTerminal}>
            {(open) => (
              <button class="btn btn--sm" disabled={busy()} onClick={() => void terminal(open())}>
                {t("terminal.open")}
              </button>
            )}
          </Show>
          <Show when={props.admin && started()}>
            <button class="btn btn--sm" disabled={busy()} onClick={() => void refresh()}>
              {t("devices.managedGateway.refresh")}
            </button>
          </Show>
        </div>
      </div>
      <Show when={props.lifecycle && state() === "stopped" && sharedRootEditable()}>
        <div class="settings-row">
          <div class="settings-row__text">
            <label class="settings-row__title" for={`managed-shared-root-${props.nodeId}`}>
              {t("devices.managedGateway.sharedRootDirectory")}
            </label>
            <span class="settings-row__desc">
              {t("devices.managedGateway.sharedRootDescription")}
            </span>
          </div>
          <div class="settings-row__control">
            <input
              id={`managed-shared-root-${props.nodeId}`}
              class="input"
              value={sharedRootDraft()}
              onInput={(event) => setSharedRootDraft(event.currentTarget.value)}
              disabled={busy()}
            />
            <button
              class="btn btn--sm"
              disabled={busy() || !sharedRootDraft().trim() || sharedRootDraft() === sharedRoot()}
              onClick={() => void lifecycle("setSharedRoot", sharedRootDraft().trim())}
            >
              {t("common.save")}
            </button>
            <button
              class="btn btn--sm"
              disabled={busy() || !sharedRoot()}
              onClick={() => void lifecycle("setSharedRoot", null)}
            >
              {t("devices.managedGateway.clearSharedRoot")}
            </button>
          </div>
        </div>
      </Show>
      <Show when={props.admin && started() ? agentSettings() : undefined} keyed>
        {(current) => (
          <AgentSettingsEditor
            settings={current.settings}
            busy={busy()}
            onSave={(settings) => void saveAgentSettings(settings)}
          />
        )}
      </Show>
      <Show when={props.admin && started() ? plugins() : undefined}>
        {(loaded) => (
          <PluginRows
            loaded={loaded()}
            busy={busy()}
            onToggle={(plugin) =>
              void mutate("plugins.setEnabled", { pluginId: plugin.id, enabled: !plugin.enabled })
            }
            onUpdate={(plugin) => void mutate("plugins.update", { pluginId: plugin.id })}
          />
        )}
      </Show>
      <Show
        when={
          props.admin &&
          started() &&
          review()?.nodeId === props.nodeId &&
          review()?.agentId === props.agentId
            ? review()
            : undefined
        }
        keyed
      >
        {(current) => (
          <PluginConsentDialog
            consent={{
              intent: {
                kind: "update",
                pluginId: current.details.pluginId,
                rowKey: current.details.pluginId,
              },
              pluginId: current.details.pluginId,
              fallback: {
                name: current.inspection.plugin.name,
                version: current.inspection.plugin.version,
              },
              details: current.details,
            }}
            inspection={current.inspection}
            inspectionRead={null}
            loading={false}
            error={null}
            canMutate={props.admin && started()}
            mutationBlockedReason={null}
            busy={busy()}
            onCancel={() => setReview(undefined)}
            onRetry={() => setReview(undefined)}
            onConfirm={() => {
              // Only an explicit click on the existing native review dialog
              // sends the exact token to the same selected child's update.
              if (
                busy() ||
                !props.admin ||
                !started() ||
                review() !== current ||
                current.nodeId !== props.nodeId ||
                current.agentId !== props.agentId
              )
                return;
              void mutate("plugins.update", {
                pluginId: current.details.pluginId,
                acknowledgeCapabilities: { reviewToken: current.details.reviewToken },
              });
            }}
          />
        )}
      </Show>
      <Show when={props.admin && started() ? secrets() : undefined}>
        {(loaded) => (
          <SecretRows
            loaded={loaded()}
            busy={busy()}
            confirming={confirmDelete()}
            onConfirm={setConfirmDelete}
            onDelete={async (name) => {
              setConfirmDelete(undefined);
              await mutate("secrets.store.delete", {
                name,
                ...(loaded().ownerId ? { expectedOwnerId: loaded().ownerId } : {}),
              });
            }}
            onSet={(name, value, allowedHosts) =>
              mutate("secrets.store.set", {
                name,
                value,
                ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
                ...(loaded().ownerId ? { expectedOwnerId: loaded().ownerId } : {}),
              })
            }
          />
        )}
      </Show>
    </SettingsSection>
  );
}

function AgentSettingsEditor(props: {
  settings: Record<string, unknown>;
  busy: boolean;
  onSave: (settings: Record<string, unknown>) => void;
}) {
  const original = untrack(() => JSON.stringify(props.settings, null, 2));
  const [draft, setDraft] = createSignal(original);
  const [invalid, setInvalid] = createSignal(false);
  function save() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft());
    } catch {
      setInvalid(true);
      return;
    }
    if (!isRecord(parsed) || Object.keys(parsed).length === 0) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    props.onSave(parsed);
  }
  return (
    <div class="settings-row">
      <details class="settings-row__text">
        <summary class="settings-row__title">{t("devices.managedGateway.agentSettings")}</summary>
        <p class="settings-row__desc">{t("devices.managedGateway.agentSettingsDescription")}</p>
        <textarea
          class="input"
          rows={8}
          aria-label={t("devices.managedGateway.agentSettings")}
          value={draft()}
          onInput={(event) => setDraft(event.currentTarget.value)}
          disabled={props.busy}
          spellcheck="false"
        />
        <Show when={invalid()}>
          <p class="settings-row__desc" role="alert">
            {t("devices.managedGateway.invalidSettings")}
          </p>
        </Show>
        <button class="btn btn--sm" disabled={props.busy || draft() === original} onClick={save}>
          {t("common.save")}
        </button>
      </details>
    </div>
  );
}

function PluginRows(props: {
  loaded: { mutationAllowed: boolean; list: ManagedPlugin[] };
  busy: boolean;
  onToggle: (plugin: ManagedPlugin) => void;
  onUpdate: (plugin: ManagedPlugin) => void;
}) {
  return (
    <>
      <div class="settings-row" data-settings-info>
        <span class="settings-row__title">{t("devices.managedGateway.plugins")}</span>
        <Show when={!props.loaded.mutationAllowed}>
          <span class="settings-row__desc">{t("devices.managedGateway.readOnly")}</span>
        </Show>
      </div>
      <Show
        when={props.loaded.list.length > 0}
        fallback={<p class="settings-row__desc">{t("devices.managedGateway.noPlugins")}</p>}
      >
        <For each={props.loaded.list} keyed={(plugin) => plugin.id}>
          {(plugin) => (
            <div class="settings-row" data-settings-info>
              <div class="settings-row__text">
                <span class="settings-row__title">{plugin().name}</span>
                <span class="settings-row__desc">
                  {t(
                    plugin().installed
                      ? "devices.managedGateway.installed"
                      : "devices.managedGateway.notInstalled",
                  )}{" "}
                  ·{" "}
                  {t("devices.managedGateway.pluginState", {
                    state: plugin().state,
                    version: plugin().version,
                  })}
                </span>
              </div>
              <Show when={props.loaded.mutationAllowed && plugin().installed}>
                <div class="settings-row__control">
                  <button
                    class="btn btn--sm"
                    disabled={props.busy}
                    aria-label={t(
                      plugin().enabled
                        ? "devices.managedGateway.disableName"
                        : "devices.managedGateway.enableName",
                      { name: plugin().name },
                    )}
                    onClick={() => props.onToggle(plugin())}
                  >
                    {t(
                      plugin().enabled
                        ? "devices.managedGateway.disable"
                        : "devices.managedGateway.enable",
                    )}
                  </button>
                  <Show when={plugin().updatable}>
                    <button
                      class="btn btn--sm"
                      disabled={props.busy}
                      aria-label={t("devices.managedGateway.updateName", { name: plugin().name })}
                      onClick={() => props.onUpdate(plugin())}
                    >
                      {t("devices.managedGateway.update")}
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          )}
        </For>
      </Show>
    </>
  );
}

function SecretRows(props: {
  loaded: { ownerId?: string; list: ManagedSecret[] };
  busy: boolean;
  confirming: string | undefined;
  onConfirm: (name: string | undefined) => void;
  onDelete: (name: string) => Promise<void>;
  onSet: (name: string, value: string, allowedHosts: string[]) => Promise<boolean>;
}) {
  let nameInput!: HTMLInputElement;
  let valueInput!: HTMLInputElement;
  let hostsInput!: HTMLInputElement;
  const hasEntries = createMemo(() => props.loaded.list.length > 0);
  function save(event: SubmitEvent) {
    event.preventDefault();
    const name = nameInput.value.trim();
    const value = valueInput.value;
    const allowedHosts = hostsInput.value
      .split(",")
      .map((host) => host.trim())
      .filter(Boolean);
    if (!name || !value || props.busy) {
      return;
    }
    // Write-only: clear the field immediately at dispatch; the value is never stored or echoed.
    valueInput.value = "";
    void props.onSet(name, value, allowedHosts);
  }
  return (
    <>
      <div class="settings-row" data-settings-info>
        <span class="settings-row__title">{t("devices.managedGateway.secrets")}</span>
      </div>
      <Show
        when={hasEntries()}
        fallback={<p class="settings-row__desc">{t("devices.managedGateway.noSecrets")}</p>}
      >
        <For each={props.loaded.list} keyed={(secret) => secret.name}>
          {(secret) => (
            <div class="settings-row" data-settings-info>
              <div class="settings-row__text">
                <span class="settings-row__title">{secret().name}</span>
                <span class="settings-row__desc">
                  {t("devices.managedGateway.secretMeta", {
                    kind: secret().kind,
                    time: formatRelativeTimestamp(secret().updatedAtMs),
                  })}
                  <Show when={secret().allowedHosts?.length}>
                    {" · "}
                    {t("devices.managedGateway.secretHosts", {
                      hosts: (secret().allowedHosts ?? []).join(", "),
                    })}
                  </Show>
                </span>
              </div>
              <div class="settings-row__control">
                <Show
                  when={props.confirming === secret().name}
                  fallback={
                    <button
                      class="btn btn--sm danger"
                      disabled={props.busy}
                      aria-label={t("devices.managedGateway.secretDeleteName", {
                        name: secret().name,
                      })}
                      onClick={() => props.onConfirm(secret().name)}
                    >
                      {t("devices.managedGateway.secretDelete")}
                    </button>
                  }
                >
                  <button
                    class="btn btn--sm danger"
                    disabled={props.busy}
                    onClick={() => void props.onDelete(secret().name)}
                  >
                    {t("devices.managedGateway.secretDeleteConfirm", { name: secret().name })}
                  </button>
                  <button class="btn btn--sm" onClick={() => props.onConfirm(undefined)}>
                    {t("devices.managedGateway.cancel")}
                  </button>
                </Show>
              </div>
            </div>
          )}
        </For>
      </Show>
      <form class="settings-row" onSubmit={save}>
        <div class="settings-row__text">
          <label class="field">
            <span>{t("devices.managedGateway.secretName")}</span>
            <input
              {...SECRET_INPUT_PROPS}
              ref={nameInput}
              class="settings-input"
              name="secret-name"
              disabled={props.busy}
            />
          </label>
          <label class="field">
            <span>{t("devices.managedGateway.secretValue")}</span>
            <input
              {...SECRET_INPUT_PROPS}
              ref={valueInput}
              class="settings-input"
              type="password"
              name="secret-value"
              disabled={props.busy}
            />
          </label>
          <label class="field">
            <span>{t("devices.managedGateway.secretHostsInput")}</span>
            <input
              {...SECRET_INPUT_PROPS}
              ref={hostsInput}
              class="settings-input"
              name="secret-hosts"
              disabled={props.busy}
            />
          </label>
        </div>
        <div class="settings-row__control">
          <button class="btn btn--sm" type="submit" disabled={props.busy}>
            {t("devices.managedGateway.secretSave")}
          </button>
        </div>
      </form>
    </>
  );
}
