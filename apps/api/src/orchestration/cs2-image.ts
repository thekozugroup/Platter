import type Docker from 'dockerode';
import { config } from '../config.js';
import { invalidState } from '../lib/errors.js';
import { withTimeout } from '../lib/async.js';
import { DRIVER_LABELS, type ContainerSpec } from './driver.js';

const GAME_DIR = '/home/steam/cs2-dedicated';

/** Only the CS2 blueprint may request this deployment-local image. */
export function checkCs2Spec(spec: ContainerSpec, nodeId: string): boolean {
  const pin = config.cs2ImageId;
  if (!pin) return false;
  const cs2 = spec.labels[DRIVER_LABELS.blueprint] === 'counter-strike-2';
  if (!cs2 && spec.image !== pin) return false;
  if (
    !cs2 ||
    spec.image !== pin ||
    spec.labels[DRIVER_LABELS.serverId] !== spec.serverId ||
    spec.labels[DRIVER_LABELS.nodeId] !== nodeId ||
    spec.dataPath !== GAME_DIR ||
    spec.command !== null ||
    Object.hasOwn(spec.env, 'STEAMAPPDIR') ||
    Object.hasOwn(spec.env, 'STEAMAPPID')
  )
    throw invalidState('The local CS2 image does not match this server. Check the CS2 blueprint.');
  return true;
}

/**
 * Upstream v4.0.1 builds the steam account into the image. Switching the
 * container's user at launch would leave its private SteamCMD home unwritable.
 * Inspect the pinned local image without starting it or mounting any data.
 * Compatibility checks cannot establish trust in the image's contents.
 */
export async function inspectCs2Image(docker: Docker, image: string): Promise<void> {
  let info: Docker.ImageInspectInfo;
  try {
    info = await withTimeout(
      docker.getImage(image).inspect(),
      10_000,
      'Image inspection timed out.',
    );
  } catch {
    throw invalidState(
      'Docker could not inspect PLATTER_CS2_IMAGE_ID. Load the configured local image on this node before starting CS2.',
    );
  }

  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const launch = info?.Config;
  if (!uid || !gid || launch?.User !== `${uid}:${gid}`)
    throw invalidState(
      'The local CS2 image needs the same non-root UID and GID as Platter. Rebuild it with matching PUID and PGID build arguments.',
    );

  const app = launch.Env?.filter(
    (value) => value.startsWith('STEAMAPPID=') || value.startsWith('STEAMAPPDIR='),
  );
  if (
    info.Id !== image ||
    launch.WorkingDir !== '/home/steam' ||
    launch.Entrypoint?.length ||
    launch.Cmd?.length !== 2 ||
    launch.Cmd[0] !== 'bash' ||
    launch.Cmd[1] !== 'entry.sh' ||
    app?.length !== 2 ||
    !app.includes('STEAMAPPID=730') ||
    !app.includes(`STEAMAPPDIR=${GAME_DIR}`) ||
    Object.keys(launch.Volumes ?? {}).length
  )
    throw invalidState(
      'PLATTER_CS2_IMAGE_ID must identify the local joedwards32/cs2 v4.0.1 build with its original launcher and data path.',
    );
}
