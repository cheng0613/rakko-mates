import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@rakko/design-system/tokens.css';
import './styles.css';
import { standaloneModule } from 'virtual:rakko-standalone-module';
import { StandaloneShell } from './shell.js';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <StandaloneShell entry={standaloneModule} />
    </StrictMode>,
  );
}
