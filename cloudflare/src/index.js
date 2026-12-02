// Cloudflare Worker in front of the Streamlit app, which runs as a Cloudflare Container
// (the Docker image built from ../Dockerfile). Every visitor goes to the same container instance:
// Streamlit serves many browser sessions from one server, and one shared instance keeps the
// paid-call caps in retrieval/deploy.py meaningful. The container sleeps after SLEEP_AFTER without
// visitors, so the first visit after a quiet spell waits while it starts (cold start).
//
// Bots (added 2026-12-02): when the Turnstile keys are set, humanGate() in src/turnstile.js checks each
// request first. Visitors without a pass see a short "are you a person?" page; scripts get a 403. Either
// way the container is not woken, so bots cost nothing and can't spend the paid model calls.
import { Container } from "@cloudflare/containers";
import { humanGate } from "./turnstile.js";

const SLEEP_AFTER = "15m";

// This class is the app container. Its name matches cloudflare/wrangler.jsonc.
export class CongressApp extends Container {
  defaultPort = 8080; // Streamlit listens here (see the Dockerfile CMD)
  sleepAfter = SLEEP_AFTER;

  constructor(ctx, env) {
    super(ctx, env);
    // Worker secrets (set with `wrangler secret put`) are passed to the container as environment
    // variables, where retrieval/deploy.py's get_secret() reads them. Unset ones are left out.
    // The Turnstile keys are deliberately not in this list: only the Worker needs them.
    const names = ["ANTHROPIC_API_KEY", "XAI_API_KEY", "XAI_MODEL", "OVERVIEW_ENABLED",
                   "PAID_CALLS_PER_SESSION", "PAID_CALLS_PER_DAY"];
    this.envVars = Object.fromEntries(names.filter((n) => env[n]).map((n) => [n, String(env[n])]));
  }
}

export default {
  async fetch(request, env) {
    // The "are you a person?" check. It answers the request itself (check page, redirect or 403)
    // or returns null to let it through. With the Turnstile secrets unset it always lets it through.
    const gate = await humanGate(request, env);
    if (gate) return gate;
    // fetch() forwards plain HTTP and Streamlit's WebSocket, starting the container if it is asleep
    // "main" is the one shared copy of the app. Every visitor uses that same copy.
    return env.CONGRESS_APP.getByName("main").fetch(request);
  },
};
