import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { CUSTOMER_SUPABASE } from '../../../core/tokens';
import { CustomerNewsletterService } from './customer-newsletter.service';

describe('CustomerNewsletterService', () => {
  const rpc = vi.fn();
  let service: CustomerNewsletterService;

  beforeEach(() => {
    rpc.mockReset().mockResolvedValue({ data: 'subscribed', error: null });
    TestBed.configureTestingModule({ providers: [
      { provide: CUSTOMER_SUPABASE, useValue: { rpc } },
    ] });
    service = TestBed.inject(CustomerNewsletterService);
  });

  it('normalizes the email and subscribes through the rate-limited RPC with language and source', async () => {
    await expect(service.subscribe('  Reader@Example.com  ', 'ar')).resolves.toBe('subscribed');
    expect(rpc).toHaveBeenCalledWith('subscribe_newsletter', {
      p_email: 'reader@example.com',
      p_locale: 'ar',
      p_source: 'footer',
    });
  });

  it.each(['already_subscribed', 'resubscribed', 'rate_limited'])('returns the %s result', async (result) => {
    rpc.mockResolvedValue({ data: result, error: null });
    await expect(service.subscribe('reader@example.com', 'en')).resolves.toBe(result);
  });

  it('rejects unexpected results and propagates database errors', async () => {
    rpc.mockResolvedValue({ data: 'something', error: null });
    await expect(service.subscribe('reader@example.com', 'en')).rejects.toThrow();

    const error = { code: '22023', message: 'Invalid email address' };
    rpc.mockResolvedValue({ data: null, error });
    await expect(service.subscribe('reader@example.com', 'en')).rejects.toEqual(error);
  });

  it('unsubscribes through the token RPC and reports unknown tokens', async () => {
    const token = '0b6c2f0e-6a7a-4a8e-9c55-1d2a3b4c5d6e';
    rpc.mockResolvedValue({ data: true, error: null });
    await expect(service.unsubscribe(token)).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith('newsletter_unsubscribe', { p_token: token });

    rpc.mockResolvedValue({ data: false, error: null });
    await expect(service.unsubscribe(token)).resolves.toBe(false);
  });
});
