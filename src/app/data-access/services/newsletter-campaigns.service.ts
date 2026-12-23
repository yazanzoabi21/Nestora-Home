import { Injectable, inject } from '@angular/core';

import { ADMIN_SUPABASE } from '../../core/tokens';
import {
  NEWSLETTER_AUDIENCES,
  NewsletterAudience,
  NewsletterCampaignDetail,
  NewsletterCampaignDetails,
  NewsletterCampaignInput,
  NewsletterCampaignRecipient,
  NewsletterCampaignSummary,
  NewsletterDeliveryStatus,
  NewsletterErrorCode,
  NewsletterOverview,
  NewsletterPage,
  NewsletterSendResult,
  NewsletterSubscriber,
  NewsletterSubscriberStatusFilter,
} from '../models';

type JsonRecord = Record<string, unknown>;

interface RpcError {
  code?: string;
  message?: string;
}

const DELIVERY_STATUSES: readonly NewsletterDeliveryStatus[] = ['pending', 'sending', 'sent', 'failed', 'skipped'];

export class NewsletterServiceError extends Error {
  constructor(readonly code: NewsletterErrorCode) {
    super(code);
    this.name = 'NewsletterServiceError';
  }
}

const record = (value: unknown): JsonRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const optionalText = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const audience = (value: unknown): NewsletterAudience =>
  NEWSLETTER_AUDIENCES.find((option) => option === value) ?? 'all_subscribers';

/**
 * Admin newsletter data. Audiences, counts and sending are computed by database functions
 * that check the admin role; nothing here decides who receives an email.
 */
@Injectable({ providedIn: 'root' })
export class NewsletterCampaignsService {
  private readonly supabase = inject(ADMIN_SUPABASE);

  async getOverview(): Promise<NewsletterOverview> {
    const data = record(await this.call('admin_newsletter_overview'));
    return {
      activeSubscribers: count(data['activeSubscribers']),
      subscribers: count(data['subscribers']),
      campaigns: count(data['campaigns']),
    };
  }

  async getSubscribers(
    search: string,
    status: NewsletterSubscriberStatusFilter,
    page: number,
    size: number,
  ): Promise<NewsletterPage<NewsletterSubscriber>> {
    const data = record(
      await this.call('admin_newsletter_subscribers', {
        p_search: search.trim(),
        p_status: status,
        p_page: page,
        p_size: size,
      }),
    );
    return {
      total: count(data['total']),
      items: list(data['items']).map((value) => {
        const row = record(value);
        return {
          email: text(row['email']),
          locale: row['locale'] === 'ar' ? 'ar' : 'en',
          source: row['source'] === 'unsubscribe_link' || row['source'] === 'admin' ? row['source'] : 'footer',
          status: row['status'] === 'unsubscribed' ? 'unsubscribed' : 'active',
          subscribedAt: optionalText(row['subscribedAt']),
          unsubscribedAt: optionalText(row['unsubscribedAt']),
          hasOrdered: row['hasOrdered'] === true,
        };
      }),
    };
  }

  async unsubscribe(email: string): Promise<void> {
    await this.call('admin_unsubscribe_newsletter_subscriber', { p_email: email });
  }

  async getAudienceCount(target: NewsletterAudience): Promise<number> {
    return count(await this.call('admin_newsletter_audience_count', { p_audience: target }));
  }

  async sendCampaign(input: NewsletterCampaignInput): Promise<NewsletterSendResult> {
    const data = record(
      await this.call('admin_send_newsletter_campaign', {
        p_id: input.id,
        p_audience: input.audience,
        p_subject: input.subject.trim(),
        p_message: input.message.trim(),
        p_cta_label: input.ctaLabel?.trim() || null,
        p_cta_url: input.ctaUrl?.trim() || null,
        p_image_url: input.imageUrl?.trim() || null,
      }),
    );
    return { id: text(data['id']), recipients: count(data['recipients']), duplicate: data['duplicate'] === true };
  }

  async getCampaigns(page: number, size: number): Promise<NewsletterPage<NewsletterCampaignSummary>> {
    const data = record(await this.call('admin_newsletter_campaigns', { p_page: page, p_size: size }));
    return {
      total: count(data['total']),
      items: list(data['items']).map((value) => this.mapSummary(record(value))),
    };
  }

  async getCampaign(id: string, page: number, size: number): Promise<NewsletterCampaignDetails> {
    const data = record(await this.call('admin_newsletter_campaign', { p_id: id, p_page: page, p_size: size }));
    const campaign = record(data['campaign']);
    const detail: NewsletterCampaignDetail = {
      ...this.mapSummary(campaign),
      message: text(campaign['message']),
      ctaLabel: optionalText(campaign['ctaLabel']),
      ctaUrl: optionalText(campaign['ctaUrl']),
      imageUrl: optionalText(campaign['imageUrl']),
      sentBy: text(campaign['sentBy']),
    };
    return {
      campaign: detail,
      deliveryActive: data['deliveryActive'] === true,
      items: list(data['items']).map((value): NewsletterCampaignRecipient => {
        const row = record(value);
        return {
          email: text(row['email']),
          isSubscriber: row['isSubscriber'] === true,
          status: DELIVERY_STATUSES.find((status) => status === row['status']) ?? 'pending',
          attempts: count(row['attempts']),
          sentAt: optionalText(row['sentAt']),
          errorCode: optionalText(row['errorCode']),
        };
      }),
    };
  }

  private mapSummary(row: JsonRecord): NewsletterCampaignSummary {
    return {
      id: text(row['id']),
      subject: text(row['subject']),
      audience: audience(row['audience']),
      status: row['status'] === 'sent' ? 'sent' : 'sending',
      createdAt: text(row['createdAt']),
      completedAt: optionalText(row['completedAt']),
      recipients: count(row['recipients']),
      delivered: count(row['delivered']),
      sending: count(row['sending']),
      failed: count(row['failed']),
      unsubscribed: count(row['unsubscribed']),
    };
  }

  private async call(name: string, args?: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await this.supabase.rpc(name, args);
    if (error) throw new NewsletterServiceError(this.errorCode(error));
    return data;
  }

  private errorCode(error: RpcError): NewsletterErrorCode {
    switch (error.code) {
      case '42501':
        return 'ADMIN_REQUIRED';
      case 'P0002':
        return /recipient/i.test(error.message ?? '') ? 'NO_RECIPIENTS' : 'NOT_FOUND';
      case '22023':
        return 'INVALID_INPUT';
      default:
        return 'UNKNOWN';
    }
  }
}
