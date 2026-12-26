import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { ApiKey, ApiKeyScope, SessionUser } from '@platter/shared';
import { formatRelativeTime } from '@platter/shared';
import { Lightbulb } from 'pixelarticons/react/Lightbulb.js';
import { Monitor } from 'pixelarticons/react/Monitor.js';
import { Moon } from 'pixelarticons/react/Moon.js';
import { CopyField } from '@/components/common/copy-field';
import { EmptyState } from '@/components/common/empty-state';
import { ErrorState } from '@/components/common/error-state';
import { PageBody, PageHeader } from '@/components/layout/page-header';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldError, FieldGroup, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import {
  PasswordInput,
  PasswordInputGroup,
  PasswordInputInput,
  PasswordInputTrigger,
} from '@/components/ui/password-input';
import { QrCode, QrCodeFrame } from '@/components/ui/qr-code';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  SegmentGroup,
  SegmentGroupItem,
  SegmentGroupItemText,
} from '@/components/ui/segment-group';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { ApiError, api, errorMessage } from '@/lib/api-client.js';
import { useAuth } from '@/lib/auth.js';
import { useTheme, type ThemePreference } from '@/lib/theme.js';
import { absoluteTime, cn, copyToClipboard } from '@/lib/utils';

/**
 * Account settings: profile, password, two-factor, API keys and theme.
 *
 * Two moments here are irreversible and are labelled as such rather than glossed over — the
 * recovery codes and the API token are each shown exactly once, and changing the password
 * ends every session including this one.
 *
 * Shark's card, dialog and alert titles use `font-heading`, which this theme maps to the
 * pixel display face. That face is unreadable below about 20px, so every title on this page
 * explicitly asks for `font-sans` — copy that pattern.
 */

const FIELD_HEIGHT = 'h-11';
const SECTION_TITLE = 'font-sans text-title-3 font-semibold';
const ACTION = 'h-11 rounded-button px-5 text-subhead font-medium';

/**
 * A disabled control always says why. Wired through `aria-describedby` so the reason is not
 * only visible but reachable from the control itself.
 */
function DisabledHint({ children, id }: { children: React.ReactNode; id: string }) {
  return (
    <span className="text-caption text-label-tertiary" id={id}>
      {children}
    </span>
  );
}

interface TotpSetup {
  secret: string;
  otpauthUrl: string;
  recoveryCodes: string[];
}

const THEME_CHOICES: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  icon: (props: React.SVGProps<SVGSVGElement>) => React.JSX.Element;
}> = [
  { value: 'light', label: 'Light', icon: Lightbulb },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
];

// ---------------------------------------------------------------------------------------

function ProfileCard({ user }: { user: SessionUser }) {
  const { setUser } = useAuth();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [email, setEmail] = useState(user.email);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const mutation = useMutation({
    mutationFn: (input: { displayName: string; email: string }) =>
      api.patch<SessionUser>('/auth/me', input),
    onSuccess: (updated) => {
      setUser(updated);
      setFieldErrors({});
      toast.create({ title: 'Profile saved', type: 'success' });
    },
    onError: (error: unknown) => {
      setFieldErrors(error instanceof ApiError ? error.fieldErrors : {});
      toast.create({
        title: 'Could not save your profile',
        description: errorMessage(error),
        type: 'error',
      });
    },
  });

  const dirty = displayName !== user.displayName || email !== user.email;

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Profile</CardTitle>
        <CardDescription>
          Your name appears next to every action you take, including in the audit log.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="max-w-md"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate({ displayName: displayName.trim(), email: email.trim() });
          }}
        >
          <FieldGroup>
            <Field invalid={Boolean(fieldErrors.displayName)}>
              <FieldLabel>Display name</FieldLabel>
              <Input
                className={FIELD_HEIGHT}
                maxLength={64}
                name="displayName"
                onChange={(event) => setDisplayName(event.target.value)}
                value={displayName}
              />
              <FieldError>{fieldErrors.displayName}</FieldError>
            </Field>

            <Field invalid={Boolean(fieldErrors.email)}>
              <FieldLabel>Email</FieldLabel>
              <Input
                className={FIELD_HEIGHT}
                inputMode="email"
                name="email"
                onChange={(event) => setEmail(event.target.value)}
                type="email"
                value={email}
              />
              <FieldHelper>This is what you sign in with.</FieldHelper>
              <FieldError>{fieldErrors.email}</FieldError>
            </Field>

            <div className="flex items-center gap-3">
              <Button
                {...(dirty ? {} : { 'aria-describedby': 'profile-save-hint' })}
                className={ACTION}
                disabled={!dirty}
                isLoading={mutation.isPending}
                size="lg"
                type="submit"
              >
                Save changes
              </Button>
              {!dirty ? (
                <DisabledHint id="profile-save-hint">Nothing has changed yet.</DisabledHint>
              ) : null}
            </div>
          </FieldGroup>
        </form>

        <dl className="mt-8 grid gap-4 border-t border-separator pt-6 sm:grid-cols-2">
          <div>
            <dt className="text-caption text-label-tertiary">Username</dt>
            <dd className="mt-1 font-mono text-footnote text-label-secondary">{user.username}</dd>
          </div>
          <div>
            <dt className="text-caption text-label-tertiary">Role</dt>
            <dd className="mt-1 text-footnote capitalize text-label-secondary">{user.role}</dd>
          </div>
          <div>
            <dt className="text-caption text-label-tertiary">Member since</dt>
            <dd className="mt-1 text-footnote text-label-secondary" title={user.createdAt}>
              {formatRelativeTime(user.createdAt)}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-caption text-label-tertiary">User id</dt>
            <dd className="mt-1">
              <CopyField label="User id" value={user.id} variant="inline" />
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------

