import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_PREFERENCES } from '@bokydo/shared';
import {
  applyAppearance,
  applyThemeVariables,
  cachedAppearance,
  loadBaseFonts,
} from './lib/appearance.js';
import { queryClient } from './lib/queries.js';
import { ReauthProvider } from './lib/reauth.js';
import { router } from './router.js';
import { UpdatePrompt } from './components/UpdatePrompt.js';
import './index.css';
import { initI18n, rememberedLanguage, setLanguage } from './i18n.js';
import { stashJoinToken } from './lib/join.js';

// Apply cached theme tokens synchronously so first paint uses the user's palette without waiting
// on network font requests; font files warm asynchronously in the background.
function start() {
  const initialAppearance = cachedAppearance() ?? DEFAULT_PREFERENCES.appearance;
  applyThemeVariables(initialAppearance);
  void Promise.allSettled([applyAppearance(initialAppearance), loadBaseFonts()]);
  // A /join#token link opened while signed out survives the trip through sign-in.
  stashJoinToken();
  void initI18n();
  void setLanguage(rememberedLanguage());
  const root = document.getElementById('root');
  if (!root) throw new Error('Missing #root element');
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ReauthProvider>
          <RouterProvider router={router} />
          <UpdatePrompt />
        </ReauthProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
start();
