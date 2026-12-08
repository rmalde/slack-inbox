import React from 'react';
import { createRoot } from 'react-dom/client';
import api from './lib/api';
import App from './App';
import './styles.css';

window.api = api;
if (window.shell) document.documentElement.classList.add('shell');

if ('serviceWorker' in navigator && !window.shell) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('service worker', e));
}

createRoot(document.getElementById('root')).render(<App />);
