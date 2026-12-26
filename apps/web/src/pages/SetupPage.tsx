import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router';
import { LIMITS, passwordSchema, slugify } from '@platter/shared';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldGroup, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  PasswordInput,
  PasswordInputGroup,
  PasswordInputInput,
  PasswordInputTrigger,
} from '@/components/ui/password-input';
import { Progress } from '@/components/ui/progress';
import { AppSplash } from '@/components/layout/app-shell';
import { ErrorState } from '@/components/common/error-state';
import { PlatterMark } from '@/components/common/platter-mark';
import { ApiError, NetworkError, errorMessage } from '@/lib/api-client.js';
import { useAuth, useSystemInfo } from '@/lib/auth.js';
import { cn } from '@/lib/utils';

/**
 * First run.
 *
 * The account made here owns the installation, and there is no "forgot password" behind it —
 * no mail server is configured on a fresh self-hosted box. So the screen says that plainly
 * and pushes on length rather than composition rules, which is also what the API enforces.
 */

const FIELD_HEIGHT = 'h-11 min-h-11';

interface Strength {
  /** 0–4. */
  score: number;
  label: string;
  advice: string;
}

/**
 * Length first, variety second. `P@ssw0rd!` satisfies every composition rule ever written
 * and is on every cracking list; four unrelated words are not.
 */
function scorePassword(value: string): Strength {
  if (value.length === 0) {
    return { score: 0, label: 'Empty', advice: `At least ${LIMITS.passwordMin} characters.` };
  }
  if (value.length < LIMITS.passwordMin) {
    return {
      score: 0,
      label: 'Too short',
      advice: `${LIMITS.passwordMin - value.length} more character${
        LIMITS.passwordMin - value.length === 1 ? '' : 's'
      } to go.`,
    };
  }

  if (value.length > LIMITS.passwordMax) {
    return { score: 0, label: 'Too long', advice: `Use at most ${LIMITS.passwordMax} characters.` };
  }
  if (!passwordSchema.safeParse(value).success) {
    return { score: 0, label: 'Too common', advice: 'Choose a less common password.' };
  }

  const distinct = new Set(value).size;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) =>
    pattern.test(value),
  ).length;
  const repetitive = /^(.)\1+$/.test(value) || /^(?:0123|1234|abcd|qwer)/i.test(value);

  let score = 1;
  if (value.length >= 16) score += 1;
  if (value.length >= 24) score += 1;
  if (distinct >= 10 && classes >= 2) score += 1;
  if (repetitive) score = 1;
  score = Math.min(score, 4);

  const labels = ['Too short', 'Weak', 'Fair', 'Strong', 'Very strong'];
  const advice =
    score >= 3
      ? 'Save it in a password manager.'
      : 'Length helps more than symbols. Try four unrelated words.';

  return { score, label: labels[score] ?? 'Weak', advice };
}

const METER_TONE = [
  'bg-neutral-status',
  'bg-danger-dot',
  'bg-warning-dot',
  'bg-success-dot',
  'bg-success-dot',
];

