import { readFileSync, writeFileSync } from "node:fs";
import { esc, FONT } from "./theme.mjs";

const ink = "#202c37", accent = "#185963", rule = "#a9b2b6";
const label = (x, y, s, size = 18, color = ink, bold = false) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${bold ? 650 : 400}">${esc(s)}</text>`;
const line = (x, y, end, color = rule, dashed = false) =>
  `<line x1="${x}" y1="${y}" x2="${end}" y2="${y}" stroke="${color}" ${dashed ? 'stroke-dasharray="5 4"' : ""}/>`;

function figure(d) {
  const { panels, before: b, after: a } = d;
  const message = (n, y, s) => label(24, y, "#" + n, 16, accent, true) + label(76, y, s);
  const out = [
    label(24, 39, "(a)  " + panels[0], 22, ink, true), label(479, 39, "(b)  " + panels[1], 22, ink, true),
    line(24, 55, 419), line(479, 55, 874),
    message(1, 94, b[0]), label(76, 121, b[1]), label(76, 154, "⋮", 20, rule),
    message(15, 190, b[2]), line(24, 207, 419, accent, true), label(76, 231, d.boundary, 15, accent),
    message(16, 298, b[3]), message(17, 334, b[4]),
    label(479, 88, a[0], 16, accent, true), label(479, 117, a[1]), line(479, 134, 874),
    label(479, 163, a[2], 16, accent, true), label(479, 192, a[3]), label(479, 219, a[4]), line(479, 244, 874),
    label(479, 275, a[5], 16, accent, true), label(479, 298, "#16   " + a[6]), label(479, 334, "#17   " + a[7]),
    '<path d="M429 180h33m-8-7 8 7-8 7" fill="none" stroke="#515f69" stroke-width="2"/>',
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="359" viewBox="0 0 900 359" font-family="${FONT}" role="img" aria-labelledby="title desc"><title id="title">${panels.map(esc).join(" → ")}</title><desc id="desc">${esc(d.desc)}</desc><rect width="900" height="359" fill="#faf9f5"/>${out.join("\n")}</svg>\n`;
}

for (const lang of ["en", "ko"]) {
  const data = JSON.parse(readFileSync(new URL(`diagram.${lang}.json`, import.meta.url)));
  writeFileSync(new URL(`../../docs/charts/compaction${lang === "ko" ? "-ko" : ""}.svg`, import.meta.url), figure(data));
}
