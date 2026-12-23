// Versions before the "อัปเดต" banner cannot say that a new one waits, so a user of one would stay on it until every
// tab is closed. Pages with the banner leave the cache 'update-prompt' (src/main.ts); without it, take over at once:
// those old pages never reload by themselves, so a read goes on and the next load is the new version.
self.addEventListener('install', (e) => {
  e.waitUntil(caches.has('update-prompt').then((asks) => (asks ? undefined : self.skipWaiting())));
});
