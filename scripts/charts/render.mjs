import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { themes, W, PAD, FONT, esc } from "./theme.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "docs", "charts");

const HERO = "vcc-hybrid";

function header(chart, t) {
  const out = [`<text x="${PAD}" y="40" font-size="21" font-weight="700" fill="${t.text}">${esc(chart.title)}</text>`];
  out.push(`<text x="${PAD}" y="66" font-size="15" fill="${t.text}">${esc(chart.tagline)}</text>`);
  chart.subtitle.forEach((line, i) => out.push(`<text x="${PAD}" y="${90 + i * 18}" font-size="12.5" fill="${t.muted}">${esc(line)}</text>`));
  return { svg: out, y: 90 + chart.subtitle.length * 18 + 12 };
}

function metricTable(section, y, t) {
  const out = [];
  const labelW = 150;
  const colW = (W - 2 * PAD - labelW) / section.metrics.length;
  if (section.title) {
    out.push(`<text x="${PAD}" y="${y + 16}" font-size="15" font-weight="650" fill="${t.text}">${esc(section.title)}</text>`);
    y += 22;
    if (section.note) {
      out.push(`<text x="${PAD}" y="${y + 13}" font-size="12.5" fill="${t.muted}">${esc(section.note)}</text>`);
      y += 20;
    }
    y += 8;
  }
  const maxOf = (m, c) => (m.max === "auto" ? Math.max(...section.rows.map((r) => r.values[c] ?? 0)) : m.max);
  section.metrics.forEach((m, c) => {
    const x = PAD + labelW + c * colW;
    out.push(`<text x="${x}" y="${y + 12}" font-size="12.5" font-weight="600" fill="${t.text}">${esc(m.label)}</text>`);
    out.push(`<text x="${x}" y="${y + 28}" font-size="11.5" fill="${t.muted}">${esc(m.hint)}</text>`);
  });
  y += 40;
  const rowH = 34;
  for (const row of section.rows) {
    const hero = row.series === HERO;
    if (hero) out.push(`<rect x="${PAD - 8}" y="${y - 6}" width="${W - 2 * PAD + 16}" height="${rowH}" rx="6" fill="${t.band}"/>`);
    out.push(`<text x="${PAD}" y="${y + 15}" font-size="13.5" font-weight="${hero ? 700 : 400}" fill="${t.text}">${esc(row.label)}</text>`);
    section.metrics.forEach((m, c) => {
      const x = PAD + labelW + c * colW;
      const barW = colW - 78;
      const v = row.values[c];
      out.push(`<rect x="${x}" y="${y + 2}" width="${barW}" height="18" rx="4" fill="${t.track}"/>`);
      if (v !== null) {
        const w = Math.max(v > 0 ? 3 : 0, (v / maxOf(m, c)) * barW);
        out.push(`<rect x="${x}" y="${y + 2}" width="${w.toFixed(1)}" height="18" rx="4" fill="${t.series[row.series]}"/>`);
      }
      out.push(`<text x="${(x + barW + 8).toFixed(1)}" y="${y + 15.5}" font-size="13" font-weight="${hero ? 700 : 500}" fill="${t.text}">${esc(row.text[c])}</text>`);
    });
    y += rowH;
  }
  return { svg: out, y: y + 14 };
}

function dotPlot(section, y, t) {
  const out = [];
  const labelW = 250;
  const x0 = PAD + labelW;
  const plotW = W - 2 * PAD - labelW - 20;
  const sx = (v) => x0 + (v / section.max) * plotW;
  out.push(`<text x="${PAD}" y="${y + 16}" font-size="15" font-weight="650" fill="${t.text}">${esc(section.title)}</text>`);
  y += 22;
  if (section.note) {
    out.push(`<text x="${PAD}" y="${y + 13}" font-size="12.5" fill="${t.muted}">${esc(section.note)}</text>`);
    y += 20;
  }
  let lx = x0;
  for (const s of section.series) {
    out.push(`<circle cx="${lx + 6}" cy="${y + 15}" r="6" fill="${t.series[s.series]}"/>`);
    out.push(`<text x="${lx + 17}" y="${y + 19.5}" font-size="12.5" font-weight="${s.series === HERO ? 700 : 400}" fill="${t.text}">${esc(s.label)}</text>`);
    lx += 40 + s.label.length * 7.5;
  }
  y += 34;
  const top = y;
  const rowH = 28;
  section.rows.forEach((row, r) => {
    const cy = y + rowH / 2;
    if (r % 2 === 0) out.push(`<rect x="${PAD - 8}" y="${y}" width="${W - 2 * PAD + 16}" height="${rowH}" rx="4" fill="${t.track}"/>`);
    out.push(`<text x="${PAD}" y="${cy + 4.5}" font-size="13" fill="${t.text}">${esc(row.label)}</text>`);
    const xs = row.values.map(sx);
    out.push(`<line x1="${Math.min(...xs).toFixed(1)}" y1="${cy}" x2="${Math.max(...xs).toFixed(1)}" y2="${cy}" stroke="${t.grid}" stroke-width="2"/>`);
    section.series.forEach((s, i) => {
      const hero = s.series === HERO;
      const tied = row.values.some((v, j) => j !== i && Math.abs(v - row.values[i]) < 0.015);
      const dy = tied ? (i - (section.series.length - 1) / 2) * 7 : 0;
      out.push(`<circle cx="${xs[i].toFixed(1)}" cy="${cy + dy}" r="${hero ? 7 : 6}" fill="${t.series[s.series]}"${hero ? ` stroke="${t.bg}" stroke-width="1.5"` : ""}/>`);
    });
    y += rowH;
  });
  for (const tick of section.ticks) {
    const tx = sx(tick);
    out.push(`<line x1="${tx.toFixed(1)}" y1="${top}" x2="${tx.toFixed(1)}" y2="${y}" stroke="${t.grid}" stroke-dasharray="2 3"/>`);
    out.push(`<text x="${tx.toFixed(1)}" y="${y + 16}" font-size="11.5" text-anchor="middle" fill="${t.muted}">${tick.toFixed(1)}</text>`);
  }
  return { svg: out, y: y + 40 };
}

function render(chart, theme) {
  const t = themes[theme];
  const h = header(chart, t);
  const body = [...h.svg];
  let y = h.y;
  for (const section of chart.sections) {
    const part = section.kind === "dots" ? dotPlot(section, y, t) : metricTable(section, y, t);
    body.push(...part.svg);
    y = part.y;
  }
  const footer = chart.footer ?? [];
  footer.forEach((line, i) => body.push(`<text x="${PAD}" y="${y + 4 + i * 17}" font-size="11.5" fill="${t.muted}">${esc(line)}</text>`));
  const H = Math.ceil(y + footer.length * 17 + 14);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}" role="img" aria-labelledby="title desc">
<title id="title">${esc(chart.title)}</title>
<desc id="desc">${esc(chart.description)}</desc>
<rect width="${W}" height="${H}" rx="12" fill="${t.bg}"/>
${body.join("\n")}
</svg>
`;
}

for (const [language, suffix] of [["en", ""], ["ko", "-ko"]]) {
  const charts = JSON.parse(readFileSync(join(here, `charts.${language}.json`), "utf8"));
  for (const chart of charts) {
    for (const theme of Object.keys(themes)) writeFileSync(join(outDir, `${chart.id}${suffix}-${theme}.svg`), render(chart, theme));
  }
}
