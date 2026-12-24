import { acceptsAudioBlocks } from "@openclaw/ai/provider-types";
import { resolveSelectedModelCredential } from "../../model-auth-selected-credential.js";
import { resolveAttemptProviderInput } from "../../model-input.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

export function resolveEmbeddedAttemptAuth(attempt: EmbeddedRunAttemptParams) {
  const runtime = attempt.preparedModelRuntime;
  const profileId = attempt.authProfileId;
  const credential = profileId ? attempt.authProfileStore?.profiles[profileId] : undefined;
  const selectedCredential =
    runtime &&
    resolveSelectedModelCredential({
      provider: attempt.model.provider,
      profileId,
      mode: credential?.type ?? attempt.runtimePlan?.auth.selectedAuthMode,
    });
  return { profileId, credential, selectedCredential };
}

export function resolveEmbeddedAttemptInput(
  attempt: EmbeddedRunAttemptParams,
  { profileId, credential, selectedCredential } = resolveEmbeddedAttemptAuth(attempt),
) {
  const runtime = attempt.preparedModelRuntime;
  const admitted = runtime?.capturedModelCatalog?.admitted ?? runtime?.modelCatalog;
  const privateOutcomes =
    profileId &&
    credential &&
    selectedCredential?.source === "profile" &&
    selectedCredential.requirement === "subscription" &&
    acceptsAudioBlocks(attempt.model.api)
      ? runtime?.accountCatalog?.readPublishedOutcomes(profileId, credential)
      : undefined;
  return resolveAttemptProviderInput(
    attempt.model,
    attempt.config,
    admitted,
    runtime?.metadataSnapshot?.manifestRegistry,
    profileId,
    privateOutcomes,
  );
}
