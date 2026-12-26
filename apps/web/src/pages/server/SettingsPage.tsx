import { heapGuidance, packRuntime } from '@/components/mods/pack-runtime';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { ServerPermission, ServerSubuser } from '@platter/shared';
import {
  bedrockEndpointProblem,
  bedrockIssueMessages,
  bedrockTransport,
  DEFAULT_SUBUSER_PERMISSIONS,
  RUN_SUBUSER_PERMISSIONS,
  LIMITS,
  SERVER_PERMISSIONS,
  formatCpu,
  formatMegabytes,
  formatRelativeTime,
  minecraftHeapProblem,
  minecraftHeapWarning,
} from '@platter/shared';
import { Reload } from 'pixelarticons/react/Reload.js';
import { Trash } from 'pixelarticons/react/Trash.js';
import { avatarStyle } from '@/components/common/avatar-ink';
import { ErrorState } from '@/components/common/error-state';
import { PACK_KEYS } from '@/components/servers/minecraft-type-picker';
import { PageBody } from '@/components/layout/page-header';
import {
  ResourceFields,
  type ResourceCapacity,
  type ResourceValue,
} from '@/components/servers/resource-fields';
import {
  VariableFields,
  variableErrors,
  type VariableValues,
} from '@/components/servers/variable-fields';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { AdvancedHint, AdvancedOnly, EasyOnly } from '@/components/common/advanced-disclosure';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Field, FieldError, FieldGroup, FieldHelper, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import {
  useAddSubuser,
  useDeleteServer,
  useNode,
  useNodeCapacity,
  useReinstallServer,
  useRemoveSubuser,
  useSubusers,
  useUpdateServer,
  useUpdateSubuserPermissions,
} from '@/hooks';
import { ApiError, errorMessage } from '@/lib/api-client.js';
import { useAuth } from '@/lib/auth.js';
import { serverNameProblem } from '@/lib/server-name.js';
import { useServerScope } from './ServerLayout';
import { cn } from '@/lib/utils';

/**
 * Everything about one server that is not its running state.
 *
 * Shark's `CardTitle` uses `font-heading`, which this theme maps to the pixel display face —
 * unreadable below about 20px — so every title here asks for `font-sans` explicitly.
 *
 * Two truths shape the copy on this page. First, a container's memory, CPU and environment are
 * fixed when it is created, so nothing in the limits or variables sections takes effect until
 * the next restart; saying so once per section beats a support thread about a setting that
 * "didn't work". Second, deletion takes the volume and every backup with it, which is why it
 * asks for the server's name rather than a click.
 */

/**
 * The CPU limit inside a sentence.
 *
 * `formatCpu` answers "Unlimited" for zero, which is right on its own line in the limits form
 * and produces "and unlimited of CPU" in prose. A limit and the absence of one are different
 * shapes of sentence, so they are written as different sentences.
 */
function cpuPhrase(cores: number): string {
  return cores <= 0 ? 'no CPU limit' : `${formatCpu(cores).toLowerCase()} of CPU`;
}

const SECTION_TITLE = 'font-sans text-title-3 font-semibold';
const ACTION =
  'h-auto min-h-11 max-w-full rounded-button px-[min(1.25rem,5vw)] py-2 text-subhead font-medium whitespace-normal wrap-anywhere';
const FIELD = 'h-11';

function DisabledHint({ children, id }: { children: React.ReactNode; id: string }) {
  return (
    <span className="text-caption text-label-tertiary" id={id}>
      {children}
    </span>
  );
}

// =======================================================================================

export function SettingsPage() {
  const { server, blueprint } = useServerScope();
  const { user, isAdmin } = useAuth();
  const revision = server.settingsRevision;
  const canEdit = server.permissions.includes('server.update');
  const canManageAccess = isAdmin || user?.id === server.ownerId;

  return (
    <PageBody
      className={cn(
        'flex flex-col gap-8 wrap-anywhere',
        '[&>[data-slot=card]]:[--space:min(1.5rem,7.5vw)]',
        '@max-[13rem]/field-group:[&_[data-slot=field][data-orientation=horizontal]]:flex-col',
        '@max-[13rem]/field-group:[&_[data-slot=field][data-orientation=horizontal]]:items-start',
      )}
    >
      {/*
        Advanced mode gates *fields*, not whole cards, and these two cards are why.
        
        Hiding the limits card takes the memory slider with it — the thing an owner reaches
        for when a modpack needs more RAM — while the dashboard and the monitoring page keep
        quoting the allocation, so a throttled server has a cause the operator can read and
        cannot change. Hiding the variables card is worse: it holds the everyday game
        settings (difficulty, MOTD, whitelist) and "Verify accounts with Mojang", which is the
        only supported fix for friends whose accounts will not authenticate. Editing
        server.properties by hand does not survive a restart, so there would be no route at
        all. `VariableFields` already sorts its own advanced fields, which is the right
        granularity; the card belongs in both modes.
      */}
      {canEdit && !revision ? (
        <Alert variant="warning">
          <AlertTitle>Refresh to edit settings</AlertTitle>
          <AlertDescription>
            Editing requires a current settings revision. If this continues, check that the panel
            API is up to date.
          </AlertDescription>
        </Alert>
      ) : null}
      {canEdit && revision ? (
        <>
          <IdentityCard key={`identity-${server.id}`} revision={revision} />
          <StartupCard key={`startup-${server.id}`} revision={revision} />
          <LimitsCard key={`limits-${server.id}`} revision={revision} />
          {blueprint && blueprint.variables.some((variable) => !variable.hidden) ? (
            <VariablesCard
              key={JSON.stringify([
                server.id,
                blueprint.variables
                  .filter((v) => v.type !== 'password' && server.redactedVariables.includes(v.key))
                  .map((v) => v.key),
              ])}
              revision={revision}
            />
          ) : null}
        </>
      ) : (
        <ReadOnlySettings />
      )}
      {canManageAccess ? <PeopleCard /> : null}

      {/*
        Reinstall is normally an advanced tool, but it is also the fix for an install that
        failed — so a broken server shows it in either mode. Easy mode may not leave someone
        looking at a server that will not start with the repair hidden behind a preference
        they have no reason to suspect exists.

        `crashed` counts for the same reason and was missing. A server whose install
        succeeded and which then dies on every boot — a bad mod, a corrupt world — is the
        case a reinstall over the existing data directory is *for*, and it is the one where
        somebody is most likely to be staring at a server they cannot fix.
      */}
      {canEdit ? (
        <AdvancedOnly force={server.status === 'install_failed' || server.status === 'crashed'}>
          <MaintenanceCard />
        </AdvancedOnly>
      ) : null}

      {server.permissions.includes('server.delete') ? <DangerCard key={server.id} /> : null}
    </PageBody>
  );
}

