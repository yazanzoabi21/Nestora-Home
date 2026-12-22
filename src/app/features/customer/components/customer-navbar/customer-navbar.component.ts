import { CustomerCategoryLabelPipe } from '../../../../shared/pipes/customer-category-label.pipe';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { NavigationStart, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter } from 'rxjs';
import { Category } from '../../../../data-access/models';
import { CategoriesService } from '../../../../data-access/services';
import {
  CustomerPromotionAnnouncement,
  CustomerPromotionalBarService,
  CustomerShoppingStateService,
} from '../../services';
import { CustomerLogoutService } from '../../services/customer-logout.service';
import { CustomerAuthService } from '../../../../core/services/auth';
import { TranslatePipe } from '@ngx-translate/core';
import { CustomerLanguageSwitchComponent } from '../customer-language-switch/customer-language-switch.component';
import { CustomerGlobalSearchComponent } from '../customer-global-search/customer-global-search.component';

interface CustomerNavLink {
  labelKey: string;
  path: string;
}

@Component({
  selector: 'app-customer-navbar',
  standalone: true,
  host: {
    class: 'contents',
  },
  imports: [CustomerCategoryLabelPipe,
    CustomerLanguageSwitchComponent,
    CustomerGlobalSearchComponent,
    RouterLink,
    RouterLinkActive,
    TranslatePipe,
  ],
  templateUrl: './customer-navbar.component.html',
  styleUrl: './customer-navbar.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CustomerNavbarComponent {
  readonly shopping = inject(CustomerShoppingStateService);
  readonly categoriesMenuOpen = signal(false);
  readonly mobileCategoriesMenuOpen = signal(false);
  readonly mobileMenuOpen = signal(false);
  readonly navbarCategories = signal<Category[]>([]);
  readonly subCategories = computed(() =>
    this.navbarCategories().filter(
      (category) =>
        category.is_active !== false &&
        category.parent_id !== null &&
        category.parent_id !== undefined,
    ),
  );
  readonly featuredDiscount = signal<CustomerPromotionAnnouncement['discount']>(undefined);
  readonly navLinks: CustomerNavLink[] = [
    { labelKey: 'CUSTOMER.PRODUCTS.ALL_PRODUCTS', path: '/shop/products' },
    { labelKey: 'CUSTOMER.PRODUCTS.NEW_ARRIVALS', path: '/shop/new-arrivals' },
  ];
  readonly customerAuth = inject(CustomerAuthService);
  readonly customerLogout = inject(CustomerLogoutService);
  private readonly mobileMenuTrigger = viewChild<ElementRef<HTMLButtonElement>>('mobileMenuTrigger');
  readonly accountDestination = computed(() =>
    this.customerAuth.isAuthenticated() ? '/shop/customer-account' : '/Login',
  );
  readonly accountAriaLabelKey = computed(() =>
    this.customerAuth.isLoading()
      ? 'CUSTOMER.NAV.SESSION_LOADING'
      : this.customerAuth.isAuthenticated()
        ? 'CUSTOMER.NAV.MY_ACCOUNT'
        : 'CUSTOMER.LOYALTY.SIGN_IN',
  );

  private readonly categoriesService = inject(CategoriesService);
  private readonly promotionalBarService = inject(CustomerPromotionalBarService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly router = inject(Router);
  constructor() {
    void this.loadCategories();
    void this.loadFeaturedDiscount();
    this.router.events
      .pipe(
        filter((event): event is NavigationStart => event instanceof NavigationStart),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => {
        this.closeCategoriesMenu();
        this.closeMobileMenu();
      });

    // Lock background scroll while the mobile drawer overlays the page.
    effect((onCleanup) => {
      if (!this.mobileMenuOpen() || typeof document === 'undefined') return;
      const previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      onCleanup(() => {
        document.body.style.overflow = previousOverflow;
      });
    });
  }

  toggleCategoriesMenu(): void {
    this.categoriesMenuOpen.update((open) => !open);
  }

  async openAccount(): Promise<void> {
    if (this.customerAuth.isLoading()) return;
    await this.router.navigateByUrl(this.accountDestination());
  }

  closeCategoriesMenu(): void {
    this.categoriesMenuOpen.set(false);
  }

  toggleMobileMenu(): void {
    if (this.mobileMenuOpen()) {
      this.closeMobileMenu();
    } else {
      this.mobileMenuOpen.set(true);
    }

    this.closeCategoriesMenu();
  }

  closeMobileMenu(restoreFocus = false): void {
    this.mobileMenuOpen.set(false);
    this.mobileCategoriesMenuOpen.set(false);
    if (restoreFocus) this.mobileMenuTrigger()?.nativeElement.focus({ preventScroll: true });
  }

  async logoutFromMobileMenu(): Promise<void> {
    if (await this.customerLogout.logout()) this.closeMobileMenu();
  }

  toggleMobileCategoriesMenu(): void {
    this.mobileCategoriesMenuOpen.update((open) => !open);
  }

  categoryIconClass(category: Category): string {
    const icon = category.icon?.trim();

    if (!icon || !this.isIconValue(icon)) {
      return 'pi pi-tag';
    }

    return icon;
  }

  @HostListener('document:click', ['$event'])
  closeMenuOnOutsideClick(event: MouseEvent): void {
    if (
      this.categoriesMenuOpen() &&
      !this.elementRef.nativeElement.contains(event.target as Node)
    ) {
      this.closeCategoriesMenu();
    }
  }

  @HostListener('document:keydown.escape')
  closeMenuOnEscape(): void {
    this.closeCategoriesMenu();
    this.closeMobileMenu();
  }

  private async loadCategories(): Promise<void> {
    try {
      const categories = await this.categoriesService.getPublicCategories();

      this.navbarCategories.set(categories.filter((category) => category.is_active === true));
    } catch {
      this.navbarCategories.set([]);
    }
  }

  private async loadFeaturedDiscount(): Promise<void> {
    try {
      const discounts = await this.promotionalBarService.getActiveDiscountAnnouncements();
      this.featuredDiscount.set(discounts[0]?.discount);
    } catch (error) {
      console.error('Unable to load customer discounts:', error);
    }
  }

  private isIconValue(value: string | null | undefined): value is string {
    return (
      !!value && (value.startsWith('pi ') || value.startsWith('fa ') || value.startsWith('fa-'))
    );
  }
}
