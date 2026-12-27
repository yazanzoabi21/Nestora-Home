import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { fromEvent, merge } from 'rxjs';
import { CustomerNavbarComponent } from '../customer-navbar/customer-navbar.component';
import { CustomerFooterComponent } from '../customer-footer/customer-footer.component';
import { WhatsAppContactComponent } from '../whatsapp-contact/whatsapp-contact.component';
import { CustomerScrollToTopComponent } from '../customer-scroll-to-top/customer-scroll-to-top.component';
import { CustomerImageSearchComponent } from '../customer-image-search';
import { CustomerImageSearchOverlayService } from '../../services';

@Component({
  selector: 'app-customer-layout',
  standalone: true,
  host: {
    '[class.customer-layout--cart]': 'cartRouteActive()',
  },
  imports: [
    RouterOutlet,
    CustomerNavbarComponent,
    CustomerFooterComponent,
    WhatsAppContactComponent,
    CustomerScrollToTopComponent,
    CustomerImageSearchComponent,
  ],
  templateUrl: './customer-layout.component.html',
  styleUrl: './customer-layout.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CustomerLayoutComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly imageSearch = inject(CustomerImageSearchOverlayService);

  readonly cartRouteActive = signal(this.isCartRoute(this.router.url));

  constructor() {
    afterNextRender(() => {
      this.positionToast();
      merge(fromEvent(window, 'scroll', { passive: true }), fromEvent(window, 'resize'))
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe(() => this.positionToast());
    });
    this.imageSearch.setCurrentRoute(this.router.url);
    this.router.events
      .pipe(
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((event) => {
        this.imageSearch.handleRouterEvent(event);
        if (event instanceof NavigationEnd) {
          this.imageSearch.setCurrentRoute(event.urlAfterRedirects);
          this.cartRouteActive.set(this.isCartRoute(event.urlAfterRedirects));
        }
      });
  }

  /** Keeps mobile toasts directly below the header, wherever the page is scrolled. */
  private positionToast(): void {
    const header = this.host.nativeElement.querySelector('app-customer-navbar header');
    if (!header) return;
    const top = Math.max(0, Math.round(header.getBoundingClientRect().bottom)) + 8;
    document.documentElement.style.setProperty('--customer-toast-top', `${top}px`);
  }

  private isCartRoute(url: string): boolean {
    const path = url.split(/[?#]/, 1)[0];
    return path === '/shop/cart' || path === '/shop/cart/';
  }
}
