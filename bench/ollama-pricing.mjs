export const flashPricing = {
  source: 'https://ollama.com/pricing',
  peak: { input: 0.30, cacheRead: 0.006, output: 1.20, cacheWrite: 0 },
  offPeak: { input: 0.15, cacheRead: 0.003, output: 0.60, cacheWrite: 0 },
};

export function estimateFlashUsage(usage, start) {
  const day = start.getUTCDay(), hour = start.getUTCHours();
  const band = day >= 1 && day <= 5 && hour >= 12 && hour < 18 ? 'peak' : 'offPeak';
  const prices = flashPricing[band];
  const cost = Object.fromEntries(Object.entries(prices).map(([key, rate]) => [key, usage[key] * rate / 1e6]));
  cost.total = Object.values(cost).reduce((sum, n) => sum + n, 0);
  return { ...usage, cost };
}