function PasswordCard() {
  const { logout } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: (input: { currentPassword: string; newPassword: string }) =>
      api.post<{ ok: true }>('/auth/password', input),
    onSuccess: () => {
      setFieldErrors({});
      setFormError(null);
      toast.create({
        title: 'Password changed',
        description: 'Every session was signed out, including this one.',
        type: 'success',
      });
      // The API revoked every refresh token. Pretending we are still signed in would just
      // fail on the next request, so end the session here and say why.
      void logout();
    },
    onError: (error: unknown) => {
      setFieldErrors(error instanceof ApiError ? error.fieldErrors : {});
      setFormError(errorMessage(error));
    },
  });

  const incomplete = currentPassword.length === 0 || newPassword.length === 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Password</CardTitle>
        <CardDescription>
          Changing the password signs out every device, including this one.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="max-w-md"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            mutation.mutate({ currentPassword, newPassword });
          }}
        >
          <FieldGroup>
            {formError ? (
              <p
                className="rounded-sm border border-danger/25 bg-danger-subtle px-3 py-2 text-subhead text-danger"
                role="alert"
              >
                {formError}
              </p>
            ) : null}

            <Field invalid={Boolean(fieldErrors.currentPassword)} required>
              <FieldLabel>Current password</FieldLabel>
              <PasswordInput size="lg">
                <PasswordInputGroup className={FIELD_HEIGHT}>
                  <PasswordInputInput
                    autoComplete="current-password"
                    name="currentPassword"
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    value={currentPassword}
                  />
                  <PasswordInputTrigger aria-label="Toggle password visibility" />
                </PasswordInputGroup>
              </PasswordInput>
              <FieldError>{fieldErrors.currentPassword}</FieldError>
            </Field>

            <Field invalid={Boolean(fieldErrors.newPassword)} required>
              <FieldLabel>New password</FieldLabel>
              <PasswordInput size="lg">
                <PasswordInputGroup className={FIELD_HEIGHT}>
                  <PasswordInputInput
                    autoComplete="new-password"
                    name="newPassword"
                    onChange={(event) => setNewPassword(event.target.value)}
                    value={newPassword}
                  />
                  <PasswordInputTrigger aria-label="Toggle password visibility" />
                </PasswordInputGroup>
              </PasswordInput>
              <FieldHelper>At least 12 characters.</FieldHelper>
              <FieldError>{fieldErrors.newPassword}</FieldError>
            </Field>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                {...(incomplete ? { 'aria-describedby': 'password-submit-hint' } : {})}
                className={ACTION}
                disabled={incomplete}
                isLoading={mutation.isPending}
                size="lg"
                type="submit"
              >
                Change password
              </Button>
              {incomplete ? (
                <DisabledHint id="password-submit-hint">
                  Enter both your current and your new password.
                </DisabledHint>
              ) : null}
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------

