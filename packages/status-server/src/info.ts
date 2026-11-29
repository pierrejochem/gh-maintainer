import { loadConfig, type InfoResponse } from '@ghm/core';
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

/** Builds the GET /info body. Never throws: config problems end up in `configError`. */
export async function readInfo(info: ServerInfo): Promise<InfoResponse> {
  const base = { version: info.version, commit: info.commit, owner: info.owner, startedAt: info.startedAt };
  if (!info.configPath) return { ...base, config: null, configError: 'agent config not mounted' };
  let text: string;
  try {
    text = await readFile(info.configPath, 'utf8');
  } catch {
    return { ...base, config: null, configError: `agent config not mounted at ${info.configPath}` };
  }
  try {
    return { ...base, config: loadConfig(text) };
  } catch (err) {
    return { ...base, config: null, configError: describeError(err) };
  }
}
