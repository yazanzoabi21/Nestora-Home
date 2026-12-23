import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';

import { ADMIN_SUPABASE } from '../../core/tokens';
import { NewsletterCampaignsService, NewsletterServiceError } from './newsletter-campaigns.service';

describe('NewsletterCampaignsService', () => {
  const rpc = vi.fn();
  let service: NewsletterCampaignsService;

  beforeEach(() => {
    rpc.mockReset();
    TestBed.configureTestingModule({ providers: [{ provide: ADMIN_SUPABASE, useValue: { rpc } }] });
    service = TestBed.inject(NewsletterCampaignsService);
  });

  it('asks the backend for the audience count (audiences are never computed in the browser)', async () => {
    rpc.mockResolvedValue({ data: 12, error: null });
    await expect(service.getAudienceCount('ordered_not_subscribed')).resolves.toBe(12);
    expect(rpc).toHaveBeenCalledWith('admin_newsletter_audience_count', { p_audience: 'ordered_not_subscribed' });
  });

  it('sends with the dialog request id, trimmed text and empty optional fields as null', async () => {
    rpc.mockResolvedValue({ data: { id: 'req-1', recipients: 3, duplicate: false }, error: null });
    const result = await service.sendCampaign({
      id: 'req-1',
      audience: 'all_subscribers',
      subject: '  Hello ',
      message: ' Body ',
      ctaLabel: ' ',
      ctaUrl: null,
      imageUrl: '',
    });
    expect(result).toEqual({ id: 'req-1', recipients: 3, duplicate: false });
    expect(rpc).toHaveBeenCalledWith('admin_send_newsletter_campaign', {
      p_id: 'req-1',
      p_audience: 'all_subscribers',
      p_subject: 'Hello',
      p_message: 'Body',
      p_cta_label: null,
      p_cta_url: null,
      p_image_url: null,
    });
  });

  it('maps subscriber rows defensively', async () => {
    rpc.mockResolvedValue({
      data: {
        total: '1',
        items: [{ email: 'a@test.invalid', locale: 'ar', source: 'unsubscribe_link', status: 'unsubscribed',
          subscribedAt: null, unsubscribedAt: '2026-12-01T00:00:00Z', hasOrdered: true }],
      },
      error: null,
    });
    const page = await service.getSubscribers(' a@ ', 'unsubscribed', 2, 20);
    expect(rpc).toHaveBeenCalledWith('admin_newsletter_subscribers', {
      p_search: 'a@', p_status: 'unsubscribed', p_page: 2, p_size: 20,
    });
    expect(page).toEqual({
      total: 1,
      items: [{ email: 'a@test.invalid', locale: 'ar', source: 'unsubscribe_link', status: 'unsubscribed',
        subscribedAt: null, unsubscribedAt: '2026-12-01T00:00:00Z', hasOrdered: true }],
    });
  });

  it.each([
    [{ code: '42501', message: 'Admin access is required.' }, 'ADMIN_REQUIRED'],
    [{ code: 'P0002', message: 'No recipients for this audience' }, 'NO_RECIPIENTS'],
    [{ code: 'P0002', message: 'Campaign not found' }, 'NOT_FOUND'],
    [{ code: '22023', message: 'Invalid campaign content' }, 'INVALID_INPUT'],
    [{ code: 'XX000', message: 'boom' }, 'UNKNOWN'],
  ])('maps database error %o to %s', async (error, code) => {
    rpc.mockResolvedValue({ data: null, error });
    const promise = service.getOverview();
    await expect(promise).rejects.toBeInstanceOf(NewsletterServiceError);
    await expect(promise).rejects.toMatchObject({ code });
  });
});
