// Preloaded by flake runs: CDP throttling on every page tests open.

/** `latency=200ms,down=1mbps,up=512kbps` as CDP network conditions. */
function parseNetwork(spec) {
  if (!spec) return null;
  const out = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
  for (const part of spec.split(",")) {
    const m = part.trim().toLowerCase().match(/^(latency|down|up)=(\d+(?:\.\d+)?)(ms|s|kbps|mbps)$/);
    if (!m) throw new Error(`flake-network: cannot read '${part}'`);
    const [, key, num, unit] = m;
    const n = Number(num);
    const isTime = unit === "ms" || unit === "s";
    if (key === "latency" && isTime) out.latency = unit === "s" ? n * 1000 : n;
    else if (key !== "latency" && !isTime) {
      const bytesPerSec = ((unit === "mbps" ? 1e6 : 1e3) * n) / 8;
      out[key === "down" ? "downloadThroughput" : "uploadThroughput"] = bytesPerSec;
    } else throw new Error(`flake-network: wrong unit in '${part}'`);
  }
  return out;
}

async function throttle(page, cpu, net) {
  const cdp = await page.context().newCDPSession(page);
  if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  if (net) {
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", net);
  }
}

function install(chromium, cpu, net) {
  const proto = Object.getPrototypeOf(chromium);
  const launch = proto.launch;
  proto.launch = async function (...args) {
    const browser = await launch.apply(this, args);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...a) => {
      const context = await newContext(...a);
      const apply = (page) =>
        throttle(page, cpu, net).catch((e) => console.error(`flake knobs: ${e.message}`));
      context.on("page", apply);
      context.pages().forEach(apply);
      return context;
    };
    return browser;
  };
}

const cpu = Number(process.env.FLAKE_CPU_THROTTLE || 0);
const net = parseNetwork(process.env.FLAKE_NETWORK || "");
// Test workers only, with the playwright of the checkout under test.
if (process.env.TEST_WORKER_INDEX !== undefined && (cpu > 1 || net)) {
  const core = require.resolve("playwright-core", { paths: [process.cwd()] });
  install(require(core).chromium, cpu, net);
}

module.exports = { parseNetwork };
