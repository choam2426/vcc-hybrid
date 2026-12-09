import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { themes, W, PAD, FONT, esc } from "./theme.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "..", "docs", "charts");
const MONO = "ui-monospace, SFMono-Regular, Consolas, 'D2Coding', 'Malgun Gothic', monospace";

const fills = {
  dark: { summary: "#0f2240", index: "#2a1a10", recent: "#151b23", store: "#0d1117" },
};

const text = (x, y, s, { size = 13, weight = 400, fill, anchor = "start", mono = false } = {}) =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${mono ? ` font-family="${MONO}"` : ""}>${esc(s)}</text>`;

const box = (x, y, w, h, fill, stroke, dash = false) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${dash ? ' stroke-dasharray="5 4"' : ""}/>`;

const arrow = (x1, y, x2, color, marker, dash = false) =>
  `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.6"${dash ? ' stroke-dasharray="5 4"' : ""} marker-end="url(#${marker})"/>`;

function render(d, theme) {
  const t = themes[theme];
  const f = fills[theme];
  const blue = t.series["pi-vcc"];
  const orange = t.series["vcc-hybrid"];
  const out = [];

  out.push(text(PAD, 40, d.title, { size: 21, weight: 700, fill: t.text }));
  out.push(text(PAD, 66, d.tagline, { size: 15, fill: t.text }));

  const top = 106;
  const s = top + 18;
  const col1 = { x: PAD, w: 250 };
  const col2 = { x: 404, w: 436 };
  const col3 = { x: 930, w: W - PAD - 930 };
  out.push(text(col1.x, top, d.columns[0], { size: 14, weight: 650, fill: t.text }));
  out.push(text(col2.x, top, d.columns[1], { size: 14, weight: 650, fill: t.text }));
  out.push(text(col3.x, top, d.columns[2], { size: 14, weight: 650, fill: t.text }));

  const A = { y: s, h: 86 };
  const B = { y: s + 102, h: 124 };
  const C = { y: s + 242, h: 70 };
  const bottom = C.y + C.h;

  out.push(box(col1.x, A.y, col1.w, B.y + B.h - A.y, f.recent, t.grid));
  out.push(text(col1.x + 16, A.y + 26, d.older.title, { size: 14, weight: 650, fill: t.text }));
  out.push(text(col1.x + 16, A.y + 46, d.older.note, { size: 12.5, fill: t.muted }));
  d.older.messages.forEach((m, i) => out.push(text(col1.x + 16, A.y + 82 + i * 22, m, { size: 12.5, fill: t.muted, mono: true })));

  out.push(box(col1.x, C.y, col1.w, C.h, f.recent, t.grid));
  out.push(text(col1.x + 16, C.y + 29, d.recent.title, { size: 14, weight: 650, fill: t.text }));
  out.push(text(col1.x + 16, C.y + 49, d.recent.note, { size: 12.5, fill: t.muted }));

  out.push(box(col2.x, A.y, col2.w, A.h, f.summary, blue));
  out.push(text(col2.x + 16, A.y + 27, d.summary.title, { size: 14, weight: 700, fill: t.text }));
  d.summary.lines.forEach((l, i) => out.push(text(col2.x + 16, A.y + 49 + i * 19, l, { size: 12.5, fill: t.muted })));

  out.push(box(col2.x, B.y, col2.w, B.h, f.index, orange));
  out.push(text(col2.x + 16, B.y + 27, d.index.title, { size: 14, weight: 700, fill: t.text }));
  d.index.lines.forEach((l, i) => out.push(text(col2.x + 16, B.y + 49 + i * 19, l, { size: 12.5, fill: t.muted })));
  const exampleY = B.y + 49 + d.index.lines.length * 19 + 12;
  out.push(text(col2.x + 16, exampleY, d.index.example, { size: 12.5, weight: 600, fill: t.text, mono: true }));

  out.push(box(col2.x, C.y, col2.w, C.h, f.recent, t.grid));
  out.push(text(col2.x + 16, C.y + 29, d.recentView.title, { size: 14, weight: 700, fill: t.text }));
  out.push(text(col2.x + 16, C.y + 49, d.recentView.note, { size: 12.5, fill: t.muted }));

  const x1 = col1.x + col1.w;
  const x2 = col2.x - 4;
  const mid = (x1 + x2) / 2;
  for (const [y, label, color, marker] of [
    [A.y + A.h / 2, d.arrows[0], blue, "blue"],
    [B.y + B.h / 2, d.arrows[1], orange, "orange"],
    [C.y + C.h / 2, d.arrows[2], t.muted, "muted"],
  ]) {
    out.push(arrow(x1 + 4, y, x2, color, marker));
    out.push(text(mid, y - 8, label, { size: 12, weight: 600, fill: color, anchor: "middle" }));
  }

  out.push(box(col3.x, A.y, col3.w, bottom - A.y, f.store, t.grid, true));
  out.push(text(col3.x + 16, A.y + 26, d.store.title, { size: 14, weight: 650, fill: t.text }));
  out.push(text(col3.x + 16, A.y + 46, d.store.note, { size: 12.5, fill: t.muted }));
  d.store.messages.forEach((m, i) => {
    const hit = m.startsWith("#412");
    out.push(text(col3.x + 16, A.y + 82 + i * 22, m, { size: 12.5, weight: hit ? 650 : 400, fill: hit ? t.text : t.muted, mono: true }));
  });
  const hitY = A.y + 82 + d.store.messages.findIndex((m) => m.startsWith("#412")) * 22 - 4;

  const rx1 = col2.x + col2.w + 4;
  const rx2 = col3.x - 4;
  out.push(`<path d="M${rx1},${exampleY - 4} H${(rx1 + rx2) / 2} V${hitY} H${rx2}" fill="none" stroke="${orange}" stroke-width="1.6" stroke-dasharray="5 4" marker-end="url(#orange)"/>`);
  out.push(text((rx1 + rx2) / 2, hitY - 8, d.recall[0], { size: 12, weight: 600, fill: orange, anchor: "middle" }));
  out.push(arrow(rx1, A.y + A.h / 2, rx2, t.muted, "muted", true));
  out.push(text((rx1 + rx2) / 2, A.y + A.h / 2 - 8, d.recall[1], { size: 12, weight: 600, fill: t.muted, anchor: "middle" }));

  const footerY = bottom + 32;
  out.push(text(PAD, footerY, d.footer, { size: 12, fill: t.muted }));
  const H = footerY + 20;

  const marker = (id, color) =>
    `<marker id="${id}" markerWidth="9" markerHeight="9" refX="7" refY="3.5" orient="auto"><path d="M0,0 L8,3.5 L0,7 Z" fill="${color}"/></marker>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}" role="img" aria-labelledby="title desc">
<title id="title">${esc(d.title)}</title>
<desc id="desc">${esc(d.description)}</desc>
<defs>${marker("blue", blue)}${marker("orange", orange)}${marker("muted", t.muted)}</defs>
<rect width="${W}" height="${H}" rx="12" fill="${t.bg}"/>
${out.join("\n")}
</svg>
`;
}

