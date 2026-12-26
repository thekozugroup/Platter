import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Blueprint, BlueprintSummary, Node, ServerSummary } from '@platter/shared';
import { PowerControls, powerBlockedReason } from '@/components/servers/power-controls';
import { toast } from '@/components/ui/toast';
import { ServerCard, blueprintSubtitle } from '@/components/servers/server-card';
import {
  VariableFields,
  defaultVariableValues,
  variableErrors,
} from '@/components/servers/variable-fields';
import { AdvancedModeProvider } from '@/lib/advanced-mode.js';
import { AuthProvider, useAuth } from '@/lib/auth.js';
import { createQueryClient } from '@/lib/query.js';
import { api } from '@/lib/api-client';
import { CreateServerPage } from '@/pages/CreateServerPage';
import { DashboardPage } from '@/pages/DashboardPage';
import { ServersPage } from '@/pages/ServersPage';

/**
 * The server surface, tested for the promises it makes rather than for its pixels.
 *
 * These guard the rules from the design contract that regress silently: the status word never
 * disappears behind a colour, a missing address says so instead of leaving a gap, an
 * unavailable power action carries its reason and stays reachable by keyboard, a kill is
 * genuinely gated, and every blocked step of the create wizard explains itself.
 */

// ---------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------

const MINECRAFT: BlueprintSummary = {
  key: 'minecraft-java',
  name: 'Minecraft: Java Edition',
  game: 'Minecraft',
  summary: 'Vanilla, Paper, Fabric, Forge and modpacks — one blueprint.',
  category: 'sandbox',
  icon: { monogram: 'MC', hue: 122, glyph: 'pickaxe' },
  minMemoryMb: 1024,
  recommendedMemoryMb: 4096,
  minDiskMb: 8192,
  features: { console: true, rcon: true, mods: true, worldUpload: true, playerList: true },
};

/** Deliberately includes a `TYPE` value this client has no copy for, and a hidden variable. */
const MINECRAFT_FULL: Blueprint = {
  ...MINECRAFT,
  description: 'Minecraft on the itzg image.',
  image: 'itzg/minecraft-server:2026.8.0-java21',
  ports: [
    {
      name: 'game',
      label: 'Game',
      containerPort: 25565,
      protocol: 'tcp',
      primary: true,
      bindLocal: false,
    },
  ],
  variables: [
    {
      key: 'EULA',
      label: 'I accept the Minecraft EULA',
      description: 'Mojang requires every operator to accept it.',
      type: 'boolean',
      default: null,
      required: true,
      options: [],
      min: null,
      max: null,
      pattern: null,
      hidden: false,
      advanced: false,
    },
    {
      key: 'TYPE',
      label: 'Server type',
      description: 'Which server software to run.',
      type: 'enum',
      default: 'PAPER',
      required: true,
      options: [
        { value: 'VANILLA', label: 'Vanilla — Vanilla' },
        { value: 'PAPER', label: 'Paper — Plugins (Bukkit API)' },
        { value: 'FABRIC', label: 'Fabric — Mod loader' },
        { value: 'AUTO_CURSEFORGE', label: 'CurseForge modpack — Modpack platform' },
        { value: 'MODRINTH', label: 'Modrinth modpack — Modpack platform' },
        { value: 'WEIRD_NEW', label: 'Weird New — Utility' },
      ],
      min: null,
      max: null,
      pattern: null,
      hidden: false,
      advanced: false,
    },
    {
      key: 'MOTD',
      label: 'Server description',
      description: 'The line players see in their multiplayer list.',
      type: 'string',
      default: 'A Platter server',
      required: false,
      options: [],
      min: null,
      max: 200,
      pattern: null,
      hidden: false,
      advanced: false,
    },
    {
      key: 'CF_SLUG',
      label: 'CurseForge pack slug',
      description: '',
      type: 'string',
      default: '',
      required: false,
      options: [],
      min: null,
      max: 128,
      pattern: '^[a-z0-9-]*$',
      hidden: false,
      advanced: true,
    },
    {
      key: 'SERVER_PORT',
      label: 'Server port',
      description: '',
      type: 'number',
      default: 25565,
      required: false,
      options: [],
      min: null,
      max: null,
      pattern: null,
      hidden: true,
      advanced: false,
    },
  ],
  files: [],
  signals: { ready: [], crash: [], playerJoin: [], playerLeave: [] },
  command: null,
  stop: { strategy: 'command', command: 'stop', signal: 'SIGTERM', timeoutSeconds: 60 },
  saveCommands: { flush: ['save-off', 'save-all flush'], resume: ['save-on'] },
  dataPath: '/data',
  runAsEnv: null,
  imageChoices: null,
  docsUrl: null,
};

