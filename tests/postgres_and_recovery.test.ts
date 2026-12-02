import assert from 'assert';
import express from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import http from 'http';
import {
  initDatabase,
  db,
  convertSqlitePlaceholdersToPostgres,
  createPgBackedDatabase,
} from '../server/db.js';
import { authRouter } from '../server/routes/auth.js';
import { clearMockEmails, getMockEmails } from '../server/email/transporter.js';

console.log('=== Running Postgres Adapter & Password Recovery Tests ===');

// 1. SQL Placeholder Translator (? -> $1)
{
  const simple = convertSqlitePlaceholdersToPostgres(
    'SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(display_name) = ?'
  );
  assert.strictEqual(
    simple,
    'SELECT * FROM users WHERE LOWER(email) = $1 OR LOWER(display_name) = $2',
    'Simple ? placeholders must convert to $1, $2'
  );

  const quoted = convertSqlitePlaceholdersToPostgres(
    "SELECT 'what?' as literal, 'it''s ? still' as esc, \"col?id\" FROM contributions WHERE user_id = ? AND status = ? -- trailing ? comment\n/* block ? comment */ AND number = ?"
  );
  assert.strictEqual(
    quoted,
    "SELECT 'what?' as literal, 'it''s ? still' as esc, \"col?id\" FROM contributions WHERE user_id = $1 AND status = $2 -- trailing ? comment\n/* block ? comment */ AND number = $3",
    'Placeholders inside quotes and comments must remain untouched'
  );
  console.log('✔ Postgres placeholder translation tests passed.');
}

// 2. Mocked pg.Pool Adapter + Nested Transaction + Rollback
{
  const executed: Array<{ sql: string; params: any[] }> = [];
  const makeClient = () => ({
    query: async (sql: string, params: any[] = []) => {
      executed.push({ sql: sql.trim(), params });
      if (sql.includes('SELECT id, email FROM users WHERE id = $1')) {
        return { rows: [{ id: params[0], email: 'pg@example.com' }], rowCount: 1 };
      }
      if (sql.includes('SELECT id FROM users')) {
        return { rows: [{ id: 'u1' }, { id: 'u2' }], rowCount: 2 };
      }
      return { rows: [], rowCount: 1 };
    },
    release: () => {
      executed.push({ sql: 'CLIENT_RELEASE', params: [] });
    },
  });

  const mockPool = {
    query: async (sql: string, params: any[] = []) => {
      executed.push({ sql: sql.trim(), params });
      if (sql.includes('SELECT id, email FROM users WHERE id = $1')) {
        return { rows: [{ id: params[0], email: 'pg@example.com' }], rowCount: 1 };
      }
      if (sql.includes('SELECT id FROM users')) {
        return { rows: [{ id: 'u1' }, { id: 'u2' }], rowCount: 2 };
      }
      return { rows: [], rowCount: 1 };
    },
    connect: async () => makeClient(),
    end: async () => {},
  };

  const pgAdapter = createPgBackedDatabase(mockPool as any);
  const singleRow = await pgAdapter.db.prepare('SELECT id, email FROM users WHERE id = ?').get('u1');
  assert.deepStrictEqual(singleRow, { id: 'u1', email: 'pg@example.com' });

  const allRows = await pgAdapter.db.prepare('SELECT id FROM users').all();
  assert.strictEqual(allRows.length, 2);

  await pgAdapter.runInTransaction(async () => {
    await pgAdapter.db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run('Alice', 'u1');
    await pgAdapter.runInTransaction(async () => {
      await pgAdapter.db.prepare('DELETE FROM sessions WHERE user_id = ?').run('u1');
    });
  });

  assert.strictEqual(executed.filter(e => e.sql === 'BEGIN').length, 1, 'Nested runInTransaction must share outer BEGIN');
  assert.strictEqual(executed.filter(e => e.sql === 'COMMIT').length, 1, 'Nested runInTransaction must emit single COMMIT');
  assert.ok(executed.some(e => e.sql === 'CLIENT_RELEASE'), 'Transaction client must always be released');

  let rollbackCaught = false;
  try {
    await pgAdapter.runInTransaction(async () => {
      await pgAdapter.db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run('Broken', 'u1');
      throw new Error('forced rollback');
    });
  } catch {
    rollbackCaught = true;
  }
  assert.ok(rollbackCaught, 'Transaction error must propagate');
  assert.ok(executed.some(e => e.sql === 'ROLLBACK'), 'Failed transaction must issue ROLLBACK');
  console.log('✔ Postgres pool adapter, AsyncLocalStorage nested tx, and rollback tests passed.');
}

