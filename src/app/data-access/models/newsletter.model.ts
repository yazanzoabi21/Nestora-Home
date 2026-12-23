export type NewsletterCampaignKind = 'new_collection' | 'new_products' | 'discount' | 'announcement';
export type NewsletterCampaignStatus = 'draft' | 'sending' | 'sent';

export interface NewsletterCampaign {
  id: string;
  kind: NewsletterCampaignKind;
  subject: string;
  headline: string;
  message: string;
  imageUrl: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  discountId: string | null;
  productIds: string[];
  status: NewsletterCampaignStatus;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export type NewsletterCampaignDraft = Pick<
  NewsletterCampaign,
  'kind' | 'subject' | 'headline' | 'message' | 'imageUrl' | 'ctaLabel' | 'ctaUrl' | 'discountId' | 'productIds'
>;

export interface NewsletterSubscriberStats {
  totalSubscribers: number;
  newLast30Days: number;
}

export interface NewsletterSubscriber {
  email: string;
  subscribedAt: string;
}

export interface NewsletterSubscriberPage {
  subscribers: NewsletterSubscriber[];
  total: number;
}

export interface NewsletterSendProgress {
  status: NewsletterCampaignStatus;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  remaining: number;
}
