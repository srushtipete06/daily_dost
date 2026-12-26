import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { initializeDeepLinkHandling } from './app/deep-links';
import { initializePwa } from './app/pwa';
import { isTauriRuntime } from './app/tauri-runtime';
import './ui/styles.css';

const root = createRoot(document.getElementById('root')!);
if (isTauriRuntime()) {
  void initializeDeepLinkHandling().catch((error: unknown) => {
    console.error('Could not initialize desktop deep-link handling', error);
  });
} else {
  void initializePwa().catch((error: unknown) => {
    console.error('Could not initialize PWA support', error);
  });
}
root.render(<React.StrictMode><App /></React.StrictMode>);
