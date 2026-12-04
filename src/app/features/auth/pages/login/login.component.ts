import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, Injector, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';

import { ToastService } from '../../../../core/services/toast.service';
import { loginErrorKey } from '../../../../core/services/auth/auth-request-error';
import { SharedLoginService } from '../../../../core/services/auth/shared-login.service';
import {
  AdminAuthService,
  CUSTOMER_PASSWORD_MIN_LENGTH,
  CustomerAuthService,
  getCustomerSignupErrorMessage,
} from '../../../../core/services/auth';

type AuthMode = 'login' | 'register';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [FormsModule, NgTemplateOutlet, RouterLink, TranslatePipe],
  templateUrl: './login.component.html',
  styleUrl: './login.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LoginComponent {
  readonly passwordVisible = signal(false);
  readonly confirmPasswordVisible = signal(false);
  readonly loading = signal(false);
  readonly isSubmitting = signal(false);
  readonly oauthLoading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly successMessage = signal<string | null>(null);

  private readonly translate = inject(TranslateService);
  private readonly injector = inject(Injector);
  private get customerAuth(): CustomerAuthService { return this.injector.get(CustomerAuthService); }
  private readonly sharedLogin = inject(SharedLoginService);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly queryParams = toSignal(this.route.queryParamMap, { requireSync: true });
  readonly authMode = computed<AuthMode>(() => this.queryParams().get('mode') === 'register' ? 'register' : 'login');

  loginForm = {
    email: '',
    password: '',
    rememberMe: true,
  };

  registerForm = {
    fullName: '',
    email: '',
    phone: '',
    password: '',
    confirmPassword: '',
  };

  setMode(mode: AuthMode): void {
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.passwordVisible.set(false);
    this.confirmPasswordVisible.set(false);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { mode: mode === 'register' ? 'register' : null },
      queryParamsHandling: 'merge',
    });
  }

  togglePasswordVisibility(): void {
    this.passwordVisible.update((visible) => !visible);
  }

  toggleConfirmPasswordVisibility(): void {
    this.confirmPasswordVisible.update((visible) => !visible);
  }

  private t(key: string, params?: Record<string, unknown>): string {
    return this.translate.instant(key, params) as string;
  }

  private isValidEmail(email: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  async submitLogin(): Promise<void> {
    if (this.loading()) return;
    try {
      this.loading.set(true);
      this.errorMessage.set(null);

      const email = this.loginForm.email.trim();
      const password = this.loginForm.password;

      if (!email) {
        this.errorMessage.set(this.t('AUTH.ERRORS.EMAIL_REQUIRED'));
        return;
      }

      if (!this.isValidEmail(email)) {
        this.errorMessage.set(this.t('AUTH.ERRORS.EMAIL_INVALID'));
        return;
      }

      if (!password) {
        this.errorMessage.set(this.t('AUTH.ERRORS.PASSWORD_REQUIRED'));
        return;
      }

      const returnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
      const request = { email, password };
      const role = await this.sharedLogin.login(request, returnUrl, this.loginForm.rememberMe);
      if (role === 'customer') void this.initializeShopping();
    } catch (error: unknown) {
      const authorized = this.customerAuth.isAuthenticated() ||
        !!this.injector.get(AdminAuthService).currentUserProfile();
      this.errorMessage.set(this.t(loginErrorKey(error, authorized)));
    } finally {
      this.loading.set(false);
    }
  }

  async continueWithGoogle(): Promise<void> {
    if (this.oauthLoading()) return;

    this.oauthLoading.set(true);
    this.errorMessage.set(null);
    try {
      const returnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
      const rememberSession = this.authMode() === 'login' ? this.loginForm.rememberMe : true;
      await this.customerAuth.continueWithGoogle(returnUrl, rememberSession);
    } catch {
      this.errorMessage.set(this.t('AUTH.ERRORS.GOOGLE_SIGN_IN_FAILED'));
      this.oauthLoading.set(false);
    }
  }

  async submitRegister(): Promise<void> {
    if (this.isSubmitting()) return;
    this.isSubmitting.set(true);

    try {
      this.errorMessage.set(null);
      this.successMessage.set(null);

      const fullName = this.registerForm.fullName.trim();
      const email = this.registerForm.email.trim();
      const phone = this.registerForm.phone.trim();
      const password = this.registerForm.password;
      const confirmPassword = this.registerForm.confirmPassword;

      if (!fullName) {
        this.errorMessage.set(this.t('AUTH.ERRORS.FULL_NAME_REQUIRED'));
        return;
      }

      if (!email) {
        this.errorMessage.set(this.t('AUTH.ERRORS.EMAIL_REQUIRED'));
        return;
      }

      if (!this.isValidEmail(email)) {
        this.errorMessage.set(this.t('AUTH.ERRORS.EMAIL_INVALID'));
        return;
      }

      if (!phone) {
        this.errorMessage.set(this.t('AUTH.ERRORS.PHONE_REQUIRED'));
        return;
      }

      if (!password) {
        this.errorMessage.set(this.t('AUTH.ERRORS.PASSWORD_REQUIRED'));
        return;
      }

      if (password.length < CUSTOMER_PASSWORD_MIN_LENGTH) {
        this.errorMessage.set(
          this.t('AUTH.ERRORS.PASSWORD_MIN_LENGTH', { min: CUSTOMER_PASSWORD_MIN_LENGTH }),
        );
        return;
      }

      if (!confirmPassword) {
        this.errorMessage.set(this.t('AUTH.ERRORS.CONFIRM_PASSWORD_REQUIRED'));
        return;
      }

      if (password !== confirmPassword) {
        this.errorMessage.set(this.t('AUTH.ERRORS.PASSWORDS_NOT_MATCH'));
        return;
      }

      const result = await this.customerAuth.register({
        fullName,
        email,
        phone,
        password,
      });

      this.registerForm.password = '';
      this.registerForm.confirmPassword = '';

      if (result.status === 'confirmation-required') {
        this.successMessage.set('Account created. Check your email to confirm your account.');
        return;
      }

      void this.initializeShopping();
      const returnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
      if (returnUrl && /^\/shop(?:[/?#]|$)/.test(returnUrl)) {
        await this.router.navigateByUrl(returnUrl);
      } else {
        await this.router.navigate(['/shop']);
      }
    } catch (error) {
      this.errorMessage.set(getCustomerSignupErrorMessage(error));
    } finally {
      this.isSubmitting.set(false);
    }
  }

  private async initializeShopping(): Promise<void> {
    try {
      const { CustomerShoppingStateService } = await import('../../../customer/services/customer-shopping-state.service');
      await this.injector.get(CustomerShoppingStateService).initialize();
    } catch {
      this.toast.warn(this.t('AUTH.ERRORS.POST_LOGIN_LOAD_FAILED'));
    }
  }
}
