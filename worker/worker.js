// Route Stops API — runs on Cloudflare Workers.
// Keeps the Google key secret and only answers signed-in Route Stops users.
// Secret needed: GOOGLE_KEY (Settings → Variables and Secrets).
// Usage limits: each person gets a daily allowance, and the whole app has a
// monthly cap that keeps Google calls inside Google's free monthly amounts.

import { DurableObject } from "cloudflare:workers";

const SB_URL = "https://qscuvolatoqrosgmmgov.supabase.co";
const SB_KEY = "sb_publishable_SbH1XfHSgWV7i_m-5fc5ZA_1CPuWI82";
const ALLOWED_ORIGINS = ["https://rayhanjohir.github.io"];

// What each server path counts as.
const KIND = { "/route": "route", "/locate": "lookup", "/find": "lookup", "/reel": "reel" };
// Per person, per day (resets at midnight New York time).
const DAILY = { route: 25, lookup: 150, reel: 60 };
const OWNER_EMAILS = ["rayhanjohir@gmail.com"];
const OWNER_TIMES = 4; // the owner gets 4x the daily allowance for testing
// Whole app, per month. Google's free amounts: 10,000 routes, 5,000 place
// lookups (Text Search Pro). These stop a bit short of those.
const MONTHLY = { route: 9500, lookup: 4500 };
const LABEL = { route: "route checks", lookup: "place lookups", reel: "reel reads" };

// One counter per person (and one for the whole app). Single-threaded, so
// counts can't race.
export class UsageCounter extends DurableObject {
  async take(period, kind, limit) {
    let st = await this.ctx.storage.get("state");
    if (!st || st.period !== period) st = { period, counts: {} };
    const used = st.counts[kind] || 0;
    if (used >= limit) return { ok: false, used, limit };
    st.counts[kind] = used + 1;
    await this.ctx.storage.put("state", st);
    return { ok: true, used: used + 1, limit };
  }
  async refund(period, kind) {
    const st = await this.ctx.storage.get("state");
    if (st && st.period === period && st.counts[kind] > 0) {
      st.counts[kind]--;
      await this.ctx.storage.put("state", st);
    }
  }
  async read(period) {
    const st = await this.ctx.storage.get("state");
    return st && st.period === period ? st.counts : {};
  }
}

const dayKey = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const monthKey = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" }).slice(0, 7);
const counter = (env, name) => env.USAGE.get(env.USAGE.idFromName(name));
const dailyLimit = (user, kind) =>
  DAILY[kind] * (OWNER_EMAILS.includes((user.email || "").toLowerCase()) ? OWNER_TIMES : 1);

// Returns null if allowed, or an error body if a limit is reached.
async function useAllowance(env, user, kind) {
  const day = dayKey(), me = counter(env, "user:" + user.id);
  const limit = dailyLimit(user, kind);
  const mine = await me.take(day, kind, limit);
  if (!mine.ok) return {
    error: "You've used today's " + limit + " " + LABEL[kind] + ". It resets at midnight (New York time).",
    limit: "daily",
  };
  if (MONTHLY[kind]) {
    const month = monthKey();
    const all = await counter(env, "app").take(month, kind, MONTHLY[kind]);
    if (!all.ok) {
      await me.refund(day, kind);
      return { error: "Route Stops has used this month's free " + LABEL[kind] + ". It resets on the 1st.", limit: "monthly" };
    }
  }
  return null;
}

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

    // How much is left today (doesn't count against anything)
    if (path === "/usage") {
      const used = await counter(env, "user:" + user.id).read(dayKey());
      const left = {};
      for (const k in DAILY) left[k] = Math.max(0, dailyLimit(user, k) - (used[k] || 0));
      return reply({ used, left }, 200, origin);
    }

    if (!KIND[path]) return reply({ error: "Unknown path" }, 404, origin);
    if (!env.USAGE) return reply({ error: "Server is missing its usage counter" }, 500, origin);
    const over = await useAllowance(env, user, KIND[path]);
    if (over) return reply(over, 429, origin);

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
      let html = "", pageStatus = 0;
      for (const ua of ["facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
                        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36"]) {
        const r = await fetch(page, { headers: { "User-Agent": ua, "Accept-Language": "en-US,en;q=0.9" }, redirect: "follow" });
        pageStatus = r.status;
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
        // Backup 2: Instagram's public post query (what the website itself uses).
        let gq = 0;
        try {
          const qr = await fetch("https://www.instagram.com/graphql/query", {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
              "X-IG-App-ID": "936619743392459",
              "X-FB-Friendly-Name": "PolarisPostActionLoadPostQueryQuery",
              "Referer": page,
            },
            body: "variables=" + encodeURIComponent(JSON.stringify({ shortcode: m[1], fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null })) + "&doc_id=8845758582119845",
          });
          gq = qr.status;
          const qj = await qr.json().catch(() => null);
          const media = qj && qj.data && (qj.data.xdt_shortcode_media || qj.data.shortcode_media);
          const capText = media && media.edge_media_to_caption && media.edge_media_to_caption.edges && media.edge_media_to_caption.edges[0] && media.edge_media_to_caption.edges[0].node.text;
          if (capText) return reply({ caption: capText, creator: (media.owner && media.owner.username) || "", title: "", url: "https://www.instagram.com/reel/" + m[1] + "/", via: "graphql" }, 200, origin);
        } catch (e) {}
        return reply({ error: "Instagram didn't share this reel's caption", blocked: true, debug: { page: pageStatus, embed: er.status, graphql: gq } }, 200, origin);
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
