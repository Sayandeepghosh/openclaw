import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import { buildSessionForkSource } from "../../config/sessions/session-entry-lineage.js";
import { forkSessionFromParent } from "./session-fork.js";

export async function prepareReplySessionParentFork(params: {
  agentId: string;
  alreadyForked: boolean;
  parentSessionKey?: string;
  readEntry: (sessionKey: string) => SessionEntry | undefined;
  sessionEntry: SessionEntry;
  sessionKey: string;
  storePath: string;
  warn: (message: string) => void;
}): Promise<SessionEntry> {
  if (
    !params.parentSessionKey ||
    params.parentSessionKey === params.sessionKey ||
    params.alreadyForked
  ) {
    return params.sessionEntry;
  }
  const parentEntry = params.readEntry(params.parentSessionKey);
  if (!parentEntry?.sessionId) {
    return params.sessionEntry;
  }
  const forkParams = {
    parentSessionKey: params.parentSessionKey,
    parentEntry,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    targetSessionId: params.sessionEntry.sessionId,
    storePath: params.storePath,
  };
  const fork = await forkSessionFromParent(forkParams);
  if (fork.status === "too-large") {
    params.warn(
      `skipping parent fork (parent too large): parentKey=${params.parentSessionKey} → sessionKey=${params.sessionKey} ` +
        `parentTokens=${fork.decision.parentTokens} maxTokens=${fork.decision.maxTokens}`,
    );
    return { ...params.sessionEntry, forkedFromParent: true };
  }
  if (fork.status !== "created") {
    throw new Error("Could not copy the parent conversation. Please try again.");
  }
  params.warn(
    `forking from parent session: parentKey=${params.parentSessionKey} → sessionKey=${params.sessionKey}`,
  );
  const forkedEntry: InternalSessionEntry = {
    ...params.sessionEntry,
    resumeAfterRestart: undefined,
    abortedLastRun: false,
    sessionId: fork.transcript.sessionId,
    nativeRuntimeConsent: undefined,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    forkSource: buildSessionForkSource({ sessionKey: params.parentSessionKey, entry: parentEntry }),
    forkedFromParent: true,
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
  };
  return forkedEntry;
}
