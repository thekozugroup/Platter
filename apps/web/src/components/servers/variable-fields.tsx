import { useEffect, useRef, useState } from 'react';
import type { BlueprintVariable } from '@platter/shared';
import { ChevronDown } from 'pixelarticons/react/ChevronDown.js';
import { ExternalLink } from 'pixelarticons/react/ExternalLink.js';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Field,
  FieldContent,
  FieldHelper,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldRequiredIndicator,
  useField,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  PasswordInput,
  PasswordInputGroup,
  PasswordInputInput,
  PasswordInputTrigger,
} from '@/components/ui/password-input';
import { Switch } from '@/components/ui/switch';
import { useAdvancedMode } from '@/lib/advanced-mode';
import { cn } from '@/lib/utils';

/**
 * A blueprint's variables, rendered from its own declared schema.
 *
 * Blueprints are data: adding a game, or a setting to a game, must not mean shipping a new
 * build of this client. Types choose controls. The Minecraft wizard also distinguishes
 * explicit agreement to a licence from a switch that changes a game setting.
 */

/** Variables arrive as strings on the wire; booleans are `"true"` / `"false"`. */
export type VariableValues = Record<string, string>;

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/** A variable the operator is allowed to see and set. */
function isVisible(variable: BlueprintVariable): boolean {
  return !variable.hidden;
}

/** The blueprint's own defaults, which is what the API applies when a key is omitted. */
export function defaultVariableValues(variables: readonly BlueprintVariable[]): VariableValues {
  const values: VariableValues = {};
  for (const variable of variables) {
    if (!isVisible(variable)) continue;
    // A blueprint default must never stand in for a person's consent.
    const consent = variable.key === 'EULA' && variable.type === 'boolean';
    values[variable.key] = consent || variable.default === null ? '' : String(variable.default);
  }
  return values;
}

/**
 * One variable's error, or `null`.
 *
 * Mirrors the API's own `resolveVariables` so the form never submits something the server will
 * reject — with one deliberate addition. The API accepts `EULA=false` because "false" is a
 * present value; the resulting server installs and then refuses to start forever. A required
 * boolean that is off is treated as unanswered here.
 */
export function validateVariableValue(
  variable: BlueprintVariable,
  raw: string | undefined,
): string | null {
  const value = raw ?? '';

  if (variable.type === 'boolean') {
    if (variable.required && value !== 'true') {
      if (variable.key === 'EULA') return 'Accept the EULA before starting this server.';
      return `Turn “${variable.label}” on before the server can start.`;
    }
    return null;
  }

  if (isBlank(value)) {
    return variable.required ? `${variable.label} is required.` : null;
  }

  if (variable.type === 'number') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return 'Enter a number.';
    if (variable.min !== null && parsed < variable.min) return `Must be ${variable.min} or more.`;
    if (variable.max !== null && parsed > variable.max) return `Must be ${variable.max} or less.`;
    return null;
  }

  if (variable.type === 'enum') {
    const allowed = variable.options.some((option) => option.value === value);
    return allowed ? null : 'Pick one of the listed options.';
  }

  // string and password
  if (variable.max !== null && value.length > variable.max) {
    return `Keep it to ${variable.max} characters or fewer.`;
  }
  if (variable.pattern !== null) {
    try {
      if (!new RegExp(variable.pattern).test(value)) {
        return `That is not a valid ${variable.label.toLowerCase()}.`;
      }
    } catch {
      // A blueprint shipping an invalid pattern must not block the form. The API validates
      // with the same source string and will say so properly if it really is wrong.
      return null;
    }
  }
  return null;
}

/** Every error across a blueprint's visible variables, keyed by variable key. */
export function variableErrors(
  variables: readonly BlueprintVariable[],
  values: VariableValues,
  omitKeys: readonly string[] = [],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const variable of variables) {
    if (!isVisible(variable) || omitKeys.includes(variable.key)) continue;
    const error = validateVariableValue(variable, values[variable.key]);
    if (error) errors[variable.key] = error;
  }
  return errors;
}

// ---------------------------------------------------------------------------------------

const CONTROL_HEIGHT = 'h-11';

function EulaCheckbox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const field = useField();
  return (
    <Checkbox
      aria-describedby={field.invalid ? field.ids.errorText : undefined}
      checked={value === 'true'}
      className="hit-target mt-3 size-5"
      id={field.ids.control}
      ids={{ label: field.ids.label }}
      onCheckedChange={({ checked }) => onChange(checked === true ? 'true' : 'false')}
    />
  );
}