// 3. Password Recovery Endpoints Integration
await initDatabase();

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRouter);

const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const addr = server.address() as { port: number };
const baseUrl = `http://127.0.0.1:${addr.port}`;

async function api(method: string, routePath: string, body?: any, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data as any };
}

try {
  clearMockEmails();

  const email = `recover_${Date.now()}@example.com`;
  const username = `recoveruser_${Date.now()}`;
  const initialPassword = 'InitialPassword123!';

  const regRes = await api('POST', '/api/auth/register', { email, username, password: initialPassword });
  assert.strictEqual(regRes.status, 201, `Expected 201 register, got ${regRes.status}: ${JSON.stringify(regRes.body)}`);
  const initialToken = regRes.body.token;
  assert.ok(initialToken, 'Registration should return session token');

  const meBefore = await api('GET', '/api/auth/me', undefined, initialToken);
  assert.strictEqual(meBefore.status, 200);

  // 3a. Anti-enumeration forgot-password for unknown email
  const unknownForgot = await api('POST', '/api/auth/forgot-password', { emailOrUsername: 'does_not_exist_12345@example.com' });
  assert.strictEqual(unknownForgot.status, 200, 'Forgot password must return 200 even for unknown account');
  assert.strictEqual(getMockEmails().length, 0, 'No email should be sent for unknown account');

  // 3b. Forgot-password for real account ignores spoofed X-Forwarded-Host header
  const spoofRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-Host': 'attacker.evil.example',
      'X-Forwarded-Proto': 'https',
    },
    body: JSON.stringify({ emailOrUsername: email }),
  });
  assert.strictEqual(spoofRes.status, 200);
  const sentEmails = getMockEmails();
  assert.strictEqual(sentEmails.length, 1, 'Forgot password must trigger one reset email');
  assert.ok(
    !sentEmails[0].html.includes('attacker.evil.example'),
    'Reset email link must ignore untrusted X-Forwarded-Host headers'
  );
  const resetLinkMatch = sentEmails[0].html.match(/reset_token=([a-f0-9]+)/);
  assert.ok(resetLinkMatch && resetLinkMatch[1], 'Email must include reset_token link');
  const plainResetToken = resetLinkMatch[1];

  const expectedTokenHash = crypto.createHash('sha256').update(plainResetToken).digest('hex');
  const tokenRow = await db
    .prepare('SELECT id, token_hash, used_at FROM password_reset_tokens WHERE token_hash = ?')
    .get(expectedTokenHash) as any;
  assert.ok(tokenRow, 'Hashed reset token must exist in password_reset_tokens');
  assert.strictEqual(tokenRow.used_at, null);

  const leakedRow = await db
    .prepare('SELECT id FROM password_reset_tokens WHERE token_hash = ?')
    .get(plainResetToken);
  assert.strictEqual(leakedRow, undefined, 'Plaintext token must never be stored');

  // 3c. Reset password with token
  const passwordAfterEmailReset = 'ResetViaEmail456!';
  const resetRes = await api('POST', '/api/auth/reset-password', {
    token: plainResetToken,
    newPassword: passwordAfterEmailReset,
  });
  assert.strictEqual(resetRes.status, 200, `Reset password failed: ${JSON.stringify(resetRes.body)}`);

  const meAfterReset = await api('GET', '/api/auth/me', undefined, initialToken);
  assert.strictEqual(meAfterReset.status, 401, 'Old sessions must be revoked after password reset');

  const reuseResetRes = await api('POST', '/api/auth/reset-password', {
    token: plainResetToken,
    newPassword: 'AnotherPassword789!',
  });
  assert.strictEqual(reuseResetRes.status, 400, 'Reset token must be single-use');

  const oldLoginFail = await api('POST', '/api/auth/login', { usernameOrEmail: username, password: initialPassword });
  assert.strictEqual(oldLoginFail.status, 401);

  const newLoginOk = await api('POST', '/api/auth/login', { usernameOrEmail: username, password: passwordAfterEmailReset });
  assert.strictEqual(newLoginOk.status, 200);
  const secondSessionToken = newLoginOk.body.token;
  console.log('✔ Email password reset flow + token hashing + session revocation passed.');

  // 3d. Generate offline backup recovery codes
  const regenRes = await api('POST', '/api/auth/recovery-codes/regenerate', {}, secondSessionToken);
  assert.strictEqual(regenRes.status, 200, `Regenerate codes failed: ${JSON.stringify(regenRes.body)}`);
  assert.ok(Array.isArray(regenRes.body.codes) && regenRes.body.codes.length === 6, 'Should generate 6 recovery codes');
  const firstCode = regenRes.body.codes[0];

  const badRecoverRes = await api('POST', '/api/auth/recover-with-code', {
    usernameOrEmail: username,
    recoveryCode: 'INVALID-CODE-0000',
    newPassword: 'ShouldNotWork123!',
  });
  assert.strictEqual(badRecoverRes.status, 401);

  const passwordAfterCode = 'RecoveredOffline789!';
  const goodRecoverRes = await api('POST', '/api/auth/recover-with-code', {
    usernameOrEmail: username,
    recoveryCode: firstCode,
    newPassword: passwordAfterCode,
  });
  assert.strictEqual(goodRecoverRes.status, 200, `Recover with code failed: ${JSON.stringify(goodRecoverRes.body)}`);

  const sessionAfterCode = await api('GET', '/api/auth/me', undefined, secondSessionToken);
  assert.strictEqual(sessionAfterCode.status, 401, 'Existing session must be revoked after recovery code use');

  const reuseCodeRes = await api('POST', '/api/auth/recover-with-code', {
    usernameOrEmail: username,
    recoveryCode: firstCode,
    newPassword: 'ReuseShouldFail999!',
  });
  assert.strictEqual(reuseCodeRes.status, 401, 'Used recovery code must not work twice');

  const loginAfterCode = await api('POST', '/api/auth/login', { usernameOrEmail: username, password: passwordAfterCode });
  assert.strictEqual(loginAfterCode.status, 200);
  const thirdSessionToken = loginAfterCode.body.token;
  console.log('✔ Offline one-time backup recovery codes flow passed.');

  // 3e. Authenticated Change Password
  const wrongCurrentRes = await api(
    'POST',
    '/api/auth/change-password',
    { currentPassword: 'WrongCurrentPassword!', newPassword: 'ChangedPass999!' },
    thirdSessionToken
  );
  assert.strictEqual(wrongCurrentRes.status, 401);

  const finalPassword = 'ChangedPassFinal999!';
  const changePassRes = await api(
    'POST',
    '/api/auth/change-password',
    { currentPassword: passwordAfterCode, newPassword: finalPassword },
    thirdSessionToken
  );
  assert.strictEqual(changePassRes.status, 200);

  const finalLogin = await api('POST', '/api/auth/login', { usernameOrEmail: email, password: finalPassword });
  assert.strictEqual(finalLogin.status, 200);
  console.log('✔ Authenticated change-password flow passed.');

  console.log('\n🎉 All Postgres adapter & password recovery tests passed!');
} finally {
  server.close();
}
