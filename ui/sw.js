// Mailview service worker: only makes the page installable as an app.
// It stores nothing: mail is never cached on the device, every request goes to the host Mac.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
