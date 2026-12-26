import { describe, expect, it } from 'vitest';
import { ERROR_CODES, PlatterError, isApiErrorBody } from '../errors.js';

describe('HTTP retry advice', () => {
  it('preserves every default error envelope', () => {
    for (const code of ERROR_CODES) {
      expect(new PlatterError(code, 'failure').toBody()).toEqual({
        error: { code, message: 'failure' },
      });
    }
    expect(
      new PlatterError('service_unavailable', 'busy', { retryable: true }).toBody().error,
    ).not.toHaveProperty('retryable');
    expect(
      new PlatterError('bad_request', 'invalid', { retryable: false }).toBody().error,
    ).not.toHaveProperty('retryable');
  });

  it('carries explicit true and false while keeping causes and transport internals private', () => {
    const error = new PlatterError('service_unavailable', 'Check the server.', {
      retryable: false,
      details: { rcon: ['timeout'] },
      cause: new Error('private'),
    });
    expect(error.toBody('request-id')).toEqual({
      error: {
        code: 'service_unavailable',
        message: 'Check the server.',
        retryable: false,
        details: { rcon: ['timeout'] },
        requestId: 'request-id',
      },
    });
    expect(
      new PlatterError('invalid_state', 'busy', { retryable: true }).toBody().error.retryable,
    ).toBe(true);
    // A default 500 and an explicitly non-retryable 500 have different HTTP behavior.
    expect(
      new PlatterError('internal_error', 'check', { retryable: false }).toBody().error.retryable,
    ).toBe(false);
  });

  it('allows omitted and boolean advice only', () => {
    const error = { code: 'service_unavailable', message: 'failure' };
    expect(isApiErrorBody({ error })).toBe(true);
    for (const retryable of [true, false])
      expect(isApiErrorBody({ error: { ...error, retryable } })).toBe(true);
    for (const retryable of [null, 1, 'false'])
      expect(isApiErrorBody({ error: { ...error, retryable } })).toBe(false);
  });
});
