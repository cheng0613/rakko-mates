import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@rakko/design-system/tokens.css';
import '@rakko/ui-knowledge/styles.css';
import './styles.css';
import '@rakko/ui-settings-team/styles.css';
import { App } from './App';
import { TooltipLayer } from './components/TooltipLayer';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <TooltipLayer />
  </StrictMode>,
);
