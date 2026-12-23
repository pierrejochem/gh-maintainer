import { loadConfig, type Config, type InfoCapabilities, type InfoResponse, type MergeMethod } from '@ghm/core';
import { readFile } from 'node:fs/promises';

/** Static facts about this server, plus where the agent config is mounted. */
export interface ServerInfo {
  version: string;
  commit: string;
  owner: string;
  /** Path of the agent's config.yaml (the shared ConfigMap); read on every request. */
  configPath?: string;
  /** Process start (ISO). */
  startedAt: string;
}

function describeError(err: unknown): string {
  const issues = (err as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
  if (Array.isArray(issues)) return issues.map((i) => `${i.path.map(String).join('.') || 'config'}: ${i.message}`).join('; ');
  return err instanceof Error ? err.message : String(err);
}

/** Reads and validates the mounted agent config. Never throws. */
export async function readAgentConfig(configPath?: string): Promise<{ config: Config } | { error: string }> {
  if (!configPath) return { error: 'agent config not mounted' };
  let text: string;
  try {
    text = await readFile(configPath, 'utf8');
  } catch {
    return { error: `agent config not mounted at ${configPath}` };
  }
  try {
    return { config: loadConfig(text) };
  } catch (err) {
    return { error: describeError(err) };
  }
}

/** Builds the GET /info body. Never throws: config problems end up in `configError`. */
export async function readInfo(info: ServerInfo, capabilities: InfoCapabilities = { runNow: false }): Promise<InfoResponse> {
  const base = { version: info.version, commit: info.commit, owner: info.owner, startedAt: info.startedAt, capabilities };
  const read = await readAgentConfig(info.configPath);
  return 'config' in read ? { ...base, config: read.config } : { ...base, config: null, configError: read.error };
}

/**
 * Merge method for Approve, read from the config file on every call so an edit
 * takes effect without a restart. An unreadable or invalid config warns and
 * yields 'squash'. Never throws.
 */
export function fileMergeMethod(configPath: string | undefined, warn: (msg: string) => void): () => Promise<MergeMethod> {
  return async () => {
    const read = await readAgentConfig(configPath);
    if ('config' in read) return read.config.dependabot.mergeMethod;
    warn(`approve: agent config unreadable (${read.error}); merging with squash`);
    return 'squash';
  };
}
