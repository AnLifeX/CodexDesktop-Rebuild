#!/usr/bin/env node
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) throw new Error("Installed Windows executable is missing: " + exe);
// A signed-out smoke run never reaches the titlebar, so check statically that the
// renderer the app actually loads (sibling webview.asar wins over app.asar) is patched.
{
  const resources = path.join(path.dirname(exe), "resources");
  const webviewAsar = path.join(resources, "webview.asar");
  const rendererAsar = fs.existsSync(webviewAsar) ? webviewAsar : path.join(resources, "app.asar");
  if (!fs.readFileSync(rendererAsar).includes("CodexRebuildUpdaterTitlebar:component:start")) {
    throw new Error(`Installed renderer is not patched: ${rendererAsar}`);
  }
  console.log(`[ok] installed renderer is patched (${path.basename(rendererAsar)})`);
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "codex-smoke-"));
const app = spawn(exe, [`--user-data-dir=${profile}`, "--remote-debugging-port=0"], {
  stdio: "ignore",
  windowsHide: true,
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function inspectPage(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timeout = setTimeout(() => { socket.close(); reject(new Error("renderer inspection timed out")); }, 5000);
    socket.onopen = () => socket.send(JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: {
        expression: "({root:!!document.querySelector('#root')?.firstElementChild,titlebar:!!document.querySelector('.cru-trigger')?.getClientRects().length,signIn:(document.body?.innerText?.includes('Sign in to ChatGPT')||document.body?.innerText?.includes('Choose an account to continue to ChatGPT'))&&document.body?.innerText?.includes('Sign in another way'),text:document.body?.innerText?.trim().length??0,sample:document.body?.innerText?.trim().slice(0,300)??''})",
        returnByValue: true,
      },
    }));
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== 1) return;
      clearTimeout(timeout);
      socket.close();
      if (message.error || message.result?.exceptionDetails) reject(new Error("renderer JavaScript failed"));
      else resolve(message.result?.result?.value);
    };
    socket.onerror = () => { clearTimeout(timeout); reject(new Error("renderer connection failed")); };
  });
}

async function main() {
  let last = "window has not rendered";
  for (let attempt = 0; attempt < 60; attempt++) {
    if (app.exitCode != null) throw new Error(`app exited before rendering (${app.exitCode})`);
    const portFile = path.join(profile, "DevToolsActivePort");
    if (fs.existsSync(portFile)) {
      const port = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0];
      try {
        const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        // 26.1201 opens the main window as index.html?restoreLastRoute=1 and only
        // drops the query after navigating, which never happens while signed out.
        const page = pages.find((item) => item.type === "page" && item.url.split(/[?#]/)[0] === "app://-/index.html");
        if (page) {
          const rendered = await inspectPage(page.webSocketDebuggerUrl);
          if (rendered?.root && (rendered.titlebar || rendered.signIn) && rendered.text > 10) {
            console.log(`[ok] Windows app rendered (${rendered.text} visible characters)`);
            return;
          }
          last = `root=${rendered?.root} titlebar=${rendered?.titlebar} signIn=${rendered?.signIn} visible characters=${rendered?.text} text=${JSON.stringify(rendered?.sample)}`;
        }
      } catch (error) {
        last = error.message;
      }
    }
    await pause(1000);
  }
  throw new Error(`Windows app did not render in 60 seconds: ${last}`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  if (app.pid) {
    try { execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  }
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    console.warn(`Could not remove smoke profile: ${error.message}`);
  }
});
