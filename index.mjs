import express from "express";
import { chromium } from "playwright";

const listenPort = Number(process.env.MYPORT || 29492);

const endpoint = process.env.HA_URL;
const username = process.env.HA_USER;
const password = process.env.HA_PASS;

const refreshInterval = 5000;
const jpegQuality = 82;

const imgWidth = Number(process.env.HA_WIDTH || 440);
const imgHeight = Number(process.env.HA_HEIGHT || 3520);

const profileDir = "data/chromium";

if (!endpoint || !username || !password) {
  throw new Error("HA_URL, HA_USER and HA_PASS are required.");
}

const app = express();

let context;
let page;
let pageFailed = false;

let capturePromise = null;
let latestFrame = null;

let loopRunning = false;

const clients = new Set();

const boundary = "ha-frame";

async function openDashboard() {
  page = await context.newPage();
  pageFailed = false;

  page.on("crash", () => {
    pageFailed = true;

    console.error("Playwright page crashed.");
  });

  page.on("pageerror", (error) =>
    console.error("Dashboard JavaScript error:", error.message),
  );

  await page.setViewportSize({ width: imgWidth, height: imgHeight });

  console.log("Opening Home Assistant:", endpoint);

  await page.goto(endpoint, { waitUntil: "domcontentloaded", timeout: 60000 });

  const authForm = page.locator("ha-auth-form");

  const loginRequired = await authForm
    .waitFor({ state: "visible", timeout: 3000 })
    .then(() => true)
    .catch(() => false);

  if (loginRequired) {
    console.log("Home Assistant login required.");

    const inputs = authForm.locator("input");

    await inputs.nth(0).fill(username);
    await inputs.nth(1).fill(password);

    await page.locator("button").nth(1).click();

    await page.locator("hui-view").waitFor({
      state: "attached",
      timeout: 60000,
    });

    await page.goto(endpoint, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
  }

  await page.locator("hui-view").waitFor({
    state: "attached",
    timeout: 60000,
  });

  await page.waitForTimeout(1500);

  await page.evaluate(() => document.fonts.ready).catch(() => {});

  console.log("Home Assistant dashboard ready.");
}

async function ensurePage() {
  if (!page || page.isClosed() || pageFailed) {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }

    console.log("Reinitializing dashboard page.");

    await openDashboard();
  }
}

async function captureFrame() {
  if (capturePromise) {
    return capturePromise;
  }

  capturePromise = (async () => {
    await ensurePage();

    const frame = await page.screenshot({
      type: "jpeg",
      quality: jpegQuality,
      fullPage: false,
      animations: "disabled",
      scale: "css",
      timeout: 30000,
    });

    latestFrame = frame;

    return frame;
  })();

  try {
    return await capturePromise;
  } finally {
    capturePromise = null;
  }
}

function sendFrame(client, frame) {
  const res = client.res;

  if (res.destroyed || res.writableEnded || client.blocked) {
    return;
  }

  if (res.writableLength > 1024 * 1024) {
    return;
  }

  const header = Buffer.from(
    `--${boundary}\r\n` +
      "Content-Type: image/jpeg\r\n" +
      `Content-Length: ${frame.length}\r\n` +
      "\r\n",
  );

  const footer = Buffer.from("\r\n");

  const part = Buffer.concat([header, frame, footer]);

  if (!res.write(part)) {
    client.blocked = true;

    res.once("drain", () => {
      client.blocked = false;
    });
  }
}

function broadcast(frame) {
  for (const client of clients) {
    sendFrame(client, frame);
  }
}

async function streamLoop() {
  if (!clients.size) {
    latestFrame = undefined;
    loopRunning = false;

    return;
  }

  try {
    broadcast(await captureFrame());
  } catch (error) {
    console.error("Screenshot failed:", error.message);
  }

  if (clients.size) {
    setTimeout(streamLoop, refreshInterval);
  } else {
    latestFrame = undefined;
    loopRunning = false;
  }
}

function startStreamLoop() {
  if (loopRunning) return;

  loopRunning = true;

  streamLoop();
}

function addClient(req, res) {
  res.writeHead(200, {
    "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}`,
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  res.flushHeaders();

  const client = {
    res,
    blocked: false,
  };

  clients.add(client);

  console.log(`Stream client connected. Clients: ${clients.size}`);

  if (latestFrame) {
    sendFrame(client, latestFrame);
  }

  const removeClient = () => {
    clients.delete(client);

    console.log(`Stream client disconnected. Clients: ${clients.size}`);
  };

  req.on("close", removeClient);
  res.on("close", removeClient);

  startStreamLoop();
}

app.get("/", (req, res) => {
  res.type("html").send(`
    <!DOCTYPE html>
    <html lang="de">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Home Assistant Dashboard</title>
      <style>
          * { box-sizing: border-box; }
          body {
              margin: 0;
              background: #111;
              color: white;
              font-family: sans-serif;
          }
          img {
              display: block;
              width: 100vw;
              object-fit: contain;
          }
          div {
            position: fixed;
            top: 0.5em;
            right: 0.5em;
            color: #0000ff;
          }
      </style>
      <script>
        function updateTime() {
          setInterval(() => {
            const now = new Date();

            document.getElementById("time").innerText = 
              now.getHours().toString().padStart(2, "0") + ":" +
              now.getMinutes().toString().padStart(2, "0") + ":" +
              now.getSeconds().toString().padStart(2, "0")
            }, 500)
        }
      </script>
    </head>
    <body onload="updateTime()">
        <img src="/stream.mjpg" alt="Home Assistant Dashboard">
        <div id="time"></div>
    </body>
    </html>`);
});

app.get("/stream.mjpg", (req, res) => {
  addClient(req, res);
});

async function main() {
  console.log("Starting Playwright...");

  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    viewport: { width: imgWidth, height: imgHeight },
    deviceScaleFactor: 1,
    args: ["--disable-dev-shm-usage"],
  });

  await openDashboard();

  const server = app.listen(listenPort, "0.0.0.0", () =>
    console.log(`HTTP server listening on port ${listenPort}`),
  );

  server.timeout = 0;
  server.requestTimeout = 0;

  async function shutdown() {
    console.log("Shutting down...");

    for (const client of clients) {
      client.res.end();
    }

    clients.clear();

    server.close();

    await context.close().catch(() => {});

    process.exit(0);
  }

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  console.error("Startup failed:", error);

  process.exit(1);
});
