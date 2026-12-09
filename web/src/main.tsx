import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CallerApp } from './caller/CallerApp.tsx';
import { ReceiverApp } from './receiver/ReceiverApp.tsx';
import './styles.css';

const isReceiver = location.pathname.replace(/\/+$/, '') === '/home';

createRoot(document.getElementById('root')!).render(<StrictMode>{isReceiver ? <ReceiverApp /> : <CallerApp />}</StrictMode>);
