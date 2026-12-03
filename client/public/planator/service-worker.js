// Takes the place of the service worker of the old planner, which was a
// web app of its own under /planator/ and registered a worker at this
// address. That worker answers every visit to /planator/ from its cache,
// so without this file a browser that once had the old app would never
// see the page that sends old links on (planator/index.html).
//
// A browser looks for a new worker at this address on each visit. It
// finds this one, which removes the old app's caches and itself, and
// loads the open pages again, now from the server.
//
// Plain script, served as it is: the name must not change.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const names = await caches.keys();
        await Promise.all(names.filter((name) => name.startsWith("planator-")).map((name) => caches.delete(name)));
      } catch {
        // No cache storage: nothing to remove.
      }
      await self.registration.unregister();
      const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const page of pages) {
        try {
          await page.navigate(page.url);
        } catch {
          // The page loads from the server at its next visit.
        }
      }
    })(),
  );
});
