import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';

import { CustomerNewsletterService } from '../../services/customer-newsletter.service';

type UnsubscribeState = 'confirm' | 'working' | 'done' | 'not-found' | 'error';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Component({
  selector: 'app-newsletter-unsubscribe',
  standalone: true,
  imports: [RouterLink, TranslatePipe],
  templateUrl: './newsletter-unsubscribe.component.html',
  styleUrl: './newsletter-unsubscribe.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewsletterUnsubscribeComponent {
  private readonly newsletter = inject(CustomerNewsletterService);
  private readonly token = inject(ActivatedRoute).snapshot.queryParamMap.get('token') ?? '';

  readonly hasValidToken = UUID_PATTERN.test(this.token);
  // Require an explicit click so link scanners that prefetch email URLs cannot unsubscribe people.
  readonly state = signal<UnsubscribeState>(this.hasValidToken ? 'confirm' : 'not-found');
  readonly isWorking = computed(() => this.state() === 'working');

  async confirm(): Promise<void> {
    if (!this.hasValidToken || this.isWorking()) return;
    this.state.set('working');
    try {
      const removed = await this.newsletter.unsubscribe(this.token);
      this.state.set(removed ? 'done' : 'not-found');
    } catch {
      this.state.set('error');
    }
  }
}
