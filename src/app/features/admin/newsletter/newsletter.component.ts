import { DatePipe, DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';

import { ToastService } from '../../../core/services';
import {
  NEWSLETTER_AUDIENCES,
  NewsletterAudience,
  NewsletterCampaignDetails,
  NewsletterCampaignSummary,
  NewsletterCampaignsService,
  NewsletterErrorCode,
  NewsletterOverview,
  NewsletterServiceError,
  NewsletterSubscriber,
  NewsletterSubscriberStatusFilter,
  UploadService,
} from '../../../data-access';
import { AdminFormModalComponent } from '../../../shared/ui/admin-form-modal';
import { AdminPaginationComponent, PaginationPageSize } from '../../../shared/ui/admin-pagination';

type NewsletterTab = 'campaigns' | 'subscribers';
type LoadState = 'loading' | 'ready' | 'error';

interface ComposeForm {
  audience: NewsletterAudience;
  subject: string;
  message: string;
  ctaLabel: string;
  ctaUrl: string;
  imageUrl: string;
}

type ComposeTextField = Exclude<keyof ComposeForm, 'audience' | 'imageUrl'>;

export const NEWSLETTER_LIMITS = { subject: 150, message: 5000, ctaLabel: 40, ctaUrl: 2000 } as const;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const LINK_PATTERN = /^(https:\/\/[^\s<>"]+|\/(?!\/)[^\s<>"]*)$/;
const PAGE_SIZES: PaginationPageSize[] = [10, 20, 50];
const AUTO_REFRESH_MS = 30_000;

const EMPTY_FORM: ComposeForm = {
  audience: 'all_subscribers',
  subject: '',
  message: '',
  ctaLabel: '',
  ctaUrl: '',
  imageUrl: '',
};

function errorKey(error: unknown): string {
  const code: NewsletterErrorCode = error instanceof NewsletterServiceError ? error.code : 'UNKNOWN';
  return `NEWSLETTER_ADMIN.ERRORS.${code}`;
}

function newRequestId(): string {
  return crypto.randomUUID();
}

@Component({
  selector: 'app-newsletter',
  standalone: true,
  imports: [AdminFormModalComponent, AdminPaginationComponent, DatePipe, DecimalPipe, TranslatePipe],
  templateUrl: './newsletter.component.html',
  styleUrl: './newsletter.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewsletterComponent {
  private readonly newsletter = inject(NewsletterCampaignsService);
  private readonly uploads = inject(UploadService);
  private readonly toast = inject(ToastService);
  private readonly translate = inject(TranslateService);

  readonly audiences = NEWSLETTER_AUDIENCES;
  readonly limits = NEWSLETTER_LIMITS;
  readonly pageSizes = PAGE_SIZES;
  readonly statusFilters: NewsletterSubscriberStatusFilter[] = ['all', 'active', 'unsubscribed'];

  readonly tab = signal<NewsletterTab>('campaigns');
  readonly overview = signal<NewsletterOverview>({ activeSubscribers: 0, subscribers: 0, campaigns: 0 });

  // Sent emails
  readonly campaigns = signal<NewsletterCampaignSummary[]>([]);
  readonly campaignsTotal = signal(0);
  readonly campaignsState = signal<LoadState>('loading');
  readonly campaignsError = signal('');
  readonly campaignPage = signal(1);
  readonly campaignPageSize = signal<PaginationPageSize>(10);
  readonly hasSendingCampaign = computed(() => this.campaigns().some((campaign) => campaign.status === 'sending'));

  // Subscribers
  readonly subscribers = signal<NewsletterSubscriber[]>([]);
  readonly subscribersTotal = signal(0);
  readonly subscribersState = signal<LoadState>('loading');
  readonly subscribersError = signal('');
  readonly subscriberSearch = signal('');
  readonly subscriberStatus = signal<NewsletterSubscriberStatusFilter>('all');
  readonly subscriberPage = signal(1);
  readonly subscriberPageSize = signal<PaginationPageSize>(20);
  readonly pendingUnsubscribe = signal<NewsletterSubscriber | null>(null);
  readonly unsubscribing = signal(false);

  // New email
  readonly composeOpen = signal(false);
  readonly form = signal<ComposeForm>({ ...EMPTY_FORM });
  readonly submitted = signal(false);
  readonly audienceCount = signal<number | null>(null);
  readonly countLoading = signal(false);
  readonly countError = signal(false);
  readonly uploadingImage = signal(false);
  readonly imageError = signal('');
  readonly confirmOpen = signal(false);
  readonly sending = signal(false);
  readonly sendError = signal('');
  private requestId = newRequestId();
  private countRequest = 0;

  // Details
  readonly detailsOpen = signal(false);
  readonly details = signal<NewsletterCampaignDetails | null>(null);
  readonly detailsState = signal<LoadState>('loading');
  readonly detailsError = signal('');
  readonly detailsPage = signal(1);
  private detailsId: string | null = null;

  private subscriberSearchTimer: ReturnType<typeof setTimeout> | null = null;

  readonly errors = computed(() => {
    const form = this.form();
    const subject = form.subject.trim();
    const message = form.message.trim();
    const ctaLabel = form.ctaLabel.trim();
    const ctaUrl = form.ctaUrl.trim();
    return {
      subject: !subject ? 'REQUIRED' : subject.length > NEWSLETTER_LIMITS.subject ? 'TOO_LONG' : '',
      message: !message ? 'REQUIRED' : message.length > NEWSLETTER_LIMITS.message ? 'TOO_LONG' : '',
      ctaLabel: !ctaLabel && ctaUrl ? 'CTA_LABEL_REQUIRED' : ctaLabel.length > NEWSLETTER_LIMITS.ctaLabel ? 'TOO_LONG' : '',
      ctaUrl: !ctaUrl && ctaLabel ? 'CTA_URL_REQUIRED' : ctaUrl && !LINK_PATTERN.test(ctaUrl) ? 'INVALID_LINK' : '',
    };
  });

  readonly formValid = computed(() => Object.values(this.errors()).every((error) => !error));
  readonly canSend = computed(
    () =>
      !this.sending() &&
      !this.countLoading() &&
      !this.uploadingImage() &&
      (this.audienceCount() ?? 0) > 0,
  );

  constructor() {
    void this.loadOverview();
    void this.loadCampaigns();
    void this.loadSubscribers();

    // Keep progress fresh while a campaign is still being delivered in the background.
    effect((onCleanup) => {
      if (this.tab() !== 'campaigns' || !this.hasSendingCampaign()) return;
      const timer = setInterval(() => void this.refreshCampaigns(true), AUTO_REFRESH_MS);
      onCleanup(() => clearInterval(timer));
    });

    inject(DestroyRef).onDestroy(() => {
      if (this.subscriberSearchTimer) clearTimeout(this.subscriberSearchTimer);
    });
  }

  setTab(tab: NewsletterTab): void {
    this.tab.set(tab);
  }

  // ---- Loading -----------------------------------------------------------

  async loadOverview(): Promise<void> {
    try {
      this.overview.set(await this.newsletter.getOverview());
    } catch {
      // Counts are secondary; each table shows its own error state.
    }
  }

  async loadCampaigns(silent = false): Promise<void> {
    if (!silent) this.campaignsState.set('loading');
    try {
      const page = await this.newsletter.getCampaigns(this.campaignPage(), this.size(this.campaignPageSize()));
      this.campaigns.set(page.items);
      this.campaignsTotal.set(page.total);
      this.campaignsState.set('ready');
    } catch (error) {
      if (silent && this.campaignsState() === 'ready') return;
      this.campaignsError.set(errorKey(error));
      this.campaignsState.set('error');
    }
  }

  async refreshCampaigns(silent = false): Promise<void> {
    await Promise.all([this.loadCampaigns(silent), this.loadOverview()]);
  }

  async loadSubscribers(): Promise<void> {
    this.subscribersState.set('loading');
    try {
      const page = await this.newsletter.getSubscribers(
        this.subscriberSearch(),
        this.subscriberStatus(),
        this.subscriberPage(),
        this.size(this.subscriberPageSize()),
      );
      this.subscribers.set(page.items);
      this.subscribersTotal.set(page.total);
      this.subscribersState.set('ready');
    } catch (error) {
      this.subscribersError.set(errorKey(error));
      this.subscribersState.set('error');
    }
  }

  // ---- Sent emails -------------------------------------------------------

  setCampaignPage(page: number): void {
    this.campaignPage.set(page);
    void this.loadCampaigns();
  }

  setCampaignPageSize(size: PaginationPageSize): void {
    this.campaignPageSize.set(size);
  }

  async openDetails(campaign: NewsletterCampaignSummary): Promise<void> {
    this.detailsId = campaign.id;
    this.detailsPage.set(1);
    this.details.set(null);
    this.detailsOpen.set(true);
    await this.loadDetails();
  }

  async loadDetails(): Promise<void> {
    if (!this.detailsId) return;
    const id = this.detailsId;
    this.detailsState.set('loading');
    try {
      const details = await this.newsletter.getCampaign(id, this.detailsPage(), 20);
      if (this.detailsId !== id) return;
      this.details.set(details);
      this.detailsState.set('ready');
    } catch (error) {
      this.detailsError.set(errorKey(error));
      this.detailsState.set('error');
    }
  }

  setDetailsPage(page: number): void {
    this.detailsPage.set(page);
    void this.loadDetails();
  }

  closeDetails(): void {
    this.detailsOpen.set(false);
    this.detailsId = null;
  }

  // ---- Subscribers -------------------------------------------------------

  onSubscriberSearch(event: Event): void {
    this.subscriberSearch.set((event.target as HTMLInputElement).value);
    if (this.subscriberSearchTimer) clearTimeout(this.subscriberSearchTimer);
    this.subscriberSearchTimer = setTimeout(() => {
      this.subscriberPage.set(1);
      void this.loadSubscribers();
    }, 300);
  }

  setSubscriberStatus(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.subscriberStatus.set(this.statusFilters.find((status) => status === value) ?? 'all');
    this.subscriberPage.set(1);
    void this.loadSubscribers();
  }

  setSubscriberPage(page: number): void {
    this.subscriberPage.set(page);
    void this.loadSubscribers();
  }

  setSubscriberPageSize(size: PaginationPageSize): void {
    this.subscriberPageSize.set(size);
  }

  askUnsubscribe(subscriber: NewsletterSubscriber): void {
    this.pendingUnsubscribe.set(subscriber);
  }

  cancelUnsubscribe(): void {
    if (!this.unsubscribing()) this.pendingUnsubscribe.set(null);
  }

  async confirmUnsubscribe(): Promise<void> {
    const subscriber = this.pendingUnsubscribe();
    if (!subscriber || this.unsubscribing()) return;
    this.unsubscribing.set(true);
    try {
      await this.newsletter.unsubscribe(subscriber.email);
      this.toast.success(this.translate.instant('NEWSLETTER_ADMIN.TOAST.UNSUBSCRIBED'));
      this.pendingUnsubscribe.set(null);
      await Promise.all([this.loadSubscribers(), this.loadOverview()]);
    } catch (error) {
      this.toast.error(this.translate.instant(errorKey(error)));
    } finally {
      this.unsubscribing.set(false);
    }
  }

  // ---- New email ---------------------------------------------------------

  openCompose(): void {
    this.form.set({ ...EMPTY_FORM });
    this.submitted.set(false);
    this.imageError.set('');
    this.sendError.set('');
    this.requestId = newRequestId();
    this.composeOpen.set(true);
    void this.loadAudienceCount();
  }

  closeCompose(): void {
    if (this.sending()) return;
    this.confirmOpen.set(false);
    this.composeOpen.set(false);
  }

  setAudience(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    const audience = this.audiences.find((option) => option === value);
    if (!audience) return;
    this.form.update((form) => ({ ...form, audience }));
    void this.loadAudienceCount();
  }

  updateField(field: ComposeTextField, event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    this.form.update((form) => ({ ...form, [field]: value }));
  }

  async loadAudienceCount(): Promise<number | null> {
    const request = ++this.countRequest;
    this.countLoading.set(true);
    this.countError.set(false);
    try {
      const value = await this.newsletter.getAudienceCount(this.form().audience);
      if (request !== this.countRequest) return null;
      this.audienceCount.set(value);
      return value;
    } catch {
      if (request !== this.countRequest) return null;
      this.audienceCount.set(null);
      this.countError.set(true);
      return null;
    } finally {
      if (request === this.countRequest) this.countLoading.set(false);
    }
  }

  async onImageSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.imageError.set('');
    if (!IMAGE_TYPES.includes(file.type)) {
      this.imageError.set('NEWSLETTER_ADMIN.VALIDATION.IMAGE_TYPE');
      return;
    }
    if (file.size > IMAGE_MAX_BYTES) {
      this.imageError.set('NEWSLETTER_ADMIN.VALIDATION.IMAGE_SIZE');
      return;
    }
    this.uploadingImage.set(true);
    try {
      const url = await this.uploads.uploadNewsletterImage(file);
      this.form.update((form) => ({ ...form, imageUrl: url }));
    } catch {
      this.imageError.set('NEWSLETTER_ADMIN.VALIDATION.IMAGE_UPLOAD');
    } finally {
      this.uploadingImage.set(false);
    }
  }

  removeImage(): void {
    this.form.update((form) => ({ ...form, imageUrl: '' }));
  }

  /** Validates, re-checks the live count, then asks for confirmation (emails cannot be recalled). */
  async reviewSend(): Promise<void> {
    this.submitted.set(true);
    this.sendError.set('');
    if (!this.formValid() || !this.canSend()) return;
    const latest = await this.loadAudienceCount();
    if (latest && latest > 0) this.confirmOpen.set(true);
  }

  cancelConfirm(): void {
    if (!this.sending()) this.confirmOpen.set(false);
  }

  async send(): Promise<void> {
    if (this.sending()) return;
    const form = this.form();
    this.sending.set(true);
    this.sendError.set('');
    try {
      const result = await this.newsletter.sendCampaign({
        id: this.requestId,
        audience: form.audience,
        subject: form.subject,
        message: form.message,
        ctaLabel: form.ctaLabel || null,
        ctaUrl: form.ctaUrl || null,
        imageUrl: form.imageUrl || null,
      });
      this.toast.success(
        this.translate.instant('NEWSLETTER_ADMIN.TOAST.QUEUED', { count: result.recipients }),
      );
      this.confirmOpen.set(false);
      this.composeOpen.set(false);
      this.campaignPage.set(1);
      this.tab.set('campaigns');
      await this.refreshCampaigns();
    } catch (error) {
      // The same request id is kept, so retrying can never queue the campaign twice.
      this.sendError.set(errorKey(error));
      this.confirmOpen.set(false);
      if (error instanceof NewsletterServiceError && error.code === 'NO_RECIPIENTS') {
        void this.loadAudienceCount();
      }
    } finally {
      this.sending.set(false);
    }
  }

  // ---- View helpers ------------------------------------------------------

  audienceKey(audience: NewsletterAudience): string {
    return `NEWSLETTER_ADMIN.AUDIENCE.${audience.toUpperCase()}`;
  }

  campaignStatusKey(campaign: NewsletterCampaignSummary): string {
    if (campaign.status === 'sending') return 'NEWSLETTER_ADMIN.CAMPAIGN_STATUS.SENDING';
    return campaign.failed > 0
      ? 'NEWSLETTER_ADMIN.CAMPAIGN_STATUS.SENT_WITH_FAILURES'
      : 'NEWSLETTER_ADMIN.CAMPAIGN_STATUS.SENT';
  }

  private size(value: PaginationPageSize): number {
    return value === 'all' ? 50 : value;
  }
}
