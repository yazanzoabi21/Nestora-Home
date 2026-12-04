import { Routes } from '@angular/router';

export const routes: Routes = [
  {
    path: '',
    redirectTo: 'shop',
    pathMatch: 'full',
  },
  {
    path: 'Login',
    data: { preload: true },
    loadComponent: () => import('./features/auth/pages/login').then((m) => m.LoginComponent),
  },
  {
    path: 'auth',
    data: { preload: true },
    loadChildren: () =>
      import('./features/auth/auth.routes').then((m) => m.AUTH_ROUTES),
  },
  {
    path: 'admin',
    loadChildren: () =>
      import('./features/admin/admin.routes').then((m) => m.ADMIN_ROUTES),
  },
  {
    path: 'super-admin',
    loadChildren: () =>
      import('./features/super-admin/super-admin.routes').then(
        (m) => m.SUPER_ADMIN_ROUTES
      ),
  },
  {
    path: 'shop',
    loadChildren: () =>
      import('./features/customer/customer.routes').then(
        (m) => m.CUSTOMER_ROUTES
      ),
  },
  {
    path: '',
    loadChildren: () =>
      import('./features/customer/customer-help.routes').then(
        (m) => m.CUSTOMER_HELP_ROUTES
      ),
  },
  {
    path: '**',
    redirectTo: 'shop',
  },
];
