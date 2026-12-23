export type NewsletterAudience =
  | 'all_subscribers'
  | 'subscribed_no_orders'
  | 'subscribed_with_orders'
  | 'ordered_not_subscribed';

export const NEWSLETTER_AUDIENCES: readonly NewsletterAudience[] = [
  'all_subscribers',
  'subscribed_no_orders',
  'subscribed_with_orders',
  'ordered_not_subscribed',
];

export type NewsletterLocale = 'en' | 'ar';
export type NewsletterSubscriberStatus = 'active' | 'unsubscribed';
export type NewsletterSubscriberStatusFilter = 'all' | NewsletterSubscriberStatus;
export type NewsletterSubscriberSource = 'footer' | 'unsubscribe_link' | 'admin';
export type NewsletterCampaignStatus = 'sending' | 'sent';
export type NewsletterDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';

export interface NewsletterOverview {
  activeSubscribers: number;
  subscribers: number;
  campaigns: number;
}

export interface NewsletterPage<T> {
  total: number;
  items: T[];
}

export interface NewsletterSubscriber {
  email: string;
  locale: NewsletterLocale;
  source: NewsletterSubscriberSource;
  status: NewsletterSubscriberStatus;
  subscribedAt: string | null;
  unsubscribedAt: string | null;
  hasOrdered: boolean;
}

/** "Delivered" means accepted by the mail server (SMTP); there are no delivery webhooks. */
export interface NewsletterDeliveryCounts {
  recipients: number;
  delivered: number;
  sending: number;
  failed: number;
  unsubscribed: number;
}

export interface NewsletterCampaignSummary extends NewsletterDeliveryCounts {
  id: string;
  subject: string;
  audience: NewsletterAudience;
  status: NewsletterCampaignStatus;
  createdAt: string;
  completedAt: string | null;
}

export interface NewsletterCampaignDetail extends NewsletterCampaignSummary {
  message: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
  sentBy: string;
}

export interface NewsletterCampaignRecipient {
  email: string;
  isSubscriber: boolean;
  status: NewsletterDeliveryStatus;
  attempts: number;
  sentAt: string | null;
  errorCode: string | null;
}

export interface NewsletterCampaignDetails {
  campaign: NewsletterCampaignDetail;
  /** False until the delivery worker has been activated on the server. */
  deliveryActive: boolean;
  items: NewsletterCampaignRecipient[];
}

export interface NewsletterCampaignInput {
  /** Generated once per compose dialog so a retried request never sends twice. */
  id: string;
  audience: NewsletterAudience;
  subject: string;
  message: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
}

export interface NewsletterSendResult {
  id: string;
  recipients: number;
  duplicate: boolean;
}

/** Stable error codes thrown by NewsletterCampaignsService. */
export type NewsletterErrorCode =
  | 'ADMIN_REQUIRED'
  | 'NO_RECIPIENTS'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'UNKNOWN';
