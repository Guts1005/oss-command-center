import { Router, Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { db, runInTransaction } from '../db.js';
import { hashPassword, verifyPassword, generateSessionToken } from '../security/crypto.js';
import { requireAuth, AuthenticatedRequest } from '../middleware/auth.js';
import { authLimiter } from '../middleware/rate_limit.js';
import { sendEmail, getActiveEmailProvider } from '../email/transporter.js';
import {
  isGitHubOAuthConfigured,
  isGitLabOAuthConfigured,
  getAppBaseUrl,
  createOAuthState,
  validateAndConsumeOAuthState,
  getGitHubAuthorizeUrl,
  getGitLabAuthorizeUrl,
  exchangeGitHubCode,
  exchangeGitLabCode,
  fetchGitHubProfile,
  fetchGitLabProfile,
  findOrCreateOAuthUser
} from '../auth/oauth.js';
import { syncUser } from '../sync/multi_engine.js';

export const authRouter = Router();

const RegisterSchema = z.object({
  email: z.string().email('Invalid email address').toLowerCase().trim(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  displayName: z.string().min(2, 'Name must be at least 2 characters').max(50).trim().optional(),
  username: z.string().min(2, 'Username must be at least 2 characters').max(50).trim().optional()
});

const LoginSchema = z.object({
  email: z.string().trim().optional(),
  username: z.string().trim().optional(),
  usernameOrEmail: z.string().trim().optional(),
  password: z.string().min(1, 'Password is required')
});

const ForgotPasswordSchema = z.object({
  emailOrUsername: z.string().min(1, 'Email or username is required').trim().optional(),
  email: z.string().min(1).trim().optional(),
});

const ResetPasswordSchema = z.object({
  token: z.string().min(16, 'Invalid reset token').trim(),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

const RecoverWithCodeSchema = z.object({
  usernameOrEmail: z.string().min(1, 'Email or username is required').trim(),
  recoveryCode: z.string().min(6, 'Recovery code is required').trim(),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

const SESSION_DURATION_DAYS = 30;
const RESET_TOKEN_EXPIRY_MINUTES = 30;
const RECOVERY_CODES_COUNT = 6;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeRecoveryCode(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function generatePlainRecoveryCodes(count = RECOVERY_CODES_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`);
  }
  return codes;
}

async function createAndStoreRecoveryCodes(userId: string): Promise<string[]> {
  const plainCodes = generatePlainRecoveryCodes();
  const now = new Date().toISOString();

  await runInTransaction(async () => {
    await db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(userId);
    for (const code of plainCodes) {
      const codeHash = sha256Hex(normalizeRecoveryCode(code));
      await db.prepare(`
        INSERT INTO user_recovery_codes (id, user_id, code_hash, used_at, created_at)
        VALUES (?, ?, ?, NULL, ?)
      `).run(crypto.randomUUID(), userId, codeHash, now);
    }
  });

  return plainCodes;
}

function extractSessionToken(req: AuthenticatedRequest | any): string | null {
  return (
    req.cookies?.['oss_session'] ||
    (req.headers['authorization']?.startsWith('Bearer ')
      ? req.headers['authorization'].slice(7).trim()
      : null)
  );
}

function setSessionCookie(res: Response, token: string) {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie('oss_session', token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000
  });
}

function setOAuthStateCookie(res: Response, state: string) {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie('oss_oauth_state', state, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: 10 * 60 * 1000
  });
}

// POST /api/auth/register
authRouter.post('/register', authLimiter, async (req, res) => {
  try {
    const parseResult = RegisterSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({ 
        error: 'Validation failed', 
        details: parseResult.error.errors.map(e => e.message) 
      });
    }

    const { email, password, displayName, username } = parseResult.data;
    const cleanName = username || displayName || email.split('@')[0];

    // Check if user already exists by email or display_name
    const existing = await db
      .prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(display_name) = LOWER(?)')
      .get(email, cleanName);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email or username already exists' });
    }

    const userId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    const sessionToken = generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    const recoveryCodes = await runInTransaction(async () => {
      await db.prepare(`
        INSERT INTO users (id, email, password_hash, display_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(userId, email, passwordHash, cleanName, now, now);

      await db.prepare(`
        INSERT INTO sessions (id, user_id, expires_at, created_at)
        VALUES (?, ?, ?, ?)
      `).run(sessionToken, userId, expiresAt, now);

      return createAndStoreRecoveryCodes(userId);
    });

    setSessionCookie(res, sessionToken);

    return res.status(201).json({
      user: {
        id: userId,
        email,
        username: cleanName,
        displayName: cleanName
      },
      token: sessionToken,
      recoveryCodes,
    });
  } catch (err: any) {
    console.error('[Auth Register Error]:', err);
    return res.status(500).json({ error: 'Failed to create account. Please try again.' });
  }
});

// POST /api/auth/login
authRouter.post('/login', authLimiter, async (req, res) => {
  try {
    const parseResult = LoginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({ 
        error: 'Validation failed', 
        details: parseResult.error.errors.map(e => e.message) 
      });
    }

    const { password } = parseResult.data;
    const identifier = (parseResult.data.usernameOrEmail || parseResult.data.email || parseResult.data.username || '').toLowerCase().trim();

    if (!identifier) {
      return res.status(400).json({ error: 'Username or email is required' });
    }

    const user = await db.prepare(`
      SELECT id, email, password_hash, display_name
      FROM users
      WHERE LOWER(email) = ? OR LOWER(display_name) = ?
    `).get(identifier, identifier) as any;

    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const isMatch = await verifyPassword(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const sessionToken = generateSessionToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    await db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionToken, user.id, expiresAt, now);

    setSessionCookie(res, sessionToken);

    return res.json({
      user: {
        id: user.id,
        email: user.email,
        username: user.display_name || user.email.split('@')[0],
        displayName: user.display_name || user.email.split('@')[0]
      },
      token: sessionToken
    });
  } catch (err: any) {
    console.error('[Auth Login Error]:', err);
    return res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

// POST /api/auth/forgot-password
authRouter.post('/forgot-password', authLimiter, async (req, res) => {
  try {
    const parseResult = ForgotPasswordSchema.safeParse(req.body);
    const rawIdentifier =
      parseResult.success
        ? (parseResult.data.emailOrUsername || parseResult.data.email || '').trim().toLowerCase()
        : '';

    if (!rawIdentifier) {
      return res.status(400).json({ error: 'Email or username is required' });
    }

    const emailConfigured = getActiveEmailProvider() !== 'mock';
    const genericResponse = {
      success: true,
      emailConfigured,
      message: emailConfigured
        ? 'If an account matches that email or username, a password reset link has been sent.'
        : 'If an account matches that email or username, a reset email was queued. Email delivery is not configured on this server; use a backup recovery code if you cannot receive email.',
    };

    const user = await db
      .prepare('SELECT id, email, display_name FROM users WHERE LOWER(email) = ? OR LOWER(display_name) = ?')
      .get(rawIdentifier, rawIdentifier) as { id: string; email: string; display_name?: string | null } | undefined;

    if (!user) {
      return res.json(genericResponse);
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + RESET_TOKEN_EXPIRY_MINUTES * 60 * 1000).toISOString();

    await runInTransaction(async () => {
      await db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(user.id);
      await db.prepare(`
        INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
        VALUES (?, ?, ?, ?, NULL, ?)
      `).run(crypto.randomUUID(), user.id, tokenHash, expiresAt, now.toISOString());
    });

    const resetUrl = `${getAppBaseUrl(req)}/?reset_token=${rawToken}`;
    const displayName = user.display_name || user.email.split('@')[0];
    const safeDisplayName = escapeHtml(displayName);
    const safeResetUrl = escapeHtml(resetUrl);

    const emailPayload = {
      to: user.email,
      subject: 'Password Reset Request // OSS Command Center',
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #0f172a; color: #f8fafc; border-radius: 12px; border: 1px solid #1e293b;">
          <h2 style="margin: 0 0 12px; font-size: 18px;">Reset your password</h2>
          <p style="margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.5;">
            Hello ${safeDisplayName}, a password reset was requested for your OSS Command Center account. This link expires in ${RESET_TOKEN_EXPIRY_MINUTES} minutes.
          </p>
          <a href="${safeResetUrl}" style="display: inline-block; padding: 10px 18px; background: #0ea5e9; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 14px;">
            Reset Password
          </a>
          <p style="margin: 18px 0 0; color: #64748b; font-size: 12px;">
            If you did not request this change, you can safely ignore this message.
          </p>
        </div>
      `,
      text: `Hello ${displayName},\n\nReset your OSS Command Center password using the link below (valid for ${RESET_TOKEN_EXPIRY_MINUTES} minutes):\n${resetUrl}\n\nIf you did not request this change, ignore this email.`,
    };

    if (getActiveEmailProvider() === 'mock') {
      await sendEmail(emailPayload);
    } else {
      // Dispatch asynchronously in production to eliminate user-existence latency side-channel
      void sendEmail(emailPayload).catch((emailErr) => {
        console.error('[Auth Forgot Password Email Dispatch Error]:', emailErr);
      });
    }

    return res.json(genericResponse);
  } catch (err: any) {
    console.error('[Auth Forgot Password Error]:', err);
    return res.status(500).json({ error: 'Unable to process password reset request.' });
  }
});

// POST /api/auth/reset-password
authRouter.post('/reset-password', authLimiter, async (req, res) => {
  try {
    const parseResult = ResetPasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        error: parseResult.error.errors[0]?.message || 'Invalid reset payload',
      });
    }

    const { token, newPassword } = parseResult.data;
    const tokenHash = sha256Hex(token.trim());
    const nowIso = new Date().toISOString();

    const precheckRow = await db
      .prepare(
        'SELECT id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
      )
      .get(tokenHash, nowIso) as { id: string } | undefined;

    if (!precheckRow) {
      return res.status(400).json({ error: 'Reset token is invalid or has expired. Request a new one.' });
    }

    const passwordHash = await hashPassword(newPassword);

    const consumed = await runInTransaction(async () => {
      const row = await db
        .prepare(
          'SELECT id, user_id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
        )
        .get(tokenHash, nowIso) as { id: string; user_id: string } | undefined;

      if (!row) {
        return false;
      }

      const updateTokenRes = await db
        .prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(nowIso, row.id);
      if (updateTokenRes.changes !== 1) {
        return false;
      }

      await db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(passwordHash, nowIso, row.user_id);

      await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
      return true;
    });

    if (!consumed) {
      return res.status(400).json({ error: 'Reset token is invalid or has expired. Request a new one.' });
    }

    res.clearCookie('oss_session', { path: '/' });
    return res.json({
      success: true,
      message: 'Password updated successfully. Sign in with your new password.',
    });
  } catch (err: any) {
    console.error('[Auth Reset Password Error]:', err);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// POST /api/auth/recovery-codes/regenerate (authenticated)
authRouter.post('/recovery-codes/regenerate', authLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const codes = await createAndStoreRecoveryCodes(req.user!.id);
    return res.json({
      success: true,
      codes,
      message: 'Store these one-time recovery codes safely. Each code can only be used once.',
    });
  } catch (err: any) {
    console.error('[Auth Recovery Codes Error]:', err);
    return res.status(500).json({ error: 'Failed to generate recovery codes.' });
  }
});

// POST /api/auth/recover-with-code
authRouter.post('/recover-with-code', authLimiter, async (req, res) => {
  try {
    const parseResult = RecoverWithCodeSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        error: parseResult.error.errors[0]?.message || 'Validation failed',
      });
    }

    const identifier = parseResult.data.usernameOrEmail.toLowerCase().trim();
    const normalizedCode = normalizeRecoveryCode(parseResult.data.recoveryCode);
    const codeHash = sha256Hex(normalizedCode);
    const nowIso = new Date().toISOString();

    const user = await db
      .prepare('SELECT id FROM users WHERE LOWER(email) = ? OR LOWER(display_name) = ?')
      .get(identifier, identifier) as { id: string } | undefined;

    if (!user) {
      return res.status(401).json({ error: 'Invalid account identifier or recovery code' });
    }

    const precheckCode = await db
      .prepare(
        'SELECT id FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL'
      )
      .get(user.id, codeHash) as { id: string } | undefined;

    if (!precheckCode) {
      return res.status(401).json({ error: 'Invalid account identifier or recovery code' });
    }

    const newPasswordHash = await hashPassword(parseResult.data.newPassword);

    const recovered = await runInTransaction(async () => {
      const codeRow = await db
        .prepare(
          'SELECT id FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL'
        )
        .get(user.id, codeHash) as { id: string } | undefined;

      if (!codeRow) {
        return false;
      }

      const consumeRes = await db
        .prepare('UPDATE user_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(nowIso, codeRow.id);
      if (consumeRes.changes !== 1) {
        return false;
      }

      await db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(newPasswordHash, nowIso, user.id);

      await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      return true;
    });

    if (!recovered) {
      return res.status(401).json({ error: 'Invalid account identifier or recovery code' });
    }

    res.clearCookie('oss_session', { path: '/' });
    return res.json({
      success: true,
      message: 'Account recovered successfully. Sign in with your new password.',
    });
  } catch (err: any) {
    console.error('[Auth Recover With Code Error]:', err);
    return res.status(500).json({ error: 'Failed to recover account.' });
  }
});

// POST /api/auth/change-password (authenticated)
authRouter.post('/change-password', authLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const parseResult = ChangePasswordSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        error: parseResult.error.errors[0]?.message || 'Validation failed',
      });
    }

    const userId = req.user!.id;
    const { currentPassword, newPassword } = parseResult.data;

    const userRow = await db
      .prepare('SELECT id, password_hash FROM users WHERE id = ?')
      .get(userId) as { id: string; password_hash: string } | undefined;

    if (!userRow) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isMatch = await verifyPassword(currentPassword, userRow.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newHash = await hashPassword(newPassword);
    const nowIso = new Date().toISOString();
    const currentSessionId = extractSessionToken(req);

    await runInTransaction(async () => {
      await db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .run(newHash, nowIso, userId);

      if (currentSessionId) {
        await db
          .prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
          .run(userId, currentSessionId);
      }
    });

    return res.json({
      success: true,
      message: 'Password changed successfully. Other sessions have been signed out.',
    });
  } catch (err: any) {
    console.error('[Auth Change Password Error]:', err);
    return res.status(500).json({ error: 'Failed to change password.' });
  }
});

// POST /api/auth/logout
authRouter.post('/logout', async (req, res) => {
  const sessionId = extractSessionToken(req);

  if (sessionId) {
    await db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  res.clearCookie('oss_session', { path: '/' });
  return res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/auth/me
authRouter.get('/me', requireAuth, async (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  
  // Fetch user's integrations with masked token indicators
  const integrations = await db.prepare(`
    SELECT id, platform, username, host, last_synced_at, sync_status, sync_error, created_at,
           (encrypted_token IS NOT NULL) as has_token
    FROM user_integrations
    WHERE user_id = ?
    ORDER BY created_at ASC
  `).all(user.id) as any[];

  return res.json({
    authenticated: true,
    user: {
      id: user.id,
      email: user.email,
      username: user.username,
      displayName: user.displayName
    },
    integrations: integrations.map(i => ({
      ...i,
      has_token: Boolean(i.has_token)
    }))
  });
});

// GET /api/auth/providers
authRouter.get('/providers', (req, res) => {
  const ghConfigured = isGitHubOAuthConfigured();
  const glConfigured = isGitLabOAuthConfigured();
  return res.json({
    github: ghConfigured,
    gitlab: glConfigured,
    isGitHubLiveOAuth: ghConfigured,
    isGitLabLiveOAuth: glConfigured
  });
});

// GET /api/auth/oauth-config
authRouter.get('/oauth-config', (req, res) => {
  const baseUrl = getAppBaseUrl(req);
  return res.json({
    baseUrl,
    github: {
      configured: isGitHubOAuthConfigured(),
      callbackUrl: `${baseUrl}/api/auth/github/callback`,
      registerUrl: 'https://github.com/settings/applications/new'
    },
    gitlab: {
      configured: isGitLabOAuthConfigured(),
      callbackUrl: `${baseUrl}/api/auth/gitlab/callback`,
      registerUrl: 'https://gitlab.com/-/profile/applications'
    }
  });
});

// GET /api/auth/github
authRouter.get('/github', async (req, res) => {
  const redirectPath = typeof req.query.redirect === 'string' ? req.query.redirect : '/?view=stream';

  if (!isGitHubOAuthConfigured()) {
    console.warn('[GitHub OAuth]: GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are not configured. Rejecting request.');
    if (req.headers.accept?.includes('application/json') || req.xhr) {
      return res.status(503).json({ error: 'GitHub OAuth is not configured on this server.' });
    }
    return res.redirect('/?error=oauth_not_configured&provider=github');
  }

  const state = await createOAuthState('github', redirectPath);
  setOAuthStateCookie(res, state);

  const redirectUri = `${getAppBaseUrl(req)}/api/auth/github/callback`;
  const authorizeUrl = getGitHubAuthorizeUrl(state, redirectUri);
  return res.redirect(authorizeUrl);
});

// GET /api/auth/github/callback
authRouter.get('/github/callback', async (req, res) => {
  try {
    const { code, state, error, error_description } = req.query;

    if (error) {
      console.warn('[GitHub OAuth Error]:', error, error_description);
      return res.redirect(`/?error=oauth_denied&message=${encodeURIComponent(String(error_description || error))}`);
    }

    if (!code || !state || typeof code !== 'string' || typeof state !== 'string') {
      return res.status(400).redirect('/?error=invalid_oauth_request');
    }

    // Verify state token against database
    const stateValidation = await validateAndConsumeOAuthState(state, 'github');
    if (!stateValidation.valid) {
      return res.status(403).redirect('/?error=invalid_or_expired_state');
    }

    res.clearCookie('oss_oauth_state', { path: '/' });

    const redirectUri = `${getAppBaseUrl(req)}/api/auth/github/callback`;
    const { accessToken } = await exchangeGitHubCode(code, redirectUri);
    const profile = await fetchGitHubProfile(accessToken);

    // Check if user is currently logged in to link integration
    const currentSessionId = req.cookies?.['oss_session'];
    let existingUserId: string | undefined;
    if (currentSessionId) {
      const sessionRow = await db.prepare('SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?').get(
        currentSessionId,
        new Date().toISOString()
      ) as any;
      if (sessionRow) {
        existingUserId = sessionRow.user_id;
      }
    }

    const { user } = await findOrCreateOAuthUser('github', profile, accessToken, existingUserId);

    // Create session
    const sessionToken = generateSessionToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    await db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionToken, user.id, expiresAt, now);

    setSessionCookie(res, sessionToken);

    // Trigger immediate background sync for newly connected GitHub account
    syncUser(user.id).catch(err => console.error('[GitHub OAuth Post-Login Sync Error]:', err));

    const targetUrl = stateValidation.redirectUrl || '/?view=stream&oauth=success';
    return res.redirect(targetUrl);
  } catch (err: any) {
    console.error('[GitHub OAuth Callback Error]:', err);
    return res.redirect(`/?error=oauth_exchange_failed&message=${encodeURIComponent(err.message || 'Authentication failed')}`);
  }
});

// GET /api/auth/gitlab
authRouter.get('/gitlab', async (req, res) => {
  const redirectPath = typeof req.query.redirect === 'string' ? req.query.redirect : '/?view=stream';

  if (!isGitLabOAuthConfigured()) {
    console.warn('[GitLab OAuth]: GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET are not configured. Rejecting request.');
    if (req.headers.accept?.includes('application/json') || req.xhr) {
      return res.status(503).json({ error: 'GitLab OAuth is not configured on this server.' });
    }
    return res.redirect('/?error=oauth_not_configured&provider=gitlab');
  }

  const state = await createOAuthState('gitlab', redirectPath);
  setOAuthStateCookie(res, state);

  const redirectUri = `${getAppBaseUrl(req)}/api/auth/gitlab/callback`;
  const authorizeUrl = getGitLabAuthorizeUrl(state, redirectUri);
  return res.redirect(authorizeUrl);
});

// GET /api/auth/gitlab/callback
authRouter.get('/gitlab/callback', async (req, res) => {
  try {
    const { code, state, error, error_description } = req.query;

    if (error) {
      console.warn('[GitLab OAuth Error]:', error, error_description);
      return res.redirect(`/?error=oauth_denied&message=${encodeURIComponent(String(error_description || error))}`);
    }

    if (!code || !state || typeof code !== 'string' || typeof state !== 'string') {
      return res.status(400).redirect('/?error=invalid_oauth_request');
    }

    // Verify state token against database
    const stateValidation = await validateAndConsumeOAuthState(state, 'gitlab');
    if (!stateValidation.valid) {
      return res.status(403).redirect('/?error=invalid_or_expired_state');
    }

    res.clearCookie('oss_oauth_state', { path: '/' });

    const redirectUri = `${getAppBaseUrl(req)}/api/auth/gitlab/callback`;
    const { accessToken } = await exchangeGitLabCode(code, redirectUri);
    const profile = await fetchGitLabProfile(accessToken);

    // Check if user is currently logged in to link integration
    const currentSessionId = req.cookies?.['oss_session'];
    let existingUserId: string | undefined;
    if (currentSessionId) {
      const sessionRow = await db.prepare('SELECT user_id FROM sessions WHERE id = ? AND expires_at > ?').get(
        currentSessionId,
        new Date().toISOString()
      ) as any;
      if (sessionRow) {
        existingUserId = sessionRow.user_id;
      }
    }

    const { user } = await findOrCreateOAuthUser('gitlab', profile, accessToken, existingUserId);

    // Create session
    const sessionToken = generateSessionToken();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    await db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at)
      VALUES (?, ?, ?, ?)
    `).run(sessionToken, user.id, expiresAt, now);

    setSessionCookie(res, sessionToken);

    // Trigger immediate background sync for newly connected GitLab account
    syncUser(user.id).catch(err => console.error('[GitLab OAuth Post-Login Sync Error]:', err));

    const targetUrl = stateValidation.redirectUrl || '/?view=stream&oauth=success';
    return res.redirect(targetUrl);
  } catch (err: any) {
    console.error('[GitLab OAuth Callback Error]:', err);
    return res.redirect(`/?error=oauth_exchange_failed&message=${encodeURIComponent(err.message || 'Authentication failed')}`);
  }
});
