// MotoMind server: serves the UI and answers bike questions with Google Gemini (free tier) plus live web search
// through Tavily (works without a key; a free key raises the limits).
// Nothing the rider types is logged or stored: each request is answered and forgotten.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import { SYSTEM, NOT_BIKE_TOKEN, DEFAULT_MESSAGE } from "./prompt.js";

const PORT = Number(process.env.PORT) || 3000;
// Free-tier Gemini text models, tried in order: when one is unavailable to the key or out of free quota, the next answers.
const DEFAULT_MODELS = ["gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-3-flash-preview", "gemini-2.5-flash"];
const chosen = (process.env.MOTOMIND_MODEL || "").split(",").map((m) => m.trim()).filter((m) => m.startsWith("gemini"));
const MODELS = chosen.length ? chosen : DEFAULT_MODELS; // an old Claude model name left in settings is ignored
const MAX_SEARCHES = 8; // the page's "search fuel" gauge counts down from 8
const MAX_BODY = 8 * 1024 * 1024; // room for one photo
const KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const TAVILY_KEY = process.env.TAVILY_API_KEY || "";
const ai = KEY ? new GoogleGenAI({ apiKey: KEY }) : null;

const SEARCH_TOOL = {
  functionDeclarations: [{
    name: "search_web",
    description: "Search the live web. Returns up to 5 pages with title, url and the relevant text. Use it before answering any bike question; run several searches (official site, BikeWale, BikeDekho, ZigWheels, Autocar India) to fill every field.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for, e.g. 'Kawasaki Ninja ZX-10R 2026 on-road price Delhi'" },
        bike: { type: "string", description: "Only when the rider asked to see a photo/picture of a bike: its full name, e.g. 'Kawasaki Ninja ZX-10R'. Otherwise leave out." },
      },
      required: ["query"],
    },
  }],
};

async function searchWeb(query, signal, withImages = false) {
  const r = await fetch("https://api.tavily.com/search", {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      ...(TAVILY_KEY ? { authorization: `Bearer ${TAVILY_KEY}` } : { "x-tavily-access-mode": "keyless" }),
    },
    body: JSON.stringify({ query: scrub(query).slice(0, 300), max_results: 5, search_depth: "basic", country: "india", include_images: withImages }),
  });
  if (!r.ok) {
    const err = new Error(`search ${r.status}`);
    err.searchStatus = r.status;
    throw err;
  }
  const data = await r.json();
  const images = (data.images || [])
    .map((i) => String(typeof i === "string" ? i : i?.url || ""))
    .filter((u) => u.startsWith("https://") && !/\.svg(\?|$)|logo|icon|sprite|placeholder/i.test(u));
  const results = (data.results || []).map((x) => ({ title: String(x.title || ""), url: String(x.url || ""), content: String(x.content || "").slice(0, 1500) }));
  return { results, images };
}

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

const statusOf = (e) => Number(e?.status || /"code":\s*(\d{3})/.exec(String(e?.message))?.[1] || 0);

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

  const sources = new Map();
  let searches = 0, searchFailures = 0, imagesSent = false;
  // Photos only when the rider asked for them.
  const lastText = contents.at(-1).parts.map((p) => p.text || "").join(" ");
  const wantsPhoto = /\b(photos?|pics?|pictures?|images?|wallpapers?|show me|look(s|ing)? like)\b/i.test(lastText);
  const config = { systemInstruction: SYSTEM, tools: [SEARCH_TOOL], abortSignal: ctl.signal };

  // One answer: let the model call search_web until it writes the spec sheet.
  async function answerWith(model) {
    const convo = [...contents];
    for (let round = 0; round <= MAX_SEARCHES; round++) {
      const lastRound = round === MAX_SEARCHES;
      const resp = await ai.models.generateContent({
        model, contents: convo,
        config: lastRound ? { ...config, toolConfig: { functionCallingConfig: { mode: "NONE" } } } : config,
      });
      const calls = resp.functionCalls || [];
      if (!calls.length) return resp.text || "";
      convo.push(resp.candidates[0].content); // keep the model's turn as-is (it carries thought signatures)
      const replies = await Promise.all(calls.map(async (call) => {
        let response;
        if (searches >= MAX_SEARCHES) response = { error: "Search limit reached. Write the answer now with what you have." };
        else {
          searches++;
          emit("status", { text: "Searching the web" });
          try {
            const bike = wantsPhoto ? String(call.args?.bike || "").trim().slice(0, 80) : "";
            const { results, images } = await searchWeb(String(call.args?.query || ""), ctl.signal, Boolean(bike) && !imagesSent);
            if (bike && images.length && !imagesSent) {
              imagesSent = true;
              for (const url of images.slice(0, 3)) emit("image", { url, alt: bike });
            }
            for (const r of results) if (r.url.startsWith("https://")) sources.set(r.url, r.title || r.url);
            emit("status", { text: `Read ${sources.size} pages` });
            response = { results };
          } catch (e) {
            searchFailures++;
            response = { error: "Search failed. Try a different query, or answer with what you have and say which values could not be checked." };
          }
        }
        return { functionResponse: { id: call.id, name: call.name, response } };
      }));
      convo.push({ role: "user", parts: replies });
    }
    return "";
  }

  try {
    if (!ai) throw Object.assign(new Error("no key"), { kind: "nokey" });
    let text, lastError;
    for (const model of MODELS) {
      try {
        text = await answerWith(model);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
        if (ctl.signal.aborted || ![403, 404, 429, 500, 503].includes(statusOf(e))) break;
        console.error("model skipped:", model, statusOf(e));
      }
    }
    if (lastError) throw lastError;
    const t = (text || "").trim();
    const answer = !t || t.startsWith(NOT_BIKE_TOKEN) ? DEFAULT_MESSAGE : t;
    // Send the finished answer in small pieces so the page can animate it.
    for (let i = 0; i < answer.length && !ctl.signal.aborted; i += 160) {
      emit("text", { delta: answer.slice(i, i + 160) });
      await new Promise((r) => setTimeout(r, 15));
    }
    if (searchFailures && !sources.size) console.error("search failed for every query");
    emit("done", { sources: [...sources].slice(0, 12).map(([url, title]) => ({ url, title })) });
  } catch (e) {
    if (!ctl.signal.aborted) {
      const code = statusOf(e), text = String(e?.message || "");
      const msg = e.kind === "nokey" ? "MotoMind's Google Gemini API key is missing. Add GEMINI_API_KEY in the server's environment settings."
        : /API key not valid|API_KEY_INVALID|invalid api key/i.test(text) ? "MotoMind's Google Gemini API key is wrong. Copy it again from aistudio.google.com and update GEMINI_API_KEY."
        : code === 429 ? "MotoMind's free Google quota is used up for now. Wait a minute and try again; if it keeps happening, the daily free limit is reached and it resets tomorrow."
        : code === 403 ? "This Gemini API key isn't allowed to use these models. Create a new key at aistudio.google.com."
        : code === 404 ? `None of these models are available to this key: ${MODELS.join(", ")}. Set MOTOMIND_MODEL to a model listed in aistudio.google.com.`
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
