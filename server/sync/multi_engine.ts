import { db } from '../db.js';
import { syncGitHub } from './github.js';
import { syncGitLab } from './gitlab.js';
import { decryptIntegrationToken } from './credentials.js';

let isGlobalSyncRunning = false;

export async function syncUser(userId: string): Promise<{ status: string; syncedAt: string; errors?: string[] }> {
  const integrations = await db.prepare(`
    SELECT id, platform, username, host, encrypted_token, token_iv, token_auth_tag
    FROM user_integrations
    WHERE user_id = ?
  `).all(userId) as any[];

  const now = new Date().toISOString();
  const errors: string[] = [];

  // If no integrations are configured for this user, nothing to sync
  if (integrations.length === 0) {
    return { status: 'completed', syncedAt: now };
  }

  for (const integration of integrations) {
    await db.prepare("UPDATE user_integrations SET sync_status = 'syncing' WHERE id = ?").run(integration.id);

    let decryptedToken: string | null = null;
    try {
      decryptedToken = decryptIntegrationToken(integration);
    } catch (err: any) {
      console.error(`[Sync Engine] Token decryption failed for integration ${integration.id}:`, err.message);
      await db.prepare("UPDATE user_integrations SET sync_status = 'failed', sync_error = 'Decryption failed' WHERE id = ?").run(integration.id);
      errors.push(`Token decryption failed for ${integration.platform}`);
      continue;
    }

    if (!decryptedToken) {
      const msg = 'Missing Personal Access Token. Reconnect this account with a valid PAT.';
      await db.prepare("UPDATE user_integrations SET sync_status = 'failed', sync_error = ? WHERE id = ?").run(msg, integration.id);
      errors.push(`${integration.platform}: ${msg}`);
      continue;
    }

    try {
      if (integration.platform === 'github') {
        await syncGitHub(userId, decryptedToken, integration.username);
      } else if (integration.platform === 'gitlab') {
        await syncGitLab(userId, integration.host, integration.username, decryptedToken);
      }

      await db.prepare(`
        UPDATE user_integrations
        SET sync_status = 'success', sync_error = NULL, last_synced_at = ?
        WHERE id = ?
      `).run(now, integration.id);
    } catch (err: any) {
      const errMsg = err.message || 'Unknown sync error';
      errors.push(`${integration.platform}: ${errMsg}`);
      await db.prepare(`
        UPDATE user_integrations
        SET sync_status = 'failed', sync_error = ?
        WHERE id = ?
      `).run(errMsg, integration.id);
    }
  }

  // Record completed sync in sync_meta table so telemetry reflects the latest manual sync
  await db.prepare(`
    INSERT INTO sync_meta (key, value) VALUES ('last_synced_at', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(now);

  return {
    status: errors.length > 0 ? 'partial' : 'completed',
    syncedAt: now,
    errors: errors.length > 0 ? errors : undefined
  };
}

export async function syncAllUsers() {
  if (isGlobalSyncRunning) {
    console.log('[Multi-Tenant Sync Engine] Sync cycle already running, skipping.');
    return;
  }

  isGlobalSyncRunning = true;
  console.log('[Multi-Tenant Sync Engine] Starting cycle across all users...');

  try {
    const users = await db.prepare('SELECT DISTINCT user_id FROM user_integrations').all() as any[];
    const userIds = new Set(users.map(u => u.user_id));

    for (const userId of userIds) {
      try {
        await syncUser(userId);
      } catch (err: any) {
        console.error(`[Multi-Tenant Sync Engine] Error syncing user ${userId}:`, err.message);
      }
    }

    const finishedAt = new Date().toISOString();
    await db.prepare(`
      INSERT INTO sync_meta (key, value) VALUES ('last_synced_at', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(finishedAt);
    console.log(`[Multi-Tenant Sync Engine] Cycle finished at ${finishedAt}`);
  } finally {
    isGlobalSyncRunning = false;
  }
}

let syncIntervalTimer: NodeJS.Timeout | null = null;

export function startPeriodicSync(intervalMinutes = 30) {
  if (syncIntervalTimer) clearInterval(syncIntervalTimer);
  const ms = intervalMinutes * 60 * 1000;
  console.log(`[Multi-Tenant Sync Engine] Scheduled periodic sync every ${intervalMinutes} minutes.`);
  syncIntervalTimer = setInterval(() => {
    syncAllUsers().catch(err => console.error('[Periodic Sync Error]:', err));
  }, ms);
}
 
export async function getLastSyncTime(userId?: string): Promise<string | null> {
  if (userId) {
    const row = await db.prepare("SELECT MAX(last_synced_at) as val FROM user_integrations WHERE user_id = ?").get(userId) as any;
    if (row?.val) return row.val;
  }
  const row = await db.prepare("SELECT value FROM sync_meta WHERE key = 'last_synced_at'").get() as any;
  return row ? row.value : null;
}
