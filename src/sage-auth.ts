/**
 * npm run sage:auth: the one-time authorization. A thin wrapper around
 * src/data/canonical/sage/auth.ts (in the satellite the same job is a route).
 *
 * It prints Sage's authorize URL, listens on SAGE_CALLBACK_URL for the redirect,
 * exchanges the code, stores the tokens under .data/ and lists the businesses
 * the login can reach, so you can copy the right id into SAGE_BUSINESS_ID.
 * Sign in as a user of the Sage trial business, not as your developer login.
 */

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { loadDotEnv } from "../scripts/env.mjs";
import { authConfigFromEnv, authorizeUrl, exchangeCode } from "./data/canonical/sage/auth";
import { SageClient } from "./data/canonical/sage/client";
import { describe } from "./data/canonical/sage/errors";

loadDotEnv();

async function main(): Promise<void> {
  const config = authConfigFromEnv();
  const callback = new URL(config.callbackUrl);
  if (callback.hostname !== "localhost" && callback.hostname !== "127.0.0.1") {
    throw new Error("SAGE_CALLBACK_URL must point at localhost so this script can receive it");
  }
  const state = randomBytes(12).toString("hex");

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", config.callbackUrl);
      if (u.pathname !== callback.pathname) {
        res.writeHead(404).end("Not the callback path");
        return;
      }
      const error = u.searchParams.get("error");
      const got = u.searchParams.get("code");
      if (!error && !got) {
        // A stray visit (someone opened the callback by hand, a browser pre-check): say so and keep waiting.
        console.log(`Ignored a visit to the callback with no code. Parameters it carried: ${[...u.searchParams.keys()].join(", ") || "none"}`);
        res.writeHead(400, { "Content-Type": "text/plain" }).end("No code in this request. Use the URL printed in the terminal and click Allow in Sage.");
        return;
      }
      if (error || !got || u.searchParams.get("state") !== state) {
        const why = error
          ? `Sage said: ${error} ${u.searchParams.get("error_description") ?? ""}`.trim()
          : !got
            ? "The callback had no code"
            : "The state did not match: this URL came from an earlier run. Open the URL printed by the CURRENT run";
        res.writeHead(400, { "Content-Type": "text/plain" }).end(`Not connected. ${why}.`);
        server.close();
        reject(new Error(why));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end("Connected. You can close this tab and go back to the terminal.");
      server.close();
      resolve(got);
    });
    server.on("error", reject);
    server.listen(Number(callback.port) || 80, () => {
      console.log("Open this URL in a private window and sign in as the Sage trial business user:\n");
      console.log(authorizeUrl(config, state));
      console.log(`\nWaiting for the callback on ${config.callbackUrl} (the code expires in 60 seconds)...`);
    });
    setTimeout(() => {
      server.close();
      reject(new Error("Timed out after 5 minutes without a callback"));
    }, 5 * 60_000).unref();
  });

  await exchangeCode(config, code);
  console.log("Connected. Tokens saved under .data/ (gitignored).");

  const businesses = await new SageClient().businesses();
  if (businesses.length === 0) console.log("This login can reach no business.");
  for (const b of businesses) console.log(`  business id ${b.id}  ${b.displayed_as}`);
  console.log("\nPut the id of YOUR trial business in .env as SAGE_BUSINESS_ID=<id>, then run npm run health.");
}

main().catch((err) => {
  console.error(`sage:auth failed: ${describe(err)}`);
  process.exit(1);
});