const FACTOR_ACTION = cn(
  ACTION,
  'h-auto min-h-11 max-w-full whitespace-normal px-[min(1rem,4vw)] py-2',
);

// Keep the value out of automatic announcements. On HTTP a second, explicit
// action selects the actual text without reading it into a live region.
function FactorCopy({ label, value, rows }: { label: string; value: string; rows: number }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  async function copy(button: HTMLButtonElement) {
    if (state === 'manual') {
      field.current?.focus();
      field.current?.select();
      return;
    }
    const copied = Boolean(navigator.clipboard?.writeText) && (await copyToClipboard(value));
    if (!button.isConnected) return;
    if (document.activeElement === document.body) button.focus();
    setState(copied ? 'copied' : 'manual');
  }
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Textarea
        aria-label={label}
        autoComplete="off"
        spellCheck={false}
        ref={field}
        rows={rows}
        value={value}
        readOnly
        className="min-w-0 resize-none px-[min(0.75rem,3vw)] font-mono text-footnote break-all text-label"
      />
      <Button
        variant="outline"
        className={FACTOR_ACTION}
        onClick={(event) => void copy(event.currentTarget)}
      >
        {state === 'manual' ? 'Select' : 'Copy'} {label.toLowerCase()}
      </Button>
      <span
        role="status"
        className={state === 'idle' ? 'sr-only' : 'text-caption text-label-secondary'}
      >
        {state === 'manual'
          ? 'Clipboard unavailable. Select the text, then copy it manually.'
          : state === 'copied'
            ? label + ' copied.'
            : null}
      </span>
    </div>
  );
}

export function TwoFactorCard({ user }: { user: SessionUser }) {
  return <TwoFactorSettings key={user.id} user={user} />;
}