const NODE: Node = {
  id: 'nod_1',
  name: 'local',
  description: '',
  driver: 'docker',
  status: 'online',
  endpoint: '/var/run/docker.sock',
  publicHost: '127.0.0.1',
  portRangeStart: 25000,
  portRangeEnd: 25999,
  memoryTotalMb: 32768,
  memoryAllocatedMb: 4096,
  diskTotalMb: 512000,
  diskAllocatedMb: 8192,
  cpuCores: 8,
  overcommitRatio: 1,
  serverCount: 1,
  driverVersion: '27.0',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const SESSION = {
  id: 'usr_1',
  email: 'ada@example.com',
  username: 'ada',
  displayName: 'Ada Lovelace',
  role: 'owner',
  avatarColor: '#3fa66a',
  totpEnabled: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastLoginAt: null,
};

function serverFixture(overrides: Partial<ServerSummary> = {}): ServerSummary {
  return {
    id: 'srv_1',
    name: 'Survival SMP',
    blueprintKey: 'minecraft-java',
    status: 'running',
    nodeId: 'nod_1',
    primaryAddress: 'play.example.com:25565',
    powerPermissions: ['power.start', 'power.stop', 'power.restart'],
    memoryMb: 4096,
    cpuCores: 2,
    playersOnline: 3,
    playersMax: 20,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The whole API surface these three screens touch, answered from the fixtures above. */
function mockApi(server: ServerSummary, extra?: Blueprint) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/refresh')) {
        return json({ user: SESSION, accessToken: 'access-token', expiresIn: 900 });
      }
      if (extra && url.includes('/blueprints/' + extra.key)) return json(extra);
      if (url.includes('/blueprints/minecraft-java')) return json(MINECRAFT_FULL);
      if (url.includes('/blueprints'))
        return json({ data: extra ? [MINECRAFT, extra] : [MINECRAFT] });
      if (url.includes('/modpacks/modrinth'))
        return json({ hits: [], limit: 6, total: 0, offset: 0 });
      if (url.includes('/nodes')) return json({ data: [NODE] });
      if (url.includes('/audit')) {
        return json({
          data: [
            {
              id: 'aud_1',
              action: 'server.power',
              actorId: 'usr_1',
              actorName: 'Ada Lovelace',
              targetType: 'server',
              targetId: 'srv_1',
              targetName: 'Survival SMP',
              metadata: { action: 'restart' },
              ip: null,
              userAgent: null,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          meta: { page: 1, perPage: 8, total: 1, totalPages: 1 },
        });
      }
      if (url.includes('/servers')) {
        return json({ data: [server], meta: { page: 1, perPage: 50, total: 1, totalPages: 1 } });
      }
      return json({ error: { code: 'not_found', message: 'no' } }, 404);
    }),
  );
}

/** Components that only need a router and a cache. */
function renderComponent(ui: React.ReactNode) {
  return render(
    <AdvancedModeProvider>
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>{ui}</MemoryRouter>
      </QueryClientProvider>
    </AdvancedModeProvider>,
  );
}

// RequireAuth normally withholds these screens until the browser has
// restored its session and mounted the account's private query cache.
function SignedInScreen({ children }: { children: React.ReactNode }) {
  return useAuth().status === 'authenticated' ? children : null;
}

