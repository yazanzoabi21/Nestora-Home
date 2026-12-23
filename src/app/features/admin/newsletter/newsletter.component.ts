import { CurrencyPipe, DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { TranslatePipe } from '@ngx-translate/core';

import { ToastService } from '../../../core/services';
import {
  Discount,
  DiscountsService,
  MediaAsset,
  MediaFileType,
  NewsletterCampaign,
  NewsletterCampaignDraft,
  NewsletterCampaignKind,
  NewsletterCampaignsService,
  NewsletterSendProgress,
  NewsletterSubscriber,
  NewsletterSubscriberStats,
  PromotionSelectableProduct,
  PromotionsService,
} from '../../../data-access';
import { AdminFormModalComponent } from '../../../shared/ui/admin-form-modal';
import { AdminPaginationComponent, PaginationPageSize } from '../../../shared/ui/admin-pagination';
import { MediaPickerModalComponent } from '../../../shared/ui/media-picker-modal';
import { PromotionProductPickerComponent } from '../promotions-ads/promotion-product-picker';

type NewsletterTab = 'campaigns' | 'subscribers';

interface KindOption {
  value: NewsletterCampaignKind;
  labelKey: string;
  icon: string;
}

interface LinkOption {
  labelKey: string;
  url: string;
}

export const NEWSLETTER_MAX_PRODUCTS = 6;

const EMPTY_DRAFT: NewsletterCampaignDraft = {
  kind: 'new_products',
  subject: '',
  headline: '',
  message: '',
  imageUrl: null,
  ctaLabel: null,
  ctaUrl: null,
  discountId: null,
  productIds: [],
};

const KNOWN_ERRORS = new Set(['NEWSLETTER_SENDING_DISABLED', 'ADMIN_REQUIRED', 'CAMPAIGN_NOT_FOUND', 'SEND_STALLED']);

@Component({
  selector: 'app-newsletter',
  standalone: true,
  imports: [
    AdminFormModalComponent,
    AdminPaginationComponent,
    CurrencyPipe,
    DatePipe,
    MediaPickerModalComponent,
    PromotionProductPickerComponent,
    TranslatePipe,
  ],
  templateUrl: './newsletter.component.html',
  styleUrl: './newsletter.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewsletterComponent {
  private readonly newsletterService = inject(NewsletterCampaignsService);
  private readonly discountsService = inject(DiscountsService);
  private readonly promotionsService = inject(PromotionsService);
  private readonly toast = inject(ToastService);

  readonly maxProducts = NEWSLETTER_MAX_PRODUCTS;
  readonly mediaFileTypes: MediaFileType[] = ['image', 'banner'];

  readonly kindOptions: KindOption[] = [
    { value: 'new_collection', labelKey: 'NEWSLETTER_ADMIN.KIND.NEW_COLLECTION', icon: 'pi pi-sparkles' },
    { value: 'new_products', labelKey: 'NEWSLETTER_ADMIN.KIND.NEW_PRODUCTS', icon: 'pi pi-box' },
    { value: 'discount', labelKey: 'NEWSLETTER_ADMIN.KIND.DISCOUNT', icon: 'pi pi-percentage' },
    { value: 'announcement', labelKey: 'NEWSLETTER_ADMIN.KIND.ANNOUNCEMENT', icon: 'pi pi-megaphone' },
  ];

  readonly linkOptions: LinkOption[] = [
    { labelKey: 'NEWSLETTER_ADMIN.LINKS.NEW_ARRIVALS', url: '/shop/new-arrivals' },
    { labelKey: 'NEWSLETTER_ADMIN.LINKS.ALL_PRODUCTS', url: '/shop/all-products' },
    { labelKey: 'NEWSLETTER_ADMIN.LINKS.FLASH_DEALS', url: '/shop/flash-deals' },
    { labelKey: 'NEWSLETTER_ADMIN.LINKS.BEST_SELLERS', url: '/shop/best-sellers' },
  ];

  readonly tab = signal<NewsletterTab>('campaigns');
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  readonly stats = signal<NewsletterSubscriberStats>({ totalSubscribers: 0, newLast30Days: 0 });
  readonly campaigns = signal<NewsletterCampaign[]>([]);
  readonly discounts = signal<Discount[]>([]);
  readonly products = signal<PromotionSelectableProduct[]>([]);

  readonly form = signal<NewsletterCampaignDraft>({ ...EMPTY_DRAFT });
  readonly editingId = signal<string | null>(null);
  readonly submitted = signal(false);
  readonly saving = signal(false);
  readonly testing = signal(false);
  readonly sendingId = signal<string | null>(null);
  readonly progress = signal<NewsletterSendProgress | null>(null);

  readonly isProductPickerOpen = signal(false);
  readonly isMediaPickerOpen = signal(false);
  readonly isSendConfirmOpen = signal(false);
  readonly campaignPendingDelete = signal<NewsletterCampaign | null>(null);

  readonly subscribers = signal<NewsletterSubscriber[]>([]);
  readonly subscribersTotal = signal(0);
  readonly subscribersLoading = signal(false);
  readonly subscriberSearch = signal('');
  readonly subscriberPage = signal(1);
  readonly subscriberPageSize = signal<PaginationPageSize>(20);

  private subscriberSearchTimer: ReturnType<typeof setTimeout> | null = null;

  readonly sentCampaignsCount = computed(
    () => this.campaigns().filter((campaign) => campaign.status === 'sent').length,
  );

  readonly busy = computed(() => this.saving() || this.testing() || this.sendingId() !== null);

  readonly usableDiscounts = computed(() => {
    const now = Date.now();
    return this.discounts().filter(
      (discount) =>
        discount.is_active &&
        Boolean(discount.code?.trim()) &&
        (!discount.end_date || new Date(discount.end_date).getTime() > now),
    );
  });

  readonly selectedDiscount = computed(
    () => this.discounts().find((discount) => discount.id === this.form().discountId) ?? null,
  );

  readonly selectedProducts = computed(() => {
    const byId = new Map(this.products().map((product) => [product.id, product]));
    return this.form()
      .productIds.map((id) => byId.get(id))
      .filter((product): product is PromotionSelectableProduct => Boolean(product));
  });

  readonly validation = computed(() => {
    const form = this.form();
    const ctaUrl = form.ctaUrl?.trim() ?? '';
    return {
      subject: !form.subject.trim(),
      headline: !form.headline.trim(),
      message: !form.message.trim(),
      ctaUrl: Boolean(ctaUrl) && !/^(https:\/\/[^\s]+|\/[^/\s][^\s]*)$/.test(ctaUrl),
    };
  });

  readonly isValid = computed(() => !Object.values(this.validation()).some(Boolean));

  readonly progressPercent = computed(() => {
    const progress = this.progress();
    if (!progress || progress.recipientCount === 0) return 0;
    const done = progress.sentCount + progress.failedCount;
    return Math.min(100, Math.round((done / progress.recipientCount) * 100));
  });

  readonly previewParagraphs = computed(() =>
    this.form()
      .message.trim()
      .split(/\n{2,}/)
      .filter(Boolean),
  );

  constructor() {
    void this.load();
  }

  setTab(tab: NewsletterTab): void {
    this.tab.set(tab);
    if (tab === 'subscribers' && this.subscribers().length === 0) {
      void this.loadSubscribers();
    }
  }

  setKind(kind: NewsletterCampaignKind): void {
    this.form.update((form) => ({ ...form, kind }));
  }

  updateText(field: 'subject' | 'headline' | 'message' | 'ctaLabel' | 'ctaUrl', event: Event): void {
    const value = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    this.form.update((form) => ({ ...form, [field]: value }));
  }

  setCtaUrl(url: string): void {
    this.form.update((form) => ({ ...form, ctaUrl: url }));
  }

  updateDiscount(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.form.update((form) => ({ ...form, discountId: value || null }));
  }

  openProductPicker(): void {
    this.isProductPickerOpen.set(true);
  }

  closeProductPicker(): void {
    this.isProductPickerOpen.set(false);
  }

  applyProducts(productIds: string[]): void {
    if (productIds.length > this.maxProducts) {
      this.toast.warn('Newsletter', `Only the first ${this.maxProducts} products will be featured.`);
    }
    this.form.update((form) => ({ ...form, productIds: productIds.slice(0, this.maxProducts) }));
    this.isProductPickerOpen.set(false);
  }

  removeProduct(productId: string): void {
    this.form.update((form) => ({
      ...form,
      productIds: form.productIds.filter((id) => id !== productId),
    }));
  }

  openMediaPicker(): void {
    this.isMediaPickerOpen.set(true);
  }

  closeMediaPicker(): void {
    this.isMediaPickerOpen.set(false);
  }

  selectImage(asset: MediaAsset): void {
    this.form.update((form) => ({ ...form, imageUrl: asset.file_url }));
    this.isMediaPickerOpen.set(false);
  }

  removeImage(): void {
    this.form.update((form) => ({ ...form, imageUrl: null }));
  }

  newCampaign(): void {
    this.form.set({ ...EMPTY_DRAFT });
    this.editingId.set(null);
    this.submitted.set(false);
    this.progress.set(null);
  }

  editCampaign(campaign: NewsletterCampaign): void {
    this.form.set(this.toDraft(campaign));
    this.editingId.set(campaign.status === 'draft' ? campaign.id : null);
    this.submitted.set(false);
    this.progress.set(null);
    this.tab.set('campaigns');
    globalThis.scrollTo?.({ top: 0, behavior: 'smooth' });
  }

  async saveDraft(): Promise<void> {
    const saved = await this.persistDraft();
    if (saved) this.toast.success('Newsletter', 'Draft saved.');
  }

  async sendTest(): Promise<void> {
    const saved = await this.persistDraft();
    if (!saved) return;

    this.testing.set(true);
    try {
      await this.newsletterService.sendTest(saved.id);
      this.toast.success('Newsletter', 'Test email sent to the store mailbox.');
    } catch (error) {
      this.toast.failed('Test email', this.errorMessage(error));
    } finally {
      this.testing.set(false);
    }
  }

  openSendConfirm(): void {
    this.submitted.set(true);
    if (!this.isValid()) return;
    if (this.stats().totalSubscribers === 0) {
      this.toast.warn('Newsletter', 'There are no subscribers yet.');
      return;
    }
    this.isSendConfirmOpen.set(true);
  }

  closeSendConfirm(): void {
    if (!this.sendingId()) this.isSendConfirmOpen.set(false);
  }

  async confirmSend(): Promise<void> {
    const saved = await this.persistDraft();
    this.isSendConfirmOpen.set(false);
    if (!saved) return;
    const finished = await this.runSend(saved.id);
    if (finished) this.newCampaign();
  }

  async resumeSend(campaign: NewsletterCampaign): Promise<void> {
    await this.runSend(campaign.id);
  }

  requestDelete(campaign: NewsletterCampaign): void {
    this.campaignPendingDelete.set(campaign);
  }

  cancelDelete(): void {
    this.campaignPendingDelete.set(null);
  }

  async confirmDelete(): Promise<void> {
    const campaign = this.campaignPendingDelete();
    if (!campaign) return;
    this.saving.set(true);
    try {
      await this.newsletterService.deleteDraft(campaign.id);
      this.campaigns.update((campaigns) => campaigns.filter((item) => item.id !== campaign.id));
      if (this.editingId() === campaign.id) this.newCampaign();
      this.toast.deleted('Draft');
    } catch (error) {
      this.toast.failed('Delete draft', this.errorMessage(error));
    } finally {
      this.saving.set(false);
      this.campaignPendingDelete.set(null);
    }
  }

  onSubscriberSearch(event: Event): void {
    this.subscriberSearch.set((event.target as HTMLInputElement).value);
    this.subscriberPage.set(1);
    if (this.subscriberSearchTimer) clearTimeout(this.subscriberSearchTimer);
    this.subscriberSearchTimer = setTimeout(() => void this.loadSubscribers(), 300);
  }

  onSubscriberPageChange(page: number): void {
    this.subscriberPage.set(page);
    void this.loadSubscribers();
  }

  onSubscriberPageSizeChange(size: PaginationPageSize): void {
    this.subscriberPageSize.set(size);
    this.subscriberPage.set(1);
    void this.loadSubscribers();
  }

  kindLabelKey(kind: NewsletterCampaignKind): string {
    return this.kindOptions.find((option) => option.value === kind)?.labelKey ?? 'NEWSLETTER_ADMIN.KIND.ANNOUNCEMENT';
  }

  discountLabel(discount: Discount): string {
    const value = Number(discount.discount_value ?? 0);
    switch (discount.discount_type) {
      case 'percentage':
        return `${discount.code} · ${value}%`;
      case 'fixed_amount':
        return `${discount.code} · $${value}`;
      default:
        return discount.code;
    }
  }

  displayPrice(product: PromotionSelectableProduct): number {
    return product.sale_price !== null && product.sale_price < product.price ? product.sale_price : product.price;
  }

  private async runSend(campaignId: string): Promise<boolean> {
    this.sendingId.set(campaignId);
    this.progress.set(null);
    try {
      let progress: NewsletterSendProgress;
      let processed = -1;
      do {
        progress = await this.newsletterService.sendNextBatch(campaignId);
        this.progress.set(progress);
        this.updateCampaignProgress(campaignId, progress);

        // Recipients claimed by an interrupted request stay locked for a few minutes; stop instead of spinning.
        const done = progress.sentCount + progress.failedCount;
        if (progress.remaining > 0 && done === processed) throw new Error('SEND_STALLED');
        processed = done;
      } while (progress.remaining > 0 && progress.status === 'sending');

      this.toast.success(
        'Newsletter sent',
        `${progress.sentCount} delivered${progress.failedCount ? `, ${progress.failedCount} failed` : ''}.`,
      );
      await this.refreshCampaigns();
      return true;
    } catch (error) {
      this.toast.failed('Sending newsletter', this.errorMessage(error));
      await this.refreshCampaigns();
      return false;
    } finally {
      this.sendingId.set(null);
    }
  }

  private updateCampaignProgress(campaignId: string, progress: NewsletterSendProgress): void {
    this.campaigns.update((campaigns) =>
      campaigns.map((campaign) =>
        campaign.id === campaignId
          ? {
              ...campaign,
              status: progress.status,
              recipientCount: progress.recipientCount,
              sentCount: progress.sentCount,
              failedCount: progress.failedCount,
            }
          : campaign,
      ),
    );
  }

  private async persistDraft(): Promise<NewsletterCampaign | null> {
    this.submitted.set(true);
    if (!this.isValid()) {
      this.toast.warn('Newsletter', 'Please complete the required fields.');
      return null;
    }

    this.saving.set(true);
    try {
      const saved = await this.newsletterService.saveDraft(this.form(), this.editingId());
      this.editingId.set(saved.id);
      this.campaigns.update((campaigns) => [saved, ...campaigns.filter((campaign) => campaign.id !== saved.id)]);
      return saved;
    } catch (error) {
      this.toast.failed('Saving draft', this.errorMessage(error));
      return null;
    } finally {
      this.saving.set(false);
    }
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const [stats, campaigns, discounts, products] = await Promise.all([
        this.newsletterService.getSubscriberStats(),
        this.newsletterService.getCampaigns(),
        this.discountsService.getDiscounts(),
        this.promotionsService.getSelectableProducts(),
      ]);
      this.stats.set(stats);
      this.campaigns.set(campaigns);
      this.discounts.set(discounts);
      this.products.set(products);
    } catch (error) {
      this.error.set(this.errorMessage(error));
    } finally {
      this.loading.set(false);
    }
  }

  private async refreshCampaigns(): Promise<void> {
    try {
      const [stats, campaigns] = await Promise.all([
        this.newsletterService.getSubscriberStats(),
        this.newsletterService.getCampaigns(),
      ]);
      this.stats.set(stats);
      this.campaigns.set(campaigns);
    } catch {
      // Keep the optimistic progress already shown; the next page load reconciles.
    }
  }

  private async loadSubscribers(): Promise<void> {
    const pageSize = this.subscriberPageSize();
    const limit = pageSize === 'all' ? 200 : pageSize;
    const offset = pageSize === 'all' ? 0 : (this.subscriberPage() - 1) * limit;

    this.subscribersLoading.set(true);
    try {
      const page = await this.newsletterService.getSubscribers(this.subscriberSearch(), limit, offset);
      this.subscribers.set(page.subscribers);
      this.subscribersTotal.set(page.total);
    } catch (error) {
      this.toast.failed('Loading subscribers', this.errorMessage(error));
    } finally {
      this.subscribersLoading.set(false);
    }
  }

  private toDraft(campaign: NewsletterCampaign): NewsletterCampaignDraft {
    return {
      kind: campaign.kind,
      subject: campaign.subject,
      headline: campaign.headline,
      message: campaign.message,
      imageUrl: campaign.imageUrl,
      ctaLabel: campaign.ctaLabel,
      ctaUrl: campaign.ctaUrl,
      discountId: campaign.discountId,
      productIds: [...campaign.productIds],
    };
  }

  private errorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : '';
    if (KNOWN_ERRORS.has(message)) {
      switch (message) {
        case 'NEWSLETTER_SENDING_DISABLED':
          return 'Email sending is not enabled on the server yet.';
        case 'ADMIN_REQUIRED':
          return 'Your account is not allowed to send newsletters.';
        case 'SEND_STALLED':
          return 'Some emails are still being processed. Use "Resume sending" in a few minutes.';
        default:
          return 'This campaign no longer exists.';
      }
    }
    return message || 'Something went wrong. Please try again.';
  }
}
