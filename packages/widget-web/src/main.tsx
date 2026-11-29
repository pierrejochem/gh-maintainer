import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/mona-sans/standard.css';
import { App } from './App.js';
import './styles.css';

// Same origin only: the status server serves this page, and its approve/reject
// routes deliberately answer no CORS preflight.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
