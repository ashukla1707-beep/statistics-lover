const DRIVE_PLAYBACK_PATH = "/__sl-drive-playback/";
const SESSION_DB = "statistics-lover-drive-session";
const SESSION_STORE = "session";
const SESSION_KEY = "current";

function openSessionDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SESSION_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSION_STORE)) db.createObjectStore(SESSION_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open protected playback storage."));
  });
}

async function writeSession(value) {
  const db = await openSessionDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(SESSION_STORE, "readwrite");
    transaction.objectStore(SESSION_STORE).put(value, SESSION_KEY);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not save playback session."));
    transaction.onabort = () => reject(transaction.error || new Error("Playback session save was aborted."));
  });
  db.close();
}

async function readSession() {
  const db = await openSessionDb();
  const value = await new Promise((resolve, reject) => {
    const request = db.transaction(SESSION_STORE, "readonly").objectStore(SESSION_STORE).get(SESSION_KEY);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not read playback session."));
  });
  db.close();
  return value;
}

async function clearSession() {
  const db = await openSessionDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(SESSION_STORE, "readwrite");
    transaction.objectStore(SESSION_STORE).delete(SESSION_KEY);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Could not clear playback session."));
  });
  db.close();
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const message = event.data || {};
  const reply = event.ports && event.ports[0];
  event.waitUntil((async () => {
    try {
      if (message.type === "SET_DRIVE_SESSION") {
        if (!message.accessToken || !message.publishableKey || !message.supabaseUrl) {
          throw new Error("The signed-in playback session is incomplete.");
        }
        await writeSession({
          accessToken: message.accessToken,
          publishableKey: message.publishableKey,
          supabaseUrl: String(message.supabaseUrl).replace(/\/$/, ""),
          expiresAt: Number(message.expiresAt || 0),
        });
      } else if (message.type === "CLEAR_DRIVE_SESSION") {
        await clearSession();
      } else {
        throw new Error("Unknown secure playback message.");
      }
      reply && reply.postMessage({ ok: true });
    } catch (error) {
      reply && reply.postMessage({
        ok: false,
        error: error instanceof Error ? error.message : "Protected playback session update failed.",
      });
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const requestUrl = new URL(request.url);
  if (requestUrl.origin !== self.location.origin) return;

  const match = requestUrl.pathname.match(/^\/__sl-drive-playback\/([0-9a-f-]{36})$/i);
  if (!match) return;

  event.respondWith((async () => {
    try {
      const session = await readSession();
      if (!session || !session.accessToken || !session.publishableKey || !session.supabaseUrl) {
        return new Response(JSON.stringify({ error: "Sign in again to watch this recording." }), {
          status: 401,
          headers: { "content-type": "application/json", "cache-control": "private, no-store" },
        });
      }
      if (session.expiresAt && session.expiresAt <= Math.floor(Date.now() / 1000) + 15) {
        return new Response(JSON.stringify({ error: "Your session expired. Refresh the learning page to continue playback." }), {
          status: 401,
          headers: { "content-type": "application/json", "cache-control": "private, no-store" },
        });
      }

      const headers = new Headers({
        authorization: "Bearer " + session.accessToken,
        apikey: session.publishableKey,
        accept: request.headers.get("accept") || "video/mp4, application/octet-stream;q=0.9, */*;q=0.5",
      });
      for (const name of ["range", "if-range"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }

      const target = new URL(session.supabaseUrl + "/functions/v1/lecture-recording-playback");
      target.searchParams.set("driveLectureId", match[1]);
      return await fetch(target.toString(), {
        method: request.method === "HEAD" ? "HEAD" : "GET",
        headers,
        cache: "no-store",
        redirect: "follow",
      });
    } catch {
      return new Response(JSON.stringify({ error: "The protected recording stream could not be reached." }), {
        status: 502,
        headers: { "content-type": "application/json", "cache-control": "private, no-store" },
      });
    }
  })());
});
