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

    // Read a reel's caption from Instagram
    if (path === "/reel") {
      const m = String(body.url || "").match(/instagram\.com\/(?:[\w.]+\/)?(?:reel|reels|p)\/([\w-]+)/);
      if (!m) return reply({ error: "That doesn't look like an Instagram reel link" }, 400, origin);
      const page = "https://www.instagram.com/p/" + m[1] + "/";
      let html = "";
      for (const ua of ["facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36"]) {
        const r = await fetch(page, { headers: { "User-Agent": ua, "Accept-Language": "en-US,en;q=0.9" }, redirect: "follow" });
        html = await r.text();
        if (/og:description/.test(html)) break;
      }
      const meta = (p) => {
        const x = html.match(new RegExp('<meta[^>]+property="' + p + '"[^>]+content="([^"]*)"')) ||
                  html.match(new RegExp('<meta[^>]+content="([^"]*)"[^>]+property="' + p + '"'));
        return x ? x[1].replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : "";
      };
      const desc = meta("og:description"), title = meta("og:title");
      if (!desc && !title) {
        // Backup: Instagram's embed page usually still carries the caption.
        const er = await fetch("https://www.instagram.com/p/" + m[1] + "/embed/captioned/", {
          headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36", "Accept-Language": "en-US,en;q=0.9" },
        });
        const eh = await er.text();
        const block = (eh.match(/<div class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments/) || eh.match(/<div class="Caption"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || "";
        const creator = (block.match(/class="CaptionUsername"[^>]*>([^<]+)</) || [])[1] || "";
        const text = block.replace(/<a[^>]*class="CaptionUsername"[^>]*>[^<]*<\/a>/, "").replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").trim();
        if (text) return reply({ caption: text, creator: creator.trim(), title: "", url: "https://www.instagram.com/reel/" + m[1] + "/", via: "embed" }, 200, origin);
        return reply({ error: "Instagram didn't share this reel's caption", blocked: true }, 200, origin);
      }
      // og:description looks like: 123 likes, 4 comments - creator on Date: "caption..."
      const cap = desc.match(/:\s*"([\s\S]*)"\s*\.?\s*$/);
      const who = desc.match(/-\s*([\w.]+)\s+on\s/);
      return reply({ caption: cap ? cap[1] : desc, creator: who ? who[1] : "", title, url: "https://www.instagram.com/reel/" + m[1] + "/" }, 200, origin);
    }

    // Search for a business by name to get its address
    if (path === "/find") {
      const q = String(body.q || "").slice(0, 300);
      if (!q) return reply({ error: "Need q" }, 400, origin);
      const g = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": env.GOOGLE_KEY,
          "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location",
        },
        body: JSON.stringify({ textQuery: q, pageSize: 3 }),
      });
      return reply(await g.json(), g.status, origin);
    }

    return reply({ error: "Unknown path" }, 404, origin);
  },
};
