import { RequiredWorkerProfileError } from "../../config/required-worker-profile-error.js";

/** A captured connection proof is immutable for this turn. Reconnect requires new admission. */
export async function captureRequiredDeviceTransportProof<
  Proof extends {
    nodeId: string;
    connId: string;
    pairingIdentity: string;
    pairingGeneration: string;
  },
>(params: {
  requiredDeviceId: string;
  getCurrentNode: (deviceId: string) => Promise<Proof | undefined>;
  isCurrent: (proof: Proof) => boolean;
}): Promise<() => void> {
  const proof = await params.getCurrentNode(params.requiredDeviceId);
  if (
    !proof ||
    proof.nodeId !== params.requiredDeviceId ||
    !proof.connId ||
    !proof.pairingIdentity ||
    !proof.pairingGeneration
  ) {
    throw new RequiredWorkerProfileError(
      "Required persona device lacks current signed transport proof.",
    );
  }
  const captured = structuredClone(proof);
  const assertCurrent = () => {
    if (captured.nodeId !== params.requiredDeviceId || !params.isCurrent(captured)) {
      throw new RequiredWorkerProfileError(
        "Required persona device connection or pairing was replaced; no fallback.",
      );
    }
  };
  assertCurrent();
  return assertCurrent;
}
