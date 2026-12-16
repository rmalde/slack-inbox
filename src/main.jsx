import React from 'react';
import { createRoot } from 'react-dom/client';
import api from './lib/api';
import App from './App';
import { startUpdates } from './lib/update';
import './styles.css';

window.api = api;
if (window.shell) document.documentElement.classList.add('shell');

// Back from Google sign-in (see reauth in lib/api.js).
if (new URLSearchParams(window.location.search).has('signin')) window.history.replaceState(null, '', '/');
startUpdates();

createRoot(document.getElementById('root')).render(<App />);
