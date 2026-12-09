import { readFileSync, writeFileSync } from "node:fs";
import { esc, FONT } from "./theme.mjs";

const ink = "#152b3c", muted = "#465969", blue = "#265b92", teal = "#16635b", orange = "#954517";
const label = (x,y,s,size=17,color=ink,bold=false) => `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${bold?700:400}">${esc(s)}</text>`;
const rect = (x,y,w,h,fill,stroke,r=7) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}"/>`;
const stroke = (d,color,arrow=false) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"${arrow?' marker-end="url(#tip)"':""}/>`;
const windowX = k => 24 + 864 * k / 272;

function figure({ window: d }) {
  const segment = (y, lo, hi, fill) =>
    rect(windowX(lo), y, windowX(hi)-windowX(lo), 32, fill, "#bac5cb", 0);
  const row = (y, title, note, sections) =>
    label(24,y-12,title,18,ink,true) + label(330,y-12,note,15,muted) +
    sections.map(([lo, hi, fill]) => segment(y,lo,hi,fill)).join("") + segment(y,256,272,"#c8d2d7");
  const key = (x, color, caption) => rect(x,324,15,15,color,"#8798a2",2) + label(x+22,337,caption,15);
  const empty = "#fff", raw = "#16635b", fresh = "#83629b";
  const kept = [[0,9,blue],[9,14,orange],[14,44,raw]];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="912" height="363" viewBox="0 0 912 363" font-family="${FONT}" role="img" aria-labelledby="title desc"><title id="title">${esc(d.title)}</title><desc id="desc">${esc(d.desc)}</desc>
${rect(1,1,910,361,"#f8faf9","#d5dce0",9)}${label(24,32,d.title,21,ink,true)}
${row(84,d.before,d.beforeNote,[[0,226,muted],[226,256,raw]])}
${label(36,106,d.history,16,"white",true)}${label(windowX(226)+7,106,"#16–17",15,"white",true)}
${row(165,d.after,d.afterNote,[...kept,[44,256,empty]])}
${label(windowX(44)+14,187,d.room,15,muted)}
${row(246,d.later,d.laterNote,[...kept,[44,150,fresh],[150,256,empty]])}
${label(windowX(44)+14,268,d.added,15,"white",true)}
${label(24,300,"0",14,muted)}${label(windowX(256)-134,300,d.threshold,14,muted)}${label(851,300,"272K",14,muted)}
${key(24,blue,d.summary)}${key(201,orange,d.index)}${key(410,raw,d.tail)}${key(680,"#c8d2d7",d.reserve)}
</svg>\n`;
}
function panel(title,height,body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="912" height="${height}" viewBox="0 0 912 ${height}" font-family="${FONT}" role="img" aria-labelledby="title"><title id="title">${esc(title)}</title>
${rect(1,1,910,height-2,"#f8faf9","#d5dce0",9)}${label(24,35,title,20,ink,true)}
${body}</svg>\n`;
}

function evidence([title, older, decision, result, failed, index, constraint, status]) {
  const card = (x,y,w,h) => rect(x,y,w,h,"white","#bac5cb",6);
  return panel(title,224,
    card(24,55,295,69)+label(38,81,older,15,blue,true)+label(38,106,decision)+
    card(24,139,295,69)+label(38,165,result,15,blue,true)+label(38,190,failed)+
    stroke("M320 90h44v42h28 M320 173h44v-41 M384 126l8 6-8 6",muted)+
    card(398,70,488,128)+label(417,100,index,17,orange,true)+
    label(417,139,constraint)+label(417,173,status));
}

function capacity([title, history, , threshold, margin, reserved]) {
  const x = windowX;
  const segment = (lo,hi,color) => rect(x(lo),93,x(hi)-x(lo),30,color,color,0);
  const tick = (k,dx,value) => stroke(`M${x(k)} 87v6`,muted) + label(x(k)+dx,80,value,14,ink,true);
  return panel(title,166,`<defs><pattern id="margin" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="#edf0f2"/><path d="M-2 2l4-4 M0 8l8-8 M6 10l4-4" stroke="#b6c2ca"/></pattern></defs>${segment(0,226,muted)}${segment(226,256,"url(#margin)")}${segment(256,272,"#c8d2d7")}
${tick(0,0,"0")}${tick(226,-156,"#15 · ~226K")}${tick(256,-155,threshold)}${tick(272,-30,"272K")}
${label(36,114,history,16,"white",true)}${label(x(226)+7,114,margin,13,ink,true)}
${stroke(`M${x(264)} 124v13h-16`,muted)}${label(x(264)-116,153,reserved,15,muted)}`);
}

function timeline([title, snapshot, threshold, ready, agent, work, wait, compact, resume, writer, write, time]) {
  const bar = (x,y,w,color,caption) => rect(x,y,w,40,color,color,4)+label(x+12,y+26,caption,17,"white",true);
  const guide = (x,caption) => label(x,78,caption,15,muted,true)+`<path d="M${x} 86V218" stroke="#697b84" stroke-dasharray="4 4"/>`;
  return panel(title,240,`${label(810,35,time,16,muted)}${guide(184,"#15 · "+snapshot)}${guide(450,"#17 · "+threshold)}${guide(668,ready)}
${label(24,132,agent,18,ink,true)}${bar(184,106,266,blue,work)}${bar(450,106,218,"#536570",wait)}${bar(668,106,105,teal,compact)}${bar(773,106,115,blue,resume)}
${label(24,201,writer,18,ink,true)}${bar(184,175,484,orange,write)}${stroke("M668 190V153m-6 7 6-7 6 7",orange)}`);
}

for (const lang of ["en", "ko"]) {
  const data = JSON.parse(readFileSync(new URL(`diagram.${lang}.json`, import.meta.url)));
  const suffix = lang === "ko" ? "-ko" : "";
  writeFileSync(new URL(`../../docs/charts/index-sources${suffix}.svg`, import.meta.url), evidence(data.evidence));
  writeFileSync(new URL(`../../docs/charts/compaction-threshold${suffix}.svg`, import.meta.url), capacity(data.capacity));
  writeFileSync(new URL(`../../docs/charts/compaction-timing${lang === "ko" ? "-ko" : ""}.svg`, import.meta.url), timeline(data.timing));
  writeFileSync(new URL(`../../docs/charts/compaction${lang === "ko" ? "-ko" : ""}.svg`, import.meta.url), figure(data));
}
