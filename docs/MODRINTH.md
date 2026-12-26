# Minecraft Java modpacks

Platter can search Modrinth, create a Minecraft Java server with a specific pack
release, and stage a different release for the next start. Checking for updates
does not change the server. You decide when to take a backup, change the version,
and start the game.

## Create a server

1. Open **New server**, choose **Minecraft Java Edition** and select **Modrinth pack**.
2. Choose a name and a node with enough memory and disk for the pack. Check the
   pack author's recommendations. The size of the `.mrpack` archive is only the
   size of the installer and any bundled files. A world and its downloaded mods
   can be much larger.
3. In **Settings**, search by name or paste a Modrinth pack or version URL. For
   example, a link of the form
   `https://modrinth.com/modpack/<project>/version/<version>` opens that release
   when it can be identified unambiguously.
4. Review the Minecraft version, loader, release channel and Java requirement.
   Open the Modrinth listing to review the author, dependencies and instructions.
   Choose **Stable** unless you explicitly want a beta or alpha.
5. Read the [Minecraft EULA](https://aka.ms/MinecraftEULA). If you agree, check the
   box yourself. Review the remaining settings, then select **Create server**.
6. Watch **Console** during the first start. The game image downloads the pack
   and its dependencies. Once the game finishes starting, join with a client on
   the same pack release.

The server stores Modrinth's project and version IDs. A later Modrinth release
does not silently replace that pin. The game image installs the pack from its
manifest. Platter checks published metadata and compatibility before saving the
selection. It cannot guarantee the contents or safety of third-party code.

### Which builds appear

- The project must be a server-compatible Minecraft modpack. Use the individual
  mod browser for a single `.jar`.
- The selected file must be a published `.mrpack` from Modrinth's CDN. Platter
  follows the game image's primary-file selection rules.
- Each build must target one concrete Minecraft version and one supported loader
  (Fabric, Forge, NeoForge or Quilt). A listing that advertises multiple targets
  for the same file can be ambiguous about what the image will install.
- Platter matches Java to the pack's Minecraft version. The defaults are Java 8
  through Minecraft 1.16, Java 16 for 1.17, Java 17 for 1.18 through 1.20.4,
  Java 21 for 1.20.5 through 1.21, and Java 25 from 26.1. For releases that
  allow a choice, follow the pack author's recommendation. Java 16 is no longer
  receiving security updates.
- Weekly snapshots such as `24w14a` lack a reliable Java mapping. The pack
  picker supports numbered releases and their numbered `-pre` and `-rc` builds.
- The selector lists up to 200 compatible builds. An exact version link can reach
  an older release beyond that list. If a release label matches more than one build,
  use its unique Modrinth version ID.

## Update an existing pack

1. Open the server's **Mods** tab and select **Check for pack updates**. Platter
   compares publication dates and recommends a newer stable release for the
   configured Minecraft version and loader. You can check while players are online.
   For a particular build, open **Find a specific version** and enter its ID,
   version number or Modrinth version link. **Recent versions** resets the list.
2. Inspect the target release and its notes, especially for removed mods and
   world migrations. Record the previous pack version and its ID.
3. Tell players, then stop the game. Select **Review update** or **Review change**.
4. If you have backup access, **Take a backup** in the review and wait for
   completion. Alternatively, use **Backups** and verify a recent copy. Keep an
   independent copy off the game host when the world is important.
5. Select **Pin version**. This changes the configuration. The server stays
   stopped. Select **Start** when ready to install the new version.
6. Read the console, check the world and have players update their clients.
   A configured version by itself is not proof that installation succeeded.

**A modpack update can remove blocks and items.** Taking a backup from the review is
optional. Once you ask Platter to create one, the dialog waits for it to finish
before allowing the pin. Creating a backup never approves a version change.

## Recover from a broken update

Stop the server. Preserve the current files before attempting recovery. Restore a
known-good backup, then select the previous pack release in **Mods** and pin it
before starting again. A server backup contains files. The panel stores its
configured pack version separately in SQLite.

The default restore keeps unrelated files added after the backup. If the new pack
added incompatible mods, you may need **Replace all server files** to return to the
exact archived tree. This removes files absent from the backup, including new
worlds. Verify the selected backup and available disk space first.

For a change of loader, game version or pack project, create a separate server,
test a copy of the world there and follow the pack author's migration instructions.
Keep the original server and backups until you have verified the migration.

## Troubleshooting

| Symptom                            | What to check                                                                                             |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| No matching builds                 | Verify the project supports servers and check the file, Minecraft and loader rules above.                 |
| No stable update                   | A published beta or alpha can be newer without qualifying as the recommended stable release.              |
| No update controls                 | Confirm the server uses a Modrinth pack and sign in with server update and file write access.             |
| Backup action missing              | The review needs both backup creation and read access. Ask a server operator to verify a backup.          |
| Configuration changed              | Another operation changed the saved settings. Refresh and review the target again.                        |
| Registry unavailable               | Retry later. Check outbound HTTPS access to Modrinth and the node's proxy configuration.                  |
| Game stays offline                 | Read the console for loader, memory, license, network or dependency errors. Confirm the Java requirement. |
| Restore reports insufficient space | Check the server disk limit and free space on the host for the complete staged world.                     |

## API and permissions

All paths below are under `/api/v1`. The interactive API reference is served at
`/docs`. Catalog reads require `server.create`. Server reads require `server.view`.

| Method | Path                                                       | Purpose                                                         |
| ------ | ---------------------------------------------------------- | --------------------------------------------------------------- |
| GET    | `/modpacks/modrinth?q=...&offset=0&limit=6`                | Search server-compatible projects.                              |
| GET    | `/modpacks/modrinth/:project?requestedVersion=...`         | Inspect a slug or project ID, optionally with an exact version. |
| GET    | `/servers/:serverId/modpack/versions?requestedVersion=...` | Read compatible versions and the suggested stable update.       |
| POST   | `/servers/:serverId/modpack/version`                       | Stage a reviewed version on a stopped server.                   |

Staging requires a signed-in user session with `server.view`, `server.update` and
`files.write`. It checks the expected previous version, current settings and actual
container state. Use the web interface for pack creation and version changes.
API keys and MCP tools cannot authorize those actions. Individual mod proposals
have a separate [human approval flow](MCP.md).
