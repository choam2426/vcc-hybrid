import { readFileSync, writeFileSync } from "node:fs";
import { esc, FONT } from "./theme.mjs";

const ink = "#152b3c", muted = "#465969", blue = "#265b92", teal = "#16635b", orange = "#954517";
const label = (x,y,s,size=17,color=ink,bold=false) => `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${bold?700:400}">${esc(s)}</text>`;
const rect = (x,y,w,h,fill,stroke,r=7) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}"/>`;
const stroke = (d,color,arrow=false) => `<path d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"${arrow?' marker-end="url(#tip)"':""}/>`;
const circle = (x,y,r,color) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>`;

function figure(d) {
  const stages = [22,344,638].map((x,i)=>circle(x+12,31,12,ink)+label(x+7,36,String(i+1),15,"white",true)+label(x+33,37,d.stages[i],19,ink,true));
  const stack = rect(33,102,211,81,"#d4e0ea",blue)+rect(27,97,211,81,"#e5eef5",blue)+rect(21,92,211,81,"white",blue)+label(36,124,d.old,17,ink,true)+label(36,151,d.old2,15,muted);
  const terminal = rect(21,277,222,77,ink,ink)+circle(36,291,3,"#e4ac73")+circle(47,291,3,"#8ebaae")+label(34,314,d.recent,15,"white")+label(34,338,d.recent2,18,"white",true);
  const process = (y,color,icon,title) => rect(327,y-26,225,52,"#fff",color)+stroke(icon,color)+label(372,y+6,title,16,color,true);
  const slot = (y,color,title,body) => rect(638,y-32,246,64,"white","#cbd4d9",4)+rect(638,y-31,4,62,color,color,1)+label(652,y-7,title,15,color,true)+label(652,y+18,body,18,ink);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="912" height="379" viewBox="0 0 912 379" font-family="${FONT}" role="img" aria-labelledby="title desc"><title id="title">${d.stages.map(esc).join(" → ")}</title><desc id="desc">${esc(d.desc)}</desc>
<defs><marker id="tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8z" fill="#526372"/></marker></defs>
${rect(1,1,910,377,"#f8faf9","#d5dce0",9)}${stages.join("")}
${rect(627,59,268,302,"#e9eff1","#a7b9c1",10)}
${stroke("M245 135H277V108H319",blue,true)}${stroke("M277 135V208H319",orange,true)}${circle(277,135,4,ink)}
${stroke("M553 108H632",blue,true)}${stroke("M553 208H632",orange,true)}
${stroke("M244 315H632",teal,true)}${rect(372,298,128,32,"#f8faf9","#f8faf9")}${label(379,321,d.keep,16,teal,true)}
${stack}${terminal}
${process(108,blue,"M340 100h21m-18 7h15m-12 7h9",d.rule)}
${process(208,orange,"M340 215l3-9 13-13 6 6-13 13z M343 206l6 6",d.writer)}
${slot(108,blue,d.summary,d.s)}${slot(208,orange,d.index,d.i)}${slot(315,teal,d.tail,d.t)}
</svg>\n`;
}
function timeline([title, snapshot, threshold, ready, agent, work, wait, compact, resume, writer, write, time]) {
  const bar = (x, y, w, color, caption) => rect(x,y,w,40,color,color,4) + label(x+12,y+26,caption,17,"white",true);
  const guide = (x, caption) => label(x,73,caption,15,muted,true) + `<path d="M${x} 82V216" stroke="#697b84" stroke-dasharray="4 4"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="912" height="245" viewBox="0 0 912 245" font-family="${FONT}" role="img" aria-labelledby="title"><title id="title">${esc(title)}</title>
${rect(1,1,910,243,"#f8faf9","#d5dce0",9)}${label(22,33,title,21,ink,true)}${label(812,33,time,16,muted)}
${guide(184,snapshot)}${guide(450,threshold)}${guide(630,ready)}
${label(22,130,agent,18,ink,true)}${bar(125,104,325,blue,work)}${bar(450,104,180,"#536570",wait)}${bar(630,104,105,teal,compact)}${bar(735,104,150,blue,resume)}
${label(22,199,writer,18,ink,true)}${bar(184,173,446,orange,write)}${stroke("M630 188V151m-6 7 6-7 6 7",orange)}
</svg>\n`;
}

for (const lang of ["en", "ko"]) {
  const data = JSON.parse(readFileSync(new URL(`diagram.${lang}.json`, import.meta.url)));
  writeFileSync(new URL(`../../docs/charts/compaction-timing${lang === "ko" ? "-ko" : ""}.svg`, import.meta.url), timeline(data.timing));
  writeFileSync(new URL(`../../docs/charts/compaction${lang === "ko" ? "-ko" : ""}.svg`, import.meta.url), figure(data));
}
