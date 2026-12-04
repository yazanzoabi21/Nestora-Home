import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, Router, RouterStateSnapshot, provideRouter } from '@angular/router';
import { vi } from 'vitest';
import { AdminAuthService, CustomerAuthService } from '../services/auth';
import { authGuard } from './auth.guard';
import { roleGuard } from './role.guard';
import { permissionGuard } from './permission.guard';
import { customerAuthGuard, customerGuestGuard } from './customer-auth.guard';
import { ADMIN_ROUTES } from '../../features/admin/admin.routes';
import { AUTH_ROUTES } from '../../features/auth/auth.routes';

describe('authentication guard failure boundaries', () => {
  const isAuthenticated = vi.fn();
  const getCurrentUserProfile = vi.fn();
  const initialize = vi.fn();
  const customerIsAuthenticated = vi.fn();
  const route = {} as ActivatedRouteSnapshot;
  const state = { url: '/shop/customer-account/orders' } as RouterStateSnapshot;

  beforeEach(() => {
    isAuthenticated.mockReset().mockRejectedValue(new Error('unavailable'));
    getCurrentUserProfile.mockReset().mockRejectedValue(new Error('unavailable'));
    initialize.mockReset().mockRejectedValue(new Error('unavailable'));
    customerIsAuthenticated.mockReset().mockReturnValue(false);
    TestBed.configureTestingModule({ providers: [provideRouter([]),
      { provide: AdminAuthService, useValue: { isAuthenticated, getCurrentUserProfile, currentUserProfile: () => null } },
      { provide: CustomerAuthService, useValue: {
        initialize, isAuthenticated: customerIsAuthenticated,
      } },
    ] });
  });

  for (const [name, guard] of Object.entries({ authGuard, roleGuard, permissionGuard })) {
    it(name + ' denies protected navigation after an API failure', async () => {
      const result = await TestBed.runInInjectionContext(() => guard(route, state));
      expect(result).toEqual(TestBed.inject(Router).createUrlTree(['/Login']));
    });
  }

  it('preserves the customer destination after failed restoration', async () => {
    const result = await TestBed.runInInjectionContext(() => customerAuthGuard(route, state));
    expect(result).toEqual(TestBed.inject(Router).createUrlTree(['/Login'], {
      queryParams: { returnUrl: state.url },
    }));
  });

  it('permits password recovery when session restoration fails', async () => {
    expect(await TestBed.runInInjectionContext(() => customerGuestGuard(route, state))).toBe(true);
  });

  it('denies navigation when initialization fails even if UI state was authenticated', async () => {
    customerIsAuthenticated.mockReturnValue(true);
    expect(await TestBed.runInInjectionContext(() => customerAuthGuard(route, state))).toBe(false);
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  for (const guard of [authGuard, roleGuard, permissionGuard]) {
    it('cancels protected navigation during an outage without redirecting an established Admin to login', async () => {
      vi.spyOn(TestBed.inject(AdminAuthService), 'currentUserProfile').mockReturnValue({
        id: 'admin-id', is_active: true, roles: { id: 'admin-role', name: 'admin' },
      } as NonNullable<ReturnType<AdminAuthService['currentUserProfile']>>);
      expect(await TestBed.runInInjectionContext(() => guard(route, state))).toBe(false);
    });
  }
});

it('redirects the original authentication URLs to Login while preserving the customer destination', async () => {
  TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'Login', children: [] }, { path: 'auth', children: AUTH_ROUTES }]),
  ] });
  const router = TestBed.inject(Router);

  await router.navigateByUrl('/auth/login');
  expect(router.url).toBe('/Login');
  await router.navigateByUrl('/auth/customer-login?returnUrl=%2Fshop%2Fcart');
  expect(router.url).toBe('/Login?returnUrl=%2Fshop%2Fcart');
  await router.navigateByUrl('/auth/customer-register?returnUrl=%2Fshop%2Fcart');
  expect(router.url).toBe('/Login?returnUrl=%2Fshop%2Fcart&mode=register');
});

it('validates entry to the Admin layout without repeating the guard on sidebar navigation', async () => {
  const isAuthenticated = vi.fn().mockResolvedValue(true);
  const adminRoutes = ADMIN_ROUTES.map((route) => ({
    ...route,
    component: undefined,
    children: route.children?.map((child) => child.redirectTo ? child : {
      ...child, loadComponent: undefined, children: [],
    }),
  }));
  TestBed.configureTestingModule({ providers: [
    provideRouter([{ path: 'admin', children: adminRoutes }, { path: 'Login', children: [] }]),
    { provide: AdminAuthService, useValue: { isAuthenticated } },
  ] });
  const router = TestBed.inject(Router);
  const pages = ['dashboard', 'products', 'inventory', 'orders', 'customers', 'categories'];
  for (const page of pages) {
    await expect(router.navigateByUrl('/admin/' + page)).resolves.toBe(true);
    expect(router.url).toBe('/admin/' + page);
    expect(isAuthenticated).toHaveBeenCalledTimes(1);
  }
  await router.navigateByUrl('/Login');
  isAuthenticated.mockResolvedValue(false);
  await router.navigateByUrl('/admin/products');
  expect(router.url).toBe('/Login');
});
