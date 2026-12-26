import { describe, expect, it } from 'vitest';
import {
  bedrockPublicIpSchema,
  bedrockSignalRequestSchema,
  bedrockTransport,
} from '../schemas/bedrock.js';

describe('Bedrock connection settings', () => {
  it.each([
    ['1.20.60.04', 'legacy'],
    ['1.21.130.3', 'legacy'],
    ['1.26.0', 'legacy'],
    ['1.26.49.999', 'legacy'],
    ['1.26.50', 'unsupported'],
    ['1.26.66.1', 'unsupported'],
    ['1.26.69.100', 'unsupported'],
    ['1.26.70', 'nethernet'],
    ['1.26.70.24', 'nethernet'],
    ['1.26.71.1', 'nethernet'],
    ['1.27.0.1', 'nethernet'],
    ['LATEST', 'nethernet'],
    ['PREVIEW', 'nethernet'],
    ['EXISTING', 'custom'],
    ['1.26', 'unsupported'],
    ['1.26.071', 'unsupported'],
    ['1.26.70.1.0', 'unsupported'],
    ['1.26.70\n', 'unsupported'],
    ['unknown', 'unsupported'],
  ])('uses the game version to classify %s', (version, expected) => {
    expect(bedrockTransport(version)).toBe(expected);
  });

  it('accepts explicit unicast IPv4 addresses including private networks', () => {
    for (const ip of ['10.0.0.2', '100.64.1.1', '192.168.1.40', '203.0.113.3', '172.18.1.2']) {
      expect(bedrockPublicIpSchema.safeParse(ip).success).toBe(true);
    }
    for (const ip of [
      '',
      'example.com',
      '<public_ip>',
      '<public_ipv4>',
      '::ffff:192.0.2.1',
      '::1',
      '0.0.0.0',
      '0.0.0.2',
      '127.0.0.1',
      '127.20.0.3',
      '169.254.1.2',
      '224.0.0.1',
      '255.255.255.255',
      '192.168.1.256',
      '192.168.01.1',
      '192.168.1.1:19132',
      '192.0.2.1\n',
      ' 192.0.2.1',
      '192.0.2.1;other',
    ]) {
      expect(bedrockPublicIpSchema.safeParse(ip).success, ip).toBe(false);
    }
  });

  it('requires fresh settings, a specific existing game port and an affirmative decision', () => {
    const request = {
      expectedGamePort: 19132,
      expectedSettingsRevision: 'a'.repeat(43),
      enableTcp: true,
      publicIp: '192.0.2.22',
    };
    expect(bedrockSignalRequestSchema.parse(request)).toEqual(request);
    for (const patch of [
      { expectedGamePort: 0 },
      { expectedGamePort: 65536 },
      { expectedSettingsRevision: '' },
      { enableTcp: false },
      { enableTcp: undefined },
      { hostIp: '192.0.2.22' },
      { publicIp: '192.0.2.22:19132' },
    ])
      expect(bedrockSignalRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
});
