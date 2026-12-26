import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { PlatterError } from '@platter/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorState } from '@/components/common/error-state.js';
import { api, ApiError } from '../api-client.js';
import { AuthProvider, useAuth } from '../auth.js';
import { createQueryClient } from '../query.js';

afterEach(() => {
  vi.unstubAllGlobals();
  api.setAccessToken(null);
});

function failed(error: PlatterError) {
  const request = vi.fn(async () =>
    Response.json(error.toBody('correlation'), { status: error.status }),
  );
  vi.stubGlobal('fetch', request);
  return request;
}

describe('retry advice', () => {
  it('keeps an uncertain 503 visible without offering or automatically sending a retry', async () => {
    const request = failed(
      new PlatterError('service_unavailable', 'The command may have run.', {
        retryable: false,
        details: { rcon: ['timeout'] },
      }),
    );
    const client = createQueryClient();
    const mutation = client.getMutationCache().build(client, {
      mutationFn: () => api.post('/command'),
    });
    const error = await mutation.execute(undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 503,
      retryable: false,
      details: { rcon: ['timeout'] },
      requestId: 'correlation',
    });
    expect(request).toHaveBeenCalledOnce();
    render(<ErrorState error={error} onRetry={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('The command may have run.');
    expect(screen.getByRole('alert')).not.toHaveTextContent(/try again/i);
    expect(screen.queryByRole('button')).toBeNull();
    client.clear();
  });

  it('only narrows automatic retries and keeps positive advice useful for a user retry', async () => {
    const client = createQueryClient();
    for (const [code, retryable, attempts] of [
      ['service_unavailable', undefined, 3],
      ['service_unavailable', false, 1],
      ['invalid_state', true, 1],
      ['invalid_state', undefined, 1],
    ] as const) {
      const fetch = failed(new PlatterError(code, 'busy', { retryable }));
      const error = await client
        .fetchQuery({
          queryKey: ['fixture', code, retryable],
          queryFn: () => api.get('/check'),
          retryDelay: 0,
        })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ retryable: retryable ?? code === 'service_unavailable' });
      expect(fetch).toHaveBeenCalledTimes(attempts);
    }
    client.clear();
  });

  it('offers an explicit user retry on a temporarily busy conflict', async () => {
    const request = failed(new PlatterError('invalid_state', 'Server busy.', { retryable: true }));
    const error = await api.get('/check').catch((e: unknown) => e);
    const retry = vi.fn();
    render(<ErrorState error={error} onRetry={retry} />);
    expect(retry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it('keeps the existing status fallback for old servers and unstructured gateway responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: { code: 'internal_error', message: 'Legacy' } }, { status: 500 }),
        )
        .mockResolvedValueOnce(new Response('Gateway unavailable', { status: 502 }))
        .mockResolvedValueOnce(
          Response.json({ error: { code: 'invalid_state', message: 'Offline' } }, { status: 409 }),
        ),
    );
    await expect(api.get('/test')).rejects.toMatchObject({ message: 'Legacy', retryable: true });
    await expect(api.get('/test')).rejects.toMatchObject({ status: 502, retryable: true });
    await expect(api.get('/test')).rejects.toMatchObject({ status: 409, retryable: false });
  });

  it('clears the active session only for authentication rejections, independent of retry advice', async () => {
    for (const code of [
      'service_unavailable',
      'rate_limited',
      'bad_request',
      'unauthenticated',
      'forbidden',
    ] as const) {
      const rejected = code === 'unauthenticated' || code === 'forbidden';
      api.setAccessToken('test-session');
      const request = failed(new PlatterError(code, 'failed', { retryable: rejected }));
      await Promise.all([api.ensureFreshToken(), api.ensureFreshToken()]);
      expect(request).toHaveBeenCalledOnce();
      expect(api.accessToken).toBe(rejected ? null : 'test-session');
    }
  });

  it('does not replay the initial refresh when a rejection carries positive advice', async () => {
    const request = failed(new PlatterError('unauthenticated', 'rejected', { retryable: true }));
    const client = createQueryClient();
    function Probe() {
      return <span>{useAuth().status}</span>;
    }
    const view = render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('anonymous')).toBeInTheDocument();
    expect(request).toHaveBeenCalledOnce();
    view.unmount();
    client.clear();
  });
});
