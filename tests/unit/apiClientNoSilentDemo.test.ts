import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient, isStaticDemoMode } from '../../src/services/apiClient.ts';

describe('apiClient never swaps real API failures for demo data', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('surfaces a network failure instead of switching to static demo mode', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('network down')));
    await expect(apiClient.getDashboardOverview()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(isStaticDemoMode()).toBe(false);
  });

  it('surfaces 404 and 405 responses instead of switching to static demo mode', async () => {
    for (const status of [404, 405]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'nope' }), { status })));
      const err = await apiClient.getDeviceDetail('missing').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(status);
      expect(isStaticDemoMode()).toBe(false);
    }
  });
});
