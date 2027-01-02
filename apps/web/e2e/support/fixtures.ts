import { createHash, randomUUID } from 'node:crypto';
import { minecraftSave } from '../../../../scripts/fixtures/minecraft-save.mjs';
import type { Backup, Server, ServerPermission } from '@platter/shared';
import {
  expect,
  request as playwrightRequest,
  test as base,
  type APIRequestContext,
  type Locator,
  type Page,
} from '@playwright/test';

/**
 * Shared ground for the end-to-end suite.
 *
 * Two things here are load-bearing and worth reading before adding a spec.
 *
 * **One owner sign-in per worker.** Login and refresh have separate
 * per-address limits. A suite that signs the owner in for each test starts
 * failing on 429 somewhere in the middle — a failure that looks like a product bug and is
 * not. So the signed-in page is a *worker* fixture: it is created once, and every spec in
 * the worker drives it. That is also what a person does. They sign in once and then use the
 * app, navigating by clicking rather than by retyping URLs, and the specs do the same:
 * `page.goto` costs a full document load and one refresh against that budget, a click costs
 * neither.
 *
 * **Nothing is left behind.** A spec creates the servers it needs and deletes them in its own
 * `afterAll`, through `platter` rather than through the UI, so the cleanup still happens when
 * the spec failed half way. That is not tidiness: the run's node has 16 GB and the Minecraft
 * blueprint asks for 4 GB, so four abandoned servers make the next spec fail on capacity —
 * with an error about memory that has nothing to do with what actually broke.
 */

/**
 * Where the client is. Kept in step with `playwright.config.ts` through the same two
 * variables, so overriding the port in one place does not leave `PlatterApi` talking to a
 * different stack than the browser is.
 */
export const WEB_URL =
  process.env['E2E_WEB_URL'] ?? `http://127.0.0.1:${process.env['E2E_WEB_PORT'] ?? 5199}`;

/**
 * The account the `first-run` spec creates and every other spec signs in as.
 *
 * The install starts with no owner at all (see `support/start-api.mjs`), because a first-run
 * journey is only a journey on an install that has never been set up. Creating that account
 * is therefore a declared project dependency, not data one spec happens to leave lying
 * around for another: see `projects` in `playwright.config.ts`.
 */
export const OWNER = {
  displayName: 'Robin Ellis',
  username: 'robin',
  email: 'robin@platter.test',
  /** Twelve characters minimum, and not on the API's weak list (`passwordSchema`). */
  password: 'kettle-harbour-slate-92',
} as const;

// ---------------------------------------------------------------------------------------
// Interacting with the real controls
// ---------------------------------------------------------------------------------------

/**
 * Chooses a card-shaped radio or flips a switch, by clicking the thing a person clicks.
 *
 * Ark renders these as a real `<input>` inside a `<label>` that covers it, so Playwright's
 * `check()` refuses: the input is the accessible element but the label is what receives the
 * pointer. Clicking the label is both what actually happens in the product and the only
 * hit-testable target — and the assertion afterwards is still on the input's checked state,
 * which is the semantics, not the markup.
 */
export async function choose(control: Locator): Promise<void> {
  await control.locator('xpath=ancestor::label[1]').click();
  await expect(control).toBeChecked();
}

/** Exercise the browser's native handoff and verify every byte. Neither
 * the grant nor a bearer credential may be part of the download URL. */
export async function expectNativeDownload(
  page: Page,
  start: () => Promise<void>,
  expectedDigest: string,
) {
  const original = page.url();
  const [download, consume] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith('/downloads/consume'),
    ),
    start(),
  ]);
  expect(consume.method()).toBe('POST');
  expect(consume.url()).toBe(new URL('/api/v1/downloads/consume', original).href);
  expect(consume.headers().authorization).toBeUndefined();
  expect(download.url()).toBe(consume.url());
  const digest = createHash('sha256');
  for await (const chunk of await download.createReadStream()) digest.update(chunk);
  expect(await download.failure()).toBeNull();
  expect(digest.digest('hex')).toBe(expectedDigest);
  expect(page.url()).toBe(original);
  return download.suggestedFilename();
}

