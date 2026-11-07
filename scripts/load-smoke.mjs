// Load smoke test (P8-03): N concurrent GETs against a URL, with
// the p50/p95 latency and the failure count. This is a smoke test,
// not a benchmark — it proves the deployed service stays up under
// a burst and answers inside a sane budget (p95 < 5s), not that it
// holds a production SLO.
//   node scripts/load-smoke.mjs <url> [concurrency=10] [total=100]
const url = process.argv[2];
const concurrency = Number(process.argv[3] ?? 10);
const total = Number(process.argv[4] ?? 100);
if (!url) {
  console.error("usage: node scripts/load-smoke.mjs <url> [concurrency] [total]");
  process.exit(1);
}
const latencies = [];
let failures = 0;
let inFlight = 0;
let sent = 0;
const started = Date.now();
await new Promise((resolve) => {
  const launch = () => {
    while (inFlight < concurrency && sent < total) {
      sent += 1;
      inFlight += 1;
      const t0 = Date.now();
      fetch(url)
        .then((r) => {
          if (!r.ok) failures += 1;
          latencies.push(Date.now() - t0);
        })
        .catch(() => {
          failures += 1;
          latencies.push(Date.now() - t0);
        })
        .finally(() => {
          inFlight -= 1;
          if (sent < total) launch();
          else if (inFlight === 0) resolve();
        });
    }
  };
  launch();
});
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
console.log(`load smoke: ${total} requests, ${concurrency} concurrent, ${failures} failures, ${(Date.now() - started) / 1000}s total`);
console.log(`latency ms: p50=${pct(50)} p95=${pct(95)} max=${latencies[latencies.length - 1]}`);
if (failures > 0 || pct(95) > 5000) {
  console.error("load smoke FAILED");
  process.exit(1);
}
console.log("load smoke: ok");
