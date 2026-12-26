import type { ServerAllocation } from '@platter/shared';

export function isPrivatePort(port: ServerAllocation) {
  const host = port.hostIp.trim().toLowerCase();
  return (
    ['rcon', 'restapi'].includes(port.name.toLowerCase()) ||
    /^(?:(?:::ffff:)?127\.|::1$|localhost$)/.test(host)
  );
}

/** Never turn a successful probe of an arbitrary service into an invitation to publish it. */
export function playerPortGuidance(
  selected: ServerAllocation,
  allocations: readonly ServerAllocation[],
  blueprintKey: string,
) {
  if (isPrivatePort(selected)) {
    return 'This port is private. Never forward it to the internet or give it to players.';
  }
  if (blueprintKey === 'minecraft-bedrock' && ['game', 'signal'].includes(selected.name)) {
    const game = allocations.find((row) => row.name === 'game');
    const signal = allocations.find((row) => row.name === 'signal');
    if (!signal)
      return 'Only UDP is reserved. Current Bedrock releases also need TCP. Check the version and port setup before sharing this address.';
    if (
      !game?.primary ||
      game.protocol !== 'udp' ||
      signal.protocol !== 'tcp' ||
      game.hostPort !== signal.hostPort ||
      game.hostIp !== signal.hostIp ||
      isPrivatePort(game) ||
      isPrivatePort(signal)
    ) {
      return 'Check both Bedrock ports before inviting players. TCP and UDP need the same address and port number.';
    }
    return `Bedrock uses ${game.hostPort} TCP to connect and ${game.hostPort} UDP to play. If you use port forwarding, direct both to this server. A TCP check cannot confirm gameplay. Test joining from a player’s network.`;
  }
  if (blueprintKey === 'satisfactory' && ['game', 'api', 'messaging'].includes(selected.name)) {
    const game = allocations.find((port) => port.name === 'game');
    const api = allocations.find((port) => port.name === 'api');
    const messaging = allocations.find((port) => port.name === 'messaging');
    if (
      !game?.primary ||
      game.protocol !== 'udp' ||
      api?.protocol !== 'tcp' ||
      messaging?.protocol !== 'tcp' ||
      game.hostPort !== api.hostPort ||
      messaging.hostPort === game.hostPort ||
      [game, api, messaging].some(isPrivatePort)
    ) {
      return 'Check the factory ports before inviting players. Game and Server API must share a number. Reliable messaging needs a separate TCP port.';
    }
    return `Players need ${game.hostPort} UDP and TCP for the game and Server API, plus ${messaging.hostPort} TCP for reliable messaging. If you use port forwarding, direct these three rules to the machine running the server.`;
  }
  if (selected.name !== 'game' || !selected.primary) {
    return 'This is an additional service. Check the game’s networking guide before changing who can reach it.';
  }
  return `Players join on ${selected.hostPort} ${selected.protocol.toUpperCase()}. If you use port forwarding, direct that port to the machine running the server. Check the game’s networking guide for any additional ports.`;
}