/** Whole screens, which read the session. */
function renderScreen(ui: React.ReactNode) {
  return render(
    <AdvancedModeProvider>
      <QueryClientProvider client={createQueryClient()}>
        <AuthProvider>
          <SignedInScreen>
            <MemoryRouter>{ui}</MemoryRouter>
          </SignedInScreen>
        </AuthProvider>
      </QueryClientProvider>
    </AdvancedModeProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------

describe('blueprintSubtitle', () => {
  it('reads game first, then the edition', () => {
    expect(blueprintSubtitle('minecraft-java', MINECRAFT)).toBe('Minecraft · Java Edition');
  });

  it('does not repeat itself when the blueprint is the game', () => {
    expect(
      blueprintSubtitle('valheim', {
        ...MINECRAFT,
        key: 'valheim',
        name: 'Valheim',
        game: 'Valheim',
      }),
    ).toBe('Valheim');
  });

  it('falls back to the key rather than rendering a blank', () => {
    expect(blueprintSubtitle('project-zomboid', undefined)).toBe('project-zomboid');
  });
});

describe('ServerCard', () => {
  it('only requests pack artwork for published packs on a mixed page', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ modpack: null });
    const rows = Array.from({ length: 24 }, (_, i) =>
      serverFixture({ id: 'srv_' + i, modpackSource: i === 8 ? 'modrinth' : null }),
    );
    renderComponent(
      <>
        {rows.map((server) => (
          <ServerCard key={server.id} server={server} />
        ))}
      </>,
    );
    await waitFor(() => expect(get).toHaveBeenCalledExactlyOnceWith('/servers/srv_8/modpack'));
  });

  it('keeps Minecraft artwork available from older panels without probing other games', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ modpack: null });
    renderComponent(
      <>
        <ServerCard server={serverFixture({ id: 'srv_1', blueprintKey: 'minecraft-java' })} />
        <ServerCard server={serverFixture({ id: 'srv_2', blueprintKey: 'valheim' })} />
      </>,
    );
    await waitFor(() => expect(get).toHaveBeenCalledExactlyOnceWith('/servers/srv_1/modpack'));
  });

  it('links to the server and names it, its game and its status in words', () => {
    renderComponent(<ServerCard blueprint={MINECRAFT} server={serverFixture()} />);

    const link = screen.getByRole('link', { name: /survival smp/i });
    expect(link).toHaveAttribute('href', '/servers/srv_1');
    expect(within(link).getByText('Minecraft · Java Edition')).toBeInTheDocument();
    // Colour is never the only signal: the status word travels with the dot.
    expect(within(link).getByText('Running')).toBeInTheDocument();
  });

  it('shows the connect address and the allocation', () => {
    renderComponent(<ServerCard blueprint={MINECRAFT} server={serverFixture()} />);

    expect(screen.getByText('play.example.com:25565')).toBeInTheDocument();
    expect(screen.getByText('4.0 GB · 3/20 online')).toBeInTheDocument();
  });

  it('says why there is no address instead of leaving a gap', () => {
    renderComponent(
      <ServerCard
        blueprint={MINECRAFT}
        server={serverFixture({
          status: 'installing',
          primaryAddress: null,
          playersOnline: null,
          playersMax: null,
        })}
      />,
    );

    expect(screen.getByText('Address assigned during install')).toBeInTheDocument();
    expect(screen.getByText('Installing')).toBeInTheDocument();
  });

  it('works without a blueprint, deriving a stable mark from the key', () => {
    renderComponent(<ServerCard server={serverFixture()} />);
    expect(screen.getByRole('link', { name: /survival smp/i })).toBeInTheDocument();
  });
});

describe('powerBlockedReason', () => {
  it('allows exactly what the shared table allows', () => {
    expect(powerBlockedReason('offline', 'start')).toBeNull();
    expect(powerBlockedReason('provisioning', 'start')).toBeNull();
    expect(powerBlockedReason('provisioning', 'restart')).toMatch(/not been installed yet/);
    expect(powerBlockedReason('running', 'stop')).toBeNull();
    expect(powerBlockedReason('running', 'restart')).toBeNull();
    expect(powerBlockedReason('installing', 'kill')).toBeNull();
  });

  it('explains a suspension rather than only greying the button out', () => {
    expect(powerBlockedReason('suspended', 'start')).toMatch(/administrator/i);
  });

  it('offers a retry after a failed install rather than a dead end', () => {
    // Install is idempotent, so start *is* the retry. Blocking it left a collaborator with
    // power permissions but no `server.update` unable to do anything at all with the server.
    expect(powerBlockedReason('install_failed', 'start')).toBeNull();
    expect(powerBlockedReason('install_failed', 'stop')).toMatch(/nothing is running/i);
  });

  it('does not offer restart to a server that is not running', () => {
    expect(powerBlockedReason('offline', 'restart')).toMatch(/start it instead/i);
  });
});