function timeline(language) {
  const ko = language === "ko";
  const title = ko ? "412번까지 기록하는 동안에도 대화는 계속됩니다" : "The writer takes a snapshot. The conversation keeps going.";
  const captions = ko ? ["작업 중", "상태 기록 작성 중", "압축 뒤"] : ["Working", "Writing in parallel", "After compaction"];
  const old = ko ? "#412   배포일을 월요일로 변경" : "#412   Release moved to Monday";
  const index = ko ? "상태 기록: 월요일 배포 (#412)" : "Index: release on Monday (#412)";
  const tail = ko ? "#413 이후   새 메시지 원문" : "#413 onward   ·   New messages in full";
  const desc = ko ? "412번까지 본 모델은 상태 기록을 씁니다. 이후 메시지는 압축 뒤에도 원문으로 남습니다." : "The index describes the conversation through message 412. Later messages remain in full.";
  const t = themes.dark;
  const chip = (x, y, label, accent) => box(x, y, 360, 43, t.track, accent) + text(x + 14, y + 27, label, { size: 16, fill: t.text });
  const rows = captions.map((label, i) => {
    const y = 82 + i * 66;
    return text(24, y + 27, `${i + 1}. ${label}`, { size: 17, fill: t.text, weight: 650 }) + chip(235, y, i === 0 ? old : index, t.series["vcc-hybrid"]) + (i === 0 ? "" : chip(620, y, tail, t.series["pi-vcc"]));
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1010 286" font-family="${FONT}" role="img" aria-labelledby="title desc"><title id="title">${esc(title)}</title><desc id="desc">${esc(desc)}</desc><rect width="1010" height="286" rx="12" fill="${t.bg}"/>${text(24, 44, title, { size: 24, weight: 700, fill: t.text })}${rows.join("")}</svg>\n`;
}

for (const [language, suffix] of [["en", ""], ["ko", "-ko"]]) {
  writeFileSync(join(outDir, `write-ahead${suffix}-dark.svg`), timeline(language));
  const d = JSON.parse(readFileSync(join(here, `diagram.${language}.json`), "utf8"));
  for (const theme of Object.keys(themes)) writeFileSync(join(outDir, `how-it-works${suffix}-${theme}.svg`), render(d, theme));
}
