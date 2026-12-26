import { z } from 'zod';
import { portSchema } from './common.js';
import { settingsRevisionSchema, type BedrockIssue } from './server.js';

export const bedrockIssueMessages: Record<BedrockIssue, string> = {
  udp: 'Bedrock needs a primary UDP game port. Check Network before starting.',
  version:
    'Choose LATEST, PREVIEW or a Bedrock release from 1.26.70 onward. Earlier NetherNet builds use a different address format.',
  mismatch:
    'These ports are set up for a newer Bedrock release. Check the server version in Settings before starting.',
  tcp: 'Bedrock now needs TCP and UDP. Open Network and enable TCP before starting.',
  pair: 'Bedrock needs TCP and UDP on the same address and port. Check Network before starting.',
  address: 'Enter the IPv4 address players can reach in Bedrock settings before starting.',
  settings:
    'Platter could not read the Bedrock settings. Check the saved settings before starting.',
};

/** The addresses BDS advertises go to players, not the Docker bridge.
 * No DNS, public address lookup tokens or operator-supplied port syntax.
 * LAN and VPN addresses are intentional for private servers. */
export const bedrockPublicIpSchema = z.ipv4().refine((address) => {
  const [first, second] = address.split('.').map(Number);
  return (
    first !== undefined &&
    first > 0 &&
    first !== 127 &&
    first < 224 &&
    !(first === 169 && second === 254)
  );
}, 'Use an IPv4 address that your players can reach.');

export const bedrockSignalRequestSchema = z.strictObject({
  expectedGamePort: portSchema,
  expectedSettingsRevision: settingsRevisionSchema,
  publicIp: bedrockPublicIpSchema,
  enableTcp: z.literal(true),
});

export type BedrockSignalRequest = z.infer<typeof bedrockSignalRequestSchema>;

/**
 * BDS 1.26.50 introduced TCP signaling. Older NetherNet builds used a
 * different address format. Platter supports separate server-public-ip
 * and server-udp-ports starting with the 1.26.70 release line.
 * A pre-existing executable cannot be classified by its file name.
 */
export function bedrockTransport(
  version: string,
): 'nethernet' | 'legacy' | 'unsupported' | 'custom' {
  if (version === 'LATEST' || version === 'PREVIEW') return 'nethernet';
  if (version === 'EXISTING') return 'custom';
  const numeric = /^1\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})(?:\.\d{1,4})?$/.exec(version);
  if (!numeric) return 'unsupported';
  const minor = Number(numeric[1]);
  const patch = Number(numeric[2]);
  if (minor < 26 || (minor === 26 && patch < 50)) return 'legacy';
  if (minor === 26 && patch < 70) return 'unsupported';
  return 'nethernet';
}
/** Existing UDP allocations stay as they are until an explicit, stopped
 * upgrade. Allow selecting a supported version before that separate step. */
export function bedrockEndpointProblem(
  version: string,
  ip: string,
  mode: 'create' | 'udp' | 'paired',
): { key: 'VERSION' | 'SERVER_PUBLIC_IP'; message: string } | null {
  const transport = bedrockTransport(version);
  if (transport === 'unsupported' || (mode === 'paired' && transport !== 'nethernet')) {
    return {
      key: 'VERSION',
      message: bedrockIssueMessages.version,
    };
  }
  if (mode === 'udp') {
    return ip
      ? {
          key: 'SERVER_PUBLIC_IP',
          message: 'Stop the server and enable TCP in Network to set this address.',
        }
      : null;
  }
  if (transport !== 'nethernet') {
    return ip
      ? { key: 'SERVER_PUBLIC_IP', message: 'Clear this address to keep a UDP-only server.' }
      : null;
  }
  if (!bedrockPublicIpSchema.safeParse(ip).success) {
    return {
      key: 'SERVER_PUBLIC_IP',
      message:
        'Enter the IPv4 address players can reach. Use a LAN address for local play. Leave out the port.',
    };
  }
  return null;
}