function TwoFactorSettings({ user }: { user: SessionUser }) {
  const { setUser } = useAuth();
  const [setupData, setSetupData] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [disarming, setDisarming] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const account = useRef(user);
  const trigger = useRef<HTMLButtonElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef(false);
  const editing = Boolean(setupData) || disarming;
  const valid = /^\d{6}$/.test(code);

  useEffect(() => {
    account.current = user;
  }, [user]);
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    if (setupData && !error) heading.current?.focus();
    else if (editing) {
      codeField.current?.focus();
      if (error) codeField.current?.scrollIntoView?.({ block: 'center' });
    } else trigger.current?.focus();
  }, [setupData, error, editing, disarming]);

  // A slow response must not pull someone back from another settings card.
  function actionFocused() {
    const active = document.activeElement;
    return (
      active === document.body ||
      active === trigger.current ||
      codeField.current?.form?.contains(active) === true
    );
  }

  function close() {
    focusNext.current = actionFocused();
    setSetupData(null);
    setDisarming(false);
    setCode('');
    setError(null);
  }

  // The setup key, recovery codes and one-time inputs belong only to this
  // interaction. Never keep them in mutation state after cancel or completion.
  async function submit() {
    if (pending.current || (editing && !valid)) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!editing) {
        const setup = await api.post<TotpSetup>('/auth/totp/setup');
        focusNext.current = actionFocused();
        setSetupData(setup);
        return;
      }
      if (disarming) await api.delete('/auth/totp', { body: { token: code } });
      else await api.post('/auth/totp/confirm', { token: code });
      setUser({ ...account.current, totpEnabled: !disarming });
      close();
      toast.create({
        title: disarming ? 'Two-factor authentication is off' : 'Two-factor authentication is on',
        type: 'success',
      });
    } catch (cause) {
      focusNext.current = actionFocused();
      setCode('');
      setError(
        cause instanceof ApiError && cause.fieldErrors.token
          ? 'Check your clock. Use a new code.'
          : errorMessage(cause),
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const problem = error ? (
    <p
      className="rounded-sm border border-danger/25 bg-danger-subtle px-3 py-2 text-subhead text-label"
      role="alert"
    >
      {error}
    </p>
  ) : null;
  return (
    <Card className="min-w-0 wrap-anywhere [--space:min(1.5rem,5vw)]">
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Two-factor sign-in</CardTitle>
        <CardDescription>
          Sign in with your password and a six-digit code from an authenticator app.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-5">
        {!editing ? (
          <>
            <p className="text-subhead text-label-secondary">
              Two-factor authentication is{' '}
              <strong className="font-medium text-label">{user.totpEnabled ? 'on' : 'off'}</strong>.
              {user.totpEnabled
                ? ' Each code works once. Wait for a new one before signing in again.'
                : null}
            </p>
            {!user.totpEnabled &&
            window.location.protocol === 'http:' &&
            !window.isSecureContext ? (
              <p className="text-subhead text-label-secondary">
                HTTP can expose your setup key. Use HTTPS before setting this up.
              </p>
            ) : null}
            {problem}
            <Button
              ref={trigger}
              className={cn(FACTOR_ACTION, 'w-fit scroll-my-24')}
              isLoading={busy}
              onClick={() => {
                if (pending.current) return;
                if (user.totpEnabled) {
                  focusNext.current = true;
                  setError(null);
                  setDisarming(true);
                } else void submit();
              }}
              size="lg"
              variant={user.totpEnabled ? 'outline' : 'default'}
            >
              {user.totpEnabled ? 'Turn it off' : 'Set it up'}
            </Button>
          </>
        ) : null}
        {setupData ? (
          <>
            <div className="flex min-w-0 flex-wrap gap-5">
              <QrCode aria-hidden className="w-40 max-w-full" value={setupData.otpauthUrl}>
                <QrCodeFrame className="aspect-square size-full p-2" />
              </QrCode>
              <div className="flex min-w-0 flex-1 basis-56 flex-col gap-3">
                <h3
                  ref={heading}
                  tabIndex={-1}
                  className="scroll-mt-24 text-subhead font-medium text-label"
                >
                  Connect your authenticator
                </h3>
                <p className="text-subhead text-label-secondary">
                  Scan the QR code with your app or enter this setup key manually.
                </p>
                <FactorCopy label="Setup key" value={setupData.secret} rows={2} />
              </div>
            </div>
            <Alert variant="warning" className="min-w-0 grid-cols-1 px-[min(0.875rem,4vw)]">
              <AlertTitle className="font-sans">Save your recovery codes now</AlertTitle>
              <AlertDescription className="min-w-0 text-label-secondary">
                <p>
                  Store these somewhere private before continuing. If you lose your authenticator,
                  each code can sign you in once. Platter cannot show them again.
                </p>
                <FactorCopy
                  label="All recovery codes"
                  value={setupData.recoveryCodes.join('\n')}
                  rows={setupData.recoveryCodes.length}
                />
              </AlertDescription>
            </Alert>
          </>
        ) : null}
        {editing ? (
          <form
            className="flex max-w-md flex-col gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Field required>
              <FieldLabel>{disarming ? 'Current code' : 'Code from your app'}</FieldLabel>
              <Input
                autoComplete="one-time-code"
                ref={codeField}
                className={cn(FIELD_HEIGHT, 'scroll-my-24 font-mono')}
                inputMode="numeric"
                name={disarming ? 'disable-totp' : 'confirm-totp'}
                onChange={(event) => setCode(event.target.value.replace(/[\s-]/g, ''))}
                value={code}
                readOnly={busy}
              />
              {error ? (
                problem
              ) : (
                <FieldHelper>
                  {disarming
                    ? 'Use a fresh code from your app. Turning this off invalidates your recovery codes.'
                    : 'If a code expires, wait for the next one.'}
                </FieldHelper>
              )}
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                {...(valid ? {} : { 'aria-describedby': 'totp-hint' })}
                className={FACTOR_ACTION}
                disabled={!valid}
                isLoading={busy}
                size="lg"
                type="submit"
                variant={disarming ? 'destructive' : 'default'}
              >
                {disarming ? 'Turn off two-factor' : 'Turn on two-factor'}
              </Button>
              <Button
                className={FACTOR_ACTION}
                disabled={busy}
                onClick={close}
                size="lg"
                variant="ghost"
              >
                Cancel
              </Button>
              {valid ? null : (
                <DisabledHint id="totp-hint">Enter the six-digit code first.</DisabledHint>
              )}
            </div>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------

// Empty scopes grant every permission the account holds. An unknown choice
// and each new key start with server visibility alone.
const KEY_PRESETS = [
  {
    id: 'view',
    label: 'View servers',
    detail: 'See server status, usage, addresses, installed mods and non-secret settings.',
    scopes: ['server.view'],
  },
  {
    id: 'diagnose',
    label: 'Read and diagnose',
    detail:
      'View servers and read logs. Console output can include private messages and connection details.',
    scopes: ['server.view', 'console.read'],
  },
  {
    id: 'download',
    label: 'Download files and backups',
    detail:
      'View servers, browse files and download full backups. Files and archives can contain passwords.',
    scopes: ['server.view', 'files.read', 'backups.read'],
  },
  {
    id: 'operate',
    label: 'Operate',
    detail:
      'All the reads and downloads above, plus player records and IP bans. Control power, send commands, read schedules, create backups and propose mods.',
    scopes: [
      'server.view',
      'players.read',
      'console.read',
      'console.write',
      'files.read',
      'backups.read',
      'backups.create',
      'schedules.read',
      'power.start',
      'power.stop',
      'power.restart',
      'ai.use',
    ],
  },
  {
    id: 'full',
    label: 'Everything this account can do',
    detail:
      'Unrestricted access can include deleting servers, changing settings and managing collaborators.',
    scopes: [],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  detail: string;
  scopes: readonly ApiKeyScope[];
}>;

type KeyPresetId = (typeof KEY_PRESETS)[number]['id'];

const DEFAULT_LIFETIME = '90';
const KEY_ACTION = cn(
  ACTION,
  'h-auto min-h-11 max-w-full px-[min(1.25rem,5vw)] py-2 whitespace-normal wrap-anywhere',
);
const LIFETIMES = [1, 7, 30, 90, 365];

type IssuedKey = Pick<ApiKey, 'id' | 'name' | 'expiresAt'> & { token: string };

// A tab may stay open past an expiry or sleep across it. Share one deadline
// across the list without polling the API or relying on a timer over 24 days.
function useKeyTime(keys: ApiKey[] | undefined, issuedExpiry: string | null | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const dates = [...(keys ?? []).map((key) => key.expiresAt), issuedExpiry];
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
      clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      let next = Infinity;
      for (const date of dates) {
        const expiry = date ? Date.parse(date) : NaN;
        if (expiry > current) next = Math.min(next, expiry);
      }
      if (Number.isFinite(next))
        timer = setTimeout(update, Math.min(next - current, 2_147_483_647));
    }
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
    };
  }, [keys, issuedExpiry]);
  return now;
}

function KeyExpiry({ value, now }: { value: string | null; now: number }) {
  if (value === null) return <>No expiry</>;
  if (!value || !Number.isFinite(Date.parse(value))) return <>Expiry unavailable</>;
  const expired = Date.parse(value) <= now;
  return (
    <span className={expired ? 'font-medium text-danger' : undefined}>
      {expired ? 'Expired' : 'Expires'} <time dateTime={value}>{absoluteTime(value)}</time>
    </span>
  );
}

function IssuedKeyNotice({
  issued,
  now,
  dismiss,
}: {
  issued: IssuedKey;
  now: number;
  dismiss: () => void;
}) {
  const heading = useRef<HTMLDivElement>(null);
  const token = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    heading.current?.focus();
  }, []);
  async function copy(button: HTMLButtonElement) {
    const ok = await copyToClipboard(issued.token);
    if (!button.isConnected) return;
    if (document.activeElement === document.body) button.focus();
    if (!ok && document.activeElement === button) {
      token.current?.focus();
      token.current?.select();
    }
    setFeedback(
      ok ? 'Token copied.' : 'Clipboard unavailable. Select the token and copy it manually.',
    );
  }
  return (
    <Alert variant="warning" className="min-w-0 grid-cols-1 px-[min(0.875rem,4vw)] wrap-anywhere">
      <AlertTitle
        className="scroll-mt-24 font-sans"
        role="heading"
        aria-level={3}
        ref={heading}
        tabIndex={-1}
      >
        Copy this token now
      </AlertTitle>
      <AlertDescription className="min-w-0 text-label-secondary">
        <p>
          Save the token for <strong className="font-medium text-label">{issued.name}</strong>{' '}
          somewhere private. Platter cannot show it again.
        </p>
        <p>
          <KeyExpiry value={issued.expiresAt} now={now} />
        </p>
        <Textarea
          aria-label="API token"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 resize-none font-mono text-footnote break-all text-label"
          ref={token}
          aria-describedby="key-copy-status"
          value={issued.token}
          onClick={(event) => event.currentTarget.select()}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            className={KEY_ACTION}
            onClick={(event) => void copy(event.currentTarget)}
            size="lg"
          >
            Copy API token
          </Button>
          <Button className={KEY_ACTION} onClick={dismiss} size="lg" variant="outline">
            I have saved it
          </Button>
        </div>
        <p role="status" id="key-copy-status" className="text-caption empty:sr-only">
          {feedback}
        </p>
      </AlertDescription>
    </Alert>
  );
}

