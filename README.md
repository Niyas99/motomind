# MotoMind

A bike-only AI chatbot. Ask about any motorcycle or scooter and MotoMind searches the web live, then answers with a full spec sheet: overview and prices, engine and performance, mileage/EV specs, dimensions, brakes and suspension, features, ownership costs and key rivals, with sources. Any other question gets:

> This is an undefined Question Pls ask me the Bike related question So i Can help U😊

## How it works

- `server.js` is a small Node server. For each question it asks **Google Gemini** (free tier) and gives it a `search_web` tool. Gemini runs up to 8 live searches through **Tavily** (manufacturer sites, BikeWale, BikeDekho, ZigWheels, Autocar India and others), then writes the spec sheet.
- Models are tried in order: `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemini-2.5-flash`. If one is unavailable to your key or out of free quota, the next one answers. Override with `MOTOMIND_MODEL`.
- Tavily search works without a key (rate-limited). A free Tavily key (1,000 searches a month, no card) raises the limit: set `TAVILY_API_KEY`.
- `prompt.js` holds the rules: bike-only scope, the exact default message, and every field the spec sheet must include.
- `public/index.html` is the whole UI.

## Privacy

- Nothing is saved: no database, no chat logs, no cookies. The conversation lives only in the open browser tab and is gone on refresh or "New ride".
- Registration numbers, phone numbers, emails and "my name is …" are removed in the browser **and** again on the server before anything is sent to the AI.
- The server never logs questions or answers, only an error type when something fails.

## Run it

Needs Node 22.9 or newer and a free Google Gemini API key: sign in at aistudio.google.com, click **Get API key**, then **Create API key**. No card needed.

```bash
cd motomind
npm install
cp .env.example .env      # then paste your key into .env
npm start                 # open http://localhost:3000
```

## Cost

Free. The Gemini free tier, Tavily's free search and Render's free plan cost nothing. The limits: Google allows only a small number of free requests per minute and per day, so if many questions come in, riders see "free quota used up" until it resets. Note that on the free tier Google may use prompts to improve its products, which is one more reason MotoMind strips personal details before sending.

## Deploy for free on Render

1. Push this folder to a GitHub repository (`.gitignore` keeps `.env` and keys out).
2. Sign in at render.com with GitHub, then **New → Blueprint** and pick the repository. It reads `render.yaml`.
3. When asked, paste your `GEMINI_API_KEY`. Render keeps it as a secret; it is never in GitHub.
4. Open the `https://motomind-xxxx.onrender.com` link Render gives you.

Render's free plan sleeps after 15 minutes without visitors, so the first question after a quiet spell waits about a minute while it wakes.

## Preview mode

Opened inside Claude as an Artifact (no server), the same page answers through Claude without live web search and says so in a banner. Use it to try the UI; run the server for live prices.
