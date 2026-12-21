/**
 * One resolver for the OpenClaw state paths and gateway token that dispatch
 * reads. Honors OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH the same way the
 * session store and default-model readers do, so a relocated state dir does
 * not leave the token null or the gateway error log unread.
 */

import { join } from 'node:path';

import { readOpenClawConfig } from './default-model.mjs';
import { resolveOpenClawStateDir } from './session-store.mjs';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** OPENCLAW_GATEWAY_TOKEN, else gateway.auth.token from the OpenClaw config, else null. */
export function resolveOpenClawGatewayToken({ env = process.env, homeDir, readConfig = readOpenClawConfig } = {}) {
  const fromEnv = nonEmptyString(env.OPENCLAW_GATEWAY_TOKEN);
  if (fromEnv) return fromEnv;
  try {
    return nonEmptyString(readConfig({ env, homeDir })?.gateway?.auth?.token);
  } catch {
    return null;
  }
}

/** The gateway's stderr log inside the OpenClaw state directory. */
export function resolveOpenClawGatewayErrLogPath({ env = process.env, homeDir } = {}) {
  return join(resolveOpenClawStateDir({ env, homeDir }), 'logs', 'gateway.err.log');
}
