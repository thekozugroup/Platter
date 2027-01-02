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
   Check the **Java heap** against the author's server instructions. Platter
   reserves room for threads, native buffers and the rest of the JVM. For
   example, a 4 GiB container gets a 3,276 MiB heap by default. A pack that
   needs a 4 GiB _heap_ will need a larger container. To override automatic
   sizing, enter a whole number with `K`, `M` or `G`, such as `3G`. Choose
   more than 2 MiB and less than the container limit. Java can round the heap
   up, so leave space for native allocations too. Legacy values without a unit
   count as bytes. They stay unchanged when you edit unrelated settings.
   Choose **Stable** unless you explicitly want a beta or alpha. Select
   **Preview pack files** to inspect the release before creating a server.
5. Read the [Minecraft EULA](https://aka.ms/MinecraftEULA). If you agree, check the
   box yourself. Review the remaining settings, then select **Create server**.
6. Watch **Console** during the first start. The game image downloads the pack
   and its dependencies. Once the game finishes starting, join with a client on
   the same pack release. A long download can keep the server in **Starting**.
   After five minutes Platter logs a reminder and continues to watch for
   Minecraft's ready message or a successful Minecraft health check.

The server stores Modrinth's project and version IDs. A later Modrinth release
does not silently replace that pin. The game image installs the pack from its
manifest. Platter checks published metadata and compatibility before saving the
selection. It cannot guarantee the contents or safety of third-party code.

### Preview a pack

After choosing a release, check the size beside **Preview pack files**.
Selecting it downloads the archive to the panel host. A preview never
runs the pack, downloads individual mods or creates a server. Use **Cancel
preview** to stop the transfer. Choosing a different version clears the
previous result.

- **Pack index** shows published sizes for required and optional server
  files. Client-only entries have their own count. Expand **Required mod
  JARs** to see up to 30 direct `mods/*.jar` paths in filename order.
- **Bundled server overrides** covers files shipped inside the archive.
  If an override replaces an indexed file, the index still includes that
  file. The totals cannot predict installed disk usage or memory needs.
- If the preview is unavailable, check the release on Modrinth. You can
  continue creating a server without a preview. Before starting a large
  pack, confirm that the node has space for the game, world and backups.

<details>
<summary>See a preview before creating a server</summary>

![The sample pack Alpine Trails lists three required mod JARs, two bundled overrides and one client-only file.](assets/screenshot-pack-preview.png)

</details>

### Which builds appear

- The project must be a server-compatible Minecraft modpack. Use the individual
  mod browser for a single `.jar`.
- A release must be listed. Platter follows the game image's primary-file
  selection rules and checks that the `.mrpack` on `cdn.modrinth.com` matches
  its project, release and filename. Some older URLs use the version number.
  Platter accepts those for installation only if the number identifies one
  build. File comparison requires an exact release ID in the URL.
- Each build must target one concrete Minecraft version and one supported loader
  (Fabric, Forge, NeoForge or Quilt). A listing that advertises multiple targets
  for the same file can be ambiguous about what the image will install.
- Platter matches Java to the pack's Minecraft version. The defaults are Java 8
  through Minecraft 1.16, Java 16 for 1.17, Java 17 for 1.18 through 1.20.4,
  Java 21 for 1.20.5 through 1.21, and Java 25 from 26.1. For releases that
  allow a choice, follow the pack author's recommendation. The
  [bundled Java 8 build](https://github.com/itzg/docker-minecraft-server/blob/2026.8.0/.github/workflows/build.yml#L91-L117)
  lacks recent security fixes. Java 16 no longer receives updates. Prefer a
  newer Minecraft release when the pack supports one.
- Weekly snapshots such as `24w14a` lack a reliable Java mapping. The pack
  picker supports numbered releases and their numbered `-pre` and `-rc` builds.
- The selector lists up to 200 compatible builds. For projects with a long
  release history, the creation form reserves space for a stable build of
  each Minecraft version and loader it can fit. It then includes targets
  that have only previews and fills remaining slots with recent releases.
  An exact version link can reach older releases beyond this list. If a
  release label matches more than one build, use its Modrinth version ID.

## Check a pack daily

Daily checks start **off**. A server owner or panel administrator can
enable them for one server at a time.

1. Open the server’s **Mods** tab. Under **Modrinth pack**, choose
   **Set up daily checks**.
2. Review the project and release IDs, Minecraft version and loader.
   Select **Enable daily checks** to queue the first check. An older
   server using a moving version, URL or slug needs an exact pin first.
   You can still check it manually.
3. Look in **Daily pack checks** on the dashboard for servers in the
   dashboard list. Follow a server link to **Mods** to see the last check.
   When an update is available, select **Check for pack updates** for a
   fresh comparison before changing the server.
4. To cancel, use **Stop daily checks** in **Mods**. This clears the
   stored result and stops future checks. An HTTP request already sent
   to Modrinth cannot be recalled.

The panel sends the public project ID to the configured Modrinth service
to read project and release metadata. The Rust worker compares the saved
pin against stable releases for the same Minecraft version and loader.
A check never downloads pack files, changes the pin or restarts a server.
Everyone who can manage daily checks on a server sees the same result.
Signing out leaves the schedule in place. Staging a release ends the
schedule, even if you later return to the old release.

**Timing and failures.** The next attempt is due 24 hours after a check
starts. Startup and a 15-second timer process the oldest due project
first. Up to 24 servers on the same project share an attempt. Missed
days count as one pending check. A queue, service limits or an offline
panel can delay the result. A failed or unmatched check says nothing
about whether the pack is current. Use the manual check for a new
result without waiting for the next day.

## Check several servers

On **Servers**, filter the list to the games you want to review. Select
**Check pack updates** to check the Modrinth servers on the current page.
Platter requests public metadata from Modrinth for up to two projects at
a time. You can cancel the check and keep completed results. Changing
pages, changing accounts or editing a listed pack clears the results.

Servers with the same project reference share one lookup, even when
they use different releases, Minecraft versions or loaders. Each server
gets its own compatibility check. Platter verifies your access and the
saved settings before returning the result. A server you can no longer
read appears as unavailable.

The grouped endpoint accepts 2–24 distinct server IDs from one project.
It allows 24 requests per minute per source IP. Single servers use the
individual endpoint, which allows 48 requests per minute. For up to ten
seconds, identical individual checks on different servers can share a
public result. Checking again on the same server refreshes it. Review,
comparison and pinning always use fresh metadata. A list check never
downloads an archive or changes a game.

Select **Review update** beside a server to open **Mods**. Platter checks
the current pin and suggested release again. If either has changed, run a
fresh check. An unknown current version needs a separate review on the server.

## Update an existing pack

1. Open the server's **Mods** tab and select **Check for pack updates**. Platter
   compares publication dates and recommends a newer stable release for the
   configured Minecraft version and loader. You can check while players are online.
   For a particular build, open **Find a specific version** and enter its ID,
   version number or Modrinth version link. **Recent versions** resets the list.
2. Open **Release notes**. Check the skipped builds as well as the target
   for steps to take while the old version is running. Select **Compare
   pack files** to see which server files changed. Record the previous
   pack version and its ID.
3. Tell players, then stop the game. Select **Review update** or **Review change**.
   If you can read files, [check the saved Minecraft version](DEPLOYMENT.md#check-a-minecraft-java-save).
   A newer save is a reason to pause, especially after importing a world.
   This compares the primary save with the configured game version.
4. If you have backup access, **Take a backup** in the review and wait for
   completion. Alternatively, use **Backups** and verify a recent copy. Keep an
   independent copy off the game host when the world is important.
5. Select **Pin version**. This changes the configuration. The server stays
   stopped. Select **Start** when ready to install the new version.
6. Read the console and [check the installed mods](#check-the-mods-on-disk).
   Review your settings and the world before players reconnect. Have
   players update their clients to the same release.

**A modpack update can remove blocks and items.** Taking a backup from the review is
optional. Once you ask Platter to create one, the dialog waits for it to finish
before allowing the pin. Creating a backup never approves a version change.

<details>
<summary>Review a pack update on a phone</summary>

<p><img src="assets/screenshot-pack-backup.png" width="320" alt="A sample server has completed a backup. The operator can pin version 1.1.0 or cancel."></p>

</details>

### Read the releases you would skip

An author can announce a one-time migration in a release you never install.
For example, the [Prominence II 4.1.5 notes](https://modrinth.com/modpack/prominence-2-fabric/version/PkuHSY0Y)
ask players to move items before a dimension disappears. Check for instructions
like this before you stop the old server.

**Release notes** lists compatible stable builds between your configured
version and the selected target, oldest first. The last entry is the target,
which can also be a beta or alpha. For a long history, choose a range under
**Releases shown**. A downgrade, a tie in publication time or an unknown
current build shows the target alone. The count uses publication time, even
when the labels look like version numbers.

These are plain text previews from the author. Platter can shorten the text
and omit formatting, links or entire entries. The count can also include
builds outside the 200 choices shown. Follow the release links to check
the original notes. Check the project's full history for missing entries
and any instructions in prereleases. A pack too large for file comparison
can still have notes. Opening them uses the catalog response you already
have and never downloads the pack.

### Compare pack files

Choose a target version and check the download size beside **Compare pack
files**. Only that button starts the transfer. The panel downloads the two
published `.mrpack` archives, verifies their sizes and SHA-512 digests, and
reads each `modrinth.index.json`. You can cancel the transfer or switch to
another version. The game can keep running throughout. If someone changes
the pin during the transfer, refresh and compare the new pair.

**Pack index** covers required and optional server files. Expand **Removed**,
**Changed** or **Added** for the first 30 paths in each group. A renamed file
counts as one removal and one addition. A change in content, size or required
status counts as a change at that path. Compare the loader versions as well.
Two releases can share a Minecraft version and still require different builds
of Fabric, Forge, NeoForge or Quilt.

An archive check can detect when an exact NeoForge build targets a different
Minecraft version than the index declares. If the **target** fails, choose another
release. If the **configured release** fails, keep a backup and review the
target's compatibility separately. Platter remembers verified mismatches until
the panel restarts or its cache fills. During that time, it rejects attempts to
create a server or stage a version with the same archive and settings. Use a
preview or file comparison to check the archive before relying on the pin.

**Bundled server overrides** covers files inside the two archives, such as
configuration and scripts. When `overrides/` and `server-overrides/` provide
the same path, the server copy wins. Platter compares the resulting contents
and reports them separately from indexed files. The summary keeps override
and loader changes visible when you collapse the list.

**Changed JARs at the same path** flags a mod when the new release
keeps its filename but changes its size or a comparable checksum.
The [installer can skip a file that already exists](https://github.com/itzg/mc-image-helper/blob/1.64.1/src/main/java/me/itzg/helpers/modrinth/ModrinthApiClient.java#L316-L323).
The release marker can match even when an old JAR remains on disk.
Run **Check server mods** after startup. If a required file differs,
stop the server and save a copy outside the active mods folder before
replacing anything. Check that the pack manages that file.

**Server settings** need their own backup. Look for a warning if the pack
supplies, changes or drops `server.properties`. The installer can
[replace local edits](https://github.com/itzg/mc-image-helper/blob/1.64.1/src/main/java/me/itzg/helpers/modrinth/ModrinthPackInstaller.java#L179-L215)
even when both releases ship identical overrides. It can also
[remove previously tracked files](https://github.com/itzg/mc-image-helper/blob/1.64.1/src/main/java/me/itzg/helpers/files/Manifests.java#L35-L52).
Save the settings, scripts and other custom files you need.

- The comparison skips client-only files. It never downloads individual mods,
  reads the live world or predicts which local changes an installer will keep.
- Each download needs an exact release ID, a direct Modrinth download, a
  SHA-512 checksum and a published size of at most 256 MiB. If a release
  lacks the required metadata, the panel explains why the check is
  unavailable. You can still review the release notes and pin the version.
- If the panel cannot check every bundled override safely within its limits,
  it still shows the index and marks the override comparison unavailable.
  Check the release notes and back up important settings before proceeding.

### Check local configuration

Enable **Check server config files** before choosing **Compare pack files**
to see how your local settings differ from both releases. The checkbox
starts off. It appears when you have `files.read` in addition to comparison
access and the server has an explicit Minecraft version and loader.
Platter can check a running or stopped server. Wait for startup, shutdown
or installation to finish.

Platter checks files under `config/` and `defaultconfigs/` that either pack
bundles as an override. It uses the server copy when both override folders
supply a file. It skips unrelated local files, worlds and client overrides.
This check makes no changes. File contents and hashes stay on the server.

| Finding                                   | What to review                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------- |
| New file conflicts with a local file      | Decide which settings you want to keep.                                     |
| Local file differs from both versions     | Save a copy of your edits and compare the new defaults.                     |
| Locally edited file dropped by the target | Check whether the new release still uses it.                                |
| Configured file missing                   | Check whether you removed it intentionally or the installer skipped it.     |
| Unsafe or unchecked path                  | Check the file type, path and storage limits before relying on the results. |

A file that matches both versions counts once as a target match. A file
found only in the new pack and absent locally counts as a new file. The
panel checks up to 512 paths and shows up to 30 names per issue. An
**incomplete check** leaves some paths unverified. An **unavailable**
check still lets you read the archive comparison when possible.

The time beside the result records when the check finished. A running
game can change settings afterward. **Recheck** downloads both archives
again and reads the current files. Stop the game and take a backup before
updating. Keep a copy of important edits even if the check is clean.

### Check the mods on disk

After starting a new pack, open **Mods** and select **Check for pack
updates**, then **Check server mods**. You can run the check even when the
pack has no update. Confirm the configured version first. If you just
changed the pin, the files may still belong to the previous release.

The check also reads the [Minecraft installer's](https://github.com/itzg/mc-image-helper)
local `.modrinth-modpack-manifest.json` record. If it lists a different
release, check whether you have started the server since saving the pin or
restored an older backup. Check the latest startup log before changing files.
Two releases can share every required JAR and still differ in loader or
configuration. An absent record is common before the first install. The
record can change independently of the files and cannot confirm a successful
start.

**Read the startup record separately.** A matching installer record shows
which release the installer wrote down. A startup record shows what Platter
observed the last time it tried to run that pin.

| Report                   | What to check                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Version saved            | Platter has not tried this pin since you saved it. Check your backup before starting.                                          |
| Tried to start           | The start request was recorded. Look for a startup error or an unfinished install in the console.                              |
| Minecraft reported ready | A startup message or Minecraft health probe indicated readiness at the time shown. Check the current server status separately. |
| No startup record        | An older version of Platter, a restore or a reinstall can leave no usable record. Check the startup log.                       |

When the report says the Java or memory settings changed, compare your Java
choice, heap override and server memory limit before restarting. With
`console.read`, you may also see whether Minecraft and the loader match
the pack on the same running boot. If they differ, check the pack’s
requirements before players join. An unavailable check means that Platter
couldn’t confirm a version from that boot. Some launchers omit this information.
Readiness alone cannot confirm which mods actually loaded.

Platter downloads the configured `.mrpack` archive and compares the required
server JARs in its index with files directly inside `mods/`. The report shows
how many matched, when Platter checked them and up to 30 paths per issue.

| Finding           | How to interpret it                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing from disk | The installer [can exclude incompatible mods](https://github.com/itzg/docker-minecraft-server/blob/2026.8.0/files/modrinth-exclude-include.json). Check the console and pack notes before changing files. |
| Changed           | The size or SHA-512 checksum differs. Check whether someone replaced the file or installed another version.                                                                                               |
| Unsafe paths      | Platter could not safely read the file. Ask the host to check for links, mounts or unusual file types.                                                                                                    |
| Unchecked         | The check reached its time limit. Try again when the disk is quieter.                                                                                                                                     |

Open **Check details** to see exclusions. Optional and client-only files,
other paths and extra local mods fall outside the hash check. Platter reports a
partial result if a required JAR lacks a usable checksum, exceeds the file
limits or has a bundled replacement. A match confirms the file's bytes at
the time of the check. It cannot tell you whether the loader used the mod,
whether the world opened or whether a mod is safe to run.

The check reads up to 2,048 JARs totaling 4 GiB, with a limit of 256 MiB
per file. Large checks can take over a minute and compete with game saves.
Cancel a check to stop the work. If a result includes unchecked files, run
it again when the host is quieter. The panel never uploads local files or installs missing mods.

If the index or bundled files are ambiguous, or the pack exceeds the check
limit, use **Dismiss** to close the message without another download.
Contact the pack author about index errors. For an incomplete transfer or
checksum mismatch, try again later. If temporary storage is unavailable,
check free space and write access on the panel's data volume.

### Look for extra JARs

A server can have every required file and still load two versions of a
mod. For example, an update or a restore that merges files can leave
`mods/example-v1.jar` beside `mods/example-v2.jar`.

Select **Look for extra JARs** before **Check server mods** or **Check
again**. Platter compares filenames directly inside `mods/` with the
configured release. It counts names from the index and bundled files,
including optional and client-only entries. It ignores nested folders
and files such as `.jar.disabled`. The scan reads directory entries and
file metadata. It does not read the contents of extra JARs or modify them.

An extra file could be a server-side mod you installed yourself, a renamed
file or a leftover. Check the mod's identity and version before deciding
what belongs there. Keep a backup before making changes.

The scan shows up to 30 examples. It treats names differing only in case
or equivalent Unicode spelling conservatively. Unsafe entries such as
links and ambiguous local names can make the count partial. If the
directory changes, exceeds 8,192 entries or takes over two seconds to
scan, the filename result can be unavailable. A partial or unavailable
filename result can accompany a complete hash check. Try again with the
game stopped if the directory keeps changing.

## Recover from a broken update

1. **Stop the server and back up its current files.** Keep a separate copy of
   any new worlds or player progress. Check free space for the staged restore.
2. In **Backups**, match the archive name, date and **Configured at backup**
   IDs. These are the settings at backup time. If the server had not started
   since a previous pin, its files could still belong to an older release.
   Open **More actions** and select **Verify archive**. If the check fails,
   keep the original files and try another copy.
3. Select **Restore** and choose how to handle files added after the backup.
   The default merge keeps those files. It can leave two versions of a mod
   together. For an exact rollback, select **Replace all server files**, then
   **Replace files and restore**. This deletes everything outside the archive,
   including files excluded by backup rules.
4. Check **Last restored** on that archive. This records confirmed file
   restores, including after you leave the page. Older restores may have no
   timestamp. The server stays stopped and keeps its current pack setting.
5. If the old pin differs, follow **Review pack version** on the archive and
   select **Check backup version**. Compare the exact release, loader and
   Minecraft version. Select **Review change**, then **Pin version**. Platter
   never substitutes a newer release for the archived ID.
6. Check the files, start the server and read the console. Join with a
   matching client before inviting players back.

The shortcut requires the same pack project, a completed backup, a different
saved pin and permission to read and restore backups and to change the pack.
If the archive predates pack tracking, use **Mods → Find a specific version**
with a known release ID. If that release is no longer available, keep the
server stopped while you check the author's recovery instructions.

For a change of loader, game version or pack project, create a separate server,
test a copy of the world there and follow the pack author's migration instructions.
Keep the original server and backups until you have verified the migration.

## Troubleshooting

| Symptom                            | What to check                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| No matching builds                 | Verify the project supports servers and check the file, Minecraft and loader rules above.                                      |
| Runtime mismatch                   | The saved loader or Minecraft version disagrees with the pinned release. Open Mods and check the pin before changing anything. |
| No stable update                   | A published beta or alpha can be newer without qualifying as the recommended stable release.                                   |
| No update controls                 | Confirm the server uses a Modrinth pack and sign in with server update and file write access.                                  |
| Backup action missing              | The review needs both backup creation and read access. Ask a server operator to verify a backup.                               |
| Configuration changed              | Another operation changed the saved settings. Refresh and review the target again.                                             |
| Registry unavailable               | Retry later. Check outbound HTTPS access to Modrinth and the node's proxy configuration.                                       |
| Game stays offline                 | Read the console for loader, memory, license, network or dependency errors. Confirm the Java requirement.                      |
| Restore reports insufficient space | Check the server disk limit and free space on the host for the complete staged world.                                          |

## API and permissions

All paths below are under `/api/v1`. The interactive API reference is served at
`/docs`. Catalog reads require `server.create`. Server reads require `server.view`.

| Method | Path                                                       | Purpose                                                                                     |
| ------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| GET    | `/modpacks/modrinth?q=...&offset=0&limit=6`                | Search server-compatible projects.                                                          |
| GET    | `/modpacks/modrinth/:project?requestedVersion=...`         | Inspect a slug or project ID, optionally with an exact version.                             |
| POST   | `/modpacks/modrinth/:project/preview`                      | Inspect the selected archive before creating a server.                                      |
| POST   | `/modpacks/updates`                                        | Check a group with `{"serverIds":["srv_A","srv_B"]}`. Responses follow the requested order. |
| GET    | `/servers/:serverId/modpack/watch`                         | Read the daily check setting and its latest result from this panel.                         |
| PUT    | `/servers/:serverId/modpack/watch`                         | Enable or stop checks for the exact configured release.                                     |
| GET    | `/servers/:serverId/modpack/update`                        | Get the pack name, configured version and suggested release for a list.                     |
| GET    | `/servers/:serverId/modpack/versions?requestedVersion=...` | Read compatible versions and the suggested stable update.                                   |
| POST   | `/servers/:serverId/modpack/compare`                       | Compare indexes, loader versions and bundled server overrides.                              |
| POST   | `/servers/:serverId/modpack/check-files`                   | Compare required JARs with the configured pack.                                             |
| POST   | `/servers/:serverId/modpack/version`                       | Stage a reviewed version on a stopped server.                                               |

The two `/modpack/watch` endpoints require a browser session for the
server owner or a panel administrator. GET returns `state`, `pin`,
`revision`, `checkedAt`, `nextCheckAt`, `status` and `summary`. To enable,
send `enabled: true`, the exact `pin` object and `expectedRevision` from
the current `revision`, including null for a first change. To disable,
send `enabled: false` and `expectedRevision` only. On HTTP 409, reload
the server and setting and review the change before trying again.

Add `includeReleaseNotes=true` to the server's `/modpack/versions` request
for optional `releaseNotes` rows. Each `id` matches the same position in
`versions`. Render `text` only as plain text. The preview budget is 4,096
UTF-8 bytes per entry and 192 KiB across the response. A null `text` with
`truncated: false` means no usable notes. A true flag indicates filtering,
shortening or omission. `intervening` counts compatible stable publications
strictly between the known current and target release, or is null if the
target is not known to be newer. No notes are included by default.

Preview requires a signed-in session with `server.create`. Use the exact
project ID in the URL and send `versionId`, `gameVersion`, `loader` and
`size` in bytes from the selected release. A new lookup verifies the
selection before downloading. Only one preview per account can run at a
time. The route accepts four requests per minute per source IP.

Version details include `fileChecksAvailable` for direct download and
checksum availability. Check the size separately. Older panels omit this
field. The preview, comparison and disk check endpoints revalidate metadata on every request.
A 503 response can carry a category in `error.details.packCheck[0]`.
Review `metadata`, `index`, `limits` and `overrides` before requesting
the same files again. `integrity` and `scratch` indicate a transfer or
temporary storage problem.

Checking installed files requires a signed-in session with `server.view` and
`files.read`. Send `projectId`, `expectedVersion`, `gameVersion`, `loader` and
`currentSize` in bytes from the configured release. The endpoint accepts no
paths, digests or URLs. `complete` describes coverage. Check `matched` against
`expected` and review all issue counts. An empty report gives no assurance.

Add `"includeExtraJars": true` to the JSON body to request the separate
filename comparison. The `extraJars` field is absent by default and null
if the requested scan is unavailable. Otherwise it contains `count`,
`paths` and `complete`. When `extraJars.complete` is false, `count` is a
lower bound. It has no effect on the top-level `complete` value.

Comparing and staging require a signed-in user session with `server.view`,
`server.update` and `files.write`. For a comparison, send `projectId`, the
current ID as `expectedVersion`, the target `versionId`, `loader`,
`gameVersion`, `currentSize` and `targetSize` in bytes. Use the values from
the version response. Platter checks them against the catalog before downloading.

In a comparison, `reusedJars` reports the count and first 30 paths
of changed indexed JARs directly under `mods/` with supported names.
`serverProperties` reports `changed`, `supplied`, `removed` or
`unavailable`. It is absent when neither release declares the root file
and both sets of overrides were checked. Older responses can omit both
fields.

Platter checks the sign-in again before committing a new pin or returning
a server file report. If the sign-in ends during the transfer, sign in
again and refresh the server before retrying. Check the saved version
first, especially if you lost the connection after submitting an update.

To include a [local configuration check](#check-local-configuration), also
send `"checkLocalConfig": true` and grant `files.read`. The response includes
`localConfig` with counts, issue paths and `checkedAt`. A null result means
the check was unavailable. If you omit the option, Platter compares just the
two archives and omits `localConfig`. The endpoint accepts no local paths,
file contents or hashes.

The `check-files` response can include `installerRecord` with `same`,
`different`, `missing` or `unavailable`. This field compares only the
installer's recorded release ID with the saved pin. Platter reads at most
1 MiB of installer metadata and returns no contents from the record. A
read error or a change during the scan leaves this field unavailable. An
empty JAR plan still has `complete: false`.

`boot` is optional for older panels. Its `state` is `staged`, `attempted`,
`ready` or `unknown`. `attemptedAt` and `readyAt` are UTC timestamps when
Platter recorded those events. `settingsChanged` compares Java and memory
settings against that attempt. Missing timestamps and comparisons are
`null`. The `loader` comparison is `same`, `different` or `unavailable`.
Platter checks console permissions again after inspecting the live container.
The response includes no raw log text or container IDs.

Staging checks the expected previous version, current settings and actual
container state. Platter rechecks the account and server grants in the
transaction that saves the pin. File checks verify access after inspecting
the data mount and before returning results. Use the web interface for
pack creation, file comparison and
version changes. API keys and MCP tools cannot authorize those actions.
Individual mod proposals have a separate [human approval flow](MCP.md).