export function ApiKeysCard() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<KeyPresetId>('view');
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [lifetime, setLifetime] = useState(DEFAULT_LIFETIME);
  const [customDays, setCustomDays] = useState('');
  const keyName = useRef<HTMLInputElement>(null);
  // Lock synchronously until dismissal or failure, even before a pending render.
  const creating = useRef(false);
  const revoking = useRef<HTMLButtonElement | null>(null);
  const expiresInDays =
    lifetime === 'never' ? null : Number(lifetime === 'custom' ? customDays : lifetime);
  const invalidDays =
    expiresInDays !== null &&
    (!Number.isInteger(expiresInDays) ||
      expiresInDays < 1 ||
      expiresInDays > 3650 ||
      (lifetime === 'custom' && !/^\d+$/.test(customDays)));
  const blocked = !name.trim() || invalidDays || Boolean(issued);
  const hint = issued
    ? 'Save the token above before creating another key.'
    : !name.trim()
      ? 'Name the key so you can revoke it later.'
      : invalidDays
        ? 'Enter a valid key lifetime.'
        : null;

  const keys = useQuery({
    queryKey: ['auth', 'keys'] as const,
    queryFn: () => api.get<ApiKey[]>('/auth/keys'),
  });

  const now = useKeyTime(keys.data, issued?.expiresAt);
  const create = useMutation({
    networkMode: 'always',
    // Keep the token in the one-time display only, out of the mutation cache.
    mutationFn: async (input: {
      name: string;
      scopes: readonly ApiKeyScope[];
      expiresInDays: number | null;
    }) => {
      const { id, name, token, expiresAt } = await api.post<ApiKey & { token: string }>(
        '/auth/keys',
        input,
      );
      setIssued({ id, name, token, expiresAt });
    },
    onSuccess: () => {
      setPreset('view');
      setName('');
      setLifetime(DEFAULT_LIFETIME);
      setCustomDays('');
      void queryClient.invalidateQueries({ queryKey: ['auth', 'keys'] });
    },
    onError: (error: unknown) => {
      creating.current = false;
      toast.create({
        title: 'Could not create the key',
        description: errorMessage(error),
        type: 'error',
      });
    },
  });

  const issuedId = issued?.id;
  const revoke = useMutation({
    networkMode: 'always',
    onSettled: () => {
      revoking.current = null;
    },
    mutationFn: (keyId: string) => api.delete<{ ok: true }>(`/auth/keys/${keyId}`),
    onSuccess: async (_, keyId) => {
      if (issuedId === keyId) {
        creating.current = false;
        setIssued(null);
      }
      if (revoking.current === document.activeElement) keyName.current?.focus();
      toast.create({ title: 'Key revoked', type: 'success' });
      await queryClient.invalidateQueries({ queryKey: ['auth', 'keys'] });
    },
    onError: (error: unknown) =>
      toast.create({
        title: 'Could not revoke the key',
        description: errorMessage(error),
        type: 'error',
      }),
  });

  return (
    <Card className="min-w-0 wrap-anywhere [--space:min(1.5rem,6vw)]">
      <CardHeader>
        <CardTitle className={SECTION_TITLE} role="heading" aria-level={2}>
          API keys
        </CardTitle>
        <CardDescription className="text-label-secondary">
          Give scripts, Prometheus or MCP only the permissions they need. Your own access still
          applies.
          {window.isSecureContext === false && window.location.protocol === 'http:' ? (
            <span className="mt-1 block text-label">
              HTTP can expose tokens in transit. Use HTTPS on shared networks.
            </span>
          ) : null}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex min-w-0 flex-col gap-6">
        {issued ? (
          <IssuedKeyNotice
            issued={issued}
            now={now}
            dismiss={() => {
              creating.current = false;
              setIssued(null);
              keyName.current?.focus();
            }}
          />
        ) : null}

        <form
          className="flex min-w-0 flex-col gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (blocked || creating.current) return;
            const chosen = KEY_PRESETS.find((option) => option.id === preset) ?? KEY_PRESETS[0];
            creating.current = true;
            create.mutate({ name: name.trim(), scopes: chosen.scopes, expiresInDays });
          }}
        >
          <div className="flex flex-wrap items-start gap-4">
            <Field className="min-w-0 max-w-xs flex-1 basis-56">
              <FieldLabel>New key name</FieldLabel>
              <Input
                className={FIELD_HEIGHT}
                maxLength={64}
                name="keyName"
                ref={keyName}
                readOnly={create.isPending}
                aria-required="true"
                onChange={(event) => setName(event.target.value)}
                placeholder="Backup script"
                value={name}
              />
            </Field>
            <Field className="min-w-0 max-w-xs flex-1 basis-48">
              <FieldLabel>Key lifetime</FieldLabel>
              <NativeSelect
                className="w-full [&>select]:h-11 [&>select]:pe-[min(2rem,10vw)]"
                size="lg"
                disabled={create.isPending}
                value={lifetime}
                onChange={(event) => setLifetime(event.target.value)}
              >
                {LIFETIMES.map((days) => (
                  <NativeSelectOption key={days} value={days}>
                    {days} {days === 1 ? 'day' : 'days'}
                  </NativeSelectOption>
                ))}
                <NativeSelectOption value="custom">Custom</NativeSelectOption>
                <NativeSelectOption value="never">No expiry</NativeSelectOption>
              </NativeSelect>
              <FieldHelper className="text-label-secondary">
                {lifetime === 'never'
                  ? 'Stays active until you revoke it.'
                  : 'Replace the key before it expires to keep your tool connected.'}
              </FieldHelper>
            </Field>
            {lifetime === 'custom' ? (
              <Field className="min-w-0 max-w-xs flex-1 basis-48" invalid={invalidDays}>
                <FieldLabel>Days until expiry</FieldLabel>
                <Input
                  className={FIELD_HEIGHT}
                  inputMode="numeric"
                  disabled={create.isPending}
                  value={customDays}
                  onChange={(event) => setCustomDays(event.target.value)}
                />
                {invalidDays ? <FieldError>Enter a whole number from 1 to 3650.</FieldError> : null}
              </Field>
            ) : null}
          </div>
          <div>
            <p id="key-scope-label" className="mb-2 text-subhead font-medium text-label">
              What this key may do
            </p>
            <RadioGroup
              aria-labelledby="key-scope-label"
              disabled={create.isPending}
              className="flex flex-col gap-2"
              onValueChange={({ value: next }) => {
                if (next !== null) setPreset(next as KeyPresetId);
              }}
              value={preset}
            >
              {KEY_PRESETS.map((option) => (
                <RadioGroupItem
                  className="min-h-11 min-w-0 items-start gap-2.5 py-1 whitespace-normal wrap-anywhere"
                  key={option.id}
                  value={option.id}
                >
                  <span className="flex flex-col">
                    <span className="text-subhead font-medium text-label">{option.label}</span>
                    <span className="text-caption text-label-secondary">{option.detail}</span>
                  </span>
                </RadioGroupItem>
              ))}
            </RadioGroup>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              {...(hint ? { 'aria-describedby': 'key-create-hint' } : {})}
              className={KEY_ACTION}
              disabled={blocked}
              isLoading={create.isPending}
              size="lg"
              type="submit"
            >
              Create key
            </Button>
            {hint ? (
              <span className="text-caption text-label-secondary" id="key-create-hint">
                {hint}
              </span>
            ) : null}
          </div>
        </form>

        {keys.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-12 rounded-sm" />
            <Skeleton className="h-12 rounded-sm" />
          </div>
        ) : null}

        {keys.isError ? (
          <ErrorState error={keys.error} onRetry={() => void keys.refetch()} variant="inline" />
        ) : null}

        {keys.isSuccess && keys.data.length === 0 ? (
          <EmptyState
            description="Create a key to authenticate requests without a browser session."
            size="sm"
            title="No API keys yet"
          />
        ) : null}

        {keys.isSuccess && keys.data.length > 0 ? (
          <ul
            aria-label="Existing API keys"
            className="divide-y divide-separator border-t border-separator"
          >
            {keys.data.map((key) => (
              <li className="flex flex-wrap items-center gap-3 py-3" key={key.id}>
                <div className="min-w-0 flex-1 basis-56">
                  <p className="text-subhead font-medium text-label">{key.name}</p>
                  <p
                    className="mt-0.5 font-mono text-caption text-label-secondary"
                    id={`key-prefix-${key.id}`}
                  >
                    {key.prefix}…{' · '}
                    {key.lastUsedAt ? `used ${formatRelativeTime(key.lastUsedAt)}` : 'never used'}
                  </p>
                  <p className="mt-1 text-caption text-label-secondary">
                    <KeyExpiry value={key.expiresAt} now={now} />
                  </p>
                  {key.unrestricted === true ? (
                    <p className="mt-1 text-caption font-medium text-danger">Unrestricted access</p>
                  ) : key.scopes.length ? (
                    <details className="mt-1 text-caption text-label-secondary">
                      <summary className="min-h-11 cursor-pointer py-3 text-label">
                        {key.scopes.length === 1
                          ? '1 permission'
                          : `${key.scopes.length} permissions`}
                      </summary>
                      <ul className="flex flex-wrap gap-2">
                        {key.scopes.map((scope) => (
                          <li
                            className="max-w-full rounded-sm bg-pill px-2 py-1 font-mono wrap-anywhere"
                            key={scope}
                          >
                            {scope}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : (
                    <p className="mt-1 text-caption text-label-secondary">
                      {key.unrestricted === false
                        ? 'No recognized permissions'
                        : 'Check permissions with the current panel version.'}
                    </p>
                  )}
                </div>
                <Button
                  className={cn(KEY_ACTION, 'px-4')}
                  isLoading={revoke.isPending && revoke.variables === key.id}
                  aria-label={`Revoke ${key.name}`}
                  aria-describedby={`key-prefix-${key.id}`}
                  disabled={revoke.isPending && revoke.variables !== key.id}
                  onClick={(event) => {
                    if (revoking.current) return;
                    revoking.current = event.currentTarget;
                    revoke.mutate(key.id);
                  }}
                  size="lg"
                  variant="outline"
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------

function AppearanceCard() {
  const { preference, resolved, setPreference } = useTheme();

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Appearance</CardTitle>
        <CardDescription>The server console stays dark in every theme.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {/* Three fixed-width segments overflowed their own card at 360px and took the whole
            document sideways with them — the only page in the app that scrolled
            horizontally. They now share the row instead of demanding their natural width. */}
        <SegmentGroup
          className="w-full"
          onValueChange={({ value }) => setPreference(value as ThemePreference)}
          value={preference}
        >
          {THEME_CHOICES.map((choice) => {
            const Icon = choice.icon;
            return (
              <SegmentGroupItem
                className="flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-md px-2 text-subhead sm:px-4"
                key={choice.value}
                value={choice.value}
              >
                <Icon aria-hidden className="relative z-1 size-4" />
                <SegmentGroupItemText>{choice.label}</SegmentGroupItemText>
              </SegmentGroupItem>
            );
          })}
        </SegmentGroup>
        <p aria-live="polite" className="text-caption text-label-tertiary" role="status">
          Currently showing the {resolved} theme.
        </p>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------

export function ProfilePage() {
  const { user } = useAuth();

  if (!user) return null;

  return (
    <>
      <PageHeader
        description="Your details, how you sign in, and the credentials other tools use."
        title="Account"
      />
      <PageBody>
        <div className="flex flex-col gap-8">
          <ProfileCard user={user} />
          <PasswordCard />
          <TwoFactorCard user={user} />
          <ApiKeysCard />
          <AppearanceCard />
        </div>
      </PageBody>
    </>
  );
}
