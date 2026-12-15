// Route Stops API — runs on Cloudflare Workers.
// Keeps the Google key secret and only answers signed-in Route Stops users.
// Secret needed: GOOGLE_KEY (Settings → Variables and Secrets).

const SB_URL = "https://qscuvolatoqrosgmmgov.supabase.co";
const SB_KEY = "sb_publishable_SbH1XfHSgWV7i_m-5fc5ZA_1CPuWI82";
const ALLOWED_ORIGINS = ["https://rayhanjohir.github.io"];

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function reply(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors(origin) },
  });
}

async function signedInUser(request) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const r = await fetch(SB_URL + "/auth/v1/user", {
    headers: { Authorization: auth, apikey: SB_KEY },
  });
  if (!r.ok) return null;
  return r.json();
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "POST") return reply({ error: "Use POST" }, 405, origin);
    if (!ALLOWED_ORIGINS.includes(origin)) return reply({ error: "Not allowed" }, 403, origin);
    if (!env.GOOGLE_KEY) return reply({ error: "Server is missing GOOGLE_KEY" }, 500, origin);

    const user = await signedInUser(request);
    if (!user || !user.id) return reply({ error: "Please sign in first" }, 401, origin);

    let body;
    try { body = await request.json(); } catch { return reply({ error: "Bad request" }, 400, origin); }
    const path = new URL(request.url).pathname;

    // Driving route between two points
    if (path === "/route") {
      const { origin: from, destination } = body;
      if (!from || !destination) return reply({ error: "Need origin and destination" }, 400, origin);
      const g = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": env.GOOGLE_KEY,
          "X-Goog-FieldMask": "routes.polyline.encodedPolyline,routes.distanceMeters,routes.duration",
        },
        body: JSON.stringify({ origin: from, destination, travelMode: "DRIVE" }),
      });
      return reply(await g.json(), g.status, origin);
    }

    // Find where a place is (lat/lng) from its address
    if (path === "/locate") {
      const q = String(body.q || "").slice(0, 300);
      if (!q) return reply({ error: "Need q" }, 400, origin);
      const g = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": env.GOOGLE_KEY,
          "X-Goog-FieldMask": "places.location",
        },
        body: JSON.stringify({ textQuery: q, pageSize: 1 }),
      });
      return reply(await g.json(), g.status, origin);
    }

    return reply({ error: "Unknown path" }, 404, origin);
  },
};
