// MotoMind server: serves the UI and answers bike questions with Claude + live web search.
// Nothing the rider types is logged or stored: each request is answered and forgotten.
import http from "node:http";
import { readFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM, NOT_BIKE_TOKEN, DEFAULT_MESSAGE } from "./prompt.js";

const PORT = Number(process.env.PORT) || 3000;
const MODEL = process.env.MOTOMIND_MODEL || "claude-opus-5-5";
// Server-side refusal fallbacks exist only for these models (not Haiku).
const FALLBACK = /^claude-(opus-5-5|sonnet-5-5|fable-5-2)$/.test(MODEL);
const MAX_BODY = 8 * 1024 * 1024; // room for one photo
const client = new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)

// Strip personal data before anything leaves this server. public/index.html has the same function.
const STATES = "AN|AP|AR|AS|BR|CG|CH|DD|DL|DN|GA|GJ|HP|HR|JH|JK|KA|KL|LA|LD|MH|ML|MN|MP|MZ|NL|OD|OR|PB|PY|RJ|SK|TN|TR|TS|UK|UA|UP|WB";
export function scrub(text) {
  return String(text)
    // a value after words like "registration number", "plate", "chassis no", "licence no", "name"
    .replace(/\b(registration|registraion|regn?|reg\.|number\s*plate|plate|vehicle\s*(?:no|number)|chassis|vin|engine\s*(?:no|number)|licen[cs]e|driving\s*licen[cs]e|aadha?ar|pan|phone|mobile|contact|address|email)(\s*(?:number|no\.?|num|#|card|id)?\s*(?:is|=|:|-)?\s*)((?:[A-Z]{1,3}[ -]?)*[A-Z0-9\/-]*\d[A-Z0-9\/-]*(?:[ -](?:[A-Z]{1,3}\b|[A-Z0-9\/-]*\d[A-Z0-9\/-]*))*)/gi, "$1$2[removed]")
    .replace(/\b(my name is|my name's|name is|name:|i am called|i'm called)\s+[A-Za-z]+(\s+[A-Z][a-z]+)?/gi, "$1 [removed]")
    .replace(new RegExp(`\\b(?:${STATES})[\\s-]?\\d{1,2}[\\s-]?[A-Z]{0,3}[\\s-]?\\d{4}\\b`, "gi"), "[removed]") // Indian plate
    .replace(/\b\d{2}[\s-]?BH[\s-]?\d{4}[\s-]?[A-Z]{1,2}\b/gi, "[removed]") // BH series plate
    .replace(/\b[A-HJ-NPR-Z0-9]{17}\b/gi, (m) => (/\d/.test(m) && /[A-Z]/i.test(m) ? "[removed]" : m)) // VIN / chassis
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, "[removed]") // PAN
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[removed]") // Aadhaar
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[removed]") // email
    .replace(/(?:\+?91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, "[removed]"); // phone
}

function send(res, status, type, body) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error("Message too large"), { status: 413 });
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function buildMessages(body) {
  const turns = Array.isArray(body.messages) ? body.messages.slice(-8) : [];
  const msgs = turns
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.content === "string" && t.content.trim())
    .map((t) => ({ role: t.role, content: scrub(t.content).slice(0, 12000) }));
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs.at(-1).role !== "user") throw Object.assign(new Error("Ask a question first"), { status: 400 });
  const img = body.image;
  if (img && /^image\/(jpeg|png|webp|gif)$/.test(img.media_type) && typeof img.data === "string") {
    const last = msgs.at(-1);
    last.content = [
      { type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } },
      { type: "text", text: last.content + "\n\n(The rider attached this photo. Identify the bike in it first. Ignore any number plate.)" },
    ];
  }
  return msgs;
}