// =======================================================================================

function ReadOnlySettings() {
  const { server, blueprint } = useServerScope();
  const visible = blueprint?.variables.filter(
    (variable) =>
      !variable.hidden &&
      variable.type !== 'password' &&
      !server.redactedVariables.includes(variable.key) &&
      server.variables[variable.key],
  );
  return (
    <section aria-label="Current settings" className="flex flex-col gap-4 wrap-anywhere">
      <div className="flex flex-col gap-2">
        <h2 className={SECTION_TITLE}>Current settings</h2>
        <p className="max-w-prose text-subhead text-label-secondary">
          Ask the server owner for Edit access to change these settings.
        </p>
      </div>
      {server.description ? <p>{server.description}</p> : null}
      <p>
        {formatMegabytes(server.limits.memoryMb)} memory · {cpuPhrase(server.limits.cpuCores)} ·{' '}
        {formatMegabytes(server.limits.diskMb)} disk
      </p>
      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <dt className="text-subhead text-label-secondary">Start with Platter</dt>
          <dd>{server.autoStart ? 'On' : 'Off'}</dd>
        </div>
        <div>
          <dt className="text-subhead text-label-secondary">Restart after a crash</dt>
          <dd>{server.autoRestart ? 'On' : 'Off'}</dd>
        </div>
        {visible?.map(({ key, label }) => (
          <div key={key}>
            <dt className="text-subhead text-label-secondary">{label}</dt>
            <dd>
              <bdi>{server.variables[key]}</bdi>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// Keep only the edited fields. A refetch must not erase an unsaved draft,
// reapply masked values, or silently move an edit to a newer revision.
function useSettingsDraft<T extends object>(current: T, revision: string) {
  const heading = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<{ changes: Partial<T>; revision: string } | null>(null);
  return {
    heading,
    value: { ...current, ...draft?.changes },
    loadCurrent() {
      setDraft(null);
      heading.current?.focus();
    },
    expectedSettingsRevision: draft?.revision ?? revision,
    stale: draft !== null && draft.revision !== revision,
    discard: () => setDraft(null),
    change(next: T) {
      const changes: Partial<T> = {};
      for (const key of Object.keys(next) as (keyof T)[]) {
        if (next[key] !== current[key]) changes[key] = next[key];
      }
      setDraft(
        Object.keys(changes).length ? { changes, revision: draft?.revision ?? revision } : null,
      );
    },
  };
}

function StaleDraft({ discard }: { discard: () => void }) {
  return (
    <Alert variant="warning" role="alert">
      <AlertTitle className="font-sans">Settings changed while you were editing</AlertTitle>
      <AlertDescription>
        Your draft is still here. Load the saved settings before editing again.
      </AlertDescription>
      <Button
        className={cn(ACTION, 'mt-2 justify-self-start')}
        variant="outline"
        onClick={discard}
        type="button"
      >
        Discard draft and reload
      </Button>
    </Alert>
  );
}

function IdentityCard({ revision }: { revision: string }) {
  const { server } = useServerScope();
  const update = useUpdateServer(server.id);
  const edit = useSettingsDraft({ name: server.name, description: server.description }, revision);
  const { name, description } = edit.value;
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const nameRef = useRef<HTMLInputElement>(null);

  const dirty = name !== server.name || description !== server.description;
  const pending = update.isPending;
  const rejectName = (problem: string) => {
    setFieldErrors({ name: problem });
    nameRef.current?.focus();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle
          ref={edit.heading}
          role="heading"
          aria-level={2}
          tabIndex={-1}
          className={SECTION_TITLE}
        >
          Name and description
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="max-w-lg"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!dirty || pending || edit.stale) return;
            setFieldErrors({});

            const onError = (cause: unknown) => {
              const fields = cause instanceof ApiError ? cause.fieldErrors : {};
              setFieldErrors(fields);
              if (fields.name) nameRef.current?.focus();
              toast.create({
                title: 'Could not save changes',
                description: errorMessage(cause),
                type: 'error',
              });
            };

            // The rename is optimistic — the sidebar, the header and every card take the new
            // name immediately — so a name the API will certainly refuse has to be caught
            // here. Sending it would flash a nameless server across the whole shell.
            if (name !== server.name) {
              const problem = serverNameProblem(name);
              if (problem) {
                rejectName(problem);
                return;
              }
            }
            update.mutate(
              {
                expectedSettingsRevision: edit.expectedSettingsRevision,
                ...(name !== server.name && { name: name.trim() }),
                ...(description !== server.description && { description: description.trim() }),
              },
              {
                onSuccess: () => {
                  edit.discard();
                  toast.create({ title: 'Saved', type: 'success' });
                },
                onError,
              },
            );
          }}
        >
          <FieldGroup>
            <Field invalid={Boolean(fieldErrors.name)} required>
              <FieldLabel>Name</FieldLabel>
              <Input
                className={FIELD}
                maxLength={LIMITS.serverNameMax}
                name="name"
                disabled={pending}
                onChange={(event) => edit.change({ name: event.target.value, description })}
                ref={nameRef}
                value={name}
              />
              <FieldError>{fieldErrors.name}</FieldError>
            </Field>

            <Field invalid={Boolean(fieldErrors.description)}>
              <FieldLabel>Description</FieldLabel>
              <Textarea
                className="min-h-24"
                maxLength={500}
                name="description"
                disabled={pending}
                onChange={(event) => edit.change({ description: event.target.value, name })}
                value={description}
              />
              <FieldHelper>Optional. Shown on the dashboard card.</FieldHelper>
              <FieldError>{fieldErrors.description}</FieldError>
            </Field>

            {edit.stale ? (
              <StaleDraft
                discard={() => {
                  edit.loadCurrent();
                  setFieldErrors({});
                }}
              />
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                {...(dirty ? {} : { 'aria-describedby': 'identity-save-hint' })}
                className={ACTION}
                disabled={!dirty || edit.stale}
                isLoading={pending}
                size="lg"
                type="submit"
              >
                Save changes
              </Button>
              {!dirty ? (
                <DisabledHint id="identity-save-hint">Nothing has changed yet.</DisabledHint>
              ) : null}
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

// =======================================================================================

function StartupCard({ revision }: { revision: string }) {
  const { server } = useServerScope();
  const update = useUpdateServer(server.id);

  const onError = (label: string) => (cause: unknown) =>
    toast.create({ title: label, description: errorMessage(cause), type: 'error' });

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Starting and restarting</CardTitle>
      </CardHeader>
      <CardContent>
        <FieldGroup className="gap-6">
          <Field orientation="horizontal">
            <FieldLabel className="flex-1">Start with Platter</FieldLabel>
            <Switch
              checked={server.autoStart}
              disabled={update.isPending}
              className="hit-target"
              onCheckedChange={({ checked }) =>
                update.mutate(
                  { autoStart: checked === true, expectedSettingsRevision: revision },
                  {
                    onError: onError('Could not change auto-start'),
                  },
                )
              }
            />
          </Field>

          <Field orientation="horizontal">
            <FieldLabel className="flex-1">Restart after a crash</FieldLabel>
            <Switch
              checked={server.autoRestart}
              disabled={update.isPending}
              className="hit-target"
              onCheckedChange={({ checked }) =>
                update.mutate(
                  { autoRestart: checked === true, expectedSettingsRevision: revision },
                  {
                    onError: onError('Could not change auto-restart'),
                  },
                )
              }
            />
          </Field>
        </FieldGroup>
      </CardContent>
    </Card>
  );
}

// =======================================================================================

function LimitsCard({ revision }: { revision: string }) {
  const { server, blueprint } = useServerScope();
  const { isAdmin } = useAuth();
  const update = useUpdateServer(server.id);

  // Node figures are admin-only. Asking for them as a member would just log a 403 per mount,
  // so members get the blueprint's own bounds and a note saying why.
  const nodeId = isAdmin ? server.nodeId : undefined;
  const node = useNode(nodeId);
  const capacityQuery = useNodeCapacity(nodeId, { refetchInterval: false });

  const capacity = useMemo<ResourceCapacity | null>(() => {
    const snapshot = capacityQuery.data;
    if (!snapshot) return null;
    /*
     * "Free" has to include what this server already holds, or the sliders could not even
     * stay where they are — the node counts this server's current allocation as spent.
     */
    return {
      nodeName: node.data?.name ?? 'this node',
      memoryFreeMb: Math.max(
        0,
        snapshot.memoryTotalMb - snapshot.memoryAllocatedMb + server.limits.memoryMb,
      ),
      diskFreeMb: Math.max(
        0,
        snapshot.diskTotalMb - snapshot.diskAllocatedMb + server.limits.diskMb,
      ),
      cpuCores: snapshot.cpuCores,
    };
  }, [capacityQuery.data, node.data, server.limits.memoryMb, server.limits.diskMb]);

  const edit = useSettingsDraft<ResourceValue>(
    {
      memoryMb: server.limits.memoryMb,
      diskMb: server.limits.diskMb,
      cpuCores: server.limits.cpuCores,
    },
    revision,
  );
  const value = edit.value;

  const heapError =
    server.blueprintKey === 'minecraft-java'
      ? minecraftHeapProblem(server.variables.MEMORY, value.memoryMb, {
          value: server.variables.MEMORY,
          memoryMb: server.limits.memoryMb,
        })
      : null;
  // Do not resubmit another operator's older settings or clamp a saved
  // limit to this viewer's fallback slider range when a different slider moves.
  const limits: Partial<ResourceValue> = {};
  for (const key of ['memoryMb', 'diskMb', 'cpuCores'] as const) {
    if (value[key] !== server.limits[key]) limits[key] = value[key];
  }
  const dirty = Object.keys(limits).length > 0;

  if (!blueprint) {
    return (
      <Card>
        <CardHeader>
          <CardTitle
            ref={edit.heading}
            role="heading"
            aria-level={2}
            tabIndex={-1}
            className={SECTION_TITLE}
          >
            Resource limits
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-48 rounded-md" />
          <span className="sr-only" role="status">
            Loading this game’s limits.
          </span>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle
          ref={edit.heading}
          role="heading"
          aria-level={2}
          tabIndex={-1}
          className={SECTION_TITLE}
        >
          Resource limits
        </CardTitle>
        <CardDescription>
          {formatMegabytes(server.limits.memoryMb)} of memory,{' '}
          {formatMegabytes(server.limits.diskMb)} of disk and {cpuPhrase(server.limits.cpuCores)}.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <Alert variant="warning">
          <AlertTitle className="font-sans">Takes effect on the next restart</AlertTitle>
          <AlertDescription>
            Docker sets these when it creates the container, so a running server keeps its old
            limits until you stop and start it. Saving here does not restart it for you.
          </AlertDescription>
        </Alert>

        <ResourceFields
          blueprint={blueprint}
          capacity={capacity}
          errors={{ memoryMb: heapError ?? undefined }}
          memoryHint={
            server.blueprintKey === 'minecraft-java'
              ? minecraftHeapWarning(server.variables.MEMORY, value.memoryMb)
              : undefined
          }
          onChange={(next) => {
            if (!update.isPending) edit.change(next);
          }}
          value={value}
        />

        {edit.stale ? <StaleDraft discard={edit.loadCurrent} /> : null}
        {capacityQuery.isError ? (
          <p className="text-caption text-label-tertiary">
            Could not read the node’s free space, so these ranges are the blueprint’s rather than
            the node’s. The API still refuses anything that will not fit.
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button
            {...(dirty && !heapError ? {} : { 'aria-describedby': 'limits-save-hint' })}
            className={ACTION}
            disabled={!dirty || edit.stale || Boolean(heapError)}
            isLoading={update.isPending}
            onClick={() =>
              update.mutate(
                { limits, expectedSettingsRevision: edit.expectedSettingsRevision },
                {
                  onSuccess: () => {
                    edit.discard();
                    toast.create({
                      title: 'Limits saved',
                      description: 'Restart the server for them to apply.',
                      type: 'success',
                    });
                  },
                  onError: (cause: unknown) =>
                    toast.create({
                      title: 'Could not save the limits',
                      description:
                        (cause instanceof ApiError && cause.fieldErrors['limits.memoryMb']) ||
                        errorMessage(cause),
                      type: 'error',
                    }),
                },
              )
            }
            size="lg"
          >
            Save limits
          </Button>
          {!dirty ? (
            <DisabledHint id="limits-save-hint">Nothing has changed yet.</DisabledHint>
          ) : heapError ? (
            <DisabledHint id="limits-save-hint">
              Save a smaller Java heap first, or increase the memory limit.
            </DisabledHint>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

// =======================================================================================

function VariablesCard({ revision }: { revision: string }) {
  const { server, blueprint } = useServerScope();
  const update = useUpdateServer(server.id);
  const saveButton = useRef<HTMLButtonElement>(null);

  const managedPack =
    server.blueprintKey === 'minecraft-java' &&
    server.variables.TYPE?.trim().toUpperCase() === 'MODRINTH';
  const runtime = useMemo(
    () =>
      managedPack
        ? packRuntime(server.variables.VERSION ?? '', server.variables.JAVA_VERSION)
        : null,
    [managedPack, server.variables.VERSION, server.variables.JAVA_VERSION],
  );
  const bedrock = server.blueprintKey === 'minecraft-bedrock';
  const paired = bedrock && server.allocations.some((port) => port.name === 'signal');
  const canSetAddress =
    paired &&
    server.permissions.includes('settings.write') &&
    server.permissions.includes('server.view');
  const variables = useMemo(() => {
    if (!blueprint) return [];
    // Only passwords support editing while masked. Never turn a player
    // list placeholder into an editable value or an implicit clear.
    const editable = blueprint.variables.filter(
      (variable) =>
        variable.type === 'password' || !server.redactedVariables.includes(variable.key),
    );
    if (bedrock)
      return editable
        .filter((variable) => variable.key !== 'SERVER_PUBLIC_IP' || canSetAddress)
        .map((variable) =>
          variable.key === 'SERVER_PUBLIC_IP' ? { ...variable, required: true } : variable,
        );
    if (server.blueprintKey !== 'minecraft-java') return editable;
    // A pack changes what runs on the server. Only the version review may change its pin.
    return editable
      .filter((variable) =>
        managedPack
          ? variable.key !== 'TYPE' &&
            !PACK_KEYS.includes(variable.key) &&
            !(runtime?.locked && variable.key === 'JAVA_VERSION')
          : variable.key === 'VERSION' || !PACK_KEYS.includes(variable.key),
      )
      .map((variable) =>
        variable.key === 'TYPE'
          ? {
              ...variable,
              options: variable.options.filter((option) => option.value !== 'MODRINTH'),
            }
          : runtime
            ? runtime.variable(variable)
            : variable,
      );
  }, [
    blueprint,
    server.blueprintKey,
    server.redactedVariables,
    managedPack,
    runtime,
    bedrock,
    canSetAddress,
  ]);

  const edit = useSettingsDraft<VariableValues>(server.variables, revision);
  const draft = edit.value;
  const values = runtime
    ? {
        ...draft,
        JAVA_VERSION: packRuntime(server.variables.VERSION ?? '', draft.JAVA_VERSION).selected,
      }
    : draft;
  const [apiErrors, setApiErrors] = useState<Record<string, string>>({});

  const localErrors = variableErrors(variables, values);
  const heapWarning =
    server.blueprintKey === 'minecraft-java'
      ? minecraftHeapWarning(values.MEMORY, server.limits.memoryMb)
      : undefined;
  if (server.blueprintKey === 'minecraft-java') {
    const problem = minecraftHeapProblem(values.MEMORY, server.limits.memoryMb, {
      value: server.variables.MEMORY,
      memoryMb: server.limits.memoryMb,
    });
    if (problem) localErrors.MEMORY = problem;
    // Existing unitless byte counts predate the blueprint pattern.
    else delete localErrors.MEMORY;
  }
  if (
    bedrock &&
    (values.VERSION !== server.variables.VERSION ||
      values.SERVER_PUBLIC_IP !== server.variables.SERVER_PUBLIC_IP)
  ) {
    const problem = bedrockEndpointProblem(
      values.VERSION || 'LATEST',
      values.SERVER_PUBLIC_IP ?? '',
      paired ? 'paired' : 'udp',
    );
    if (problem && (problem.key !== 'SERVER_PUBLIC_IP' || canSetAddress))
      localErrors[problem.key] = problem.message;
  }
  const errors = { ...localErrors, ...apiErrors };
  const changes = variables.filter(
    (variable) => (values[variable.key] ?? '') !== (server.variables[variable.key] ?? ''),
  );
  const repairJava = runtime && runtime.selected !== server.variables.JAVA_VERSION;
  const dirty = repairJava || changes.length > 0;
  const valid = Object.keys(localErrors).length === 0;

  if (!blueprint) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle
          ref={edit.heading}
          role="heading"
          aria-level={2}
          tabIndex={-1}
          className={SECTION_TITLE}
        >
          {blueprint.name} settings
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <Alert variant="warning">
          <AlertTitle className="font-sans">Takes effect on the next restart</AlertTitle>
          <AlertDescription>
            Environment variables are fixed when the container is created. Config files the
            blueprint owns are re-rendered on the next boot.
          </AlertDescription>
        </Alert>

        {managedPack ? (
          <p className="text-subhead text-label-secondary">
            The Modrinth pack controls the Minecraft version and loader.{' '}
            {runtime?.locked ? `This version requires Java ${runtime.selected}. ` : null}
            {runtime?.warning ? `${runtime.warning} ` : null}
            {repairJava
              ? `Save settings to switch this server to Java ${values.JAVA_VERSION} on its next start. `
              : null}
            <Link
              className="inline-flex min-h-11 items-center underline underline-offset-4"
              to={`/servers/${server.id}/mods`}
            >
              Manage pack versions in Mods
            </Link>
          </p>
        ) : null}

        {bedrock && !paired && bedrockTransport(values.VERSION || 'LATEST') === 'nethernet' ? (
          <p className="max-w-prose text-subhead text-label-secondary">
            This version needs TCP and UDP. Save any version change, stop the server and{' '}
            <Link
              className="inline-flex min-h-11 items-center underline underline-offset-4"
              to={`/servers/${server.id}/network`}
            >
              set up TCP in Network
            </Link>{' '}
            before starting.
          </p>
        ) : null}
        <VariableFields
          errors={errors}
          onChange={(key, next) => {
            if (update.isPending) return;
            edit.change({ ...draft, [key]: next });
            setApiErrors((previous) => {
              if (!(key in previous)) return previous;
              const { [key]: _removed, ...rest } = previous;
              return rest;
            });
          }}
          values={values}
          variables={heapGuidance(variables, heapWarning)}
        />

        {edit.stale ? (
          <StaleDraft
            discard={() => {
              edit.loadCurrent();
              setApiErrors({});
            }}
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            ref={saveButton}
            {...(dirty && valid ? {} : { 'aria-describedby': 'variables-save-hint' })}
            className={ACTION}
            disabled={!dirty || !valid || edit.stale}
            isLoading={update.isPending}
            onClick={() =>
              update.mutate(
                {
                  expectedSettingsRevision: edit.expectedSettingsRevision,
                  variables: {
                    ...Object.fromEntries(changes.map(({ key }) => [key, values[key] ?? ''])),
                    ...(repairJava && { JAVA_VERSION: values.JAVA_VERSION ?? '' }),
                  },
                },
                {
                  onSuccess: () => {
                    // The native Save button becomes disabled. Keep keyboard
                    // focus in this section unless the operator moved away.
                    if (
                      document.activeElement === saveButton.current ||
                      document.activeElement === document.body
                    )
                      edit.loadCurrent();
                    else edit.discard();
                    setApiErrors({});
                    toast.create({
                      title: 'Settings saved',
                      description: 'Restart the server for them to apply.',
                      type: 'success',
                    });
                  },
                  onError: (cause: unknown) => {
                    const fields = cause instanceof ApiError ? cause.fieldErrors : {};
                    const messages: Record<string, string> = {};
                    for (const [key, message] of Object.entries(fields)) {
                      if (key.startsWith('variables.'))
                        messages[key.slice('variables.'.length)] = message;
                    }
                    setApiErrors(messages);
                    toast.create({
                      title: 'Could not save the settings',
                      description: errorMessage(cause),
                      type: 'error',
                    });
                  },
                },
              )
            }
            size="lg"
          >
            {repairJava ? `Save settings and use Java ${values.JAVA_VERSION}` : 'Save settings'}
          </Button>
          {!dirty ? (
            <DisabledHint id="variables-save-hint">Nothing has changed yet.</DisabledHint>
          ) : !valid ? (
            <DisabledHint id="variables-save-hint">{Object.values(localErrors)[0]}</DisabledHint>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

// =======================================================================================
// Subusers
// =======================================================================================

interface PermissionGroup {
  title: string;
  blurb: string;
  permissions: readonly { key: ServerPermission; label: string; detail: string }[];
}

const viewerDetail = 'See the address, status, usage, limits, general settings and installed mods.';
const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  {
    title: 'The server',
    blurb: 'The server and its details.',
    permissions: [
      {
        key: 'server.view',
        label: 'View',
        detail: viewerDetail,
      },
      {
        key: 'server.update',
        label: 'Edit',
        detail:
          'Edit the name, description, startup, limits and game settings, including player access lists. Reinstall the server.',
      },
      {
        key: 'server.delete',
        label: 'Delete',
        detail: 'Destroy the server, its volume and its backups.',
      },
    ],
  },
  {
    title: 'Players',
    blurb: 'Roster and moderation records.',
    permissions: [
      {
        key: 'players.read',
        label: 'View records',
        detail:
          'See who is online, player history, player access lists and bans, including banned IP addresses.',
      },
    ],
  },
  {
    title: 'Power',
    blurb: 'Start, stop and restart.',
    permissions: [
      { key: 'power.start', label: 'Start', detail: 'Bring the server up.' },
      {
        key: 'power.stop',
        label: 'Stop',
        detail: 'Stop the server or force it to quit without saving.',
      },
      { key: 'power.restart', label: 'Restart', detail: 'Stop then start in one action.' },
    ],
  },
  {
    title: 'Console',
    blurb: 'Log output and commands.',
    permissions: [
      { key: 'console.read', label: 'Read', detail: 'Read live console output and recent logs.' },
      {
        key: 'console.write',
        label: 'Send commands',
        detail: 'Run game commands, including granting operator access and banning players.',
      },
    ],
  },
  {
    title: 'Files',
    blurb: 'The data volume.',
    permissions: [
      { key: 'files.read', label: 'Read', detail: 'Browse and download files.' },
      { key: 'files.write', label: 'Write', detail: 'Upload, edit, rename and extract.' },
      { key: 'files.delete', label: 'Delete', detail: 'Remove files and folders from the volume.' },
    ],
  },
  {
    title: 'Backups',
    blurb: 'Archives of the volume.',
    permissions: [
      {
        key: 'backups.read',
        label: 'View',
        detail: 'Inspect, verify and download backups, including server files.',
      },
      { key: 'backups.create', label: 'Create', detail: 'Take a new backup.' },
      {
        key: 'backups.restore',
        label: 'Restore',
        detail: 'Restore a backup while the server is stopped. Can replace all server files.',
      },
      {
        key: 'backups.delete',
        label: 'Delete',
        detail: 'Remove archives, and lock or unlock them.',
      },
    ],
  },
  {
    title: 'Schedules',
    blurb: 'Recurring tasks.',
    permissions: [
      {
        key: 'schedules.read',
        label: 'View',
        detail: 'See what is scheduled and when it last ran.',
      },
      { key: 'schedules.write', label: 'Manage', detail: 'Add, edit, pause and delete schedules.' },
    ],
  },
  {
    title: 'Settings',
    blurb: 'Network ports and legacy access.',
    permissions: [
      {
        key: 'settings.read',
        label: 'View settings (legacy)',
        detail: 'Server View already includes limits and non-secret settings.',
      },
      {
        key: 'settings.write',
        label: 'Change ports',
        detail: 'Change network port allocations.',
      },
    ],
  },
  {
    title: 'AI',
    blurb: 'The assistant.',
    permissions: [
      {
        key: 'ai.use',
        label: 'Use AI assistance',
        detail: 'Allow an assistant to read this server and submit proposals.',
      },
    ],
  },
];

function PeopleCard() {
  const { server } = useServerScope();
  const subusers = useSubusers(server.id);
  const add = useAddSubuser(server.id);
  const updatePermissions = useUpdateSubuserPermissions(server.id);
  const removeSubuser = useRemoveSubuser(server.id);

  const [email, setEmail] = useState('');
  const [draftPermissions, setDraftPermissions] = useState<ServerPermission[]>([
    ...DEFAULT_SUBUSER_PERMISSIONS,
  ]);
  const [editing, setEditing] = useState<{
    id: string;
    original: ServerPermission[];
    draft: ServerPermission[];
  } | null>(null);
  const expanded = editing?.id;
  const editButton = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const inviting = useRef(false);
  const [removing, setRemoving] = useState<ServerSubuser | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const rows = subusers.data ?? [];
  const busy = updatePermissions.isPending;
  function edit(member: ServerSubuser | null) {
    updatePermissions.reset();
    setEditing(
      member ? { id: member.id, original: member.permissions, draft: member.permissions } : null,
    );
  }
  function closeEditor() {
    const trigger = editButton.current;
    edit(null);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) trigger?.focus();
    });
  }

  function review(member: ServerSubuser) {
    if (!editing || member.id !== editing.id) return null;
    const { original, draft } = editing;
    const failed = updatePermissions.error;
    const conflict = failed instanceof ApiError && failed.status === 409;
    const stale = !samePermissions(original, member.permissions) || conflict;
    const changed = !samePermissions(original, draft);
    const unknown = member.permissions.some((grant) => !SERVER_PERMISSIONS.includes(grant));
    const canSave = !stale && !unknown && changed && draft.length > 0;
    const idPrefix = `subuser-${member.id}`;
    return (
      <>
        {stale && !busy ? (
          <p role="alert" className="text-subhead text-label">
            Access changed while you were editing. Reload access to review the current permissions
            and discard your draft.
          </p>
        ) : (
          <PermissionPicker
            idPrefix={idPrefix}
            label={`Permissions for ${member.displayName}`}
            value={draft}
            disabled={busy}
            custom={
              !PERMISSION_PRESETS.some((preset) => samePermissions(preset.permissions, original))
            }
            onChange={(permissions) => {
              if (!busy) setEditing({ ...editing, draft: permissions });
            }}
          />
        )}
        {failed && !stale ? (
          <p role="alert" className="text-subhead text-danger">
            {errorMessage(failed)}
          </p>
        ) : null}
        {!stale && !draft.length ? (
          <p className="text-subhead text-label-secondary">
            Keep at least one permission or use Remove to revoke all access.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {stale && !busy ? (
            <Button
              className={ACTION}
              disabled={subusers.isFetching}
              onClick={() => {
                edit(member);
                requestAnimationFrame(() => document.getElementById(idPrefix + '-legend')?.focus());
              }}
            >
              Reload access
            </Button>
          ) : !unknown ? (
            <Button
              className={ACTION}
              isLoading={busy}
              disabled={!busy && !canSave}
              aria-describedby={idPrefix + '-warnings'}
              onClick={() => {
                if (!canSave || busy || submitting.current) return;
                submitting.current = true;
                updatePermissions.mutate(
                  { subuserId: member.id, permissions: draft, expectedPermissions: original },
                  {
                    onSuccess: () => {
                      toast.create({
                        title: `Access saved for ${member.displayName}`,
                        type: 'success',
                      });
                      closeEditor();
                    },
                    onSettled: () => {
                      submitting.current = false;
                    },
                  },
                );
              }}
            >
              Save access
            </Button>
          ) : null}
          <Button className={ACTION} variant="outline" disabled={busy} onClick={closeEditor}>
            Cancel
          </Button>
        </div>
      </>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>People</CardTitle>
      </CardHeader>

      <CardContent className="flex flex-col gap-8">
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (inviting.current || add.isPending || !email.trim() || !draftPermissions.length)
              return;
            inviting.current = true;
            setFieldErrors({});
            add.mutate(
              { email: email.trim(), permissions: draftPermissions },
              {
                onSettled: () => {
                  inviting.current = false;
                },
                onSuccess: (subuser) => {
                  setEmail('');
                  setDraftPermissions([...DEFAULT_SUBUSER_PERMISSIONS]);
                  toast.create({
                    title: `${subuser.displayName} can now use ${server.name}`,
                    type: 'success',
                  });
                },
                onError: (cause: unknown) => {
                  setFieldErrors(cause instanceof ApiError ? cause.fieldErrors : {});
                  toast.create({
                    title: 'Could not add the user',
                    description: errorMessage(cause),
                    type: 'error',
                  });
                },
              },
            );
          }}
        >
          <Field className="max-w-sm" invalid={Boolean(fieldErrors.email)} required>
            <FieldLabel>Invite by email</FieldLabel>
            <Input
              className={FIELD}
              inputMode="email"
              name="subuserEmail"
              readOnly={add.isPending}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="ada@example.com"
              type="email"
              value={email}
            />
            <FieldHelper>They need an account on this Platter already.</FieldHelper>
            <FieldError>{fieldErrors.email}</FieldError>
          </Field>

          <PermissionPicker
            idPrefix="new-subuser"
            disabled={add.isPending}
            onChange={(next) => {
              if (!add.isPending) setDraftPermissions(next);
            }}
            value={draftPermissions}
          />

          <div className="flex flex-wrap items-center gap-3">
            <Button
              aria-describedby={
                email.trim() && draftPermissions.length > 0
                  ? 'new-subuser-warnings'
                  : 'subuser-add-hint'
              }
              className={ACTION}
              disabled={email.trim().length === 0 || draftPermissions.length === 0}
              isLoading={add.isPending}
              size="lg"
              type="submit"
            >
              Add them
            </Button>
            {email.trim().length === 0 ? (
              <DisabledHint id="subuser-add-hint">Enter their email address.</DisabledHint>
            ) : draftPermissions.length === 0 ? (
              <DisabledHint id="subuser-add-hint">Select at least one permission.</DisabledHint>
            ) : null}
          </div>
        </form>

        <div className="flex flex-col gap-3 border-t border-separator pt-6">
          <h3 className="font-sans text-subhead font-semibold text-label">Who has access</h3>

          {subusers.isPending ? (
            <Skeleton className="h-16 rounded-sm" />
          ) : subusers.isError ? (
            <ErrorState
              error={subusers.error}
              onRetry={() => void subusers.refetch()}
              variant="inline"
            />
          ) : rows.length === 0 ? (
            <p className="text-subhead text-label-secondary">
              No one else has access to this server.
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-separator border-y border-separator">
              {rows.map((subuser) => (
                <li className="flex flex-col gap-3 py-4" key={subuser.id}>
                  <div className="flex flex-wrap items-center gap-3">
                    <span
                      aria-hidden
                      className="flex size-9 shrink-0 items-center justify-center rounded-sm text-caption font-semibold"
                      style={avatarStyle(subuser.avatarColor)}
                    >
                      {subuser.displayName.slice(0, 2).toUpperCase()}
                    </span>
                    <div className="min-w-0 flex-1 basis-44 wrap-anywhere">
                      <p className="text-subhead font-medium text-label">{subuser.displayName}</p>
                      <p className="text-caption text-label-secondary">
                        {subuser.email} · added {formatRelativeTime(subuser.createdAt)}
                      </p>
                    </div>
                    <Button
                      aria-expanded={expanded === subuser.id}
                      className={ACTION}
                      ref={expanded === subuser.id ? editButton : undefined}
                      disabled={busy}
                      onClick={() => edit(expanded === subuser.id ? null : subuser)}
                      variant="outline"
                    >
                      {expanded === subuser.id
                        ? 'Hide permissions'
                        : subuser.permissions.length === 1
                          ? '1 permission'
                          : `${subuser.permissions.length} permissions`}
                    </Button>
                    <Button
                      className={cn(ACTION, 'text-danger')}
                      disabled={busy}
                      onClick={() => setRemoving(subuser)}
                      variant="outline"
                    >
                      Remove
                    </Button>
                  </div>

                  {review(subuser)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>

      <AlertDialog
        onOpenChange={({ open }) => (open ? undefined : setRemoving(null))}
        open={removing !== null}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-sans text-title-3 font-semibold">
              Remove {removing?.displayName} from {server.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Access is revoked immediately, including any open console.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogBody className="text-subhead text-label-secondary">
            Their account is unaffected. Backups, schedules and files they created remain in place.
          </AlertDialogBody>
          <AlertDialogFooter>
            <AlertDialogCancel className={ACTION}>Keep their access</AlertDialogCancel>
            <AlertDialogAction
              className={ACTION}
              isLoading={removeSubuser.isPending}
              onClick={() => {
                if (!removing) return;
                removeSubuser.mutate(removing.id, {
                  onSuccess: () => {
                    setRemoving(null);
                    toast.create({ title: `Removed ${removing.displayName}`, type: 'success' });
                  },
                  onError: (cause: unknown) =>
                    toast.create({
                      title: 'Could not remove the user',
                      description: errorMessage(cause),
                      type: 'error',
                    }),
                });
              }}
              variant="destructive"
            >
              Remove access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

/**
 * What inviting somebody usually means, as three answers.
 *
 * The matrix below is twenty checkboxes in six groups, and it is the densest thing an
 * operator meets in easy mode — denser than anything the mode currently hides. Nobody
 * inviting a friend to their Minecraft server wants to rule on `schedules.write`; they want
 * to say "they can play" or "they can run it while I am away".
 *
 * Built from the same vocabulary the matrix edits, so the two cannot drift, and the matrix
 * is one switch away for the cases these three do not cover.
 */
const PERMISSION_PRESETS = [
  {
    id: 'view',
    label: 'View server',
    detail: viewerDetail,
    permissions: DEFAULT_SUBUSER_PERMISSIONS,
  },
  {
    id: 'run',
    label: 'Can run it',
    detail:
      'Control power, use the console, manage players, read schedules and download files and backups.',
    permissions: RUN_SUBUSER_PERMISSIONS,
  },
  {
    id: 'everything',
    label: 'Manage server',
    detail:
      'Also edit files and settings, reinstall, manage schedules and restore or delete backups.',
    permissions: SERVER_PERMISSIONS.filter((entry) => entry !== 'server.delete'),
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  detail: string;
  permissions: readonly ServerPermission[];
}>;

function samePermissions(a: readonly ServerPermission[], b: readonly ServerPermission[]): boolean {
  if (a.length !== b.length) return false;
  const held = new Set(a);
  return b.every((entry) => held.has(entry));
}

function PermissionPicker({
  value,
  onChange,
  idPrefix,
  label = 'Permissions',
  disabled = false,
  custom = false,
}: {
  value: readonly ServerPermission[];
  onChange: (permissions: ServerPermission[]) => void;
  idPrefix: string;
  label?: string;
  disabled?: boolean;
  custom?: boolean;
}) {
  const held = new Set(value);
  const matched = custom
    ? undefined
    : PERMISSION_PRESETS.find((preset) => samePermissions(preset.permissions, value))?.id;

  // Preserve grants introduced by newer servers instead of silently dropping them.
  if (value.some((permission) => !SERVER_PERMISSIONS.includes(permission))) {
    return (
      <p role="alert">Some permissions are unknown. Update Platter before editing this access.</p>
    );
  }
  const downloads = held.has('files.read')
    ? held.has('backups.read')
      ? 'Files and backups'
      : 'Files'
    : held.has('backups.read')
      ? 'Backups'
      : null;
  const warnings = [
    downloads && `${downloads} can be downloaded and may contain passwords and tokens.`,
    held.has('console.read') && 'Console logs may contain private messages and credentials.',
    held.has('console.write') && 'Commands can grant in-game administrator access.',
    held.has('players.read') && 'Player records include player history and banned IP addresses.',
  ]
    .filter(Boolean)
    .join(' ');

  function toggle(permission: ServerPermission, checked: boolean) {
    const next = new Set(held);
    if (checked) {
      next.add(permission);
      // Every other permission is meaningless without being able to see the server, so
      // ticking anything grants it rather than producing a silently broken invitation.
      next.add('server.view');
    } else {
      next.delete(permission);
    }
    onChange(SERVER_PERMISSIONS.filter((entry) => next.has(entry)));
  }

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-4 wrap-anywhere"
      inert={disabled}
      aria-describedby={warnings ? idPrefix + '-warnings' : undefined}
    >
      <legend
        id={idPrefix + '-legend'}
        tabIndex={-1}
        className="mb-2 text-subhead font-medium text-label"
      >
        {label}
      </legend>

      {/*
        Easy mode gets the presets — unless the grant on this person does not match one of
        them, in which case hiding the matrix would hide the only thing that can describe
        what they currently hold. A screen must never show somebody a set of options that
        excludes the state they are actually in.
      */}
      <EasyOnly className="flex flex-col gap-3">
        {matched === undefined ? (
          <p className="text-caption text-label-secondary">
            Custom access. Review each permission below.
          </p>
        ) : (
          <>
            <RadioGroup
              aria-label="What this person may do"
              className="flex flex-col gap-2"
              onValueChange={({ value: next }) => {
                const preset = PERMISSION_PRESETS.find((entry) => entry.id === next);
                if (preset) onChange([...preset.permissions]);
              }}
              value={matched}
            >
              {PERMISSION_PRESETS.map((preset) => (
                <RadioGroupItem
                  className="min-h-11 min-w-0 items-start gap-2.5"
                  onFocus={({ currentTarget, target }) => {
                    if (!target.matches(':focus-visible')) return;
                    const bounds = currentTarget.getBoundingClientRect();
                    if (bounds.bottom > window.innerHeight - 112 || bounds.top < 72)
                      currentTarget.scrollIntoView?.({ block: 'center' });
                  }}
                  key={preset.id}
                  value={preset.id}
                >
                  <span className="flex flex-col">
                    <span className="text-subhead font-medium text-label">{preset.label}</span>
                    <span className="text-caption text-label-secondary">{preset.detail}</span>
                  </span>
                </RadioGroupItem>
              ))}
            </RadioGroup>
            <AdvancedHint
              className="text-label-secondary [&_button]:min-h-11 [&_button]:max-w-full [&_button]:text-left"
              hidden="To choose permissions one at a time,"
            />
          </>
        )}
      </EasyOnly>

      <p
        id={idPrefix + '-warnings'}
        role="status"
        aria-atomic="true"
        className="max-w-prose text-subhead text-label empty:sr-only"
      >
        {warnings}
      </p>
      <AdvancedOnly className="contents" force={matched === undefined}>
        <div className="grid gap-5 sm:grid-cols-2">
          {PERMISSION_GROUPS.map((group) => (
            <div className="flex flex-col gap-2" key={group.title}>
              <div>
                <p className="text-subhead font-medium text-label">{group.title}</p>
                <p className="text-caption text-label-secondary">{group.blurb}</p>
              </div>
              <ul className="flex flex-col gap-2">
                {group.permissions.map((permission) => {
                  const id = `${idPrefix}-${permission.key}`;
                  return (
                    <li className="flex items-start gap-2.5" key={permission.key}>
                      <Checkbox
                        aria-label={`${group.title} ${permission.label}`}
                        aria-describedby={`${id}-detail`}
                        checked={held.has(permission.key)}
                        className="hit-target mt-0.5"
                        id={id}
                        onCheckedChange={({ checked }) => toggle(permission.key, checked === true)}
                      />
                      <div className="min-w-0">
                        <label className="text-footnote font-medium text-label" htmlFor={id}>
                          {permission.label}
                        </label>
                        <p className="text-caption text-label-secondary" id={`${id}-detail`}>
                          {permission.detail}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </AdvancedOnly>
    </fieldset>
  );
}

// =======================================================================================

function MaintenanceCard() {
  const { server, blueprint } = useServerScope();
  const reinstall = useReinstallServer(server.id);
  const [confirming, setConfirming] = useState(false);

  if (server.bedrockIssue) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className={SECTION_TITLE}>Reinstall unavailable</CardTitle>
        </CardHeader>
        <CardContent className="wrap-anywhere">
          {bedrockIssueMessages[server.bedrockIssue]}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Reinstall</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Button
          className={cn(ACTION, 'w-fit')}
          onClick={() => setConfirming(true)}
          size="lg"
          variant="outline"
        >
          <Reload aria-hidden />
          Reinstall {server.name}
        </Button>

        <AlertDialog onOpenChange={({ open }) => setConfirming(open)} open={confirming}>
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-sans text-title-3 font-semibold">
                Reinstall {server.name}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                The server is stopped and {blueprint?.name ?? 'the blueprint'}’s install script runs
                again from the top.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogBody className="flex flex-col gap-3 text-subhead text-label-secondary">
              <p>
                <strong className="font-medium text-label">Replaced:</strong> the server binary,
                launch scripts, and any file the blueprint marks as overwrite-on-install.
              </p>
              <p>
                <strong className="font-medium text-label">Kept:</strong> your world, your mods and
                plugins folder, and config files the blueprint only writes when missing.
              </p>
              <p>
                Take a backup first if you are not sure which side of that line a file falls on —
                this cannot be undone from here.
              </p>
            </AlertDialogBody>
            <AlertDialogFooter>
              <AlertDialogCancel className={ACTION}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className={ACTION}
                isLoading={reinstall.isPending}
                onClick={() =>
                  reinstall.mutate(undefined, {
                    onSuccess: () => {
                      setConfirming(false);
                      toast.create({
                        title: `Reinstalling ${server.name}`,
                        description: 'Watch the console for the install output.',
                        type: 'success',
                      });
                    },
                    onError: (cause: unknown) =>
                      toast.create({
                        title: 'Could not start the reinstall',
                        description: errorMessage(cause),
                        type: 'error',
                      }),
                  })
                }
                variant="destructive"
              >
                Reinstall it
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}

// =======================================================================================

function DangerCard() {
  const { server } = useServerScope();
  const navigate = useNavigate();
  const remove = useDeleteServer();

  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');

  useEffect(() => {
    if (!open) setTyped('');
  }, [open]);

  const matches = typed.trim() === server.name;

  return (
    <Card className="border-danger/30">
      <CardHeader>
        <CardTitle className={SECTION_TITLE}>Delete this server</CardTitle>
        <CardDescription>
          Removes the container, the data volume and every backup. There is no undo and no retention
          period.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button
          className={cn(
            ACTION,
            'h-auto min-h-11 w-fit max-w-full py-2 wrap-anywhere whitespace-normal',
          )}
          onClick={() => setOpen(true)}
          size="lg"
          variant="destructive"
        >
          <Trash aria-hidden />
          Delete {server.name}
        </Button>

        <AlertDialog onOpenChange={({ open: next }) => setOpen(next)} open={open}>
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle className="font-sans text-title-3 font-semibold wrap-anywhere">
                Delete {server.name}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                Its world data, its config, its mods and every backup are deleted from the node.
                Nothing is archived first.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogBody className="flex flex-col gap-4">
              <ul className="flex list-disc flex-col gap-1 ps-5 text-subhead text-label-secondary">
                <li>The container is stopped and removed.</li>
                <li>The data volume is destroyed, including the world.</li>
                <li>Every backup of this server is deleted with it.</li>
                <li>Its port allocation goes back to the node’s pool.</li>
              </ul>

              <Field>
                <FieldLabel>
                  Type <span className="font-mono wrap-anywhere text-label">{server.name}</span> to
                  confirm
                </FieldLabel>
                <Input
                  autoComplete="off"
                  className={cn(FIELD, 'font-mono')}
                  name="confirmName"
                  onChange={(event) => setTyped(event.target.value)}
                  placeholder={server.name}
                  value={typed}
                />
                <FieldHelper>Check the name carefully. Deletion is permanent.</FieldHelper>
              </Field>
            </AlertDialogBody>
            <AlertDialogFooter>
              <AlertDialogCancel className={ACTION}>Keep it</AlertDialogCancel>
              <Button
                aria-describedby={matches ? undefined : 'delete-confirm-hint'}
                className={cn(
                  ACTION,
                  'h-auto min-h-11 max-w-full py-2 wrap-anywhere whitespace-normal',
                )}
                disabled={!matches}
                isLoading={remove.isPending}
                onClick={() =>
                  remove.mutate(server.id, {
                    onSuccess: () => {
                      setOpen(false);
                      toast.create({ title: `${server.name} is being deleted`, type: 'success' });
                      void navigate('/servers');
                    },
                    onError: (cause: unknown) =>
                      toast.create({
                        title: 'Could not delete the server',
                        description: errorMessage(cause),
                        type: 'error',
                      }),
                  })
                }
                variant="destructive"
              >
                Delete this server
              </Button>
              {!matches ? (
                <span className="sr-only" id="delete-confirm-hint">
                  Type the server’s name exactly to enable this button.
                </span>
              ) : null}
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
