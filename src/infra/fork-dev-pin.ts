/** Pure fork source identity validation, shared by runtime and native launcher bootstrap. */
const shaPattern = /^[0-9a-f]{40}$/u;

export type ForkDevSourcePin = { metadataCommit: string; sourceCommit: string };

export function parseForkDevSourcePin(value: unknown): ForkDevSourcePin | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { metadataCommit, sourceCommit } = value as Partial<ForkDevSourcePin>;
  return typeof metadataCommit === "string" &&
    shaPattern.test(metadataCommit) &&
    typeof sourceCommit === "string" &&
    shaPattern.test(sourceCommit)
    ? { metadataCommit, sourceCommit }
    : null;
}
