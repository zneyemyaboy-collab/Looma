/* Cantor lightweight Service Worker for PWA Notification click navigation */

globalThis.addEventListener("install", (event) => {
  event.waitUntil(globalThis.skipWaiting?.());
});

globalThis.addEventListener("activate", (event) => {
  event.waitUntil(globalThis.clients?.claim?.());
});

globalThis.addEventListener("notificationclick", (event) => {
  event.notification?.close?.();
  const data = event.notification?.data || {};
  const threadId = typeof data.threadId === "string" ? data.threadId.trim() : "";
  const targetUrl = threadId ? `/m?thread=${encodeURIComponent(threadId)}` : "/m";

  event.waitUntil(
    globalThis.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client && typeof client.url === "string" && client.url.includes("/m")) {
          if (threadId) {
            try {
              client.postMessage({ type: "looma_open_thread", threadId });
            } catch {}
          }
          if (typeof client.focus === "function") {
            return client.focus();
          }
        }
      }
      if (typeof globalThis.clients.openWindow === "function") {
        return globalThis.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