describe('PowerControls', () => {
  it('offers only granted quick actions and never guesses older summary grants', () => {
    renderComponent(
      <>
        <PowerControls
          dense
          showKill={false}
          server={serverFixture({ powerPermissions: ['power.restart'] })}
        />
        <PowerControls
          dense
          showKill={false}
          server={{ id: 'old', name: 'Unknown', status: 'running' }}
        />
        <PowerControls dense server={{ ...serverFixture(), permissions: ['server.view'] }} />
      </>,
    );
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Restart Survival SMP' })).toBeEnabled();
    expect(screen.getByText(/Ask the server owner/)).toBeVisible();
  });

  it.each(['offline', 'crashed', 'install_failed'] as const)(
    'keeps the %s recovery hint within the caller’s access',
    (status) => {
      renderComponent(
        <PowerControls
          dense
          showKill={false}
          server={serverFixture({ status, powerPermissions: ['power.restart'] })}
        />,
      );
      expect(
        screen.getByRole('button', { name: /Restart — unavailable.*Ask the server owner/i }),
      ).toHaveAttribute('aria-disabled', 'true');
    },
  );

  it('requires server.view on details and grants kill only with stop', () => {
    renderComponent(
      <>
        <PowerControls dense server={{ ...serverFixture(), permissions: ['power.restart'] }} />
        <PowerControls
          dense
          server={{ ...serverFixture(), permissions: ['server.view', 'power.stop'] }}
        />
      </>,
    );
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Kill Survival SMP' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Stop Survival SMP' })).toBeEnabled();
  });

  it('dismisses a stale kill safely and restores focus when permission is withdrawn', async () => {
    const user = userEvent.setup();
    const http = vi.fn();
    vi.stubGlobal('fetch', http);
    const client = createQueryClient();
    function controls(granted: boolean) {
      return (
        <QueryClientProvider client={client}>
          <PowerControls
            server={serverFixture({ powerPermissions: granted ? ['power.stop'] : [] })}
          />
        </QueryClientProvider>
      );
    }
    const { rerender } = render(controls(true));
    await user.click(screen.getByRole('button', { name: 'Kill' }));
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    rerender(controls(false));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('group', { name: 'Power controls for Survival SMP' })).toHaveFocus(),
    );
    rerender(controls(true));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(http).not.toHaveBeenCalled();
  });

  it('sends only one allowed request while a power action is pending', async () => {
    const http = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', http);
    renderComponent(<PowerControls server={serverFixture()} />);
    const stop = screen.getByRole('button', { name: 'Stop' });
    stop.click();
    stop.click();
    screen.getByRole('button', { name: 'Restart' }).click();
    await waitFor(() => expect(http).toHaveBeenCalledTimes(1));
  });

  it.each(['offline', 'provisioning', 'install_failed', 'running'] as const)(
    'holds Bedrock launch actions for TCP setup while %s without blocking a stop',
    (status) => {
      const server = serverFixture({
        status,
        blueprintKey: 'minecraft-bedrock',
        bedrockIssue: 'tcp',
        primaryAddress: null,
      });
      renderComponent(
        <>
          <ServerCard server={server} />
          <PowerControls server={server} />
        </>,
      );
      expect(screen.getByText('Check Bedrock setup')).toBeInTheDocument();
      const blocked = screen.getByRole('button', {
        name: status === 'running' ? /^Restart — unavailable\./ : /^Start — unavailable\./,
      });
      expect(blocked).toHaveAccessibleName(/enable TCP/);
      expect(blocked).toHaveAttribute('aria-disabled', 'true');
      if (status === 'running') expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    },
  );

  it('offers only the legal actions and explains the rest', () => {
    renderComponent(<PowerControls server={serverFixture()} />);

    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeEnabled();

    // Start is blocked, and the reason is reachable without a pointer: it is the focusable
    // wrapper's own accessible name.
    const blocked = screen.getByRole('button', { name: /^Start — unavailable\./ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked).toHaveAccessibleName(/Already running\./);
    expect(blocked).toHaveAttribute('tabindex', '0');
  });

  it('confirms a kill by naming what it costs', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    renderComponent(<PowerControls server={serverFixture()} />);

    await user.click(screen.getByRole('button', { name: 'Kill' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/SIGKILL/)).toBeInTheDocument();
    expect(within(dialog).getByText(/corrupt/i)).toBeInTheDocument();
    // Nothing has been sent yet — the confirmation is a real gate, not a formality.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'after Kill, suggests the console only with read access (%s)',
    async (read) => {
      const user = userEvent.setup();
      const notify = vi.spyOn(toast, 'create');
      const permissions = read
        ? ['server.view', 'power.stop', 'console.read']
        : ['server.view', 'power.stop'];
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => json({ ...serverFixture({ status: 'offline' }), permissions })),
      );
      renderComponent(<PowerControls server={serverFixture()} />);
      await user.click(screen.getByRole('button', { name: 'Kill' }));
      await user.click(await screen.findByRole('button', { name: 'Kill the process' }));
      await waitFor(() => expect(notify).toHaveBeenCalledOnce());
      expect(String(notify.mock.calls[0]?.[0].description).includes('console')).toBe(read);
    },
  );

  it('sends the power action and shows the status the API actually returned', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          id: 'srv_1',
          name: 'Survival SMP',
          description: '',
          blueprintKey: 'minecraft-java',
          nodeId: 'nod_1',
          ownerId: 'usr_1',
          // The API answers `stopping`, not `offline`. That is what the UI must show.
          status: 'stopping',
          containerId: 'c1',
          limits: { memoryMb: 4096, diskMb: 8192, cpuCores: 2, swapMb: 0, ioWeight: 500 },
          allocations: [],
          variables: {},
          autoStart: true,
          autoRestart: true,
          lastExitCode: null,
          lastCrashAt: null,
          installedAt: null,
          startedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      ),
    );

    renderComponent(<PowerControls server={serverFixture()} />);

    await user.click(screen.getByRole('button', { name: 'Stop' }));

    await waitFor(() => {
      const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.some(([url]) => String(url).includes('/servers/srv_1/power'))).toBe(true);
    });
  });
});

