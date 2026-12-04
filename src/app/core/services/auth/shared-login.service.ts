import { Injectable, Injector, inject } from '@angular/core';
import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';

import { environment } from '../../../../environments/environment';
import { AppRoleName, LoginRequest } from '../../models/auth';
import { AdminAuthService } from './admin-auth.service';
import { accountAccessError } from './auth-request-error';
import { CustomerAuthService } from './customer-auth.service';

@Injectable({ providedIn: 'root' })
export class SharedLoginService {
  private readonly injector = inject(Injector);

  async login(request: LoginRequest, returnUrl: string | null, rememberSession: boolean): Promise<AppRoleName> {
    // Resolve the role before writing to either persistent session store.
    const client = createClient(environment.supabaseUrl, environment.supabaseAnonKey, {
      auth: {
        storageKey: 'nestora-shared-login',
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    try {
      const { data, error } = await client.auth.signInWithPassword(request);
      if (error) throw error;
      if (!data.session) throw accountAccessError('A sign-in session is required.');

      const role = await this.readRole(client, data.session.user.id).catch(async (roleError: unknown) => {
        await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
        throw roleError;
      });

      if (role === 'customer') {
        await this.injector.get(CustomerAuthService).loginWithSession(data.session, returnUrl, rememberSession);
      } else {
        await this.injector.get(AdminAuthService).loginWithSession(data.session, returnUrl, rememberSession);
      }
      return role;
    } finally {
      await client.auth.dispose();
    }
  }

  private async readRole(client: SupabaseClient, userId: string): Promise<AppRoleName> {
    const { data, error, status } = await client.from('profiles')
      .select('is_active, roles(name)')
      .eq('id', userId)
      .retry(false)
      .maybeSingle<{ is_active: boolean | null; roles: { name: string } | null }>();
    if (error) throw Object.assign(new Error(error.message), { status });

    const role = data?.roles?.name;
    if (data?.is_active === true && (role === 'customer' || role === 'admin' || role === 'super_admin')) {
      return role;
    }
    throw accountAccessError('This account is not authorized to sign in.');
  }
}
