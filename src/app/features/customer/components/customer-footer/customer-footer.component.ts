import { ChangeDetectionStrategy, Component, effect, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';

import { CustomerAuthService } from '../../../../core/services/auth';
import { TranslationService } from '../../../../core/services/translation/translation.service';
import { CUSTOMER_HELP_LINKS, CUSTOMER_SOCIAL_LINKS } from '../../config/customer-contact.config';
import {
  CustomerNewsletterService,
  NewsletterSignupResult,
} from '../../services/customer-newsletter.service';

type NewsletterFormStatus = 'idle' | NewsletterSignupResult | 'error';

@Component({
  selector: 'app-customer-footer',
  standalone: true,
  imports: [RouterLink, TranslatePipe, ReactiveFormsModule],
  templateUrl: './customer-footer.component.html',
  styleUrl: './customer-footer.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CustomerFooterComponent {
  private readonly newsletter = inject(CustomerNewsletterService);
  private readonly translation = inject(TranslationService);
  private readonly router = inject(Router);
  readonly auth = inject(CustomerAuthService);

  readonly helpLinks = CUSTOMER_HELP_LINKS;
  readonly socialLinks = CUSTOMER_SOCIAL_LINKS;
  readonly email = new FormControl('', {
    nonNullable: true,
    validators: [
      Validators.required,
      Validators.email,
      Validators.pattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/),
      Validators.maxLength(254),
    ],
  });
  readonly newsletterForm = new FormGroup({ email: this.email });
  readonly submitting = signal(false);
  readonly status = signal<NewsletterFormStatus>('idle');

  constructor() {
    // Signed-in customers get their account email prefilled; a typed value is never overwritten.
    effect(() => {
      const accountEmail = this.auth.user()?.email?.trim();
      if (accountEmail && !this.email.value && this.email.pristine) {
        this.email.setValue(accountEmail);
      }
      if (this.auth.isAuthenticated() && this.status() === 'login_required') {
        this.status.set('idle');
      }
    });
  }

  /** Returns to the current page after login so the visitor can finish subscribing. */
  loginQueryParams(): { returnUrl: string } {
    return { returnUrl: this.router.url };
  }

  async subscribe(): Promise<void> {
    if (this.submitting()) return;

    // Newsletter signup is for signed-in customers only; the database enforces the same rule.
    if (!this.auth.isAuthenticated()) {
      this.status.set('login_required');
      return;
    }

    this.email.setValue(this.email.value.trim());
    this.email.markAsTouched();
    this.status.set('idle');
    if (this.email.invalid) return;

    this.submitting.set(true);
    this.email.disable();
    try {
      const result = await this.newsletter.subscribe(this.email.value, this.translation.currentLang());
      // Keep the address after a rate limit or login prompt so the visitor need not retype it.
      if (result !== 'rate_limited' && result !== 'login_required') this.email.reset();
      this.status.set(result);
    } catch {
      this.status.set('error');
    } finally {
      this.email.enable();
      this.submitting.set(false);
    }
  }
}
