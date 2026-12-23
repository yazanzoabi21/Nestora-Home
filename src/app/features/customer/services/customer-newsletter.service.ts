import { Injectable, inject } from '@angular/core';

import { CUSTOMER_SUPABASE } from '../../../core/tokens';

export type NewsletterSignupLocale = 'en' | 'ar';
export type NewsletterSignupSource = 'footer';
export type NewsletterSignupResult =
  | 'subscribed'
  | 'already_subscribed'
  | 'resubscribed'
  | 'rate_limited'
  | 'login_required';

const SIGNUP_RESULTS: readonly NewsletterSignupResult[] = [
  'subscribed',
  'already_subscribed',
  'resubscribed',
  'rate_limited',
  'login_required',
];

@Injectable({ providedIn: 'root' })
export class CustomerNewsletterService {
  private readonly supabase = inject(CUSTOMER_SUPABASE);

  /**
   * Validation, normalization, duplicate handling, reactivation and rate limiting all happen in
   * the database function; subscriber rows are never readable from the browser.
   */
  async subscribe(
    email: string,
    locale: NewsletterSignupLocale,
    source: NewsletterSignupSource = 'footer',
  ): Promise<NewsletterSignupResult> {
    const { data, error } = await this.supabase.rpc('subscribe_newsletter', {
      p_email: email.trim().toLowerCase(),
      p_locale: locale,
      p_source: source,
    });
    if (error) throw error;

    const result = SIGNUP_RESULTS.find((value) => value === data);
    if (!result) throw new Error('Unexpected newsletter signup result.');
    return result;
  }

  /** Unsubscribes the address linked to an email unsubscribe token. Returns false for unknown tokens. */
  async unsubscribe(token: string): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('newsletter_unsubscribe', { p_token: token });
    if (error) throw error;
    return data === true;
  }
}
