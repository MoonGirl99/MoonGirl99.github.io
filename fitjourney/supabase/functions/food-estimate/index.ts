// FitJourney — food-estimate Edge Function (Supabase, Deno).
//
// Receives a food photo and/or a short description from the FitJourney app and asks
// Claude for an estimate of calories, protein, carbs and fat. Nothing is stored here.
//
// Secrets (set in the Supabase dashboard → Edge Functions → Secrets, never in code):
//   ANTHROPIC_API_KEY      your Claude API key from console.anthropic.com
//   FITJOURNEY_PASSPHRASE  a passphrase you also type once into the app's Settings
// Optional:
//   ALLOWED_ORIGINS        comma-separated origins (default https://moongirl99.github.io)
//   CLAUDE_MODEL           default claude-haiku-5-5

import Anthropic from "npm:@anthropic-ai/sdk@^1.18.0";

const MODEL = Deno.env.get("CLAUDE_MODEL") || "claude-haiku-5-5";
const ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") || "https://moongirl99.github.io")
  .split(",").map((s) => s.trim()).filter(Boolean);
const MAX_BODY = 6_000_000; // bytes; the app sends a resized JPEG well under this
const MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items", "confidence", "notes"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "portion", "grams", "kcal", "protein", "carbs", "fat"],
        properties: {
          name: { type: "string" },
          portion: { type: "string" },
          grams: { type: "number" },
          kcal: { type: "number" },
          protein: { type: "number" },
          carbs: { type: "number" },
          fat: { type: "number" },
        },
      },
    },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    notes: { type: "string" },
  },
};

const SYSTEM =
  "You estimate the nutrition of food for a personal calorie diary. " +
  "Identify each distinct food or drink in the photo and/or description and estimate the portion actually shown or described. " +
  "Give kcal, protein, carbs and fat in grams for that portion, using typical values from standard food composition tables. " +
  "Count dressings, sauces, oils and drinks as separate items when they are visible or mentioned. " +
  "If the user gives a weight, count or size, use it. If something is uncertain, pick the most likely option and say so briefly in notes. " +
  "If the input shows no food, return an empty items list and explain in notes. " +
  "Keep names short (max 6 words) and notes to one or two sentences. Do not give medical advice.";

function cors(origin: string | null): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-fitjourney-key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && ORIGINS.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(status: number, body: unknown, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(origin), "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10) / 10 : 0;
};

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== "POST") return json(405, { error: "Use POST." }, origin);
  if (origin && !ORIGINS.includes(origin)) return json(403, { error: "This site is not allowed." }, origin);

  const pass = Deno.env.get("FITJOURNEY_PASSPHRASE") || "";
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY") || "";
  if (!pass || !apiKey) {
    return json(503, { error: "The server is not set up yet: add ANTHROPIC_API_KEY and FITJOURNEY_PASSPHRASE in Supabase secrets." }, origin);
  }
  if (!sameSecret(req.headers.get("x-fitjourney-key") || "", pass)) {
    return json(401, { error: "Wrong passphrase. Check it in FitJourney → Settings." }, origin);
  }

  const len = Number(req.headers.get("content-length") || 0);
  if (len > MAX_BODY) return json(413, { error: "The photo is too large." }, origin);
  let body: { image?: string; mediaType?: string; text?: string };
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return json(413, { error: "The photo is too large." }, origin);
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "Invalid request." }, origin);
  }
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 1000) : "";
  const image = typeof body.image === "string" ? body.image.replace(/^data:[^,]*,/, "") : "";
  const mediaType = MEDIA.has(String(body.mediaType)) ? String(body.mediaType) : "image/jpeg";
  if (!text && !image) return json(400, { error: "Add a photo or a description." }, origin);
  if (image && !/^[A-Za-z0-9+/=\s]+$/.test(image)) return json(400, { error: "The photo could not be read." }, origin);

  const content: Anthropic.ContentBlockParam[] = [];
  if (image) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: mediaType as "image/jpeg", data: image.replace(/\s/g, "") },
    });
  }
  content.push({
    type: "text",
    text: text ? `Description from the user: ${text}` : "Estimate the food in this photo.",
  });

  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  try {
    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 4000,
      system: SYSTEM,
      messages: [{ role: "user", content }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    });
    if (msg.stop_reason === "refusal") {
      return json(422, { error: "Claude declined to estimate this. Try a different photo or describe the food." }, origin);
    }
    if (msg.stop_reason === "max_tokens") {
      return json(502, { error: "The answer was cut off. Try again with fewer foods." }, origin);
    }
    const t = msg.content.find((b) => b.type === "text");
    if (!t || t.type !== "text") return json(502, { error: "No answer from Claude. Try again." }, origin);
    let out: { items?: unknown[]; confidence?: string; notes?: string };
    try {
      out = JSON.parse(t.text);
    } catch {
      return json(502, { error: "Claude's answer could not be read. Try again." }, origin);
    }
    const items = (Array.isArray(out.items) ? out.items : []).slice(0, 20).map((x) => {
      const i = (x || {}) as Record<string, unknown>;
      return {
        name: String(i.name || "Food").slice(0, 80),
        portion: String(i.portion || "").slice(0, 80),
        grams: num(i.grams),
        kcal: Math.round(num(i.kcal)),
        protein: num(i.protein),
        carbs: num(i.carbs),
        fat: num(i.fat),
      };
    });
    return json(200, {
      items,
      confidence: ["low", "medium", "high"].includes(String(out.confidence)) ? out.confidence : "low",
      notes: String(out.notes || "").slice(0, 400),
      model: msg.model,
    }, origin);
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return json(502, { error: "The Claude API key was rejected. Check ANTHROPIC_API_KEY in Supabase secrets." }, origin);
    }
    if (e instanceof Anthropic.RateLimitError) {
      return json(429, { error: "Claude is busy or your API limit was reached. Try again in a minute." }, origin);
    }
    if (e instanceof Anthropic.BadRequestError) {
      console.error("bad request", e.message);
      return json(400, { error: "Claude could not use this input. Try a JPEG photo or a text description." }, origin);
    }
    if (e instanceof Anthropic.APIError) {
      console.error("api error", e.status, e.message);
      return json(502, { error: "Claude is not available right now. Try again later." }, origin);
    }
    console.error("unexpected", e);
    return json(500, { error: "Something went wrong. Try again." }, origin);
  }
});