export function SetupPage() {
  const { register, status, user } = useAuth();
  const [conflict, setConflict] = useState<'duplicate' | 'closed' | null>(null);
  const systemInfo = useSystemInfo();
  const location = useLocation();
  const alertRef = useRef<HTMLParagraphElement>(null);

  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [usernameEdited, setUsernameEdited] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    if (formError) alertRef.current?.focus();
  }, [formError]);

  const strength = useMemo(() => scorePassword(password), [password]);
  const effectiveUsername = usernameEdited ? username : slugify(displayName, '').slice(0, 32);

  // Use the same destination guard as an ordinary sign-in.
  const signIn = '/login' + location.search;
  if (status === 'authenticated') {
    // Open registration can create a member if another operator finished setup first.
    if (user?.role === 'member') {
      return (
        <main className="mx-auto flex min-h-svh max-w-sm flex-col justify-center gap-4 px-[min(1.25rem,5vw)] [overflow-wrap:anywhere]">
          <h1 className="text-title-1 text-label">Setup is complete</h1>
          <p className="text-body text-label-secondary" role="status">
            This installation already has an owner. You’re signed in as a member.
          </p>
          <Button className="min-h-11" asChild>
            <Link to={signIn} replace>
              Continue
            </Link>
          </Button>
        </main>
      );
    }
    return <Navigate replace to={signIn} />;
  }
  if (status === 'loading' || systemInfo.isPending)
    return <AppSplash label="Checking this installation" />;
  if (systemInfo.isError) {
    return (
      <div className="flex min-h-svh items-center justify-center [overflow-wrap:anywhere]">
        <ErrorState error={systemInfo.error} onRetry={() => void systemInfo.refetch()} />
      </div>
    );
  }
  if (!systemInfo.data.needsSetup)
    return <Navigate replace to={signIn} state={{ setup: conflict }} />;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setFormError(null);
    setFieldErrors({});

    try {
      if (!strength.score) {
        setFormError('Check your password before creating the account.');
        return;
      }
      await register({
        displayName: displayName.trim(),
        username: effectiveUsername,
        email: email.trim(),
        password,
      });
    } catch (error) {
      if (error instanceof NetworkError) {
        setFormError('Couldn’t confirm setup. Check your connection and try again.');
      } else if (error instanceof ApiError) {
        if (error.status === 403 || error.status === 409) {
          // Both closed registration and an email clash can race first setup.
          // Recheck the cached flag before directing the operator to sign in.
          setConflict(error.code === 'already_exists' ? 'duplicate' : 'closed');
          await systemInfo.refetch();
        }
        setFieldErrors(error.fieldErrors);
        setFormError(error.message);
      } else {
        setFormError(errorMessage(error));
      }
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div className="grid min-h-svh grid-cols-1 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
      <main className="flex min-w-0 flex-col justify-center px-[min(1.25rem,5vw)] py-8 sm:px-12 sm:py-12">
        <div className="mx-auto w-full max-w-sm">
          <p className="flex items-center gap-2 font-heading text-headline font-medium tracking-title text-label">
            <PlatterMark className="size-5" />
            Platter
          </p>
          <h1 className="mt-6 text-title-1 text-label">Create the owner account</h1>
          <p className="mt-3 text-body text-label-secondary">
            The first account becomes the owner and can create servers, add nodes and promote other
            users.
          </p>

          {window.location.protocol === 'http:' && !window.isSecureContext ? (
            <p className="mt-3 text-subhead text-label-secondary">
              HTTP sends your password unencrypted. Use HTTPS to protect your sign-in.
            </p>
          ) : null}

          <form className="mt-8" noValidate onSubmit={(event) => void handleSubmit(event)}>
            <FieldGroup>
              {formError ? (
                <p
                  className="rounded-sm border border-danger/25 bg-danger-subtle px-3 py-2 text-subhead text-label"
                  ref={alertRef}
                  role="alert"
                  tabIndex={-1}
                >
                  {formError}
                </p>
              ) : null}

              <Field invalid={Boolean(fieldErrors.displayName)} required>
                <FieldLabel>Your name</FieldLabel>
                <Input
                  autoComplete="name"
                  autoFocus={window.matchMedia('(min-width: 48rem)').matches}
                  className={FIELD_HEIGHT}
                  maxLength={64}
                  name="displayName"
                  readOnly={submitting}
                  onChange={(event) => setDisplayName(event.target.value)}
                  value={displayName}
                />
                <FieldHelper>Shown next to your actions, including in the audit log.</FieldHelper>
                <FieldError>{fieldErrors.displayName}</FieldError>
              </Field>

              <Field invalid={Boolean(fieldErrors.username)} required>
                <FieldLabel>Username</FieldLabel>
                <Input
                  autoComplete="username"
                  className={cn(FIELD_HEIGHT, 'font-mono')}
                  maxLength={32}
                  name="username"
                  readOnly={submitting}
                  onChange={(event) => {
                    setUsernameEdited(true);
                    setUsername(event.target.value.toLowerCase());
                  }}
                  value={effectiveUsername}
                />
                <FieldHelper>
                  Use 3–32 lowercase letters, digits, dashes or underscores. Start with a letter or
                  digit.
                </FieldHelper>
                <FieldError>{fieldErrors.username}</FieldError>
              </Field>

              <Field invalid={Boolean(fieldErrors.email)} required>
                <FieldLabel>Email</FieldLabel>
                <Input
                  autoComplete="email"
                  className={FIELD_HEIGHT}
                  inputMode="email"
                  name="email"
                  readOnly={submitting}
                  onChange={(event) => setEmail(event.target.value)}
                  type="email"
                  value={email}
                />
                <FieldHelper>
                  Use this to sign in. Platter cannot email a password reset.
                </FieldHelper>
                <FieldError>{fieldErrors.email}</FieldError>
              </Field>

              <Field
                invalid={Boolean(fieldErrors.password || (formError && !strength.score))}
                required
              >
                <FieldLabel>Password</FieldLabel>
                <PasswordInput size="lg">
                  <PasswordInputGroup className={FIELD_HEIGHT}>
                    <PasswordInputInput
                      autoComplete="new-password"
                      name="password"
                      readOnly={submitting}
                      onChange={(event) => setPassword(event.target.value)}
                      value={password}
                    />
                    <PasswordInputTrigger aria-label="Toggle password visibility" />
                  </PasswordInputGroup>
                </PasswordInput>

                {/*
                  The bar is decoration; the sentence under it is the real feedback, so it
                  lives in a polite live region and never depends on the colour of the fill.
                */}
                <Progress
                  aria-hidden
                  className="mt-1 [&_[data-slot=progress-track]]:h-1"
                  value={strength.score * 25}
                />
                <div className="mt-1 flex items-baseline gap-2 text-caption">
                  <span
                    aria-hidden
                    className={cn(
                      'inline-block size-2 rounded-full',
                      METER_TONE[strength.score] ?? 'bg-neutral-status',
                    )}
                  />
                  <span aria-live="polite" className="text-label-secondary" role="status">
                    <strong className="font-medium text-label">{strength.label}.</strong>{' '}
                    {strength.advice}
                  </span>
                </div>

                <FieldError>{fieldErrors.password}</FieldError>
              </Field>

              <Button
                className="mt-2 h-auto min-h-11 w-full whitespace-normal rounded-button py-2 text-subhead font-medium"
                isLoading={submitting}
                size="lg"
                type="submit"
              >
                Create account and sign in
              </Button>
            </FieldGroup>
          </form>
        </div>
      </main>

      <aside className="hidden flex-col justify-between border-s border-separator bg-surface-warm px-10 py-12 lg:flex">
        <div>
          <h2 className="text-title-2 text-label">What happens next</h2>
          <ol className="mt-6 grid gap-5 text-subhead">
            <li>
              <span className="font-medium text-label">1. You sign in</span>
              <p className="mt-1 text-label-secondary">
                This account becomes the owner. Everyone added later starts as a member.
              </p>
            </li>
            <li>
              <span className="font-medium text-label">2. Pick a game</span>
              <p className="mt-1 text-label-secondary">
                Choose a game and adjust the server settings.
              </p>
            </li>
            <li>
              <span className="font-medium text-label">3. Start the server</span>
              <p className="mt-1 text-label-secondary">
                Follow the installation in the live console.
              </p>
            </li>
          </ol>
        </div>

        <p className="font-mono text-caption text-label-tertiary">
          Platter v{systemInfo.data.version}
        </p>
      </aside>
    </div>
  );
}