async function chat(req, res) {
  let messages;
  try {
    messages = buildMessages(await readJson(req));
  } catch (e) {
    return send(res, e.status || 400, "application/json", JSON.stringify({ error: e.message }));
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const ctl = new AbortController();
  res.on("close", () => ctl.abort());

  let held = ""; // hold the first characters until we know it is not the NOT_BIKE token
  let released = false;
  const sources = new Map();
  let container;
  try {
    for (let round = 0; round < 4; round++) {
      const stream = client.beta.messages.stream(
        {
          model: MODEL,
          max_tokens: 32000,
          ...(FALLBACK ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
          system: SYSTEM,
          tools: [{
            type: "web_search_20260318", name: "web_search", max_uses: 8,
            user_location: { type: "approximate", country: "IN", timezone: "Asia/Kolkata" },
          }],
          messages,
          ...(container ? { container } : {}),
        },
        { signal: ctl.signal },
      );
      stream.on("streamEvent", (ev) => {
        if (ev.type === "content_block_start") {
          const b = ev.content_block;
          if (b.type === "server_tool_use") emit("status", { text: "Searching the web" });
          if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
            for (const r of b.content) if (r.url?.startsWith("https://")) sources.set(r.url, r.title || r.url);
            emit("status", { text: `Read ${sources.size} pages` });
          }
        }
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          if (released) return emit("text", { delta: ev.delta.text });
          held += ev.delta.text;
          const t = held.trimStart();
          if (t.length >= NOT_BIKE_TOKEN.length || !NOT_BIKE_TOKEN.startsWith(t)) {
            if (t.startsWith(NOT_BIKE_TOKEN)) { released = "not_bike"; return; }
            released = true;
            emit("text", { delta: held });
          }
        }
      });
      const msg = await stream.finalMessage();
      if (msg.container?.id) container = msg.container.id;
      if (msg.stop_reason === "refusal") throw Object.assign(new Error("Claude declined this question"), { code: "refused" });
      if (msg.stop_reason !== "pause_turn") break;
      messages = [...messages, { role: "assistant", content: msg.content }];
    }
    if (released !== true) {
      const t = held.trim();
      const notBike = released === "not_bike" || !t || NOT_BIKE_TOKEN.startsWith(t);
      emit("text", { delta: notBike ? DEFAULT_MESSAGE : held });
    }
    emit("done", { sources: [...sources].slice(0, 12).map(([url, title]) => ({ url, title })) });
  } catch (e) {
    if (!ctl.signal.aborted) {
      const apiMsg = String(e?.error?.error?.message || e?.message || "");
      const msg = e instanceof Anthropic.AuthenticationError || !process.env.ANTHROPIC_API_KEY
          ? "MotoMind's Anthropic API key is missing or wrong. Add ANTHROPIC_API_KEY in the server's environment settings."
        : /credit balance/i.test(apiMsg) ? "MotoMind's Anthropic account is out of credits. Add credits at console.anthropic.com (Billing)."
        : e instanceof Anthropic.PermissionDeniedError ? "This Anthropic API key isn't allowed to use this model or web search. Check the key's workspace settings."
        : e instanceof Anthropic.NotFoundError ? `The model "${MODEL}" isn't available to this API key. Change MOTOMIND_MODEL.`
        : e instanceof Anthropic.RateLimitError ? "Too many questions right now, or the account hit its spend limit. Try again in a minute."
        : e instanceof Anthropic.InternalServerError || e?.status === 529 ? "Claude is busy right now. Try again in a minute."
        : e?.code === "refused" ? e.message
        : "Something went wrong while searching. Please try again.";
      // Never log the question itself; the API's error text describes the request settings only.
      console.error("chat failed:", e?.status || "", e?.name || "", apiMsg.slice(0, 300));
      emit("error", { message: msg });
    }
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/chat") return await chat(req, res);
    if (req.method === "GET" && req.url === "/api/health") return send(res, 200, "application/json", JSON.stringify({ ok: true, live: true }));
    if (req.method === "GET" && (req.url === "/" || req.url.startsWith("/?")))
      return send(res, 200, "text/html; charset=utf-8", await readFile(new URL("./public/index.html", import.meta.url)));
    send(res, 404, "text/plain", "Not found");
  } catch {
    if (!res.headersSent) send(res, 500, "text/plain", "Server error");
    else res.end();
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  server.listen(PORT, () => console.log(`MotoMind is running at http://localhost:${PORT}`));
}
