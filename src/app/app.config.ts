import {
  ApplicationConfig,
  inject,
  isDevMode,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';
import { HttpClient, provideHttpClient } from '@angular/common/http';
import {
  provideRouter,
  withEnabledBlockingInitialNavigation,
  withInMemoryScrolling,
  withPreloading,
} from '@angular/router';
import { provideServiceWorker } from '@angular/service-worker';
import { provideTranslateService, TranslateLoader } from '@ngx-translate/core';
import type { TranslationObject } from '@ngx-translate/core';
import { MessageService } from 'primeng/api';
import { provideHighcharts } from 'highcharts-angular';
import { Observable } from 'rxjs';

import { routes } from './app.routes';
import { ShoppingPreloadingStrategy } from './core/services/shopping-preloading.strategy';
import { TranslationService } from './core/services/translation/translation.service';

/** A stalled language file must not keep the app behind the startup loader. */
const TRANSLATION_WAIT_MS = 8000;

class LanguageFileTranslateLoader implements TranslateLoader {
  constructor(private readonly http: HttpClient) {}

  getTranslation(lang: string): Observable<TranslationObject> {
    return this.http.get<TranslationObject>(`./assets/i18n/${lang}.json`);
  }
}

export function createTranslateLoader(http: HttpClient): TranslateLoader {
  return new LanguageFileTranslateLoader(http);
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(),
    // The wrapper's HighchartsChartService is root-scoped, so its loader must
    // also be available at the application injector (not a child route).
    provideHighcharts({
      instance: () => import('highcharts/esm/highcharts.js').then((module) => module.default),
    }),
    provideRouter(
      routes,
      // Keeps the index.html loader visible until the first page is ready to render.
      withEnabledBlockingInitialNavigation(),
      withInMemoryScrolling({ scrollPositionRestoration: 'top', anchorScrolling: 'enabled' }),
      withPreloading(ShoppingPreloadingStrategy),
    ),
    MessageService,

    provideTranslateService({
      lang: 'en',
      fallbackLang: 'en',
      loader: {
        provide: TranslateLoader,
        useFactory: createTranslateLoader,
        deps: [HttpClient],
      },
    }),
    provideAppInitializer(() => {
      const { ready } = inject(TranslationService);
      return Promise.race([
        ready,
        new Promise<void>((resolve) => setTimeout(resolve, TRANSLATION_WAIT_MS)),
      ]);
    }),

    provideServiceWorker('ngsw-worker.js', {
      enabled: !isDevMode(),
      registrationStrategy: 'registerWhenStable:30000',
    }),
  ],
};
