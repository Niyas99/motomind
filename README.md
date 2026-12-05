# MotoMind

A bike-only AI chatbot. Ask about any motorcycle or scooter and MotoMind searches the web live, then answers with a full spec sheet: overview and prices, engine and performance, mileage/EV specs, dimensions, brakes and suspension, features, ownership costs and key rivals, with sources. Any other question gets:

> This is an undefined Question Pls ask me the Bike related question So i Can help U😊

## How it works

- `server.js` is a small Node server. For each question it calls Claude (`claude-opus-5-5`) with Anthropic's built-in **web search tool**, so answers come from live pages (manufacturer sites, BikeWale, BikeDekho, ZigWheels, Autocar India and others), and streams the answer to the page.
- `prompt.js` holds the rules: bike-only scope, the exact default message, and every field the spec sheet must include.
- `public/index.html` is the whole UI: animated night-ride scene, tachometer that revs while it searches, tyre-tread composer, chain button to attach a bike photo, throttle-grip Send button.

## Privacy

- Nothing is saved: no database, no chat logs, no cookies. The conversation lives only in the open browser tab and is gone on refresh or "New ride".
- Registration numbers, phone numbers, emails and "my name is …" are removed in the browser **and** again on the server before anything is sent to Claude.
- The server never logs questions or answers, only an error type when something fails.

## Run it

Needs Node 22.9 or newer and an Anthropic API key (console.anthropic.com → API keys).

```bash
cd motomind
npm install
cp .env.example .env      # then paste your key into .env
npm start                 # open http://localhost:3000
```

Optional settings in `.env`: `PORT`, and `MOTOMIND_MODEL` (default `claude-opus-5-5`; `claude-sonnet-5-5` is cheaper and faster).

## Cost

Hosting can be free (see Deploy), but the Anthropic API is pay-as-you-go: you buy prepaid credits at console.anthropic.com. Rough cost per answer (estimates; each answer runs up to 8 web searches at $10 per 1,000, and the search results add tens of thousands of input tokens):

| `MOTOMIND_MODEL` | Approx. per answer |
|---|---|
| `claude-haiku-5-5` (cheapest, used by render.yaml) | about $0.06 to $0.09 |
| `claude-sonnet-5-5` | about $0.20 |
| `claude-opus-5-5` (best quality, local default) | about $0.35 |

Set a monthly spend limit in the Anthropic Console so a public link can never run up a big bill.

## Deploy for free on Render

1. Push this folder to a GitHub repository (`.gitignore` keeps `.env` and keys out).
2. Sign in at render.com with GitHub, then **New → Blueprint** and pick the repository. It reads `render.yaml`.
3. When asked, paste your `ANTHROPIC_API_KEY`. Render keeps it as a secret; it is never in GitHub.
4. Open the `https://motomind-xxxx.onrender.com` link Render gives you.

Render's free plan sleeps after 15 minutes without visitors, so the first question after a quiet spell waits about a minute while it wakes. Free plans get 750 hours a month, enough for one always-available app.

## Preview mode

Opened inside Claude as an Artifact (no server), the same page answers through Claude without live web search and says so in a banner. Use it to try the UI; run the server for live prices.
