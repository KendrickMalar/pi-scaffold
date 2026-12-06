// Runs in the receiving Pi (SCAFFOLD_HANDOFF, or --scaffold-handoff for older launches). Confirms the packet belongs to
// this session's cwd/profile/account/tools and writes owner-only receipts the driver waits for. It is not an AI tool.
import {dirname} from 'node:path';
import {realpath} from 'node:fs/promises';
import {failed, okValue, problem, type Decoded, type Problem} from '../core/contracts.js';
import {taggedDigest} from '../core/digests.js';
import {verifyPinnedDocs} from '../core/pinned-docs.js';
import {readProfileSnapshot, resolveScaffoldDir} from '../core/repo-context.js';
import {repoPolicyFor, type OwnerPolicy} from '../core/model-bindings.js';
import {nonceSha256, readPacket, readReceipt, writeReceipt, type HandoffPacketV1} from './packet.js';

const real = async (p: string) => { try { return await realpath(p); } catch { return p; } };

/** The packet path: SCAFFOLD_HANDOFF first (an empty value counts as not set), then the --scaffold-handoff flag. */
export function resolvePacketPath(env: Record<string, string | undefined>, flag: string | undefined): string | undefined {
  const fromEnv = env.SCAFFOLD_HANDOFF;
  if (fromEnv) return fromEnv;
  return flag || undefined;
}

export interface ReceiverInput {
  packetPath: string; agentDir: string; scaffoldDir?: string; cwd: string; sessionId: string;
  sessionEntries: readonly unknown[]; toolNames: readonly string[]; policy: OwnerPolicy | undefined;
  /** This session's kec-orb-tool name (`name whoami`). null or absent when the lookup failed; the packet is still accepted. */
  fqn?: string | null;
}
export async function acceptStartupPacket(input: ReceiverInput): Promise<Decoded<{packet: HandoffPacketV1; packetSha256: string}>> {
  const root = resolveScaffoldDir({DETERMINISTIC_SCAFFOLD_DIR: input.scaffoldDir}, input.agentDir);
  const read = await readPacket(input.packetPath, root);
  if (!read.ok) return read;
  const {packet, sha256} = read.value;
  const problems: Problem[] = [];
  if (await real(input.cwd) !== await real(packet.cwd)) problems.push(problem('RECEIVER_CWD_MISMATCH', 'cwd', `This session runs in ${input.cwd}, not ${packet.cwd}.`));
  const profile = readProfileSnapshot(input.sessionEntries);
  // The same Profile is required. Its instructions may be newer than the sender's (the Profile text was updated between
  // stages): the session is accepted and both digests are recorded in the receipt instead.
  if (!profile.snapshot || profile.snapshot.id !== packet.profileId)
    problems.push(problem('RECEIVER_PROFILE_MISMATCH', 'profile', 'This session does not run the same pi-profile Profile as the sender.'));
  const changed = profile.snapshot && profile.snapshot.instructionsDigest !== packet.profileInstructionsDigest
    ? {senderInstructionsDigest: packet.profileInstructionsDigest, receiverInstructionsDigest: profile.snapshot.instructionsDigest} : {};
  const authMode = repoPolicyFor(input.policy, packet.repo)?.authMode;
  const binding = authMode === 'file-backed' ? taggedDigest('account-binding', {agentDir: await real(input.agentDir), authMode}) : null;
  if (binding !== packet.accountBinding) problems.push(problem('RECEIVER_ACCOUNT_MISMATCH', 'account', 'This session does not use the same file-backed authentication configuration.'));
  const missing = packet.requiredTools.filter(t => !input.toolNames.includes(t));
  if (missing.length) problems.push(problem('REQUIRED_TOOL_MISSING', 'tools', `Missing tools in this session: ${missing.join(', ')}.`));
  problems.push(...await verifyPinnedDocs(input.cwd, packet.resourceRefs));
  if (problems.length) return failed(problems);
  const dir = dirname(input.packetPath);
  const existing = await readReceipt(dir, 'receiver-ready', root);
  if (existing && existing.sessionId !== input.sessionId) return failed([problem('RECEIVER_ALREADY_CLAIMED', 'session', 'Another session already accepted this packet.')]);
  if (!existing) await writeReceipt(dir, {version: 1, phase: 'receiver-ready', nonceSha256: nonceSha256(packet.nonce), packetSha256: sha256, sessionId: input.sessionId, at: new Date().toISOString(), fqn: input.fqn ?? null, ...changed}, root);
  return okValue({packet, packetSha256: sha256});
}

/** Called on the first agent turn of the accepting session. Only that session can record the start. */
export const promptTag = (nonceSha256: string) => `scaffold-${nonceSha256.slice(0, 12)}`;
export async function recordTurnStarted(input: {packetPath: string; agentDir: string; scaffoldDir?: string; sessionId: string; prompt: string}): Promise<boolean> {
  const root = resolveScaffoldDir({DETERMINISTIC_SCAFFOLD_DIR: input.scaffoldDir}, input.agentDir), dir = dirname(input.packetPath);
  const ready = await readReceipt(dir, 'receiver-ready', root);
  // Only the fixed stage prompt (carrying this packet's tag) starts the handoff turn.
  if (!ready || !input.prompt.includes(promptTag(ready.nonceSha256))) return false;
  if (!ready || ready.sessionId !== input.sessionId || await readReceipt(dir, 'turn-started', root)) return false;
  await writeReceipt(dir, {...ready, phase: 'turn-started', at: new Date().toISOString()}, root);
  return true;
}