/** Reads the value out of a `CopyField`, which is a labelled group around a `<code>`. */
export function copyFieldValue(page: Page, label: string): Locator {
  return page.getByRole('group', { name: label }).locator('code').first();
}

/**
 * Signs in and waits for the dashboard, so a caller never races the silent refresh.
 *
 * Used by the desktop owner and by specs that exercise member sign-in.
 */
export async function signIn(
  page: Page,
  credentials: { email: string; password: string } = OWNER,
): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(credentials.email);
  await page.getByLabel('Password', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
}

// ---------------------------------------------------------------------------------------
// The API, as an agent or an operator's script would use it
// ---------------------------------------------------------------------------------------

export interface InstalledMod {
  title: string;
  target: string;
  filename: string;
}

/**
 * A thin authenticated client for the setup and teardown a spec cannot reasonably do through
 * the UI: raising a proposal the way an MCP agent does, and guaranteeing a server is gone
 * even when the spec that created it failed half way.
 *
 * A separate request can also verify things the screen cannot prove on its own,
 * like whether a staged version has been persisted.
 */
export class PlatterApi {
  private constructor(
    private readonly http: APIRequestContext,
    private readonly token: string,
  ) {}

  static async signIn(): Promise<PlatterApi> {
    const http = await playwrightRequest.newContext({ baseURL: WEB_URL });
    const response = await http.post('/api/v1/auth/login', {
      data: { email: OWNER.email, password: OWNER.password },
    });
    if (!response.ok()) {
      throw new Error(`API sign-in failed: ${response.status()} ${await response.text()}`);
    }
    const body = (await response.json()) as { accessToken: string };
    return new PlatterApi(http, body.accessToken);
  }

  private transferred = false;

  /** Give one isolated browser the worker's rotating cookie in memory.
   * The API helper only uses its bearer token. Never replay the original
   * refresh cookie into a second browser after rotation. */
  async transferSession(page: Page): Promise<void> {
    if (this.transferred) throw new Error('This worker already transferred its browser session.');
    this.transferred = true;
    const { cookies } = await this.http.storageState();
    if (!cookies.some((cookie) => cookie.httpOnly))
      throw new Error('No browser session after API sign-in.');
    await page.context().addCookies(cookies);
  }