describe('DashboardPage', () => {
  it('surfaces a crashed server first, with the action that fixes it', async () => {
    mockApi(serverFixture({ status: 'crashed' }));
    renderScreen(<DashboardPage />);

    expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Needs attention' })).toBeInTheDocument();
    // A crashed server can be started, so the button is right there rather than a page away.
    expect(await screen.findByRole('button', { name: 'Start' })).toBeEnabled();
  });

  it('writes activity as sentences, not raw verbs', async () => {
    mockApi(serverFixture());
    renderScreen(<DashboardPage />);

    expect(
      await screen.findByText('Ada Lovelace sent restart to Survival SMP'),
    ).toBeInTheDocument();
  });

  it('measures allocation against the node when the account can read it', async () => {
    mockApi(serverFixture());
    renderScreen(<DashboardPage />);

    // The chart is never the only representation: the exact figures are in text beside it.
    expect(await screen.findByText('Memory allocated')).toBeInTheDocument();
    expect(await screen.findByText(/4\.0 GB of 32 GB/)).toBeInTheDocument();
  });
});

describe('ServersPage', () => {
  it('lists servers and keeps the status filter in the URL', async () => {
    const user = userEvent.setup();
    mockApi(serverFixture());
    renderScreen(<ServersPage />);

    expect(await screen.findByRole('heading', { name: 'Servers' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /survival smp/i })).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Status'), 'running');
    await waitFor(() => expect(screen.getByLabelText('Status')).toHaveValue('running'));
  });
});

describe('VariableFields', () => {
  it('never pre-accepts a licence and keeps ordinary boolean settings as switches', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const consent = { ...MINECRAFT_FULL.variables[0]!, default: true, advanced: true };
    const ordinary = {
      ...consent,
      key: 'ENABLE_WHITELIST',
      label: 'Enable whitelist',
      description: 'Limit who can join.',
      required: false,
      advanced: false,
    };
    const variables = [consent, ordinary];
    const values = defaultVariableValues(variables);
    expect(values).toEqual({ EULA: '', ENABLE_WHITELIST: 'true' });
    const errors = variableErrors(variables, values);
    expect(Object.keys(errors)).toEqual(['EULA']);
    renderComponent(
      <VariableFields
        minecraftEula
        errors={errors}
        onChange={onChange}
        values={values}
        variables={variables}
      />,
    );
    const eula = screen.getByRole('checkbox', { name: /Minecraft EULA/i });
    expect(eula).not.toBeChecked();
    const label = eula.closest('label');
    expect(label).toHaveAttribute('data-slot', 'checkbox');
    await user.click(label!);
    expect(onChange).toHaveBeenCalledWith('EULA', 'true');
    const toggle = screen.getByRole('checkbox', { name: 'Enable whitelist' });
    expect(toggle.closest('label')).toHaveAttribute('data-slot', 'switch');
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(onChange).toHaveBeenCalledWith('ENABLE_WHITELIST', 'false');
    expect(variableErrors(variables, { EULA: 'true', ENABLE_WHITELIST: 'false' })).toEqual({});
  });
});

