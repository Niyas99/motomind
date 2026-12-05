// MotoMind server: serves the UI and answers bike questions with Google Gemini + Google Search grounding (free tier).
// Nothing the rider types is logged or stored: each request is answered and forgotten.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { SYSTEM, NOT_BIKE_TOKEN, DEFAULT_MESSAGE } from "./prompt.js";

const PORT = Number(process.env.PORT) || 3000;
// Free-tier Google Search grounding is offered on the Gemini 2.5 Flash family. Tried in order: when one model's
// free daily quota runs out or it is unavailable, the next one answers.
const DEFAULT_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
const chosen = (process.env.MOTOMIND_MODEL || "").split(",").map((m) => m.trim()).filter((m) => m.startsWith("gemini"));
const MODELS = chosen.length ? chosen : DEFAULT_MODELS; // an old Claude model name left in settings is ignored
const MAX_SEARCHES = 8; // the page's "search fuel" gauge counts down from 8
const MAX_BODY = 8 * 1024 * 1024; // room for one photo
const KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const ai = KEY ? new GoogleGenAI({ apiKey: KEY }) : null;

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

// The page sends [{role: "user"|"assistant", content}], Gemini wants [{role: "user"|"model", parts}].
function buildContents(body) {
  const turns = Array.isArray(body.messages) ? body.messages.slice(-8) : [];
  const msgs = turns
    .filter((t) => (t.role === "user" || t.role === "assistant") && typeof t.content === "string" && t.content.trim())
    .map((t) => ({ role: t.role === "user" ? "user" : "model", parts: [{ text: scrub(t.content).slice(0, 12000) }] }));
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs.at(-1).role !== "user") throw Object.assign(new Error("Ask a question first"), { status: 400 });
  const img = body.image;
  if (img && /^image\/(jpeg|png|webp|gif)$/.test(img.media_type) && typeof img.data === "string") {
    const last = msgs.at(-1);
    last.parts = [
      { inlineData: { mimeType: img.media_type, data: img.data } },
      { text: last.parts[0].text + "\n\n(The rider attached this photo. Identify the bike in it first. Ignore any number plate.)" },
    ];
  }
  return msgs;
}

const statusOf = (e) => Number(e?.status || e?.code || /"code":\s*(\d{3})/.exec(String(e?.message))?.[1] || 0);

async function chat(req, res) {
  let contents;
  try {
    contents = buildContents(await readJson(req));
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
  const queries = new Set();
  let lastError;
  try {
    if (!ai) throw Object.assign(new Error("no key"), { kind: "nokey" });
    emit("status", { text: "Searching the web" });
    for (const model of MODELS) {
      try {
        const stream = await ai.models.generateContentStream({
          model,
          contents,
          config: { systemInstruction: SYSTEM, tools: [{ googleSearch: {} }], abortSignal: ctl.signal },
        });
        for await (const chunk of stream) {
          const meta = chunk.candidates?.[0]?.groundingMetadata;
          for (const q of meta?.webSearchQueries || []) {
            if (!queries.has(q)) {
              queries.add(q);
              if (queries.size > 1 && queries.size <= MAX_SEARCHES) emit("status", { text: "Searching the web" });
            }
          }
          let grew = false;
          for (const g of meta?.groundingChunks || []) {
            const uri = g.web?.uri;
            if (uri?.startsWith("https://") && !sources.has(uri)) { sources.set(uri, g.web.title || uri); grew = true; }
          }
          if (grew) emit("status", { text: `Read ${sources.size} pages` });
          const piece = chunk.text || "";
          if (!piece) continue;
          if (released) { emit("text", { delta: piece }); continue; }
          held += piece;
          const t = held.trimStart();
          if (t.length >= NOT_BIKE_TOKEN.length || !NOT_BIKE_TOKEN.startsWith(t)) {
            if (t.startsWith(NOT_BIKE_TOKEN)) { released = "not_bike"; continue; }
            released = true;
            emit("text", { delta: held });
          }
        }
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        // Only move to the next model if nothing reached the rider yet and the problem is quota or availability.
        if (released || held || ctl.signal.aborted || ![403, 404, 429, 500, 503].includes(statusOf(e))) break;
      }
    }
    if (lastError) throw lastError;
    if (released !== true) {
      const t = held.trim();
      const notBike = released === "not_bike" || !t || NOT_BIKE_TOKEN.startsWith(t);
      emit("text", { delta: notBike ? DEFAULT_MESSAGE : held });
    }
    emit("done", { sources: [...sources].slice(0, 12).map(([url, title]) => ({ url, title })) });
  } catch (e) {
    if (!ctl.signal.aborted) {
      const code = statusOf(e), text = String(e?.message || "");
      const msg = e.kind === "nokey" ? "MotoMind's Google Gemini API key is missing. Add GEMINI_API_KEY in the server's environment settings."
        : /API key not valid|API_KEY_INVALID|invalid api key/i.test(text) ? "MotoMind's Google Gemini API key is wrong. Copy it again from aistudio.google.com and update GEMINI_API_KEY."
        : code === 429 ? "MotoMind's free Google quota is used up for now. Wait a minute and try again; if it keeps happening, the daily free limit is reached and it resets tomorrow."
        : code === 403 ? "This Gemini API key isn't allowed to use these models. Create a new key at aistudio.google.com."
        : code === 404 ? `None of these models are available to this key: ${MODELS.join(", ")}. Change MOTOMIND_MODEL.`
        : code >= 500 ? "Google's AI service is busy right now. Try again in a minute."
        : /SAFETY|blocked/i.test(text) ? "This question was blocked by the AI's safety filter. Try asking it another way."
        : "Something went wrong while searching. Please try again.";
      // Never log the question itself; the API's error text describes the request settings only.
      console.error("chat failed:", code || "", e?.name || "", text.slice(0, 300));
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
