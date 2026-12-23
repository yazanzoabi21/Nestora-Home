import { Injectable, inject } from '@angular/core';
import { FunctionsHttpError } from '@supabase/supabase-js';

import { ADMIN_SUPABASE } from '../../core/tokens';
import {
  NewsletterCampaign,
  NewsletterCampaignDraft,
  NewsletterCampaignKind,
  NewsletterCampaignStatus,
  NewsletterSendProgress,
  NewsletterSubscriberPage,
  NewsletterSubscriberStats,
} from '../models';

const CAMPAIGN_SELECT = `
  id,
  kind,
  subject,
  headline,
  message,
  image_url,
  cta_label,
  cta_url,
  discount_id,
  product_ids,
  status,
  recipient_count,
  sent_count,
  failed_count,
  created_at,
  started_at,
  completed_at
`;

const SENDER_FUNCTION = 'newsletter-campaign-sender';

interface CampaignRow {
  id: string;
  kind: NewsletterCampaignKind;
  subject: string;
  headline: string;
  message: string;
  image_url: string | null;
  cta_label: string | null;
  cta_url: string | null;
  discount_id: string | null;
  product_ids: string[] | null;
  status: NewsletterCampaignStatus;
  recipient_count: number | null;
  sent_count: number | null;
  failed_count: number | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

interface SubscriberRow {
  email: string;
  subscribed_at: string;
  total_count: number | string;
}

interface StatsRow {
  total_subscribers: number | string;
  new_last_30_days: number | string;
}

@Injectable({ providedIn: 'root' })
export class NewsletterCampaignsService {
  private readonly supabase = inject(ADMIN_SUPABASE);

  async getCampaigns(): Promise<NewsletterCampaign[]> {
    const { data, error } = await this.supabase
      .from('newsletter_campaigns')
      .select(CAMPAIGN_SELECT)
      .order('created_at', { ascending: false });
    if (error) throw new Error(error.message);
    return ((data ?? []) as CampaignRow[]).map((row) => this.mapCampaign(row));
  }

  async saveDraft(draft: NewsletterCampaignDraft, id: string | null): Promise<NewsletterCampaign> {
    const values = {
      kind: draft.kind,
      subject: draft.subject.trim(),
      headline: draft.headline.trim(),
      message: draft.message.trim(),
      image_url: draft.imageUrl?.trim() || null,
      cta_label: draft.ctaLabel?.trim() || null,
      cta_url: draft.ctaUrl?.trim() || null,
      discount_id: draft.discountId,
      product_ids: [...new Set(draft.productIds)],
    };

    const query = id
      ? this.supabase
          .from('newsletter_campaigns')
          .update({ ...values, updated_at: new Date().toISOString() })
          .eq('id', id)
      : this.supabase.from('newsletter_campaigns').insert(values);

    const { data, error } = await query.select(CAMPAIGN_SELECT).single();
    if (error) throw new Error(error.message);
    return this.mapCampaign(data as CampaignRow);
  }

  async deleteDraft(id: string): Promise<void> {
    const { error } = await this.supabase.from('newsletter_campaigns').delete().eq('id', id);
    if (error) throw new Error(error.message);
  }

  async getSubscriberStats(): Promise<NewsletterSubscriberStats> {
    const { data, error } = await this.supabase.rpc('admin_newsletter_subscriber_stats');
    if (error) throw new Error(error.message);
    const row = ((data ?? []) as StatsRow[])[0];
    return {
      totalSubscribers: Number(row?.total_subscribers ?? 0),
      newLast30Days: Number(row?.new_last_30_days ?? 0),
    };
  }

  async getSubscribers(search: string, limit: number, offset: number): Promise<NewsletterSubscriberPage> {
    const { data, error } = await this.supabase.rpc('admin_list_newsletter_subscribers', {
      p_search: search.trim() || null,
      p_limit: limit,
      p_offset: offset,
    });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as SubscriberRow[];
    return {
      subscribers: rows.map((row) => ({ email: row.email, subscribedAt: row.subscribed_at })),
      total: Number(rows[0]?.total_count ?? 0),
    };
  }

  /** Sends a [TEST] copy of the campaign to the store mailbox only. */
  async sendTest(campaignId: string): Promise<void> {
    await this.invokeSender<{ ok: boolean }>(campaignId, 'test');
  }

  /** Sends the next batch; call repeatedly until `remaining` is 0. Safe to resume after interruption. */
  async sendNextBatch(campaignId: string): Promise<NewsletterSendProgress> {
    const progress = await this.invokeSender<NewsletterSendProgress>(campaignId, 'batch');
    return {
      status: progress.status,
      recipientCount: Number(progress.recipientCount ?? 0),
      sentCount: Number(progress.sentCount ?? 0),
      failedCount: Number(progress.failedCount ?? 0),
      remaining: Number(progress.remaining ?? 0),
    };
  }

  private async invokeSender<T>(campaignId: string, mode: 'test' | 'batch'): Promise<T> {
    const { data, error } = await this.supabase.functions.invoke<T>(SENDER_FUNCTION, {
      body: { campaignId, mode },
    });

    if (error) {
      let code = 'SEND_FAILED';
      if (error instanceof FunctionsHttpError) {
        const body = (await error.context.json().catch(() => null)) as { error?: unknown } | null;
        if (typeof body?.error === 'string') code = body.error;
      }
      throw new Error(code);
    }
    if (data === null) throw new Error('SEND_FAILED');
    return data;
  }

  private mapCampaign(row: CampaignRow): NewsletterCampaign {
    return {
      id: row.id,
      kind: row.kind,
      subject: row.subject,
      headline: row.headline,
      message: row.message,
      imageUrl: row.image_url,
      ctaLabel: row.cta_label,
      ctaUrl: row.cta_url,
      discountId: row.discount_id,
      productIds: row.product_ids ?? [],
      status: row.status,
      recipientCount: Number(row.recipient_count ?? 0),
      sentCount: Number(row.sent_count ?? 0),
      failedCount: Number(row.failed_count ?? 0),
      createdAt: row.created_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
    };
  }
}
