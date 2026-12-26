import { parseDockerEndpoint } from '../orchestration/docker.js';

type NodeEndpoint = { endpoint: string };

/** A mounted Unix socket does not put the panel in the Docker host's network namespace. */
export function panelUsesBridge(): boolean {
  return process.env['PLATTER_CONTAINER_NETWORK'] === 'bridge';
}

export function remoteDaemon(node: NodeEndpoint): boolean {
  return /^(?:tcp|https?):\/\//i.test(node.endpoint.trim());
}

export function canProbeHostBindings(node: NodeEndpoint): boolean {
  if (panelUsesBridge()) return false;
  try {
    return !!parseDockerEndpoint(node.endpoint).socketPath;
  } catch {
    return false;
  }
}

/** Reject obvious loopback or unspecified destinations when they'd target the panel itself. */
export function panelOnlyAddress(node: NodeEndpoint, host: string): boolean {
  if (!panelUsesBridge() && !remoteDaemon(node)) return false;
  try {
    // URL normalizes shorthand IPv4, brackets and long-form IPv6.
    const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const normalized = new URL(`http://${address}`).hostname.toLowerCase().replace(/\.$/, '');
    return (
      normalized === 'localhost' ||
      normalized.endsWith('.localhost') ||
      normalized.startsWith('127.') ||
      normalized === '0.0.0.0' ||
      normalized === '[::1]' ||
      normalized === '[::]' ||
      /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(normalized)
    );
  } catch {
    // Malformed addresses cannot identify the remote host.
    return true;
  }
}
