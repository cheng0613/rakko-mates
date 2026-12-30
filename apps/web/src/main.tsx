import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@rakko/design-system/tokens.css';
import './styles.css';
import { App } from './App';
import { TooltipLayer } from './components/TooltipLayer';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <TooltipLayer />
  </StrictMode>,
);
