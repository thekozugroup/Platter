import { useEffect, useRef, useState } from 'react';
import { Navigate, useLocation } from 'react-router';
import { AppSplash } from '@/components/layout/app-shell';
import { PlatterMark } from '@/components/common/platter-mark';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldGroup, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  PasswordInput,
  PasswordInputGroup,
  PasswordInputInput,
  PasswordInputTrigger,
} from '@/components/ui/password-input';
import { ApiError, NetworkError, errorMessage } from '@/lib/api-client.js';
import { useAuth, useSystemInfo } from '@/lib/auth.js';
import { cn } from '@/lib/utils';

/**
 * Sign in.
 *
 * Two rules shape the error handling. Bad credentials always get the same sentence whether
 * the email exists or not — a distinct "no such user" turns the form into an account
 * enumeration oracle. And the second-factor field only appears once the API has asked for
 * it, because showing it up front tells anyone with a list of emails which accounts have 2FA
 * turned off.
 */

const FIELD_HEIGHT = 'h-11 min-h-11';

export function LoginPage() {
  const { login } = useAuth();
  const systemInfo = useSystemInfo();
  const location = useLocation();
  const alertRef = useRef<HTMLParagraphElement>(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [factor, setFactor] = useState<'totp' | 'recoveryCode' | null>(null);
  const recovering = factor === 'recoveryCode';
  const [code, setCode] = useState('');
  const [formError, setFormError] = useState<string | null>(() => {
    if (location.state?.setup === 'closed')
      return 'Another session completed setup. Sign in or ask the owner for an account.';
    if (location.state?.setup === 'duplicate')
      return 'That email or username is already taken. Setup is complete. Sign in or contact the owner.';
    return null;
  });
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // The pair was rejected together, so both fields are marked but neither is blamed — which
  // one was wrong is exactly what this form must not reveal.
  const [credentialsRejected, setCredentialsRejected] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    if (formError) alertRef.current?.focus();
  }, [formError]);

  const codeRef = useRef<HTMLInputElement>(null);
  const codeError = factor ? fieldErrors[factor] : undefined;

  useEffect(() => {
    if (factor) {
      codeRef.current?.focus();
      codeRef.current?.select();
    }
  }, [factor, codeError]);

  function changeFactor(next: typeof factor) {
    setCode('');
    setFactor(next);
    setFieldErrors({});
    setFormError(null);
    setCredentialsRejected(false);
  }

  // Don't invite credentials while a new install is still being detected.
  if (systemInfo.isPending) return <AppSplash label="Checking this installation" />;
  if (systemInfo.data?.needsSetup) return <Navigate replace to={'/setup' + location.search} />;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setFormError(null);
    setFieldErrors({});
    setCredentialsRejected(false);

    try {
      if (factor === 'totp' && !/^\d{6}$/.test(code)) {
        setFieldErrors({ totp: 'Enter all six digits.' });
        return;
      }
      if (recovering && (code.trim().length < 4 || code.trim().length > 32)) {
        setFieldErrors({ recoveryCode: 'Enter one saved recovery code.' });
        return;
      }
      await login({
        email: email.trim(),
        password,
        ...(recovering ? { recoveryCode: code.trim() } : factor ? { totp: code } : {}),
      });
      // Navigation is the guard's job: once `status` flips, `AnonymousOnly` moves us on.
    } catch (error) {
      handleFailure(error);
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  function handleFailure(error: unknown) {
    if (error instanceof NetworkError) {
      setFormError(
        recovering
          ? 'Lost the connection. The recovery code may have been used. Reconnect before trying another code.'
          : 'Cannot reach Platter. Check your connection and try again.',
      );
      return;
    }

    if (!(error instanceof ApiError)) {
      setFormError(errorMessage(error));
      return;
    }

    const fields = error.fieldErrors;

    if (error.code === 'invalid_credentials') {
      if (recovering) {
        setFieldErrors({
          recoveryCode: 'Check your sign-in details. Each code works once.',
        });
        return;
      }
      if (fields.totp) {
        if (factor) setFieldErrors({ totp: fields.totp });
        else changeFactor('totp');
        return;
      }
      // Deliberately identical for an unknown email and a wrong password.
      setCredentialsRejected(true);
      setFormError('The email and password do not match an account.');
      return;
    }

    if (error.code === 'rate_limited') {
      setFormError('Too many sign-in attempts. Wait about a minute, then try again.');
      return;
    }

    if (error.code === 'validation_failed') {
      setFieldErrors(fields);
      setFormError('Check the highlighted fields.');
      return;
    }

    // Suspended accounts and everything else: the API's own sentence is the honest one.
    setFormError(error.message);
  }

  return (
    <div className="grid min-h-svh grid-cols-1 [overflow-wrap:anywhere] lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
      <main className="flex min-w-0 flex-col justify-center px-[min(1.25rem,5vw)] py-8 sm:px-12 sm:py-12">
        <div className="mx-auto w-full max-w-sm">
          <p className="flex items-center gap-2 font-heading text-headline font-medium tracking-title text-label">
            <PlatterMark className="size-5" />
            Platter
          </p>
          <h1 className="mt-6 text-title-1 text-label">Sign in</h1>
          <p className="mt-3 text-body text-label-secondary">
            Ask the server administrator if you need an account.
          </p>

          {window.location.protocol === 'http:' && !window.isSecureContext ? (
            <p className="mt-3 text-subhead text-label-secondary">
              HTTP sends your password unencrypted. Use HTTPS to protect your sign-in.
            </p>
          ) : null}

          {systemInfo.isError ? (
            <div className="mt-3 text-subhead text-label">
              <p role="alert">
                Couldn’t check whether this installation needs setup. Check your connection and try
                again.
              </p>
              <Button
                className="mt-2 min-h-11"
                onClick={() => void systemInfo.refetch()}
                disabled={submitting}
                variant="outline"
              >
                Try again
              </Button>
            </div>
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

              <Field invalid={credentialsRejected || Boolean(fieldErrors.email)} required>
                <FieldLabel>Email</FieldLabel>
                <Input
                  autoComplete="username"
                  autoFocus={window.matchMedia('(min-width: 48rem)').matches}
                  className={FIELD_HEIGHT}
                  inputMode="email"
                  name="email"
                  readOnly={submitting}
                  onChange={(event) => {
                    if (factor) changeFactor(null);
                    setEmail(event.target.value);
                  }}
                  type="email"
                  value={email}
                />
                <FieldError>{fieldErrors.email}</FieldError>
              </Field>

              <Field invalid={credentialsRejected || Boolean(fieldErrors.password)} required>
                <FieldLabel>Password</FieldLabel>
                <PasswordInput size="lg">
                  <PasswordInputGroup className={FIELD_HEIGHT}>
                    <PasswordInputInput
                      autoComplete="current-password"
                      name="password"
                      readOnly={submitting}
                      onChange={(event) => {
                        if (factor) changeFactor(null);
                        setPassword(event.target.value);
                      }}
                      value={password}
                    />
                    <PasswordInputTrigger aria-label="Toggle password visibility" />
                  </PasswordInputGroup>
                </PasswordInput>
                <FieldError>{fieldErrors.password}</FieldError>
              </Field>

              {factor ? (
                <Field invalid={Boolean(codeError)} required>
                  <FieldLabel>{recovering ? 'Recovery code' : 'Authentication code'}</FieldLabel>
                  <Input
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    className={cn(FIELD_HEIGHT, 'font-mono')}
                    inputMode={recovering ? 'text' : 'numeric'}
                    type={recovering ? 'password' : 'text'}
                    name={factor}
                    onChange={(event) =>
                      setCode(
                        recovering ? event.target.value : event.target.value.replace(/[\s-]/g, ''),
                      )
                    }
                    readOnly={submitting}
                    ref={codeRef}
                    value={code}
                  />
                  <FieldHelper>
                    {recovering
                      ? 'Use one saved code from two-factor setup.'
                      : 'Six digits from your authenticator app.'}
                  </FieldHelper>
                  <FieldError role="alert">{codeError}</FieldError>
                </Field>
              ) : null}

              <Button
                className="mt-2 h-auto min-h-11 w-full whitespace-normal rounded-button py-2 text-subhead font-medium"
                isLoading={submitting}
                size="lg"
                type="submit"
              >
                Sign in
              </Button>
            </FieldGroup>
          </form>

          {factor ? (
            <Button
              className="mt-2 h-auto min-h-11 w-full whitespace-normal py-2"
              disabled={submitting}
              onClick={() => changeFactor(recovering ? 'totp' : 'recoveryCode')}
              variant="ghost"
            >
              {recovering ? 'Use an authenticator code' : 'Use a recovery code'}
            </Button>
          ) : null}
        </div>
      </main>

      {/*
        Decorative panel, desktop only. It carries the product's voice rather than an
        illustration: this is the first screen anyone sees, and it should say what Platter is.
      */}
      <aside className="hidden flex-col justify-between border-s border-separator bg-surface-warm px-10 py-12 lg:flex">
        <div>
          <h2 className="text-title-2 text-label">Game servers, plainly</h2>
          <p className="mt-4 max-w-prose text-body text-label-secondary">
            Manage self-hosted game servers from one place.
          </p>
        </div>

        <dl className="grid gap-6 text-subhead">
          <div>
            <dt className="font-medium text-label">Your Docker, your world files</dt>
            <dd className="mt-1 text-label-secondary">
              Run each server in a container on your own hardware.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-label">Live console</dt>
            <dd className="mt-1 text-label-secondary">
              Live console output, with commands sent directly to the process.
            </dd>
          </div>
          <div>
            <dt className="font-medium text-label">Assistant access</dt>
            <dd className="mt-1 text-label-secondary">
              Connect an assistant through the MCP server and choose what it can do.
            </dd>
          </div>
        </dl>

        {systemInfo.data ? (
          <p className="font-mono text-caption text-label-tertiary">
            Platter v{systemInfo.data.version}
          </p>
        ) : null}
      </aside>
    </div>
  );
}
