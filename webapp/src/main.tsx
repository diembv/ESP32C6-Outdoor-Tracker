import { render } from 'preact';
import 'maplibre-gl/dist/maplibre-gl.css';
import './index.css';
import { App } from './app.tsx';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

render(<App />, document.getElementById('app')!);
