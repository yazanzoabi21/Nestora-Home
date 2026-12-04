import { Routes } from '@angular/router';
import { inject } from '@angular/core';
import { RedirectFunction, Router } from '@angular/router';
import { customerGuestGuard } from '../../core/guards/customer-auth.guard';

const redirectToLogin = (register = false): RedirectFunction => ({ queryParams, fragment }) =>
  inject(Router).createUrlTree(['/Login'], {
    queryParams: register ? { ...queryParams, mode: 'register' } : queryParams,
    fragment: fragment ?? undefined,
  });

export const AUTH_ROUTES: Routes = [
  {
    path: '',
    redirectTo: 'login',
    pathMatch: 'full',
  },
  {
    path: 'login',
    pathMatch: 'full',
    redirectTo: redirectToLogin(),
  },
  {
    path: 'customer-login',
    pathMatch: 'full',
    redirectTo: redirectToLogin(),
  },
  {
    path: 'customer-register',
    pathMatch: 'full',
    redirectTo: redirectToLogin(true),
  },
  {
    path: 'customer-forgot-password',
    canActivate: [customerGuestGuard],
    loadComponent: () =>
      import('./pages/customer-forgot-password/customer-forgot-password.component').then(
        (m) => m.CustomerForgotPasswordComponent,
      ),
  },
  {
    path: 'customer-reset-password',
    loadComponent: () =>
      import('./pages/customer-reset-password/customer-reset-password.component').then(
        (m) => m.CustomerResetPasswordComponent,
      ),
  },
  {
    path: 'customer-callback',
    loadComponent: () =>
      import('./pages/customer-auth-callback/customer-auth-callback.component').then(
        (m) => m.CustomerAuthCallbackComponent,
      ),
  },
];