  private get headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }

  async dispose(): Promise<void> {
    await this.http.dispose();
  }

  /**
   * A Paper server, for the specs whose subject is not the create wizard.
   *
   * `server-lifecycle.spec.ts` owns proving that a person can make one of these by hand;
   * everywhere else, spending ninety seconds and a screenful of clicks to arrive at the same
   * row would test the wizard twice and the actual subject once.
   */
  async createPaperServer(name: string): Promise<string> {
    const response = await this.http.post('/api/v1/servers', {
      headers: this.headers,
      data: {
        name,
        description: '',
        blueprintKey: 'minecraft-java',
        limits: { memoryMb: 4096, cpuCores: 2, diskMb: 10_240 },
        variables: { TYPE: 'PAPER', VERSION: 'LATEST', EULA: 'true' },
        ports: {},
        autoStart: false,
        autoRestart: false,
        startOnCreate: false,
      },
    });
    if (!response.ok()) {
      throw new Error(`create server failed: ${response.status()} ${await response.text()}`);
    }
    return ((await response.json()) as { id: string }).id;
  }

  async createPackServer(name: string, version: 'Trail100' | 'Trail105' | 'Trail110') {
    const response = await this.http.post('/api/v1/servers', {
      headers: this.headers,
      data: {
        name,
        blueprintKey: 'minecraft-java',
        limits: { memoryMb: 4096, cpuCores: 2, diskMb: 10_240 },
        variables: {
          TYPE: 'MODRINTH',
          EULA: 'true',
          MODRINTH_MODPACK: 'PltrPack',
          MODRINTH_VERSION: version,
          MODRINTH_LOADER: 'fabric',
          VERSION: '26.1.1',
          JAVA_VERSION: '25',
        },
        autoStart: false,
        autoRestart: false,
        startOnCreate: false,
      },
    });
    if (!response.ok())
      throw new Error(`create pack failed: ${response.status()} ${await response.text()}`);
    return ((await response.json()) as { id: string }).id;
  }

  async createMember() {
    const username = 'player' + randomUUID().slice(0, 8);
    const email = username + '@platter.test';
    const password = randomUUID() + 'Q2!';
    const response = await this.http.post('/api/v1/users', {
      headers: this.headers,
      data: { username, email, password, displayName: 'Server viewer' },
    });
    if (!response.ok()) throw new Error('Create member failed with status ' + response.status());
    const { id } = (await response.json()) as { id: string };
    return {
      email,
      password,
      remove: async () => {
        const deleted = await this.http.delete('/api/v1/users/' + id, { headers: this.headers });
        if (!deleted.ok()) throw new Error('Remove member failed with status ' + deleted.status());
      },
    };
  }

  /** An edit from a separate owner session while a permission form is open. */
  async setGrant(serverId: string, grantId: string, permissions: readonly ServerPermission[]) {
    const response = await this.http.patch('/api/v1/servers/' + serverId + '/subusers/' + grantId, {
      headers: this.headers,
      data: { permissions },
    });
    if (!response.ok()) throw new Error('Grant change failed with status ' + response.status());
  }

  /** An offline fixture with a real masked password and a player list. */
  async createValheim(): Promise<string> {
    const response = await this.http.post('/api/v1/servers', {
      headers: this.headers,
      data: {
        name: 'Fjord ' + Date.now().toString(36),
        blueprintKey: 'valheim',
        limits: { memoryMb: 4096, cpuCores: 2, diskMb: 10240 },
        variables: {
          SERVER_NAME: 'North shore',
          SERVER_PASS: randomUUID(),
          ADMINLIST_IDS: '00000000000000042',
        },
        autoStart: false,
        autoRestart: false,
        startOnCreate: false,
      },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as Server).id;
  }

  async inviteEditor(serverId: string, email: string) {
    const response = await this.http.post('/api/v1/servers/' + serverId + '/subusers', {
      headers: this.headers,
      data: { email, permissions: ['server.view', 'server.update'] },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  async changeGameSettings(serverId: string, variables: Record<string, string>) {
    const response = await this.http.patch('/api/v1/servers/' + serverId, {
      headers: this.headers,
      data: { variables },
    });
    expect(response.status()).toBe(200);
    return (await response.json()) as Server;
  }

  async setPower(serverId: string, action: 'start' | 'stop') {
    const response = await this.http.post('/api/v1/servers/' + serverId + '/power', {
      headers: this.headers,
      data: { action },
    });
    expect(response.status()).toBe(200);
    return (await response.json()) as Server;
  }

  /** Start with a pre-TCP release so the test can opt into LATEST separately. */
  async createLegacyBedrock(): Promise<string> {
    const response = await this.http.post('/api/v1/servers', {
      headers: this.headers,
      data: {
        name: 'Legacy Bedrock ' + Date.now().toString(36),
        blueprintKey: 'minecraft-bedrock',
        limits: { memoryMb: 2048, cpuCores: 1, diskMb: 4096 },
        variables: { VERSION: '1.20.60.04', EULA: 'false' },
        startOnCreate: false,
        autoStart: false,
        autoRestart: false,
      },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as Server).id;
  }

  async createFactory(): Promise<string> {
    const response = await this.http.post('/api/v1/servers', {
      headers: this.headers,
      data: {
        name: 'Network test ' + Date.now().toString(36),
        blueprintKey: 'satisfactory',
        limits: { memoryMb: 8192, cpuCores: 2, diskMb: 25600 },
        autoStart: false,
        autoRestart: false,
        startOnCreate: false,
      },
    });
    if (!response.ok()) throw new Error(`Could not create test factory (${response.status()})`);
    return ((await response.json()) as Server).id;
  }

  async writeNote(serverId: string, content: string, path = 'travel-notes.txt') {
    const response = await this.http.put(`/api/v1/servers/${serverId}/files/content`, {
      headers: this.headers,
      data: { path, content },
    });
    expect(response.ok(), 'write a small world note').toBe(true);
  }

  async readNote(serverId: string, path = 'travel-notes.txt') {
    const response = await this.http.get(`/api/v1/servers/${serverId}/files/content`, {
      headers: this.headers,
      params: { path },
    });
    expect(response.ok(), 'read the restored note').toBe(true);
    return ((await response.json()) as { content: string }).content;
  }

  async uploadSaveRecord(serverId: string, label: string) {
    const files = '/api/v1/servers/' + serverId + '/files';
    const folder = await this.http.post(files + '/directories', {
      headers: this.headers,
      data: { path: 'world' },
    });
    expect(folder.ok(), 'create a synthetic primary world').toBe(true);
    const result = await this.http.post(files + '/upload', {
      headers: this.headers,
      params: { path: 'world', createOnly: 'true' },
      multipart: {
        file: {
          name: 'level.dat',
          mimeType: 'application/octet-stream',
          buffer: minecraftSave(label),
        },
      },
    });
    expect(result.status()).toBe(201);
  }

  async editPackConfig(serverId: string) {
    const folder = await this.http.post(`/api/v1/servers/${serverId}/files/directories`, {
      headers: this.headers,
      data: { path: 'config' },
    });
    expect(folder.status()).toBe(201);
    // Same size as both releases' effective server overrides.
    await this.writeNote(serverId, 'trails = 9', 'config/trails.toml');
  }

  /** Two text fixtures for the original index. No game or JAR ever runs. */
  async stageModSamples(serverId: string) {
    const folder = await this.http.post(`/api/v1/servers/${serverId}/files/directories`, {
      headers: this.headers,
      data: { path: 'mods' },
    });
    expect(folder.status()).toBe(201);
    await this.writeNote(serverId, 'bridges', 'mods/rope-bridges.jar');
    // Same length as the release ID in the stub. Only a digest check detects it.
    await this.writeNote(serverId, 'modified', 'mods/climbing-tools.jar');
  }

  async addUpgradeFile(serverId: string) {
    await this.writeNote(serverId, 'New version only', 'mods/new-version.jar');
  }

  async expectUpgradeFile(serverId: string, present: boolean) {
    const response = await this.http.get(`/api/v1/servers/${serverId}/files/content`, {
      headers: this.headers,
      params: { path: 'mods/new-version.jar' },
    });
    expect(response.status()).toBe(present ? 200 : 404);
    if (present) expect(await response.json()).toMatchObject({ content: 'New version only' });
  }

  async verifySingleBackup(serverId: string) {
    const path = `/api/v1/servers/${serverId}/backups`;
    const list = await this.http.get(path, { headers: this.headers });
    expect(list.ok()).toBe(true);
    const { data } = (await list.json()) as { data: Backup[] };
    expect(data).toHaveLength(1);
    const backup = data[0]!;
    expect(backup.status).toBe('completed');
    const archive = await this.http.get(`${path}/${backup.id}/download`, { headers: this.headers });
    expect(archive.ok()).toBe(true);
    expect(archive.headers()['content-length']).toBe(String(backup.sizeBytes));
    expect(archive.headers()['cache-control']).toContain('no-store');
    const bytes = await archive.body();
    expect(bytes.length).toBe(backup.sizeBytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(digest).toBe(backup.checksum);
    return { id: backup.id, digest, size: bytes.length };
  }

  /** A separate authenticated request proves a staged pin reached storage. */
  async server(serverId: string): Promise<Server> {
    const response = await this.http.get(`/api/v1/servers/${serverId}`, {
      headers: this.headers,
    });
    if (!response.ok()) {
      throw new Error(`get server failed: ${response.status()} ${await response.text()}`);
    }
    return (await response.json()) as Server;
  }

  /**
   * The host the primary allocation binds — `0.0.0.0` in every normal deployment.
   *
   * Exists so the lifecycle spec can prove its own address assertion is not vacuous: a
   * "never shows a bind address" check is worth nothing unless there really is a bind
   * address in the record the screen was built from.
   */
  async primaryBindHost(serverId: string): Promise<string> {
    const body = await this.server(serverId);
    const primary = body.allocations.find((allocation) => allocation.primary);
    if (!primary) throw new Error('server has no primary allocation');
    return primary.hostIp;
  }

  /** Best effort: a server that is already gone is the outcome we wanted. */
  async deleteServer(serverId: string): Promise<void> {
    await this.http.delete(`/api/v1/servers/${serverId}?deleteBackups=true`, {
      headers: this.headers,
    });
  }

  /** What is actually on disk. The proposal journey's real question. */
  async installedMods(serverId: string): Promise<InstalledMod[]> {
    const response = await this.http.get(`/api/v1/servers/${serverId}/mods/installed`, {
      headers: this.headers,
    });
    if (!response.ok()) {
      throw new Error(`installed mods failed: ${response.status()} ${await response.text()}`);
    }
    const body = (await response.json()) as { data: InstalledMod[] };
    return body.data;
  }

  /**
   * Raises a proposal exactly as `propose_mod` over MCP does — the API has no other way in,
   * and no way at all to install without a human approval.
   */
  async proposeMod(
    serverId: string,
    input: { source: 'modrinth' | 'curseforge'; project: string; rationale: string },
  ): Promise<{ id: string; title: string; versionNumber: string }> {
    const response = await this.http.post(`/api/v1/servers/${serverId}/proposals`, {
      headers: this.headers,
      data: input,
    });
    if (!response.ok()) {
      throw new Error(`propose failed: ${response.status()} ${await response.text()}`);
    }
    return (await response.json()) as { id: string; title: string; versionNumber: string };
  }
}

// ---------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------

interface WorkerFixtures {
  /** Signed in once for the whole worker. Use `owner` in specs, not this. */
  ownerSession: Page;
  platter: PlatterApi;
}

interface TestFixtures {
  /** The signed-in page, with a screenshot attached to the report if the test fails. */
  owner: Page;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  /*
   * The `use` callback is named `run` throughout. Playwright does not care what it is
   * called, and `use(...)` inside a plain arrow function reads to `react-hooks/rules-of-hooks`
   * as a React hook called outside a component — a lint failure with nothing behind it.
   */
  ownerSession: [
    async ({ browser, platter }, run, workerInfo) => {
      const { viewport, isMobile, hasTouch, userAgent, deviceScaleFactor } = workerInfo.project.use;
      const context = await browser.newContext({
        baseURL: WEB_URL,
        viewport,
        isMobile,
        hasTouch,
        userAgent,
        deviceScaleFactor,
      });
      const page = await context.newPage();
      if (isMobile) await platter.transferSession(page);
      else await signIn(page);
      await run(page);
      await context.close();
    },
    { scope: 'worker' },
  ],

  platter: [
    // Playwright insists the first parameter is a destructuring pattern even when a fixture
    // depends on nothing, which is the one case `no-empty-pattern` exists to catch.
    // eslint-disable-next-line no-empty-pattern
    async ({}, run) => {
      const api = await PlatterApi.signIn();
      await run(api);
      await api.dispose();
    },
    { scope: 'worker' },
  ],

  owner: async ({ ownerSession }, run, testInfo) => {
    /*
     * Whatever the previous test left on screen is what this one starts with, because the
     * page is worker-scoped. An open sheet is the case that bites: its overlay swallows the
     * next spec's first click, and the spec fails somewhere unrelated to what it is testing.
     *
     * `mod-proposal.spec.ts` ends with one open deliberately — it stops at the Add button
     * rather than pressing it — so whether the following spec's first click landed depended
     * on whether that describe's cleanup happened to redirect the page first. That is a
     * race, and it behaved like one: green in CI and red locally on the same commit.
     *
     * Closing here rather than in the spec that opens it, because the hazard belongs to the
     * shared page, not to any one test — the next spec to leave something open should not
     * have to rediscover this.
     */
    const overlay = ownerSession.getByRole('dialog').or(ownerSession.getByRole('alertdialog'));
    if (
      await overlay
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await ownerSession.keyboard.press('Escape');
      await overlay
        .first()
        .waitFor({ state: 'hidden', timeout: 5000 })
        .catch(() => undefined);
    }

    await run(ownerSession);
    if (testInfo.status !== testInfo.expectedStatus) {
      // The worker-scoped context is outside Playwright's automatic artifacts, and a failure
      // with no picture of the screen is a failure nobody can act on from a CI log.
      await testInfo.attach('screen-at-failure.png', {
        body: await ownerSession.screenshot({ fullPage: true }),
        contentType: 'image/png',
      });
    }
  },
});

export { expect } from '@playwright/test';
