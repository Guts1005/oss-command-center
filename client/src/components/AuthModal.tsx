import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { motion, AnimatePresence } from 'framer-motion';
import { useAuth } from '../contexts/AuthContext';
import { useOAuthProviders } from '../utils/authProviders';
import {
  Shield,
  Lock,
  User,
  Mail,
  KeyRound,
  AlertTriangle,
  Eye,
  EyeOff,
  X,
  Loader2,
  CheckCircle2,
  Copy,
  Check,
  ArrowLeft,
} from 'lucide-react';
import { GitHubLogo, GitLabLogo } from './BrandLogos';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  initialResetToken?: string | null;
  onClearResetToken?: () => void;
}

type AuthMode = 'signin' | 'register' | 'forgot' | 'reset' | 'recovery-codes';
type ForgotMethod = 'email' | 'code';

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  initialResetToken,
  onClearResetToken,
}) => {
  const { login, register, clearSession } = useAuth();
  const [mode, setMode] = useState<AuthMode>(initialResetToken ? 'reset' : 'signin');
  const [forgotMethod, setForgotMethod] = useState<ForgotMethod>('email');

  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [generatedCodes, setGeneratedCodes] = useState<string[]>([]);
  const [copiedCodes, setCopiedCodes] = useState(false);

  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const providers = useOAuthProviders(isOpen);
  const [oauthLoading, setOauthLoading] = useState<string | null>(null);
  const hasAnyOAuth = Boolean(providers.github || providers.gitlab);

  useEffect(() => {
    if (!isOpen) {
      setMode(initialResetToken ? 'reset' : 'signin');
      setPassword('');
      setConfirmPassword('');
      setRecoveryCode('');
      setGeneratedCodes([]);
      setCopiedCodes(false);
      setErrorMessage(null);
      setStatusMessage(null);
      return;
    }

    if (initialResetToken) {
      setMode('reset');
      setErrorMessage(null);
      setStatusMessage(null);
    } else if (mode === 'reset') {
      setMode('signin');
    }
  }, [isOpen, initialResetToken]);

  const handleModalDismiss = () => {
    const dismissingFromCodes = mode === 'recovery-codes';
    setGeneratedCodes([]);
    setPassword('');
    setConfirmPassword('');
    setRecoveryCode('');
    setErrorMessage(null);
    setStatusMessage(null);
    setMode('signin');
    if (dismissingFromCodes) {
      onSuccess?.();
    }
    onClose();
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const handleOAuthLogin = (provider: 'github' | 'gitlab') => {
    if (!providers[provider]) return;
    setOauthLoading(provider);
    window.location.href = `/api/auth/${provider}`;
  };

  const handleCopyRecoveryCodes = async () => {
    try {
      await navigator.clipboard.writeText(generatedCodes.join('\n'));
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 2000);
    } catch {
      // Ignore clipboard write errors
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);
    setIsLoading(true);

    try {
      if (mode === 'register') {
        if (!username.trim() || !email.trim() || !password) {
          throw new Error('All fields are required.');
        }
        if (password.length < 8) {
          throw new Error('Password must be at least 8 characters long.');
        }
        const regResult = await register(username.trim(), email.trim(), password);
        if (regResult?.recoveryCodes && regResult.recoveryCodes.length > 0) {
          setGeneratedCodes(regResult.recoveryCodes);
          setMode('recovery-codes');
          return;
        }
        onSuccess?.();
        onClose();
        return;
      }

      if (mode === 'signin') {
        if (!username.trim() || !password) {
          throw new Error('Username and password are required.');
        }
        await login(username.trim(), password);
        onSuccess?.();
        onClose();
        return;
      }

      if (mode === 'forgot') {
        if (forgotMethod === 'email') {
          if (!username.trim()) {
            throw new Error('Enter your username or email address.');
          }
          const res = await axios.post('/api/auth/forgot-password', {
            emailOrUsername: username.trim(),
          });
          setStatusMessage(
            res.data?.message ||
              'If an account matches that identifier, password reset instructions were sent.'
          );
          return;
        }

        if (!username.trim() || !recoveryCode.trim() || !password) {
          throw new Error('Username or email, backup recovery code, and new password are required.');
        }
        if (password.length < 8) {
          throw new Error('New password must be at least 8 characters long.');
        }
        const res = await axios.post('/api/auth/recover-with-code', {
          usernameOrEmail: username.trim(),
          recoveryCode: recoveryCode.trim(),
          newPassword: password,
        });
        clearSession();
        setPassword('');
        setRecoveryCode('');
        setMode('signin');
        setStatusMessage(res.data?.message || 'Password updated. Sign in with your new password.');
        return;
      }

      if (mode === 'reset') {
        if (!initialResetToken) {
          throw new Error('Missing password reset token.');
        }
        if (password.length < 8) {
          throw new Error('New password must be at least 8 characters long.');
        }
        if (password !== confirmPassword) {
          throw new Error('Passwords do not match.');
        }
        const res = await axios.post('/api/auth/reset-password', {
          token: initialResetToken,
          newPassword: password,
        });
        clearSession();
        setPassword('');
        setConfirmPassword('');
        onClearResetToken?.();
        setMode('signin');
        setStatusMessage(res.data?.message || 'Password reset successfully. Please sign in.');
      }
    } catch (err: any) {
      setErrorMessage(err.response?.data?.error || err.message || 'Authentication failed');
    } finally {
      setIsLoading(false);
    }
  };

  const titleText =
    mode === 'register'
      ? 'Register User'
      : mode === 'forgot'
      ? 'Recover Account'
      : mode === 'reset'
      ? 'Set New Password'
      : mode === 'recovery-codes'
      ? 'Save Recovery Codes'
      : 'Sign In';

  const subtitleText =
    mode === 'forgot'
      ? 'Reset access with an email link or one-time backup code.'
      : mode === 'reset'
      ? 'Choose a new password for your OSS Command Center account.'
      : mode === 'recovery-codes'
      ? 'Save these one-time codes now in case you ever forget your password.'
      : 'Connect your account to track your open source contributions.';

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 select-none">
          <motion.div
            key="auth-modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={handleModalDismiss}
            className="absolute inset-0 bg-black/80 backdrop-blur-sm"
          />

          <motion.div
            key="auth-modal-card"
            initial={{ opacity: 0, scale: 0.96, y: 32 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 24 }}
            transition={{ type: 'spring', damping: 28, stiffness: 380, mass: 0.8 }}
            className="relative w-full max-w-lg border-t sm:border border-border-subtle bg-surface p-5 sm:p-7 rounded-t-2xl sm:rounded-xl shadow-[inset_0_1px_0_rgba(207,231,248,0.04),0_25px_50px_-12px_rgba(0,0,0,0.8)] z-10 max-h-[90dvh] overflow-y-auto pb-safe"
          >
            <div className="sm:hidden w-12 h-1.5 bg-border-bold/80 rounded-full mx-auto mb-3 cursor-grab shrink-0" />

            <div className="flex items-center justify-between border-b border-border-subtle/80 pb-3 mb-4 sm:pb-4 sm:mb-5 pr-8 sm:pr-0">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-lg border border-border-bold bg-base text-accent-sapphire">
                  <Shield className="h-4 w-4 sm:h-5 sm:w-5" />
                </div>
                <div>
                  <h2 className="text-base sm:text-lg font-bold text-text-primary font-sans tracking-wide">
                    {titleText}
                  </h2>
                  <p className="text-xs sm:text-sm text-text-muted font-sans mt-0.5">
                    {subtitleText}
                  </p>
                </div>
              </div>
              <motion.button
                type="button"
                whileHover={{ scale: 1.1, rotate: 90 }}
                whileTap={{ scale: 0.9 }}
                transition={{ type: 'spring', stiffness: 400, damping: 20 }}
                onClick={handleModalDismiss}
                className="absolute top-4 right-4 sm:static flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle text-text-muted hover:border-accent-sapphire hover:text-text-primary transition-colors cursor-pointer"
                title="Dismiss (Esc)"
              >
                <X className="h-4 w-4" />
              </motion.button>
            </div>

            {mode === 'recovery-codes' ? (
              <div className="space-y-4">
                <div className="rounded-lg border border-border-subtle bg-base p-4">
                  <p className="text-xs text-text-muted mb-3">
                    Store these six backup recovery codes somewhere safe. Each code can reset your password once even if email delivery is unavailable.
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {generatedCodes.map((code) => (
                      <div
                        key={code}
                        className="rounded border border-border-subtle bg-surface px-3 py-2 text-center font-mono text-xs font-bold tracking-wider text-text-primary select-text"
                      >
                        {code}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <button
                    type="button"
                    onClick={handleCopyRecoveryCodes}
                    className="flex-1 flex items-center justify-center gap-2 py-2.5 px-4 rounded-md border border-border-bold bg-base hover:bg-surface-elevated text-xs sm:text-sm font-semibold text-text-primary cursor-pointer"
                  >
                    {copiedCodes ? (
                      <>
                        <Check className="h-4 w-4 text-status-merged" />
                        <span>Copied Codes</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4 text-accent-sapphire" />
                        <span>Copy All Codes</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleModalDismiss}
                    className="flex-1 py-2.5 px-4 rounded-md bg-blue-600 hover:bg-blue-500 text-xs sm:text-sm font-semibold text-white cursor-pointer"
                  >
                    I Saved My Codes
                  </button>
                </div>
              </div>
            ) : (
              <>
                {(mode === 'signin' || mode === 'register') && hasAnyOAuth && (
                  <>
                    <div className="space-y-2.5 mb-5">
                      {providers.github && (
                        <button
                          type="button"
                          onClick={() => handleOAuthLogin('github')}
                          disabled={Boolean(oauthLoading)}
                          className="w-full flex items-center justify-center gap-3 py-3 px-4 rounded-lg border border-border-bold bg-base hover:bg-surface-elevated hover:border-accent-sapphire text-text-primary text-sm font-sans font-semibold transition-all shadow-sm cursor-pointer group disabled:opacity-50"
                        >
                          {oauthLoading === 'github' ? (
                            <Loader2 className="h-4 w-4 animate-spin text-accent-sapphire" />
                          ) : (
                            <GitHubLogo className="h-4 w-4 text-text-primary group-hover:scale-110 transition-transform" />
                          )}
                          <span>
                            {oauthLoading === 'github' ? 'CONNECTING TO GITHUB...' : 'Continue with GitHub'}
                          </span>
                        </button>
                      )}

                      {providers.gitlab && (
                        <button
                          type="button"
                          onClick={() => handleOAuthLogin('gitlab')}
                          disabled={Boolean(oauthLoading)}
                          className="w-full flex items-center justify-center gap-3 py-3 px-4 rounded-lg border border-border-bold bg-base hover:bg-surface-elevated hover:border-platform-gitlab text-text-primary text-sm font-sans font-semibold transition-all shadow-sm cursor-pointer group disabled:opacity-50"
                        >
                          {oauthLoading === 'gitlab' ? (
                            <Loader2 className="h-4 w-4 animate-spin text-platform-gitlab" />
                          ) : (
                            <GitLabLogo className="h-4 w-4 group-hover:scale-110 transition-transform" />
                          )}
                          <span>
                            {oauthLoading === 'gitlab' ? 'CONNECTING TO GITLAB...' : 'Continue with GitLab'}
                          </span>
                        </button>
                      )}

                      <div className="flex flex-col items-center gap-0.5 mt-1.5 text-center font-sans">
                        <span className="text-[11px] font-mono text-text-muted">OAuth 2.0</span>
                        <p className="text-[11px] text-text-whisper">
                          For other instances, connect via PAT in settings once signed in.
                        </p>
                      </div>
                    </div>

                    <div className="relative flex items-center justify-center mb-5">
                      <div className="border-t border-border-subtle w-full" />
                      <span className="bg-surface px-3 text-[10px] font-mono uppercase tracking-wider text-text-muted shrink-0">
                        OR EMAIL &amp; PASSWORD
                      </span>
                      <div className="border-t border-border-subtle w-full" />
                    </div>
                  </>
                )}

                {(mode === 'signin' || mode === 'register') && (
                  <div className="grid grid-cols-2 gap-2 border border-border-subtle bg-base p-1 rounded-lg mb-4 sm:mb-5 text-xs sm:text-sm font-semibold font-sans">
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className={`py-2 rounded text-center transition-all cursor-pointer ${
                        mode === 'signin'
                          ? 'bg-surface-elevated text-text-primary border border-accent-sapphire shadow-sm'
                          : 'text-text-muted hover:text-text-primary'
                      }`}
                    >
                      Sign In
                    </button>
                    <button
                      type="button"
                      onClick={() => switchMode('register')}
                      className={`py-2 rounded text-center transition-all cursor-pointer ${
                        mode === 'register'
                          ? 'bg-surface-elevated text-text-primary border border-accent-sapphire shadow-sm'
                          : 'text-text-muted hover:text-text-primary'
                      }`}
                    >
                      Register
                    </button>
                  </div>
                )}

                {mode === 'forgot' && (
                  <div className="space-y-3 mb-4">
                    <button
                      type="button"
                      onClick={() => switchMode('signin')}
                      className="inline-flex items-center gap-1.5 text-xs font-mono text-accent-sapphire hover:underline cursor-pointer"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      Back to Sign In
                    </button>

                    <div className="grid grid-cols-2 gap-2 border border-border-subtle bg-base p-1 rounded-lg text-xs font-semibold font-sans">
                      <button
                        type="button"
                        onClick={() => {
                          setForgotMethod('email');
                          setErrorMessage(null);
                          setStatusMessage(null);
                        }}
                        className={`py-2 rounded text-center transition-all cursor-pointer ${
                          forgotMethod === 'email'
                            ? 'bg-surface-elevated text-text-primary border border-accent-sapphire shadow-sm'
                            : 'text-text-muted hover:text-text-primary'
                        }`}
                      >
                        Email Reset Link
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setForgotMethod('code');
                          setErrorMessage(null);
                          setStatusMessage(null);
                        }}
                        className={`py-2 rounded text-center transition-all cursor-pointer ${
                          forgotMethod === 'code'
                            ? 'bg-surface-elevated text-text-primary border border-accent-sapphire shadow-sm'
                            : 'text-text-muted hover:text-text-primary'
                        }`}
                      >
                        Backup Code
                      </button>
                    </div>
                  </div>
                )}

                {mode === 'reset' && (
                  <div className="flex items-center justify-between mb-4">
                    <button
                      type="button"
                      onClick={() => {
                        onClearResetToken?.();
                        switchMode('signin');
                      }}
                      className="inline-flex items-center gap-1.5 text-xs font-mono text-accent-sapphire hover:underline cursor-pointer"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      Back to Sign In
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onClearResetToken?.();
                        switchMode('forgot');
                      }}
                      className="text-xs font-mono text-text-muted hover:text-accent-sapphire hover:underline cursor-pointer"
                    >
                      Request new link
                    </button>
                  </div>
                )}

                {errorMessage && (
                  <div className="mb-4 flex items-start gap-2.5 border border-status-action-needed/80 bg-status-action-needed/15 p-3 rounded-lg text-xs md:text-sm text-status-action-needed">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{errorMessage}</span>
                  </div>
                )}

                {statusMessage && (
                  <div className="mb-4 flex items-start gap-2.5 border border-status-merged/70 bg-status-merged/15 p-3 rounded-lg text-xs md:text-sm text-status-merged">
                    <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{statusMessage}</span>
                  </div>
                )}

                <form onSubmit={handleAuthSubmit} className="space-y-4">
                  {mode !== 'reset' && (
                    <div>
                      <label className="block text-xs font-mono font-bold uppercase tracking-wider text-text-muted mb-2">
                        {mode === 'register' ? 'USERNAME' : 'USERNAME OR EMAIL'}
                      </label>
                      <div className="relative flex items-center border border-border-subtle bg-base rounded-md focus-within:border-accent-sapphire focus-within:ring-1 focus-within:ring-accent-sapphire">
                        <span className="pl-3.5 text-text-muted">
                          <User className="h-5 w-5" />
                        </span>
                        <input
                          type="text"
                          required
                          value={username}
                          onChange={(e) => setUsername(e.target.value)}
                          placeholder={mode === 'register' ? 'developer' : 'developer or user@example.com'}
                          className="w-full bg-transparent px-3.5 py-3 text-base text-text-primary placeholder:text-text-muted focus:outline-none font-medium"
                        />
                      </div>
                    </div>
                  )}

                  {mode === 'register' && (
                    <div>
                      <label className="block text-xs font-mono font-bold uppercase tracking-wider text-text-muted mb-2">
                        CONTACT EMAIL
                      </label>
                      <div className="relative flex items-center border border-border-subtle bg-base rounded-md focus-within:border-accent-sapphire focus-within:ring-1 focus-within:ring-accent-sapphire">
                        <span className="pl-3.5 text-text-muted">
                          <Mail className="h-5 w-5" />
                        </span>
                        <input
                          type="email"
                          required
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="developer@domain.com"
                          className="w-full bg-transparent px-3.5 py-3 text-base text-text-primary placeholder:text-text-muted focus:outline-none font-medium"
                        />
                      </div>
                    </div>
                  )}

                  {mode === 'forgot' && forgotMethod === 'code' && (
                    <div>
                      <label className="block text-xs font-mono font-bold uppercase tracking-wider text-text-muted mb-2">
                        ONE-TIME BACKUP CODE
                      </label>
                      <div className="relative flex items-center border border-border-subtle bg-base rounded-md focus-within:border-accent-sapphire focus-within:ring-1 focus-within:ring-accent-sapphire">
                        <span className="pl-3.5 text-text-muted">
                          <KeyRound className="h-5 w-5" />
                        </span>
                        <input
                          type="text"
                          required
                          value={recoveryCode}
                          onChange={(e) => setRecoveryCode(e.target.value)}
                          placeholder="XXXX-XXXX-XXXX"
                          className="w-full bg-transparent px-3.5 py-3 text-base font-mono text-text-primary placeholder:text-text-muted focus:outline-none uppercase"
                        />
                      </div>
                    </div>
                  )}

                  {(mode !== 'forgot' || forgotMethod === 'code') && (
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <label className="block text-xs font-mono font-bold uppercase tracking-wider text-text-muted">
                          {mode === 'forgot' || mode === 'reset' ? 'NEW PASSWORD' : 'PASSWORD'}{' '}
                          {(mode === 'register' || mode === 'forgot' || mode === 'reset') && (
                            <span className="text-text-muted">(MIN 8 CHARS)</span>
                          )}
                        </label>
                        {mode === 'signin' && (
                          <button
                            type="button"
                            onClick={() => switchMode('forgot')}
                            className="text-xs font-mono text-accent-sapphire hover:underline cursor-pointer"
                          >
                            Forgot password?
                          </button>
                        )}
                      </div>
                      <div className="relative flex items-center border border-border-subtle bg-base rounded-md focus-within:border-accent-sapphire focus-within:ring-1 focus-within:ring-accent-sapphire">
                        <span className="pl-3.5 text-text-muted">
                          <KeyRound className="h-5 w-5" />
                        </span>
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="••••••••••••"
                          className="w-full bg-transparent px-3.5 py-3 text-base text-text-primary placeholder:text-text-muted focus:outline-none font-medium"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword(!showPassword)}
                          className="pr-3.5 text-text-muted hover:text-text-primary cursor-pointer"
                        >
                          {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                        </button>
                      </div>
                    </div>
                  )}

                  {mode === 'reset' && (
                    <div>
                      <label className="block text-xs font-mono font-bold uppercase tracking-wider text-text-muted mb-2">
                        CONFIRM NEW PASSWORD
                      </label>
                      <div className="relative flex items-center border border-border-subtle bg-base rounded-md focus-within:border-accent-sapphire focus-within:ring-1 focus-within:ring-accent-sapphire">
                        <span className="pl-3.5 text-text-muted">
                          <KeyRound className="h-5 w-5" />
                        </span>
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="••••••••••••"
                          className="w-full bg-transparent px-3.5 py-3 text-base text-text-primary placeholder:text-text-muted focus:outline-none font-medium"
                        />
                      </div>
                    </div>
                  )}

                  <div className="pt-2">
                    <motion.button
                      type="submit"
                      whileHover={{ scale: 1.015, boxShadow: '0 0 16px rgba(116,157,208,0.35)' }}
                      whileTap={{ scale: 0.97 }}
                      transition={{ type: 'spring', stiffness: 400, damping: 25 }}
                      disabled={isLoading}
                      className="w-full border border-blue-600 bg-blue-600 py-3.5 rounded-md font-sans text-sm md:text-base font-semibold text-white hover:bg-blue-500 disabled:opacity-50 transition-colors cursor-pointer shadow-sm"
                    >
                      {isLoading
                        ? 'Processing...'
                        : mode === 'register'
                        ? 'Register User'
                        : mode === 'forgot' && forgotMethod === 'email'
                        ? 'Send Reset Link'
                        : mode === 'forgot' && forgotMethod === 'code'
                        ? 'Reset with Backup Code'
                        : mode === 'reset'
                        ? 'Update Password'
                        : 'Sign In'}
                    </motion.button>
                    <div className="flex items-center justify-center gap-1.5 text-xs text-text-muted mt-3.5 font-mono">
                      <Lock className="h-3 w-3 text-status-merged shrink-0" />
                      <span>Encrypted</span>
                    </div>
                  </div>
                </form>
              </>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