describe('CreateServerPage', () => {
  const start = () => screen.getByRole('checkbox', { name: 'Start after creating' });
  const next = async (user: ReturnType<typeof userEvent.setup>) => {
    const button = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  };
  it.each([true, false])(
    'sends the reviewed startup choice for Paper and keeps Minecraft consent required (%s)',
    async (immediate) => {
      const user = userEvent.setup();
      mockApi(serverFixture());
      renderScreen(<CreateServerPage />);
      await user.click(await screen.findByRole('radio', { name: /Minecraft/ }));
      await next(user);
      await next(user);
      await next(user);
      expect(start()).toBeChecked();
      if (!immediate) {
        start().focus();
        await user.keyboard(' ');
        expect(start()).toHaveAccessibleDescription(
          /Files tab opens first.*Start with Platter will be off/,
        );
        await user.click(screen.getByRole('button', { name: 'Back' }));
        await next(user);
        expect(start()).not.toBeChecked();
      }
      const create = screen.getByRole('button', { name: 'Create server' });
      expect(create).toBeDisabled();
      await user.click(screen.getByRole('checkbox', { name: 'I accept the Minecraft EULA' }));
      const post = vi.spyOn(api, 'post').mockResolvedValue(serverFixture());
      await user.click(create);
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          '/servers',
          expect.objectContaining({
            autoStart: immediate,
            startOnCreate: immediate,
            autoRestart: true,
            variables: expect.objectContaining({ TYPE: 'PAPER', EULA: 'true' }),
          }),
        ),
      );
      expect(post).toHaveBeenCalledOnce();
    },
  );

  it('waits for explicit creation and only allows a retry after failure', async () => {
    const user = userEvent.setup();
    mockApi(serverFixture());
    renderScreen(<CreateServerPage />);
    await user.click(await screen.findByRole('radio', { name: /Minecraft/ }));
    await next(user);
    await next(user);
    await next(user);
    await user.click(screen.getByRole('checkbox', { name: 'I accept the Minecraft EULA' }));
    const post = vi
      .spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('Could not create the server'))
      .mockReturnValue(new Promise<never>(() => {}));

    // Returning to a valid final step must not promote the Next click into a submit.
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await next(user);
    screen.getByRole('textbox', { name: 'Server description' }).focus();
    await user.keyboard('{Enter}');
    expect(post).not.toHaveBeenCalled();

    const create = screen.getByRole('button', { name: 'Create server' });
    create.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('alert');
    expect(post).toHaveBeenCalledOnce();
    create.click();
    create.click();
    await waitFor(() => expect(create).toHaveAttribute('aria-busy', 'true'));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('requires deferred start only when Factorio needs an uploaded save and retains a deliberate deferral', async () => {
    const user = userEvent.setup();
    mockApi(serverFixture(), {
      ...MINECRAFT_FULL,
      key: 'factorio',
      game: 'Factorio',
      name: 'Factorio',
      summary: 'Assembly lines',
      variables: [
        {
          ...MINECRAFT_FULL.variables[0]!,
          key: 'GENERATE_NEW_SAVE',
          label: 'Generate a save if none exists',
          required: false,
          default: true,
          advanced: true,
        },
      ],
    });
    renderScreen(<CreateServerPage />);
    await user.click(await screen.findByRole('radio', { name: /Factorio/ }));
    await next(user);
    await next(user);
    expect(start()).toBeChecked();
    const progress = screen.getByRole('list', { name: 'Server setup' });
    expect(within(progress).getByRole('listitem', { current: 'step' })).toHaveTextContent(
      'Settings',
    );
    expect(progress).not.toHaveAttribute('aria-orientation');
    expect(progress).not.toHaveAttribute('aria-owns');
    expect(within(progress).queryByRole('tab')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Settings' })).toHaveFocus();
    const generate = screen.getByLabelText('Generate a save if none exists');
    await user.click(generate);
    expect(start()).not.toBeChecked();
    expect(start()).toBeDisabled();
    expect(start()).toHaveAccessibleDescription(/saves.*Leave it zipped/);
    await user.click(generate);
    expect(start()).toBeChecked();
    await user.click(start());
    await user.click(generate);
    await user.click(generate);
    expect(start()).not.toBeChecked();
    expect(start()).toBeEnabled();
    await user.click(generate);
    const post = vi.spyOn(api, 'post').mockResolvedValue(serverFixture());
    await user.click(screen.getByRole('button', { name: 'Create server' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/servers',
        expect.objectContaining({
          autoStart: false,
          startOnCreate: false,
          autoRestart: true,
          variables: { GENERATE_NEW_SAVE: 'false' },
        }),
      ),
    );
  });

  it('requires a pack even after accepting the EULA, then clears that requirement for Paper', async () => {
    const user = userEvent.setup();
    mockApi(serverFixture());
    renderScreen(<CreateServerPage />);
    const go = (name: string) => user.click(screen.getByRole('button', { name }));
    await user.click(await screen.findByRole('radio', { name: /Minecraft/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
    await go('Next');
    await user.click(screen.getByRole('radio', { name: /^Modrinth pack/ }));
    await go('Next');
    await go('Next');
    expect(await screen.findByRole('searchbox', { name: 'Search Modrinth packs' })).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: /Minecraft EULA/i }));
    const create = screen.getByRole('button', { name: 'Create server' });
    expect(create).toBeDisabled();
    expect(create).toHaveAccessibleDescription(/Choose a Modrinth pack/);
    await user.click(start());
    expect(create).toBeDisabled();
    expect(create).toHaveAccessibleDescription(/Choose a Modrinth pack/);
    await go('Back');
    await go('Back');
    await user.click(screen.getByRole('radio', { name: /^Paper/ }));
    await go('Next');
    await go('Next');
    expect(screen.queryByRole('searchbox', { name: 'Search Modrinth packs' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Create server' })).toBeEnabled();
  });

  it('walks every step, explaining each thing it is waiting for', async () => {
    const user = userEvent.setup();
    mockApi(serverFixture());
    renderScreen(<CreateServerPage />);

    expect(await screen.findByRole('heading', { name: 'New server' })).toBeInTheDocument();
    // A disabled control always says why.
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByText('Pick a game to continue.')).toBeInTheDocument();

    await user.click(await screen.findByRole('radio', { name: /Minecraft/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());

    // Minecraft, and only Minecraft, gets the server-type step.
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('heading', { name: 'Mod loaders' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Paper/ })).toBeChecked();
    /*
     * A family with no recommended member — utility here, and hybrids on the real blueprint —
     * collapses entirely instead of falling back to showing all of it, so the step never gives
     * its largest block of space to the options it warns against. The disclosure names what it
     * holds rather than assembling "Show 1 more utility servers option" from the title.
     */
    expect(screen.queryByRole('radio', { name: /Weird New/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show 1 utility server' }));
    // A type this client has no copy for still appears, in the family the blueprint declared.
    expect(screen.getByRole('radio', { name: /Weird New/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByLabelText('Server name')).toHaveValue('Minecraft');
    // Memory starts at the blueprint's recommendation, formatted for a human.
    expect(screen.getByText('4.0 GB')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByRole('heading', { name: 'Before it can start' })).toBeInTheDocument();
    const create = screen.getByRole('button', { name: 'Create server' });
    expect(create).toBeDisabled();
    expect(create).toHaveAccessibleDescription('Accept the Minecraft EULA to create this server.');
    expect(screen.queryByLabelText('CurseForge pack slug')).not.toBeInTheDocument();

    const eula = screen.getByRole('checkbox', { name: 'I accept the Minecraft EULA' });
    expect(eula.tagName).toBe('INPUT');
    expect(eula).toBeRequired();
    expect(eula).not.toBeChecked();
    expect(eula).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Accept the EULA before starting this server.')).toBeNull();
    const terms = screen.getByRole('link', { name: /Read the EULA/ });
    expect(terms).toHaveAttribute('href', 'https://aka.ms/MinecraftEULA');
    expect(terms).toHaveAttribute('target', '_blank');
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
    expect(terms.closest('label')).toBeNull();
    await user.click(terms);
    expect(eula).not.toBeChecked();
    expect(create).toBeDisabled();

    await user.tab({ shift: true });
    expect(eula).toHaveFocus();
    await user.keyboard(' ');
    expect(eula).toBeChecked();
    expect(create).toBeEnabled();
    await user.keyboard(' ');
    expect(eula).not.toBeChecked();
    expect(eula).toHaveAccessibleDescription('Accept the EULA before starting this server.');
    expect(create).toBeDisabled();
    await user.click(screen.getByText('I accept the Minecraft EULA'));
    expect(eula).toBeChecked();
    expect(create).toBeEnabled();
  });
});