function VariableField({
  variable,
  value,
  onChange,
  error,
  minecraftEula = false,
}: {
  variable: BlueprintVariable;
  minecraftEula?: boolean;
  value: string;
  onChange: (next: string) => void;
  error?: string | undefined;
}) {
  const invalid = Boolean(error);

  if (minecraftEula) {
    // Empty means untouched. The wizard still blocks submission, but an
    // operator reading the terms has not made a validation mistake.
    const showError = invalid && value !== '';
    return (
      <Field className="gap-3" invalid={showError} orientation="horizontal" required>
        <EulaCheckbox value={value} onChange={onChange} />
        <FieldContent>
          <div className="flex flex-wrap items-center gap-x-5">
            <FieldLabel className="min-h-11 cursor-pointer items-center text-subhead">
              {variable.label}
            </FieldLabel>
            <a
              className="inline-flex min-h-11 items-center gap-1.5 text-subhead text-label-secondary underline underline-offset-2 hover:text-label"
              href="https://aka.ms/MinecraftEULA"
              rel="noopener noreferrer"
              target="_blank"
            >
              Read the EULA
              <ExternalLink aria-hidden className="size-3.5" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
          {showError ? <FieldError>{error}</FieldError> : null}
        </FieldContent>
      </Field>
    );
  }

  if (variable.type === 'boolean') {
    return (
      <Field invalid={invalid} orientation="horizontal" required={variable.required}>
        <FieldContent>
          <FieldLabel>
            {variable.label}
            {variable.required ? <FieldRequiredIndicator /> : null}
          </FieldLabel>
          {variable.description ? <FieldHelper>{variable.description}</FieldHelper> : null}
          <FieldError>{error}</FieldError>
        </FieldContent>
        {/*
          Inside a Field, Ark wires the switch to the label and the error automatically.
          `hit-target` grows the pointer target to 44px without changing how the switch looks —
          a 22px-tall control is the classic hit-target miss.
        */}
        <Switch
          checked={value === 'true'}
          className="mt-1 hit-target"
          onCheckedChange={({ checked }) => onChange(checked ? 'true' : 'false')}
        />
      </Field>
    );
  }

  if (variable.type === 'enum') {
    return (
      <Field invalid={invalid} required={variable.required}>
        <FieldLabel>
          {variable.label}
          {variable.required ? <FieldRequiredIndicator /> : null}
        </FieldLabel>
        {/* `NativeSelect` styles its wrapper; the child selector reaches the real control,
            whose largest built-in size stops short of the 44px minimum. */}
        <NativeSelect
          className="w-full max-w-sm [&>select]:h-11"
          invalid={invalid}
          onChange={(event) => onChange(event.target.value)}
          size="lg"
          value={value}
        >
          {variable.options.map((option) => (
            <NativeSelectOption key={option.value} value={option.value}>
              {option.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {variable.description ? <FieldHelper>{variable.description}</FieldHelper> : null}
        <FieldError>{error}</FieldError>
      </Field>
    );
  }

  if (variable.type === 'password') {
    return (
      <Field invalid={invalid} required={variable.required}>
        <FieldLabel>
          {variable.label}
          {variable.required ? <FieldRequiredIndicator /> : null}
        </FieldLabel>
        <PasswordInput className="max-w-sm" size="lg">
          <PasswordInputGroup className={CONTROL_HEIGHT}>
            <PasswordInputInput
              autoComplete="off"
              onChange={(event) => onChange(event.target.value)}
              value={value}
            />
            <PasswordInputTrigger aria-label={`Show ${variable.label.toLowerCase()}`} />
          </PasswordInputGroup>
        </PasswordInput>
        {variable.description ? <FieldHelper>{variable.description}</FieldHelper> : null}
        <FieldError>{error}</FieldError>
      </Field>
    );
  }

  const isNumber = variable.type === 'number';
  const address = variable.key === 'SERVER_PUBLIC_IP';

  return (
    <Field invalid={invalid} required={variable.required}>
      <FieldLabel>
        {variable.label}
        {variable.required ? <FieldRequiredIndicator /> : null}
      </FieldLabel>
      <Input
        className={cn(CONTROL_HEIGHT, 'max-w-sm', (address || isNumber) && 'tabular font-mono')}
        {...(address && { autoComplete: 'off', autoCorrect: 'off', spellCheck: false })}
        {...(isNumber
          ? {
              inputMode: 'numeric' as const,
              type: 'number' as const,
              ...(variable.min !== null ? { min: variable.min } : {}),
              ...(variable.max !== null ? { max: variable.max } : {}),
            }
          : variable.max !== null
            ? { maxLength: variable.max }
            : {})}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      />
      {variable.description ? <FieldHelper>{variable.description}</FieldHelper> : null}
      <FieldError>{error}</FieldError>
    </Field>
  );
}

export interface VariableFieldsProps {
  variables: readonly BlueprintVariable[];
  values: VariableValues;
  onChange: (key: string, value: string) => void;
  /** Keyed by variable key. Merge API field errors in here after a failed submit. */
  errors?: Record<string, string>;
  /** Only Minecraft uses the Minecraft legal terms. */
  minecraftEula?: boolean;
  /** Rendered elsewhere on the page — Minecraft's `TYPE` belongs to its own picker. */
  omitKeys?: readonly string[];
  /**
   * Advanced variables lifted out of the disclosure because the current choice makes them
   * load-bearing — the pack slug once a modpack type is picked, for instance.
   */
  promoteKeys?: readonly string[];
  className?: string;
}

export function VariableFields({
  variables,
  values,
  onChange,
  errors = {},
  minecraftEula = false,
  omitKeys = [],
  promoteKeys = [],
  className,
}: VariableFieldsProps) {
  const visible = variables.filter(
    (variable) => isVisible(variable) && !omitKeys.includes(variable.key),
  );

  const consent = minecraftEula
    ? visible.find((v) => v.key === 'EULA' && v.type === 'boolean' && v.required)
    : undefined;
  const isPromoted = (variable: BlueprintVariable) =>
    variable === consent || !variable.advanced || promoteKeys.includes(variable.key);
  const promoted = visible.filter(isPromoted);
  const advanced = visible.filter((variable) => !isPromoted(variable));

  /*
   * Two ways in, and one override.
   *
   * Global advanced mode opens this without a click, so someone who has said "show me
   * everything" is not asked again on every server they create. The local button stays for
   * easy mode: this is the one place where a beginner may genuinely need one advanced field
   * (a version pin, usually), and sending them to a preference menu to find it would be
   * worse than a disclosure.
   *
   * A field that failed validation opens it regardless. An error the user cannot see is an
   * error they cannot fix, and they have no reason to suspect a preference is hiding it.
   */
  const advancedHasError = advanced.some((variable) => Boolean(errors[variable.key]));
  const { advanced: advancedMode } = useAdvancedMode();
  const [showAdvanced, setShowAdvanced] = useState(false);
  const advancedOpen = showAdvanced || advancedMode || advancedHasError;
  const advancedHeading = useRef<HTMLHeadingElement>(null);

  // The disclosure disappears when opened. Keep focus at the start of the
  // new section only for an explicit request, never on automatic validation.
  useEffect(() => {
    if (showAdvanced) advancedHeading.current?.focus();
  }, [showAdvanced]);

  const required = promoted.filter((variable) => variable.required);
  const optional = promoted.filter((variable) => !variable.required);

  return (
    <div className={cn('flex flex-col gap-8', className)}>
      {required.length > 0 ? (
        <section className="flex flex-col gap-4">
          <h3 className="font-sans text-title-3 font-semibold text-label">Before it can start</h3>
          <FieldGroup className="gap-6">
            {required.map((variable) => (
              <VariableField
                error={errors[variable.key]}
                key={variable.key}
                minecraftEula={variable === consent}
                onChange={(next) => onChange(variable.key, next)}
                value={values[variable.key] ?? ''}
                variable={variable}
              />
            ))}
          </FieldGroup>
        </section>
      ) : null}

      {optional.length > 0 ? (
        <section className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h3 className="font-sans text-title-3 font-semibold text-label">Game settings</h3>
            <p className="max-w-prose text-subhead text-label-secondary">
              You can change these settings later.
            </p>
          </div>
          <FieldGroup className="gap-6">
            {optional.map((variable) => (
              <VariableField
                error={errors[variable.key]}
                key={variable.key}
                onChange={(next) => onChange(variable.key, next)}
                value={values[variable.key] ?? ''}
                variable={variable}
              />
            ))}
          </FieldGroup>
        </section>
      ) : null}

      {advanced.length > 0 ? (
        <section className="flex flex-col gap-4">
          {!advancedOpen ? (
            <Button
              aria-expanded={false}
              className="h-auto min-h-11 w-fit max-w-full rounded-button px-4 py-2 text-subhead font-medium whitespace-normal text-label-secondary wrap-anywhere"
              onClick={() => setShowAdvanced(true)}
              variant="ghost"
            >
              <ChevronDown aria-hidden />
              {`Advanced settings (${advanced.length})`}
            </Button>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <h3
                  className="font-sans text-title-3 font-semibold text-label"
                  ref={advancedHeading}
                  tabIndex={-1}
                >
                  Advanced
                </h3>
                <p className="max-w-prose text-subhead text-label-secondary">
                  Version pins, JVM flags and the settings only some server types read. Leave a
                  field empty and the blueprint picks for you.
                </p>
              </div>
              <FieldGroup className="gap-6">
                {advanced.map((variable) => (
                  <VariableField
                    error={errors[variable.key]}
                    key={variable.key}
                    onChange={(next) => onChange(variable.key, next)}
                    value={values[variable.key] ?? ''}
                    variable={variable}
                  />
                ))}
              </FieldGroup>
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
