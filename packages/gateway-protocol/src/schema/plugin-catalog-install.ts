import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

export const PluginCatalogClawHubInstallSchema = closedObject({
  source: Type.Literal("clawhub"),
  packageName: NonEmptyString,
});

export const PluginCatalogOfficialInstallSchema = closedObject({
  source: Type.Literal("official"),
  pluginId: NonEmptyString,
});

/**
 * Installed-plugin update action. Each variant is a verbatim subset of the
 * native `plugins.install` params (`mode: "update"`) derived from the tracked
 * install record; clients send it back unchanged.
 */
export const PluginCatalogUpdateActionSchema = Type.Union([
  closedObject({
    mode: Type.Literal("update"),
    enable: Type.Boolean(),
    source: Type.Literal("npm"),
    spec: NonEmptyString,
    expectedPluginId: NonEmptyString,
  }),
  closedObject({
    mode: Type.Literal("update"),
    enable: Type.Boolean(),
    source: Type.Literal("git"),
    spec: NonEmptyString,
    expectedPluginId: NonEmptyString,
  }),
  closedObject({
    mode: Type.Literal("update"),
    enable: Type.Boolean(),
    source: Type.Literal("clawhub"),
    packageName: NonEmptyString,
    version: Type.Optional(NonEmptyString),
    expectedPluginId: NonEmptyString,
  }),
]);

export const PluginCatalogInstallActionSchema = Type.Union([
  PluginCatalogClawHubInstallSchema,
  PluginCatalogOfficialInstallSchema,
]);
