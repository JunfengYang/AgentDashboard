"use strict";

const REFRESH_MS = 3000;
const STATUS_LABEL = {
  working: "工作中",
  attention: "需要处理",
  waiting: "等待中",
  idle: "待命",
  done: "已完成",
  interrupted: "已中断",
};

const $ = (id) => document.getElementById(id);
const floor = $("floor");
let state = null;
let selected = null; // "s:<sessionId>" or "a:<sessionId>:<agentId>"
const expanded = new Set(); // sessions whose finished subagents are all shown
// "map": the room drawn as a place. "cards": the earlier card layout.
let layout = "map";
try {
  if (localStorage.getItem("layout") === "cards") layout = "cards";
} catch {
  // storage can be unavailable; the default layout is fine
}
let whip = null; // { key, loading, data, error }: the progress report of the whipped seat

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ago(ms, now) {
  if (!ms) return "未知";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

// Time on the clock, to the minute, so the text changes only once a minute.
function shift(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const SLOGAN = "只要干不死，就往死里干"; // the banner on the back wall

const hms = (ms) => (ms ? new Date(ms).toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--");

function clock(ms) {
  return ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "未知";
}

function activityText(act, status) {
  if (!act) return "";
  switch (act.kind) {
    case "tool":
      return `${status === "working" ? "正在用" : "上一步用了"} ${act.tool}${act.hint ? "：" + act.hint : ""}`;
    case "reply":
      return status === "working" ? "正在回复" : "已回复";
    case "thinking":
      return "思考中";
    case "tool_result":
      return "处理工具结果";
    case "prompt":
      return "收到指令";
    default:
      return "";
  }
}

// Stable looks per agent type, so the same kind of agent is recognisable.
function hash(key) {
  let h = 2166136261; // FNV-1a, which spreads similar names far apart
  for (const ch of String(key)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h;
}

// Horse coats and manes for subagents; the lead is always the same ox.
const COATS = [
  { coat: "#b5713f", mane: "#3b2416", muzzle: "#e3c4a2" }, // chestnut
  { coat: "#8f5a34", mane: "#1f1a17", muzzle: "#d4b08a" }, // bay
  { coat: "#a7b0ba", mane: "#4a535e", muzzle: "#e4e8ec" }, // grey
  { coat: "#dfb163", mane: "#f3ead6", muzzle: "#f3e2bf" }, // palomino
  { coat: "#e6dccb", mane: "#8a6b4a", muzzle: "#f7f1e6" }, // cream
  { coat: "#b98a7a", mane: "#5a3a30", muzzle: "#e8cfc4" }, // roan
];
const SHIRT = ["#2f6fed", "#e8590c", "#2b8a3e", "#c92a2a", "#5f3dc4", "#0b7285", "#a61e4d", "#5c6b7a"];

function look(key) {
  const h = hash(key);
  // Coat, shirt and marking come from different bits so they vary independently.
  return { ...COATS[h % COATS.length], shirt: SHIRT[(h >>> 12) % SHIRT.length], style: (h >>> 24) % 3, lead: false };
}

const LEAD_LOOK = { coat: "#c98b4b", mane: "#5b3a1e", muzzle: "#f2dcbd", shirt: "#f2f4f7", style: 0, lead: true };

function bubble(status) {
  const frame = '<path class="q-bubble" d="M88 4h24a4 4 0 0 1 4 4v16a4 4 0 0 1-4 4H98l-7 6 1-6h-4a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z"/>';
  const mark = {
    working:
      '<circle class="q-dot" cx="93" cy="16" r="2.3"/><circle class="q-dot" cx="100" cy="16" r="2.3"/><circle class="q-dot" cx="107" cy="16" r="2.3"/>',
    idle: '<text class="q-zz" x="100" y="20" text-anchor="middle">待命</text>',
    attention: '<path class="q-mark" stroke="var(--attention)" d="M100 9.5v8m0 4.6v.1"/>',
    waiting:
      '<circle class="q-wait" cx="93" cy="16" r="1.8"/><circle class="q-wait" cx="100" cy="16" r="1.8"/><circle class="q-wait" cx="107" cy="16" r="1.8"/>',
    done: '<path class="q-mark" stroke="var(--done)" d="M93.5 16.5l4.5 4.5 8.5-9.5"/>',
    interrupted: '<path class="q-mark" stroke="var(--interrupted)" d="M94.5 10.5l11 11m0-11l-11 11"/>',
  }[status];
  return `<g class="q-pop">${frame}${mark || ""}</g>`;
}

// A team member with nothing to do (waiting, or finished and still at the
// desk) is nervous about it; the lead is not.
const isAnxious = (status) => status === "waiting" || status === "done";

function anxiousFace() {
  const eye = (x) =>
    `<circle class="q-white" cx="${x}" cy="46" r="4.4"/><circle class="q-pupil" cx="${x}" cy="46.4" r="1.7"/>`;
  return {
    upper:
      '<path class="q-brow" d="M45 41l10-4M75 41l-10-4"/>' + eye(51) + eye(69) +
      '<path class="q-sweat q-drip" d="M83 33q3.4 5 0 7.4q-3.4-2.4 0-7.4z"/>' +
      '<path class="q-sweat q-drip" style="animation-delay:.7s" d="M36 36q3.4 5 0 7.4q-3.4-2.4 0-7.4z"/>',
    mouth: '<path class="q-line" d="M53.5 57.5q2.2-3 4.3 0t4.3 0t4.3 0"/>',
  };
}

function face(status) {
  const brows = {
    working: "M45 37.5l10.5 4.5M75 37.5l-10.5 4.5",
    attention: "M45.5 37q4.7-2.6 9.5 0M65 37q4.7-2.6 9.5 0",
    waiting: "M45.5 39.5h9.5M65 39.5h9.5",
    idle: "M45.5 40l9.5-1.5M74.5 40l-9.5-1.5",
    done: "M45.5 39q4.7-2 9.5 0M65 39q4.7-2 9.5 0",
    interrupted: "M45.5 38l9.5 3.5M74.5 38l-9.5 3.5",
  }[status];
  const eyes = {
    working:
      '<g class="q-eyes"><rect x="48" y="44.5" width="6" height="4.6" rx="2"/><rect x="66" y="44.5" width="6" height="4.6" rx="2"/></g>' +
      '<path class="q-bags" d="M47.5 51.5q3.5 1.8 7 0M65.5 51.5q3.5 1.8 7 0"/>',
    idle:
      '<circle class="q-blood" cx="51" cy="46.5" r="4.3"/><circle class="q-blood" cx="69" cy="46.5" r="4.3"/>' +
      '<path class="q-vein" d="M47.3 45.5l2 .8M47.6 48l1.8-.4M72.7 45.5l-2 .8M72.4 48l-1.8-.4"/>' +
      '<circle class="q-pupil" cx="51" cy="47" r="1.5"/><circle class="q-pupil" cx="69" cy="47" r="1.5"/>' +
      '<path class="q-lid" d="M46.5 45.2q4.5-3.2 9 0M64.5 45.2q4.5-3.2 9 0"/>' +
      '<path class="q-bags" d="M47 52.5q4 2.2 8 0M65 52.5q4 2.2 8 0M47.5 54.8q3.5 1.6 7 0M65.5 54.8q3.5 1.6 7 0"/>',
    attention:
      '<circle class="q-eyes" cx="51" cy="46.5" r="3.6"/><circle class="q-eyes" cx="69" cy="46.5" r="3.6"/>' +
      '<circle class="q-shine" cx="52" cy="45.3" r="1.2"/><circle class="q-shine" cx="70" cy="45.3" r="1.2"/>',
    waiting:
      '<rect class="q-eyes" x="50" y="43.5" width="5" height="6" rx="2.2"/><rect class="q-eyes" x="68" y="43.5" width="5" height="6" rx="2.2"/>',
    done: '<path class="q-line" d="M47 47.5q4-4 8 0M65 47.5q4-4 8 0"/>',
    interrupted: '<path class="q-line" d="M48 44l6 5m0-5l-6 5M66 44l6 5m0-5l-6 5"/>',
  }[status];
  const mouth = {
    working:
      '<rect class="q-grin" x="53.5" y="53" width="13" height="6" rx="1.5"/><path class="q-teeth" d="M57.8 53v6M62.2 53v6M53.5 56h13"/>',
    idle: '<path class="q-line" d="M55.5 57.5q4.5-2.2 9 0"/>',
    attention: '<rect class="q-mouth" x="57" y="54" width="6" height="5" rx="2"/>',
    waiting: '<path class="q-line" d="M56 57q4-2.4 8 0"/>',
    done: '<path class="q-grin" d="M53 53.5h14q-1.5 7-7 7t-7-7z"/>',
    interrupted: '<path class="q-line" d="M54 57.5l3-3 3 3 3-3 3 3"/>',
  }[status];
  const drop = (x, y) => `M${x} ${y}q3.4 5 0 7.4q-3.4-2.4 0-7.4z`;
  const extra =
    status === "attention"
      ? `<path class="q-sweat" d="${drop(85, 34)}"/>`
      : status === "working"
      ? `<path class="q-sweat q-fly" d="${drop(31, 44)}"/><path class="q-sweat q-fly" style="animation-delay:.3s" d="${drop(27, 53)}"/>` +
        `<path class="q-sweat q-fly" style="animation-delay:.6s" d="${drop(88, 50)}"/>`
      : "";
  return { upper: `<path class="q-brow" d="${brows}"/>` + (eyes || "") + extra, mouth: mouth || "" };
}

// The lead: an ox with horns, a forelock and a nose ring.
function oxHead(status) {
  const f = face(status);
  return (
    '<path class="q-horn" d="M44 27q-13-2-12-17q6 8 17 9z"/><path class="q-horn" d="M76 27q13-2 12-17q-6 8-17 9z"/>' +
    '<ellipse class="q-coat" cx="35" cy="36" rx="7.5" ry="4.5" transform="rotate(-18 35 36)"/>' +
    '<ellipse class="q-coat" cx="85" cy="36" rx="7.5" ry="4.5" transform="rotate(18 85 36)"/>' +
    '<rect class="q-coat" x="38" y="21" width="44" height="43" rx="17"/>' +
    '<path class="q-mane" d="M52 22q8-7 16 0q-1 6-4 8q-2-4-4-4q-2 0-4 4q-3-2-4-8z"/>' +
    `<g transform="translate(0 -6)">${f.upper}</g>` +
    '<ellipse class="q-muzzle" cx="60" cy="56" rx="17" ry="10.5"/>' +
    '<ellipse class="q-nostril" cx="53.5" cy="53" rx="2.2" ry="2.8"/><ellipse class="q-nostril" cx="66.5" cy="53" rx="2.2" ry="2.8"/>' +
    `<g transform="translate(0 4.5)">${f.mouth}</g>` +
    '<path class="q-ring" d="M55.5 64.5q4.5 7 9 0"/>'
  );
}

// Subagents: horses with pointed ears, a mane and (for some) a blaze or a star.
function horseHead(status, style) {
  return horseHeadWith(isAnxious(status) ? anxiousFace() : face(status), style);
}

function horseHeadWith(f, style) {
  const marking =
    style === 0
      ? '<rect class="q-blaze" x="57.3" y="27" width="5.4" height="20" rx="2.7"/>'
      : style === 1
      ? '<path class="q-blaze" d="M60 28l2.6 4.2-2.6 4.2-2.6-4.2z"/>'
      : "";
  return (
    '<path class="q-mane" d="M78 24q11 12 6 34q-6-7-8-17z"/>' +
    '<path class="q-coat" d="M43 27l1-15 10 9z"/><path class="q-coat" d="M77 27l-1-15-10 9z"/>' +
    '<rect class="q-coat" x="40" y="19" width="40" height="46" rx="16"/>' +
    '<path class="q-mane" d="M51 20q9-8 18 0q-2 9-6 12q-1-5-3-5q-2 0-3 5q-4-3-6-12z"/>' +
    marking +
    `<g transform="translate(0 -5.5)">${f.upper}</g>` +
    '<rect class="q-muzzle" x="45" y="47" width="30" height="20" rx="10"/>' +
    '<ellipse class="q-nostril" cx="54" cy="54" rx="1.8" ry="2.6"/><ellipse class="q-nostril" cx="66" cy="54" rx="1.8" ry="2.6"/>' +
    `<g transform="translate(0 5)">${f.mouth}</g>`
  );
}

// A member who has finished gets a plate on the desk. It stands on the desk
// top at the left, clear of the face.
const platePlate = (y) =>
  `<g class="q-plate" transform="rotate(-4 26 ${y + 11})"><rect x="3" y="${y}" width="46" height="22" rx="2"/>` +
  `<text x="26" y="${y + 16}" text-anchor="middle">待优化</text></g>`;

function deskSvg(status, style) {
  const lead = style.lead;
  const plate = !lead && status === "done";
  return (
    `<svg class="q st-${status}${!lead && isAnxious(status) ? " anx" : ""}" viewBox="0 0 120 108" role="img" aria-label="${STATUS_LABEL[status] || status}" ` +
    `style="--coat:${style.coat};--mane:${style.mane};--muzzle:${style.muzzle};--shirt:${style.shirt}">` +
    '<ellipse class="q-shadow" cx="60" cy="102" rx="50" ry="5"/>' +
    '<rect class="q-chair" x="32" y="38" width="56" height="44" rx="8"/>' +
    '<g class="q-chibi">' +
    '<path class="q-body" d="M38 90V72q0-10 10-10h24q10 0 10 10v18z"/>' +
    (lead
      ? '<path class="q-tie" d="M57.5 63h5l-1 4 2 12-3.5 4-3.5-4 2-12z"/><path class="q-band" d="M38.5 70.5q1.5-4 5-6l2.5 6.5q-2.5 1.5-3.5 4z"/>'
      : "") +
    `<g class="q-headgroup">${lead ? oxHead(status) : horseHead(status, style.style)}</g>` +
    "</g>" +
    '<path class="q-desk-top" d="M14 70h92l9 10H5z"/>' +
    '<rect class="q-desk" x="5" y="78" width="110" height="20" rx="4"/>' +
    '<rect class="q-desk-front" x="9" y="90" width="102" height="9" rx="2"/>' +
    '<rect class="q-laptop" x="43" y="66" width="34" height="22" rx="3"/>' +
    '<path class="q-light" d="M61.5 70.5l-6 8h4l-1.5 6.5 6.5-8.5h-4z"/>' +
    '<rect class="q-hoof q-hand-l" x="31.5" y="76.5" width="10" height="8.5" rx="3"/><rect class="q-hoof q-hand-r" x="78.5" y="76.5" width="10" height="8.5" rx="3"/>' +
    (lead
      ? '<rect class="q-mug" x="12" y="67" width="11" height="12" rx="2"/><path class="q-mug-handle" d="M23 70q4.5 3 0 6"/>'
      : '<rect class="q-can" x="97" y="66" width="8" height="13" rx="2"/><path class="q-can-band" d="M97 71h8"/>') +
    (plate ? platePlate(76) : "") +
    bubble(status) +
    "</svg>"
  );
}

function seat({ key, lead, status, style, title, sub }) {
  const cls = `seat${lead ? " lead" : ""}${selected === key ? " selected" : ""}`;
  return (
    `<button class="${cls}" data-key="${esc(key)}" title="${esc(title)} · ${STATUS_LABEL[status] || status}">` +
    deskSvg(status, style) +
    `<div class="seat-title">${esc(title)}</div><div class="seat-sub">${esc(sub)}</div></button>`
  );
}

// A mugshot pinned to the elimination notice: a horse's head in a white frame,
// 26 x 31, crossed out. Its colours come from --p<n>-coat / -mane / -muzzle.
function mugshot(x, y, n) {
  return (
    `<g class="mug" transform="translate(${x} ${y})" style="--c:var(--p${n}-coat,#b5713f);--m:var(--p${n}-mane,#3b2416);--z:var(--p${n}-muzzle,#e3c4a2)">` +
    '<rect class="mug-frame" width="26" height="31" rx="1"/><rect class="mug-bg" x="2" y="2" width="22" height="22"/>' +
    '<path class="mug-coat" d="M7.5 9l.5-5 4 3zM18.500 9l-.5-5-4 3z"/><rect class="mug-coat" x="6.500" y="6.500" width="13" height="16" rx="5.500"/>' +
    '<path class="mug-mane" d="M10 7q3-3 6 0q-.7 3-2 4q-.5-1.500-1-1.500t-1 1.500q-1.300-1-2-4z"/>' +
    '<rect class="mug-muzzle" x="8.500" y="15.500" width="9" height="7" rx="3.500"/>' +
    '<circle class="mug-eye" cx="10.500" cy="13" r="1"/><circle class="mug-eye" cx="15.500" cy="13" r="1"/>' +
    '<path class="mug-cross" d="M3 3l20 20M23 3L3 23"/><circle class="mug-pin" cx="13" cy="1.500" r="2"/>' +
    '<path class="mug-line" d="M5 27.500h16"/></g>'
  ).replace(/\.500/g, ".5").replace(/1\.300/g, "1.3");
}

// What stands along the bottom wall of every office: a chained exit, the
// punch clock, a water cooler, a printer, a plant and a bin.
const AMENITIES =
  '<svg class="amenities" viewBox="0 0 560 74" preserveAspectRatio="xMinYMax meet" role="img" aria-label="办公室设施">' +
  '<rect class="am-base" x="-3000" y="68" width="9000" height="6"/>' +
  // exit door, chained shut
  '<rect class="am-door" x="12" y="8" width="40" height="60" rx="2"/><rect class="am-door-inset" x="18" y="14" width="28" height="22" rx="1"/>' +
  '<rect class="am-door-inset" x="18" y="40" width="28" height="22" rx="1"/><circle class="am-metal" cx="46" cy="40" r="2.5"/>' +
  '<path class="am-chain" d="M10 30l44 16M10 46l44-16"/><rect class="am-lock" x="27" y="33" width="10" height="10" rx="2"/>' +
  '<path class="am-chain" d="M29.5 33v-3q2.5-4 5 0v3"/>' +
  '<rect class="am-exit" x="14" y="0" width="36" height="7" rx="1"/><text class="am-exit-text" x="32" y="5.8" text-anchor="middle">出口</text>' +
  // punch clock
  '<rect class="am-box" x="78" y="20" width="34" height="34" rx="3"/><rect class="am-screen" x="82" y="24" width="26" height="12" rx="1.5"/>' +
  '<text class="am-led" x="95" y="33.3" text-anchor="middle">00:00</text><rect class="am-slot" x="86" y="42" width="18" height="3" rx="1"/>' +
  '<text class="am-label" x="95" y="64" text-anchor="middle">打卡机</text>' +
  // water cooler
  '<path class="am-bottle" d="M146 10h14v6q5 3 5 9v9h-24v-9q0-6 5-9z"/><rect class="am-box" x="139" y="34" width="28" height="34" rx="2"/>' +
  '<circle class="am-tap-hot" cx="148" cy="44" r="2.2"/><circle class="am-tap-cold" cx="158" cy="44" r="2.2"/>' +
  // printer with a stuck sheet
  '<rect class="am-paper" x="204" y="24" width="24" height="14"/><rect class="am-box" x="194" y="34" width="44" height="20" rx="3"/>' +
  '<rect class="am-slot" x="200" y="46" width="32" height="3" rx="1"/><circle class="am-tap-hot" cx="231" cy="40" r="1.8"/>' +
  '<rect class="am-leg" x="198" y="54" width="36" height="14"/>' +
  // plant
  '<path class="am-leaf" d="M278 46q-12-10-7-26q9 8 7 26zM278 46q12-12 9-28q-10 8-9 28zM278 48q-16-2-19-14q13 0 19 14zM278 48q16-3 20-15q-14 1-20 15z"/>' +
  '<path class="am-pot" d="M268 48h20l-3 20h-14z"/>' +
  // bin
  '<path class="am-bin" d="M318 46h18l-2.5 22h-13z"/><path class="am-chain" d="M316 46h22"/>' +
  // notice board
  '<rect class="am-board" x="366" y="2" width="96" height="54" rx="2"/>' +
  mugshot(374, 6, 1) + mugshot(404, 6, 2) + '<rect class="am-note am-note-c" x="434" y="8" width="22" height="16"/>' +
  '<text class="am-board-text" x="414" y="50" text-anchor="middle">本月末位淘汰公示</text>' +
  "</svg>";

// What stands against the back wall in the map layout. Everything is drawn
// with its top face showing, as seen from above and in front.
const WALL_FURNITURE =
  // One drawing, as wide as the wall (1843 units = 1920px). The two stretches
  // of glass, 144-528 and 1315-1699, are kept clear.
  '<svg class="wall-furniture" viewBox="0 0 1843 96" preserveAspectRatio="xMinYMax meet" role="img" aria-label="靠墙的设施">' +
  // the chained exit, set into the wall
  '<rect class="am-door" x="14" y="6" width="46" height="68" rx="2"/><rect class="am-door-inset" x="20" y="12" width="34" height="26"/>' +
  '<rect class="am-door-inset" x="20" y="42" width="34" height="26"/><circle class="am-metal" cx="54" cy="42" r="2.5"/>' +
  '<path class="am-chain" d="M12 32l50 18M12 50l50-18"/><rect class="am-lock" x="31" y="36" width="11" height="11" rx="2"/>' +
  '<rect class="am-exit" x="17" y="-4" width="40" height="9" rx="1"/><text class="am-exit-text" x="37" y="3.2" text-anchor="middle">出口</text>' +
  '<path class="am-mat" d="M8 76h58l6 14H2z"/>' +
  // punch clock on the wall
  '<rect class="am-box" x="86" y="18" width="38" height="36" rx="3"/><rect class="am-screen" x="90" y="22" width="30" height="13" rx="1.5"/>' +
  '<text class="am-led" x="105" y="32" text-anchor="middle">00:00</text><rect class="am-slot" x="94" y="42" width="22" height="3" rx="1"/>' +
  '<text class="am-label" x="105" y="64" text-anchor="middle">打卡机</text>' +
  '<g transform="translate(130 0)">' +
  // notice board on the wall
  '<rect class="am-board" x="430" y="0" width="118" height="58" rx="2"/>' +
  mugshot(440, 5, 1) + mugshot(474, 5, 2) + '<rect class="am-note am-note-c" x="508" y="8" width="32" height="18"/>' +
  '<path class="mug-line" d="M512 13h24M512 17h24M512 21h16"/>' +
  '<text class="am-board-text" x="489" y="51" text-anchor="middle">本月末位淘汰公示</text>' +
  '</g>' +
  '<g transform="translate(129 0)">' +
  // bin
  '<path class="am-top" d="M612 62h22l1 5h-24z"/><path class="am-bin" d="M611 67h24l-3 19h-18z"/>' +
  '</g>' +
  '<g transform="translate(525 0)">' +
  // filing cabinets
  '<path class="am-top" d="M280 30h62l5 9h-72z"/><rect class="am-box" x="275" y="39" width="72" height="47" rx="2"/>' +
  '<path class="am-slotline" d="M275 55h72M275 70h72M311 39v47"/>' +
  '</g>' +
  '<g transform="translate(697 0)">' +
  // printer on a cabinet
  '<rect class="am-paper" x="216" y="22" width="28" height="16"/><path class="am-top" d="M208 36h44l5 10h-54z"/>' +
  '<rect class="am-box" x="203" y="46" width="54" height="16" rx="2"/><rect class="am-slot" x="210" y="52" width="40" height="3" rx="1"/>' +
  '<rect class="am-leg" x="206" y="62" width="48" height="24"/><circle class="am-tap-hot" cx="249" cy="50" r="1.800"/>' +
  '</g>' +
  '<g transform="translate(992 0)">' +
  '<rect class="wb-board" x="8" y="2" width="170" height="60" rx="2"/><text class="wb-title" x="16" y="15">本周 KPI</text>' +
  '<path class="wb-axis" d="M20 54V22M20 54h146"/><path class="wb-line" d="M22 28l28 6 26 10 30 2 28 8 28 2"/>' +
  '<text class="wb-note" x="100" y="26">再快一点！</text><rect class="wb-tray" x="8" y="62" width="170" height="5" rx="1"/>' +
  '</g>' +
  '<g transform="translate(986 0)">' +
  '<path class="am-top" d="M214 22h82l5 9h-92z"/><rect class="am-box" x="209" y="31" width="92" height="55" rx="2"/>' +
  '<path class="am-slotline" d="M209 49h92M209 67h92"/>' +
  [216, 224, 233, 241, 252, 262, 271, 281, 290].map((x, i) => `<rect class="book b${i % 4}" x="${x}" y="${35 + (i % 3)}" width="6" height="${13 - (i % 3)}"/>`).join("") +
  [218, 229, 238, 250, 259, 270, 284].map((x, i) => `<rect class="book b${(i + 2) % 4}" x="${x}" y="${53 + (i % 2)}" width="7" height="${13 - (i % 2)}"/>`).join("") +
  '<rect class="am-box" x="216" y="71" width="30" height="12" rx="1"/><rect class="am-box" x="252" y="71" width="42" height="12" rx="1"/>' +
  '</g>' +
  '<g transform="translate(1362 0)">' +
  // plant
  '<path class="am-leaf" d="M384 56q-14-12-8-32q11 10 8 32zM384 56q14-14 11-34q-12 10-11 34zM384 58q-19-3-22-17q15 0 22 17zM384 58q19-4 23-18q-16 1-23 18z"/>' +
  '<path class="am-top" d="M372 56h24l2 5h-28z"/><path class="am-pot" d="M370 61h28l-4 25h-20z"/>' +
  '</g>' +
  '<g transform="translate(1412 0)">' +
  '<rect class="fx-body" x="388" y="46" width="14" height="38" rx="5"/><path class="fx-top" d="M391 46v-6h8v6M399 42h8"/>' +
  '</g>' +
  "</svg>";

const SCENE = {
  width: 1920, // inside the walls
  cols: 4,
  perFloor: 8, // clusters on one floor: two rows of four
  colX: 74, // left edge of the first column of clusters
  colPitch: 362,
  rowY: 96, // top of the first row of islands
  rowPitch: 400,
  clusterW: 300,
  clusterH: 290,
  leftAisle: 34, // x of the corridor along the left wall
  rightAisle: 1520, // x of the corridor between the desks and the rooms
  topLane: 16, // y of the corridor under the back wall
  roomsX: 1570,
  coffee: { x: 1688, y: 392 }, // beside the pantry's coffee machine, clear of the room plate
};

// What is built into the floor of the scene: corridors, the three rooms along
// the right wall, pillars and plants. Every piece shows a top face and a front
// face, the same way the desks do.
const plantAt = (x, y) =>
  `<svg class="decor" style="left:${x}px;top:${y}px;width:46px;height:62px" viewBox="0 0 46 62" aria-hidden="true">` +
  '<ellipse class="q-floor-shadow" cx="23" cy="57" rx="18" ry="4"/>' +
  '<path class="am-leaf" d="M23 34q-14-12-8-30q11 9 8 30zM23 34q14-13 11-31q-12 9-11 31zM23 36q-18-3-21-16q14 0 21 16zM23 36q18-4 22-17q-15 1-22 17z"/>' +
  '<path class="am-top" d="M11 34h24l2 5H9z"/><path class="am-pot" d="M9 39h28l-4 19H13z"/></svg>';
const pillarAt = (x, y) =>
  `<svg class="decor" style="left:${x}px;top:${y}px;width:38px;height:58px" viewBox="0 0 38 58" aria-hidden="true">` +
  '<ellipse class="q-floor-shadow" cx="19" cy="54" rx="20" ry="4"/><rect class="pl-front" x="2" y="22" width="34" height="32"/>' +
  '<path class="pl-top" d="M6 4h26l4 18H2z"/></svg>';

const MEETING_ROOM =
  `<svg class="decor" style="left:${SCENE.roomsX}px;top:36px;width:342px;height:201px" viewBox="0 0 360 212" role="img" aria-label="会议室">` +
  '<rect class="mr-floor" x="4" y="34" width="352" height="172"/>' +
  '<rect class="mr-glass" x="4" y="4" width="352" height="34"/><path class="mr-frame" d="M4 4h352v34H4zM92 4v34M180 4v34M268 4v34"/>' +
  '<rect class="wb-board" x="120" y="9" width="120" height="24" rx="1"/><path class="wb-line" d="M128 26l20-8 18 6 22-10 20 4 22-6"/>' +
  '<path class="mr-wall" d="M4 38v168M356 38v168M4 206h120M196 206h160"/>' +
  '<rect class="sr-table-front" x="92" y="104" width="176" height="52" rx="14"/><rect class="sr-table" x="92" y="92" width="176" height="52" rx="14"/>' +
  [112, 164, 216].map((x) => `<rect class="sr-chair" x="${x}" y="66" width="30" height="22" rx="7"/><rect class="sr-chair" x="${x}" y="162" width="30" height="22" rx="7"/>`).join("") +
  '<rect class="sr-chair" x="60" y="106" width="22" height="30" rx="7"/><rect class="sr-chair" x="278" y="106" width="22" height="30" rx="7"/>' +
  '<rect class="sr-plate" x="12" y="44" width="58" height="18" rx="2"/><text class="rm-plate-text" x="41" y="57" text-anchor="middle">会议室</text>' +
  '<text class="rm-note" x="276" y="198" text-anchor="middle">周报汇报专用</text></svg>';

const PANTRY =
  `<svg class="decor" style="left:${SCENE.roomsX}px;top:252px;width:342px;height:181px" viewBox="0 0 360 190" role="img" aria-label="茶水间">` +
  '<rect class="pt-floor" x="4" y="4" width="352" height="182"/><path class="mr-wall" d="M4 4v182M356 4v182M4 4h352M96 186h260"/>' +
  // counter along the back, with a coffee machine, a microwave and a sink
  '<rect class="sr-counter-front" x="14" y="52" width="250" height="24" rx="2"/><rect class="sr-counter" x="14" y="22" width="250" height="32" rx="3"/>' +
  '<path class="am-steam" d="M52 6q-4 4 0 8M62 4q-4 4 0 8"/><rect class="am-coffee" x="36" y="14" width="42" height="34" rx="3"/>' +
  '<rect class="am-screen" x="41" y="19" width="18" height="8" rx="1"/><circle class="am-tap-hot" cx="69" cy="23" r="3"/><path class="am-cup" d="M50 36h14l-2 9h-10z"/>' +
  '<rect class="am-box" x="100" y="20" width="54" height="28" rx="2"/><rect class="am-screen" x="105" y="25" width="32" height="18" rx="1"/><circle class="am-tap-hot" cx="146" cy="30" r="2.500"/>' +
  '<rect class="sr-sink" x="182" y="28" width="46" height="20" rx="4"/><path class="am-chain" d="M205 28v-10h10"/>' +
  // fridge
  '<path class="am-top" d="M284 10h58l5 10h-68z"/><rect class="am-box" x="279" y="20" width="68" height="84" rx="3"/><path class="am-slotline" d="M279 52h68M340 30v14M340 60v30"/>' +
  // a small table with two stools
  '<ellipse class="q-floor-shadow" cx="250" cy="160" rx="44" ry="7"/><ellipse class="sr-table-front" cx="250" cy="146" rx="34" ry="14"/><ellipse class="sr-table" cx="250" cy="138" rx="34" ry="14"/>' +
  '<rect class="sr-chair" x="192" y="136" width="20" height="18" rx="7"/><rect class="sr-chair" x="290" y="136" width="20" height="18" rx="7"/>' +
  '<rect class="sr-plate" x="12" y="84" width="58" height="18" rx="2"/><text class="rm-plate-text" x="41" y="97" text-anchor="middle">茶水间</text>' +
  '<rect class="pt-notice" x="80" y="84" width="150" height="18" rx="2"/><text class="pt-notice-text" x="155" y="97" text-anchor="middle">咖啡限时 30 秒 · 请先打卡</text></svg>';

const LOUNGE =
  `<svg class="decor" style="left:${SCENE.roomsX}px;top:448px;width:342px;height:194px" viewBox="0 0 360 204" role="img" aria-label="休息区">` +
  '<rect class="lg-rug" x="30" y="40" width="300" height="150" rx="10"/>' +
  // sofa: back, seat and arms
  '<ellipse class="q-floor-shadow" cx="180" cy="118" rx="126" ry="9"/><rect class="lg-sofa-back" x="60" y="34" width="240" height="44" rx="12"/>' +
  '<rect class="lg-sofa-seat" x="72" y="64" width="216" height="46" rx="8"/><path class="am-slotline" d="M144 66v42M216 66v42"/>' +
  '<rect class="lg-sofa-back" x="52" y="54" width="30" height="60" rx="10"/><rect class="lg-sofa-back" x="278" y="54" width="30" height="60" rx="10"/>' +
  // the sofa is taped off
  '<path class="lg-tape" d="M48 44l264 68M48 112l264-68"/>' +
  '<rect class="sr-table-front" x="130" y="140" width="100" height="30" rx="6"/><rect class="sr-table" x="130" y="132" width="100" height="30" rx="6"/>' +
  '<rect class="sr-plate" x="12" y="8" width="58" height="18" rx="2"/><text class="rm-plate-text" x="41" y="21" text-anchor="middle">休息区</text>' +
  '<rect class="lg-closed" x="212" y="6" width="120" height="20" rx="2"/><text class="lg-closed-text" x="272" y="20" text-anchor="middle">暂停使用 · 回去干活</text></svg>';

const SCENE_DECOR =
  '<div class="lane lane-top"></div><div class="lane lane-left"></div><div class="lane lane-right"></div>' +
  '<div class="sun" style="left:150px"></div><div class="sun" style="left:1370px"></div>' +
  MEETING_ROOM.replace("2.500", "2.5") + PANTRY.replace("2.500", "2.5") + LOUNGE +
  pillarAt(748, 428) + pillarAt(1110, 428) +
  plantAt(12, 150) + plantAt(12, 560) + plantAt(1496, 790) + plantAt(1840, 700);

// A floor-to-ceiling window: sky, a skyline beyond, the frame and its mullions.
const WINDOW_BAY =
  '<svg class="window-bay BAY" viewBox="0 0 400 133" preserveAspectRatio="none" aria-hidden="true">' +
  '<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="sky-top"/><stop offset="1" class="sky-low"/></linearGradient></defs>' +
  '<rect width="400" height="133" fill="url(#sky)"/>' +
  '<path class="city far" d="M0 133V86h26V70h22v22h30V58h20v36h34V78h18V62h26v30h30V74h22v20h28V66h24v28h32V80h20v-14h24v26h44v41z"/>' +
  '<path class="city" d="M0 133v-30h40V88h30v18h44V94h26v-12h30v24h38V90h34v16h40V96h30v-8h28v20h60v25z"/>' +
  '<path class="shine" d="M40 0h46L26 133H-20zM230 0h22l-60 133h-22z"/>' +
  '<path class="frame" d="M2 2h396v129H2zM81 2v129M160 2v129M240 2v129M319 2v129M2 34h396"/>' +
  '<rect class="sill" x="0" y="126" width="400" height="7"/></svg>';

const CCTV =
  '<svg class="cctv" viewBox="0 0 30 22" role="img" aria-label="监控"><path class="cctv-arm" d="M4 2v8h6"/>' +
  '<rect class="cctv-body" x="8" y="6" width="17" height="9" rx="2" transform="rotate(14 16 10)"/>' +
  '<circle class="cctv-lens" cx="24.5" cy="13" r="2.6"/><circle class="cctv-led" cx="12" cy="8.5" r="1.5"/></svg>';

// An unoccupied desk, the same size as a member's. A team with no members
// shows two of them.
const EMPTY_SEAT =
  '<div class="seat empty" title="空位"><svg class="q" viewBox="0 0 120 108" role="img" aria-label="空位">' +
  '<ellipse class="q-shadow" cx="60" cy="102" rx="50" ry="5"/><rect class="q-chair" x="32" y="38" width="56" height="44" rx="8"/>' +
  '<path class="q-desk-top" d="M14 70h92l9 10H5z"/>' +
  '<rect class="q-desk" x="5" y="78" width="110" height="20" rx="4"/><rect class="q-desk-front" x="9" y="90" width="102" height="9" rx="2"/>' +
  '<rect class="q-laptop" x="43" y="72" width="34" height="6" rx="2"/></svg><div class="seat-title">空位</div></div>';

// How many members a team would show when not expanded.
function visibleCount(session, now) {
  const was = expanded.delete(session.sessionId);
  const n = visibleAgents(session, now).shown.length;
  if (was) expanded.add(session.sessionId);
  return n;
}

// How many member desks a team has: three seats at the island in the office, a grid of
// 5 x 2 in the card layout.
const teamDesks = () => (layout === "map" ? 3 : 10);

function visibleAgents(session, now) {
  const win = Number($("window").value);
  const all = session.subagents;
  if (expanded.has(session.sessionId)) return { shown: all, hidden: 0 };
  let shown =
    win < 0
      ? all
      : all.filter(
          (a) => a.status === "working" || a.status === "waiting" || (win > 0 && now - (a.lastActivityAt || 0) <= win * 60000)
        );
  if (shown.length > teamDesks()) {
    // Keep the ones still at work, then the most recently active, and seat
    // them in their usual order.
    const live = (a) => (a.status === "working" || a.status === "waiting" ? 0 : 1);
    const keep = new Set(
      [...shown].sort((a, b) => live(a) - live(b) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0)).slice(0, teamDesks())
    );
    shown = shown.filter((a) => keep.has(a));
  }
  return { shown, hidden: all.length - shown.length };
}

// The desks of one team: the lead's, the members', and the control that
// unfolds the members that do not fit.
function teamParts(session, now) {
  const { shown, hidden } = visibleAgents(session, now);
  const lead = seat({
    key: `s:${session.sessionId}`,
    lead: true,
    status: session.status,
    style: LEAD_LOOK,
    title: "组长",
    sub: activityText(session.activity, session.status) || STATUS_LABEL[session.status] || session.status,
  });
  const members = shown
    .map((a) =>
      seat({
        key: `a:${session.sessionId}:${a.id}`,
        lead: false,
        status: a.status,
        style: look(a.type),
        title: a.name || a.type,
        sub: a.description || activityText(a.activity, a.status),
      })
    )
    .join("");
  // the control sits on the team's sign, so it never takes a desk
  const more = hidden
    ? `<button class="more" data-expand="${esc(session.sessionId)}" title="展开全部组员">＋${hidden} 人</button>`
    : expanded.has(session.sessionId) && session.subagents.length > Math.min(teamDesks(), visibleCount(session, now))
    ? `<button class="more" data-expand="${esc(session.sessionId)}">收起</button>`
    : "";
  return { shown, lead, members, more };
}

function podHtml(session, now) {
  const { shown, lead, members, more } = teamParts(session, now);
  // every team shows at least two member desks; the missing ones stand empty
  const none = EMPTY_SEAT.repeat(Math.max(0, 2 - shown.length));
  const raw = session.status === "attention" ? `（${esc(session.rawStatus || session.rawState)}）` : "";
  return (
    '<div class="pod-head">' +
    `<span class="pod-name">${esc(session.name)}</span>` +
    `<span class="pill ${session.status}">${STATUS_LABEL[session.status] || esc(session.status)}${raw}</span>` +
    `<span class="tag">${session.kind === "background" ? "后台" : "交互"}</span>` +
    more +
    `<span class="pod-meta">已连续上工 ${shift(now - (session.startedAt || now))} · 活动于 ${ago(session.lastActivityAt, now)}</span>` +
    "</div>" +
    `<div class="team">${lead}<div class="members">${members}${none}</div></div>`
  );
}

// Keep one element per key and touch its markup only when it changed, so the
// desk animations do not restart on every refresh.
function sync(container, items, keyOf, build, className) {
  const existing = new Map([...container.children].map((el) => [el.dataset.id, el]));
  items.forEach((item, index) => {
    const id = keyOf(item);
    let el = existing.get(id);
    if (!el) {
      el = document.createElement("section");
      el.dataset.id = id;
    }
    existing.delete(id);
    build(el, item);
    el.className = className(item);
    if (container.children[index] !== el) container.insertBefore(el, container.children[index] || null);
  });
  existing.forEach((el) => el.remove());
}

function setHtml(el, html) {
  if (el._html !== html) {
    el.innerHTML = html;
    el._html = html;
  }
}

// The headline numbers of the room, shared by both layouts.
function roomStats(offices) {
  const all = offices.flatMap((o) => o.sessions);
  return `${offices.length} 个项目区 · ${all.length} 个小组 · ${all.filter((x) => x.status === "working").length} 个在工作`;
}

// Card layout: zones holding one card per team.
function renderClassic(offices, now) {
  // One open-plan room. Each project directory is a zone on its floor, so the
  // teams working in the same directory sit next to each other.
  if (!floor.firstChild || !floor.firstChild.classList.contains("office"))
    floor.innerHTML = `<section class="office open"><div class="office-head"></div><div class="zones"></div>${AMENITIES}</section>`;
  const room = floor.firstChild;
  room.hidden = offices.length === 0;
  const shown = offices.flatMap((o) => o.sessions);
  setHtml(
    room.children[0],
    '<span class="plate">开放办公区</span>' +
      `<span class="office-path">${offices.length} 个项目区 · ${shown.length} 个小组 · ${shown.filter((x) => x.status === "working").length} 个在工作</span>` +
      CCTV + CCTV +
      `<div class="slogan">${esc(SLOGAN)}</div>`
  );
  sync(
    room.children[1],
    offices,
    (o) => o.cwd,
    (el, office) => {
      if (!el.firstChild) el.innerHTML = '<div class="zone-head"></div><div class="pods"></div>';
      el.style.setProperty("--hue", 150 + (hash(office.cwd) % 76)); // greens, teals and blues only
      const busy = office.sessions.filter((x) => x.status === "working").length;
      setHtml(
        el.children[0],
        `<span class="zone-name">${esc(office.name)} 区</span><span class="zone-path" title="${esc(office.cwd)}">${esc(office.cwd)}</span>` +
          `<span class="zone-count">${office.sessions.length} 个小组 · ${busy} 个在工作</span>`
      );
      sync(
        el.children[1],
        office.sessions,
        (x) => x.sessionId,
        (pod, session) => setHtml(pod, podHtml(session, now)),
        (x) => `pod ${x.status}`
      );
    },
    () => "zone"
  );
}

// Map layout: one room seen from above and in front. Each project directory
// is a carpet; each team is an island of desks standing on it.
// ---------------------------------------------------------------------
// The office scene. The room is drawn once, at fixed coordinates, and scaled
// to the width of the page; teams are seated at desk clusters whose places
// never move. All numbers are in the scene's own pixels, measured from the
// top-left corner of the floor.
// ---------------------------------------------------------------------
const seatPos = new Map(); // seat key -> { x, y, size, clusterY }
let floorNo = 0; // the floor on show, counted from 0
let floors = 1;

const clusterAt = (i) => ({
  x: SCENE.colX + (i % SCENE.cols) * SCENE.colPitch,
  y: SCENE.rowY + Math.floor(i / SCENE.cols) * SCENE.rowPitch,
});
// x on the floor of a point of the wall furniture drawing (96 units tall, drawn 100px tall)
const wallX = (units) => (units * 100) / 96;

// A team's island: one table with a spine along the middle, two seats on
// each side. The lead has the far-left seat; the far-right seat and the two
// near seats are for members. People on the far side face us; people on the
// near side are seen from behind, their screens facing us.
// Positions are in the cluster's own pixels: x, y of the seat's box, its width.
const SEATS = [
  { pose: "far", x: 8, y: 26, w: 108, cx: 62 }, // the lead
  { pose: "far", x: 176, y: 40, w: 92, cx: 222 },
  { pose: "near", x: 20, y: 191, w: 100, cx: 70 },
  { pose: "near", x: 180, y: 191, w: 100, cx: 230 },
];
const TABLE = { far: 104, spine: 158, near: 224 }; // y of the far edge, the spine and the near edge
const SCREEN_GLOW = { working: "#34c77b", attention: "#fb923c", waiting: "#e3aa2b", done: "#5b9bff", idle: "#6e7b8a", interrupted: "#f26b60" };

// What somebody is doing, for the text bubble. Only those at work and those
// waiting on the user get one; everybody else keeps the icon bubble.
function sayOf(status, activity, fallback, raw) {
  if (status === "attention") return { head: "！等你处理", tail: raw || "" };
  if (status !== "working") return null;
  const a = activity || {};
  if (a.kind === "tool") return { head: a.tool || "干活中", tail: a.hint || fallback || "" };
  const head = { reply: "写回复", thinking: "思考中", tool_result: "看结果", prompt: "读指令" }[a.kind] || "干活中";
  return { head, tail: fallback || "" };
}

// the icon bubble, half as large again, growing from the tip of its tail
const bigBubble = (status) => `<g transform="translate(91 34) scale(1.5) translate(-91 -34)">${bubble(status)}</g>`;

// somebody at the island: facing us on the far side, seen from behind on the near side.
// icon: whether to draw the icon bubble (no, when a text bubble says more)
function personSvg(pose, status, style, lead, icon = true) {
  const vars = `--coat:${style.coat};--mane:${style.mane};--muzzle:${style.muzzle};--shirt:${style.shirt}`;
  if (pose === "far")
    return (
      `<svg class="q st-${status}${!lead && isAnxious(status) ? " anx" : ""}" viewBox="0 0 120 104" role="img" aria-label="${STATUS_LABEL[status] || status}" style="${vars}">` +
      '<rect class="q-chair" x="26" y="32" width="68" height="64" rx="13"/>' +
      '<g class="q-chibi"><path class="q-body" d="M36 102V72q0-10 10-10h28q10 0 10 10v30z"/>' +
      (lead ? '<path class="q-tie" d="M57.5 63h5l-1 4 2 12-3.5 4-3.5-4 2-12z"/><path class="q-band" d="M36.500 70.500q1.500-4 5-6l2.500 6.500q-2.500 1.500-3.500 4z"/>' : "") +
      `<g class="q-headgroup">${lead ? oxHead(status) : horseHead(status, style.style)}</g></g>` +
      (icon ? bigBubble(status) : "") + "</svg>"
    );
  return (
    `<svg class="q st-${status}" viewBox="0 0 120 118" role="img" aria-label="${STATUS_LABEL[status] || status}" style="${vars}">` +
    '<g class="q-chibi"><path class="q-body" d="M30 110V78q0-13 13-13h34q13 0 13 13v32z"/>' +
    '<path class="q-coat" d="M43 27l1-15 10 9z"/><path class="q-coat" d="M77 27l-1-15-10 9z"/>' +
    '<rect class="q-coat" x="40" y="19" width="40" height="48" rx="16"/>' +
    '<path class="q-mane" d="M51 20q9-8 18 0l-2 44q-7 5-14 0z"/>' +
    (status === "working"
      ? '<path class="q-sweat q-fly" d="M30 34q3.400 5 0 7.400q-3.400-2.400 0-7.400z"/><path class="q-sweat q-fly" style="animation-delay:.3s" d="M92 30q3.400 5 0 7.400q-3.400-2.400 0-7.400z"/>' +
        '<path class="q-sweat q-fly" style="animation-delay:.6s" d="M26 50q3.400 5 0 7.400q-3.400-2.400 0-7.400z"/>'
      : "") +
    "</g>" +
    '<rect class="q-chair" x="24" y="72" width="72" height="44" rx="13"/><path class="q-chair-seam" d="M34 86h52"/>' +
    (icon ? bigBubble(status) : "") + "</svg>"
  ).replace(/\.500/g, ".5").replace(/\.400/g, ".4");
}

const emptyChairSvg = (pose) =>
  pose === "far"
    ? '<svg class="q" viewBox="0 0 120 104" role="img" aria-label="空位"><rect class="q-chair" x="26" y="44" width="68" height="52" rx="13"/></svg>'
    : '<svg class="q" viewBox="0 0 120 118" role="img" aria-label="空位"><rect class="q-chair" x="24" y="72" width="72" height="44" rx="13"/><path class="q-chair-seam" d="M34 86h52"/></svg>';

const place = (spot) => `left:${spot.x}px;top:${spot.y}px;width:${spot.w}px`;

function sceneSeat(spot, { key, lead, status, style, title, say }) {
  const cls = `seat ${spot.pose}${lead ? " lead" : ""}${selected === key ? " selected" : ""}`;
  const text = say
    ? `<span class="say ${status}"><b>${esc(say.head)}</b>${say.tail ? `<i>${esc(say.tail)}</i>` : ""}</span>`
    : "";
  return (
    `<button class="${cls}" data-key="${esc(key)}" style="${place(spot)}" title="${esc(title)} · ${STATUS_LABEL[status] || status}">` +
    `${personSvg(spot.pose, status, style, lead, !say)}${text}</button>`
  );
}

// What lies on the table. who[i] is the status of the person at SEATS[i], or null for an empty seat.
function tableSvg(who) {
  const backOfMonitor = (cx, big) => {
    const w = big ? 58 : 50;
    return (
      `<rect class="tb-mon" x="${cx - 5}" y="${TABLE.spine - 12}" width="10" height="10"/>` +
      `<rect class="tb-mon" x="${cx - w / 2}" y="${TABLE.spine - 12 - w * 0.5}" width="${w}" height="${w * 0.5}" rx="3"/>` +
      // the lightning mark on the lid and a light bar along its top: both take the colour of the status
      `<path class="q-light" d="M${cx + 2} ${TABLE.spine - 12 - w * 0.25 - 9}l-7 9.500h4.500l-2 7.500 8-10.500h-4.500z"/>` +
      `<rect class="q-light tb-bar" x="${cx - w / 2 + 4}" y="${TABLE.spine - 15 - w * 0.5}" width="${w - 8}" height="4" rx="2"/>`
    );
  };
  const screen = (cx, status) =>
    `<rect class="tb-halo" x="${cx - 37}" y="${TABLE.spine + 9}" width="74" height="44" rx="8" fill="${status ? SCREEN_GLOW[status] || "#6e7b8a" : "none"}"/>` +
    `<rect class="tb-mon" x="${cx - 6}" y="${TABLE.spine + 46}" width="12" height="8"/>` +
    `<rect class="tb-mon" x="${cx - 31}" y="${TABLE.spine + 14}" width="62" height="34" rx="3"/>` +
    `<rect class="tb-screen" x="${cx - 26}" y="${TABLE.spine + 19}" width="52" height="24" rx="1" fill="${status ? SCREEN_GLOW[status] || "#6e7b8a" : "#2b3440"}"/>` +
    (status ? `<path class="tb-text" d="M${cx - 20} ${TABLE.spine + 26}h30M${cx - 20} ${TABLE.spine + 32}h20M${cx - 20} ${TABLE.spine + 38}h26"/>` : "");
  const keyboard = (cx, y) => `<rect class="tb-kb" x="${cx - 24}" y="${y}" width="48" height="9" rx="2"/><path class="tb-kb-line" d="M${cx - 18} ${y + 4.5}h36"/>`;
  const plate = (x, y) =>
    `<g class="q-plate" transform="rotate(-4 ${x + 21} ${y + 10})"><rect x="${x}" y="${y}" width="42" height="20" rx="2"/><text x="${x + 21}" y="${y + 14.5}" text-anchor="middle" style="font-size:11.5px">待优化</text></g>`;
  let parts =
    `<ellipse class="q-floor-shadow" cx="150" cy="${TABLE.near + 18}" rx="158" ry="9"/>` +
    `<path class="q-desk-top" d="M6 ${TABLE.far}h288l6 ${TABLE.near - TABLE.far}H0z"/>` +
    `<rect class="tb-front" x="0" y="${TABLE.near}" width="300" height="13" rx="2"/>`;
  SEATS.forEach((spot, i) => {
    const far = spot.pose === "far";
    // each seat's things are grouped under its status, so they can show it
    parts += `<g class="st-${who[i] || "vacant"}">`;
    parts += far ? backOfMonitor(spot.cx, i === 0) + keyboard(spot.cx, TABLE.far + 8) : screen(spot.cx, who[i]) + keyboard(spot.cx, TABLE.near - 14);
    if (i > 0 && who[i] === "done") parts += far ? plate(spot.cx + 30, TABLE.far + 4) : plate(spot.cx - 76, TABLE.near - 24);
    parts += "</g>";
  });
  // the lead's mug and papers, whether or not the lead's seat is taken
  parts +=
    `<rect class="q-mug" x="100" y="${TABLE.far + 6}" width="10" height="11" rx="2"/><path class="q-mug-handle" d="M110 ${TABLE.far + 9}q4 2.500 0 5"/>` +
    `<path class="q-paper" d="M112 ${TABLE.far + 26}h24l2 13h-25z"/>`;
  // the spine goes over what stands behind it
  parts +=
    `<rect class="tb-spine" x="8" y="${TABLE.spine}" width="284" height="13"/><rect class="tb-spine-cap" x="6" y="${TABLE.spine - 5}" width="288" height="7" rx="2"/>`;
  return `<svg class="c-table q" viewBox="0 0 300 250" aria-hidden="true">${parts.replace(/\.500/g, ".5")}</svg>`;
}

// the hooves of somebody on the far side, typing: above the table, so drawn apart from the body
const hoovesSvg = (spot, key, status) =>
  `<svg class="c-hooves q st-${status}" data-for="${esc(key)}" style="left:${spot.cx - 34}px;top:${TABLE.far + 4}px" viewBox="0 0 68 14" aria-hidden="true">` +
  '<rect class="q-hoof q-hand-l" x="1" y="2" width="12" height="9" rx="3"/><rect class="q-hoof q-hand-r" x="55" y="2" width="12" height="9" rx="3"/></svg>';

function clusterHtml(team, now) {
  const rug = '<div class="rug"></div>';
  const empty = (spot) => `<div class="seat empty ${spot.pose}" style="${place(spot)}" title="空位">${emptyChairSvg(spot.pose)}</div>`;
  if (!team) return rug + SEATS.filter((x) => x.pose === "far").map(empty).join("") + tableSvg([null, null, null, null]) + SEATS.filter((x) => x.pose === "near").map(empty).join("");
  const { session, office } = team;
  const { shown, hidden } = visibleAgents(session, now);
  const leadKey = `s:${session.sessionId}`;
  const people = [
    {
      key: leadKey,
      lead: true,
      status: session.status,
      style: LEAD_LOOK,
      title: `组长 · ${activityText(session.activity, session.status) || session.name}`,
      say: sayOf(session.status, session.activity, "", session.rawStatus || session.rawState),
    },
    ...shown.slice(0, 3).map((a) => ({
      key: `a:${session.sessionId}:${a.id}`,
      lead: false,
      status: a.status,
      style: look(a.type),
      title: `${a.name || a.type}${a.description ? " · " + a.description : ""}`,
      say: sayOf(a.status, a.activity, a.description, ""),
    })),
  ];
  const at = (i) => (people[i] ? sceneSeat(SEATS[i], people[i]) : empty(SEATS[i]));
  const more = hidden
    ? `<button class="more" data-expand="${esc(session.sessionId)}" title="展开全部组员">＋${hidden} 人</button>`
    : expanded.has(session.sessionId) && session.subagents.length > Math.min(teamDesks(), visibleCount(session, now))
    ? `<button class="more" data-expand="${esc(session.sessionId)}">收起</button>`
    : "";
  // unfolded: the members beyond the three seats stand in a row below the island
  const extras = shown.slice(3).map((a, n) =>
    sceneSeat({ pose: "far", x: 4 + (n % 4) * 74, y: 300 + Math.floor(n / 4) * 74, w: 70 }, {
      key: `a:${session.sessionId}:${a.id}`, lead: false, status: a.status, style: look(a.type), title: `${a.name || a.type}${a.description ? " · " + a.description : ""}`,
    })
  );
  const label = STATUS_LABEL[session.status] || session.status;
  const tip =
    `${session.name} · ${label} · ${session.kind === "background" ? "后台" : "交互"} · ${office.cwd} · ` +
    `已连续上工 ${shift(now - (session.startedAt || now))} · 活动于 ${ago(session.lastActivityAt, now)}`;
  return (
    rug +
    `<div class="island-sign c-sign" title="${esc(tip)}"><span class="island-name">${esc(session.name)}</span>` +
    `<span class="pill ${session.status}">${esc(label)}</span>${more}</div>` +
    at(0) + at(1) +
    tableSvg([0, 1, 2, 3].map((i) => (people[i] ? people[i].status : null))) +
    [0, 1].filter((i) => people[i]).map((i) => hoovesSvg(SEATS[i], people[i].key, people[i].status)).join("") +
    at(2) + at(3) +
    (extras.length ? `<div class="c-extras">${extras.join("")}</div>` : "") +
    `<div class="c-label" title="${esc(office.cwd)}">${esc(office.name)}</div>`
  );
}

function fitScene() {
  const fit = floor.querySelector(".scene-fit");
  if (!fit) return;
  const room = fit.firstChild;
  const scale = Math.min(1, fit.clientWidth / room.offsetWidth);
  room.style.transform = `scale(${scale})`;
  fit.style.height = `${Math.ceil(room.offsetHeight * scale)}px`;
}

function renderMap(offices, now) {
  if (!floor.firstChild || !floor.firstChild.classList.contains("scene-fit"))
    floor.innerHTML =
      `<div class="scene-fit"><section class="room scene"><div class="wall"></div>${WALL_FURNITURE}` +
      `<div class="stage">${SCENE_DECOR}<div class="clusters"></div><div class="walkers"></div></div></section></div>`;
  const room = floor.querySelector(".room");
  const stage = room.querySelector(".stage");
  floor.firstChild.hidden = offices.length === 0;
  setHtml(
    room.children[0],
    `${CCTV}<span class="floor-plate" title="当前楼层">${floorNo + 1}F</span><span class="wall-gap"></span>${CCTV}` +
      WINDOW_BAY.replace("BAY", "left") + WINDOW_BAY.replace("BAY", "right") +
      '<div class="wall-centre"><span class="wall-clock"><span class="am-led"></span></span>' +
      `<div class="slogan">${esc(SLOGAN)}</div></div>`
  );

  // Teams keep their desks: directories in name order, teams in the order
  // they started, so the teams of one directory sit next to each other.
  const teams = [...offices]
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((office) =>
      [...office.sessions].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)).map((session) => ({ session, office }))
    );
  // eight clusters to a floor; more teams than that go on further floors
  floors = Math.max(1, Math.ceil(teams.length / SCENE.perFloor));
  floorNo = Math.min(floorNo, floors - 1);
  const onFloor = teams.slice(floorNo * SCENE.perFloor, (floorNo + 1) * SCENE.perFloor);
  const count = SCENE.perFloor;
  const rows = count / SCENE.cols;
  stage.style.height = `${SCENE.rowY + (rows - 1) * SCENE.rowPitch + SCENE.clusterH + 96}px`;

  seatPos.clear();
  sync(
    stage.querySelector(".clusters"),
    Array.from({ length: count }, (_, i) => ({ i, team: onFloor[i] || null })),
    (slot) => `slot${slot.i}`,
    (el, slot) => {
      const at = clusterAt(slot.i);
      el.style.left = `${at.x}px`;
      el.style.top = `${at.y}px`;
      if (slot.team) el.style.setProperty("--hue", 150 + (hash(slot.team.office.cwd) % 76));
      else el.style.removeProperty("--hue");
      setHtml(el, clusterHtml(slot.team, now));
      if (!slot.team) return;
      const { session } = slot.team;
      const spot = (i, lead) => ({ x: at.x + SEATS[i].x, y: at.y + SEATS[i].y, size: SEATS[i].w, lead, clusterY: at.y });
      seatPos.set(`s:${session.sessionId}`, spot(0, true));
      visibleAgents(session, now)
        .shown.slice(0, 3)
        .forEach((a, n) => seatPos.set(`a:${session.sessionId}:${a.id}`, spot(n + 1, false)));
    },
    (slot) => `cluster ${slot.team ? slot.team.session.status : "vacant"}`
  );
  fitScene();
}

function render() {
  if (!state) return;
  const now = Date.now();
  const showDone = $("showDone").checked;
  const offices = state.offices
    .map((o) => ({ ...o, sessions: o.sessions.filter((s) => showDone || (s.status !== "done" && s.status !== "interrupted")) }))
    .filter((o) => o.sessions.length);

  if (layout === "map") renderMap(offices, now);
  else renderClassic(offices, now);
  markAway();
  if (layout === "map") placeLaidOff();
  tickWalkers();
  $("pager").hidden = layout !== "map" || floors <= 1;
  $("floorLabel").textContent = `${floorNo + 1}F / 共 ${floors} 层`;
  $("floorDown").disabled = floorNo <= 0;
  $("floorUp").disabled = floorNo >= floors - 1;

  // the notice shows the two members who have been done the longest
  const nominees = state.offices
    .flatMap((o) => o.sessions)
    .flatMap((x) => x.subagents)
    .filter((a) => a.status === "done")
    .sort((a, b) => (a.lastActivityAt || 0) - (b.lastActivityAt || 0))
    .slice(0, 2)
    .map((a) => look(a.type));
  floor.querySelectorAll(".amenities, .wall-furniture").forEach((el) =>
    [1, 2].forEach((n) => {
      const who = nominees[n - 1];
      for (const part of ["coat", "mane", "muzzle"])
        who ? el.style.setProperty(`--p${n}-${part}`, who[part]) : el.style.removeProperty(`--p${n}-${part}`);
    })
  );

  // the punch clocks show the real time
  const hhmm = new Date(now).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
  floor.querySelectorAll(".am-led").forEach((el) => {
    if (el.textContent !== hhmm) el.textContent = hhmm;
  });

  const sessions = state.offices.flatMap((o) => o.sessions);
  const agents = sessions.flatMap((s) => s.subagents);
  const count = (list, st) => list.filter((x) => x.status === st).length;
  $("summary").textContent =
    `${state.offices.length} 个项目区 · ${sessions.length} 个小组（${count(sessions, "working")} 个工作中，` +
    `${count(sessions, "attention")} 个需要处理）· 子代理 ${count(agents, "working")} 个工作中 / 共 ${agents.length} 个`;
  $("empty").hidden = offices.length > 0 || Boolean(state.error);
  $("error").hidden = !state.error;
  $("error").textContent = state.error ? `读取失败：${state.error}` : "";
  renderDrawer(now);
}

function findSelected() {
  if (!selected || !state) return null;
  const [type, sessionId, agentId] = selected.split(":");
  for (const office of state.offices)
    for (const session of office.sessions)
      if (session.sessionId === sessionId) {
        if (type === "s") return { office, session };
        const agent = session.subagents.find((a) => a.id === agentId);
        return agent ? { office, session, agent } : null;
      }
  return null;
}

// ---------------------------------------------------------------------
// Walking, in the map layout. Nobody who is working leaves the desk.
//  - a lead on standby goes to the pantry for a coffee;
//  - a member who has finished goes to read the elimination notice;
//  - a member who has just been taken on walks in from the door.
// They keep to the aisles: up to the lane above their row of desks, along it
// to a side corridor, and from there to the wall or into the pantry.
// ---------------------------------------------------------------------
const WALK_SPEED = 130; // px per second
const MAX_WALKERS = 2; // nobody else sets off while two are on their feet
const TRIP_GAP_MS = 600000; // one agent does not wander more often than once in ten minutes
const TRIP_CHANCE = 0.03; // per refresh (every 3 s) when somebody could go: about one trip in a minute and a half
const WALL_SPOTS = { door: 37, board: 619, laidOff: 704 }; // x in the wall furniture drawing
const walkers = new Map(); // seat key -> { el, x, y, cancelled }
const lastTrip = new Map();
let seenAgents = null;

const motionOK = () => !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seatOf = (key) => [...floor.querySelectorAll(".seat")].find((el) => el.dataset.key === key);

function lookup(key) {
  if (!state) return null;
  const [type, sessionId, agentId] = key.split(":");
  for (const office of state.offices)
    for (const session of office.sessions)
      if (session.sessionId === sessionId) {
        if (type === "s") return { lead: true, status: session.status, style: LEAD_LOOK };
        const agent = session.subagents.find((a) => a.id === agentId);
        return agent ? { lead: false, status: agent.status, style: look(agent.type) } : null;
      }
  return null;
}

// The same character, on its feet.
function walkerSvg(info) {
  const { lead, status, style } = info;
  return (
    `<svg class="q st-${status}" viewBox="0 0 120 132" aria-hidden="true" ` +
    `style="--coat:${style.coat};--mane:${style.mane};--muzzle:${style.muzzle};--shirt:${style.shirt}">` +
    '<ellipse class="q-floor-shadow" cx="60" cy="126" rx="28" ry="5"/>' +
    '<g class="q-leg q-leg-l"><rect x="46" y="94" width="11" height="24" rx="4"/><rect class="q-hoof" x="44" y="114" width="15" height="10" rx="3"/></g>' +
    '<g class="q-leg q-leg-r"><rect x="63" y="94" width="11" height="24" rx="4"/><rect class="q-hoof" x="61" y="114" width="15" height="10" rx="3"/></g>' +
    '<g class="w-bob">' +
    '<rect class="q-arm" x="32" y="68" width="10" height="26" rx="5"/><rect class="q-arm" x="78" y="68" width="10" height="26" rx="5"/>' +
    '<path class="q-body" d="M40 102V72q0-10 10-10h20q10 0 10 10v30z"/>' +
    (lead
      ? '<path class="q-tie" d="M57.5 63h5l-1 4 2 12-3.5 4-3.5-4 2-12z"/><rect class="q-mug" x="84" y="88" width="11" height="12" rx="2"/>'
      : "") +
    (lead ? oxHead(status) : isAnxious(status) ? horseHeadWith(anxiousFace(), style.style) : horseHead(status, style.style)) +
    "</g></svg>"
  );
}

// The member who has been let go stands by the elimination notice, holding
// a box of belongings. Drawn after the most recently interrupted member, or
// as a nameless grey horse when there is none.
function laidOffSvg(style) {
  const sad = {
    upper:
      '<path class="q-brow" d="M45 41l10-4M75 41l-10-4"/>' +
      '<path class="q-line" d="M47 46.5q4 3.400 8 0M65 46.5q4 3.400 8 0"/>' +
      '<path class="q-tear" d="M50 50v9M70 50v9"/>',
    mouth: '<path class="q-line" d="M55.5 59q4.500-4 9 0"/>',
  };
  return (
    `<svg class="q st-interrupted" viewBox="0 0 120 132" aria-hidden="true" ` +
    `style="--coat:${style.coat};--mane:${style.mane};--muzzle:${style.muzzle};--shirt:${style.shirt}">` +
    '<ellipse class="q-floor-shadow" cx="60" cy="126" rx="30" ry="5"/>' +
    '<g class="q-leg"><rect x="46" y="94" width="11" height="24" rx="4"/><rect class="q-hoof" x="44" y="114" width="15" height="10" rx="3"/></g>' +
    '<g class="q-leg"><rect x="63" y="94" width="11" height="24" rx="4"/><rect class="q-hoof" x="61" y="114" width="15" height="10" rx="3"/></g>' +
    '<g class="w-sob">' +
    '<path class="q-body" d="M40 102V72q0-10 10-10h20q10 0 10 10v30z"/>' +
    horseHeadWith(sad, style.style) +
    '<rect class="q-arm" x="30" y="70" width="10" height="20" rx="5"/><rect class="q-arm" x="80" y="70" width="10" height="20" rx="5"/>' +
    '<path class="q-box" d="M30 82h60v24H30z"/><path class="q-box-flap" d="M30 82l8-7h44l8 7z"/><path class="q-box-tape" d="M56 75h8v31h-8z"/>' +
    '<rect class="q-hoof" x="26" y="88" width="10" height="9" rx="3"/><rect class="q-hoof" x="84" y="88" width="10" height="9" rx="3"/>' +
    "</g></svg>"
  ).replace(/\.400/g, ".4").replace(/\.500/g, ".5");
}

function placeLaidOff() {
  const layer = floor.querySelector(".walkers");
  if (!layer) return;
  const gone = state.offices
    .flatMap((o) => o.sessions)
    .flatMap((x) => x.subagents)
    .filter((a) => a.status === "interrupted")
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0];
  const style = gone ? look(gone.type) : { ...COATS[2], shirt: "#5c6b7a", style: 2 };
  let el = layer.querySelector(".laid-off");
  if (!el) {
    el = document.createElement("div");
    el.className = "walker laid-off";
    layer.prepend(el); // behind anybody who walks past
  }
  setHtml(el, `${laidOffSvg(style)}<span class="walker-say">${gone ? esc(gone.name || gone.type) + " " : ""}毕业了</span>`);
  const w = 78;
  const h = (w * 132) / 120;
  el.style.width = `${w}px`;
  el.style.transform = `translate(${wallX(WALL_SPOTS.laidOff) - w / 2}px, ${12 - h}px)`;
}

// Where a trip goes, in the scene's own coordinates. Null when the seat is
// not on the floor (hidden by a filter, or folded away).
function route(key, spot) {
  const seat = seatPos.get(key);
  if (!seat || !floor.querySelector(".scene")) return null;
  const w = seat.lead ? 88 : 78;
  const h = (w * 132) / 120;
  const feet = (x, y) => ({ x: x - w / 2, y: y - h }); // where the figure goes for its feet to be at x, y
  const cx = seat.x + seat.size / 2;
  const lane = seat.clusterY - 8; // the aisle above this row of clusters
  const start = { x: cx - w / 2, y: seat.y };
  if (spot === "coffee")
    return {
      w,
      points: [start, feet(cx, lane), feet(SCENE.rightAisle, lane), feet(SCENE.rightAisle, SCENE.coffee.y), feet(SCENE.coffee.x, SCENE.coffee.y)],
    };
  const target = wallX(WALL_SPOTS[spot]);
  // take whichever side corridor makes the shorter walk
  const cost = (aisle) => Math.abs(cx - aisle) + Math.abs(target - aisle);
  const aisle = cost(SCENE.leftAisle) <= cost(SCENE.rightAisle) ? SCENE.leftAisle : SCENE.rightAisle;
  return {
    w,
    points: [start, feet(cx, lane), feet(aisle, lane), feet(aisle, SCENE.topLane), feet(target, SCENE.topLane)],
  };
}

function stepTo(w, point) {
  const dx = point.x - w.x;
  const dy = point.y - w.y;
  const seconds = Math.max(0.05, Math.hypot(dx, dy) / WALK_SPEED);
  if (Math.abs(dx) > 1) w.el.classList.toggle("left", dx < 0);
  w.el.style.transition = `transform ${seconds}s linear`;
  w.el.style.transform = `translate(${point.x}px, ${point.y}px)`;
  w.x = point.x;
  w.y = point.y;
  return pause(seconds * 1000 + 20);
}

async function walk(w, points) {
  w.el.classList.add("walking");
  for (const point of points) {
    if (w.cancelled) return;
    await stepTo(w, point);
  }
  w.el.classList.remove("walking");
}

function cancelWalker(key) {
  const w = walkers.get(key);
  if (!w) return;
  w.cancelled = true;
  w.el.remove();
  walkers.delete(key);
}

function cancelWalkers() {
  [...walkers.keys()].forEach(cancelWalker);
  seenAgents = null;
}

// The desk of somebody who is out walking shows an empty chair.
function markAway() {
  floor.querySelectorAll(".seat").forEach((el) => el.classList.toggle("away", walkers.has(el.dataset.key)));
  floor.querySelectorAll(".c-hooves").forEach((el) => (el.style.visibility = walkers.has(el.dataset.for) ? "hidden" : ""));
}

// kind: "coffee" and "board" go there and come back; "arrive" walks in from the door.
async function trip(key, kind) {
  const info = lookup(key);
  const plan = route(key, kind === "arrive" ? "door" : kind);
  const layer = floor.querySelector(".walkers");
  if (!info || !plan || !layer || walkers.has(key)) return;
  const el = document.createElement("div");
  el.className = `walker${info.lead ? " lead" : ""}`;
  el.style.width = `${plan.w}px`;
  el.innerHTML = `${walkerSvg(info)}<span class="walker-say"></span>`;
  const say = (text) => (el.lastChild.textContent = text);
  const start = kind === "arrive" ? plan.points[plan.points.length - 1] : plan.points[0];
  const w = { el, x: start.x, y: start.y, cancelled: false };
  el.style.transform = `translate(${start.x}px, ${start.y}px)`;
  layer.append(el);
  walkers.set(key, w);
  markAway();
  void el.offsetWidth; // start from here, then animate

  if (kind === "arrive") {
    say("新来的");
    await walk(w, plan.points.slice(0, -1).reverse());
  } else {
    await walk(w, plan.points.slice(1));
    if (!w.cancelled) {
      el.classList.remove("left");
      say(kind === "coffee" ? "续杯咖啡，限时 30 秒" : "千万别是我…");
      await pause(3600);
      say(kind === "coffee" ? "喝完继续干" : "还好还好");
      await walk(w, plan.points.slice(0, -1).reverse());
    }
  }
  if (w.cancelled) return;
  el.remove();
  walkers.delete(key);
  lastTrip.set(key, Date.now());
  markAway();
}

function tickWalkers() {
  if (layout !== "map" || !state || !motionOK() || document.hidden) return;
  const now = Date.now();
  const agents = new Map();
  const idleLeads = [];
  for (const office of state.offices)
    for (const session of office.sessions) {
      if (session.status === "idle") idleLeads.push(`s:${session.sessionId}`);
      for (const a of session.subagents) agents.set(`a:${session.sessionId}:${a.id}`, a.status);
    }

  // whoever is no longer there, or went back to work, stops wandering
  for (const key of [...walkers.keys()]) {
    const info = lookup(key);
    if (!info || !seatOf(key) || (info.lead && info.status === "working")) cancelWalker(key);
  }

  // new hires walk in from the door
  if (seenAgents)
    for (const [key, status] of agents)
      if (!seenAgents.has(key) && status === "working" && walkers.size < MAX_WALKERS) trip(key, "arrive");
  seenAgents = new Set(agents.keys());

  if (walkers.size >= MAX_WALKERS || Math.random() > TRIP_CHANCE) return;
  const rested = (key) => now - (lastTrip.get(key) || 0) > TRIP_GAP_MS && !walkers.has(key) && key !== selected && seatOf(key);
  const pool = [
    ...idleLeads.filter(rested).map((key) => [key, "coffee"]),
    ...[...agents].filter(([key, status]) => status === "done" && rested(key)).map(([key]) => [key, "board"]),
  ];
  if (pool.length) trip(...pool[Math.floor(Math.random() * pool.length)]);
}

window.addEventListener("resize", fitScene); // the scene keeps its own coordinates, so walks carry on

function stepHtml(step, report) {
  let body;
  if (step.type === "tool") {
    const what = `用 ${esc(step.tool)}${step.hint ? "：" + esc(step.hint) : ""}`;
    const how = step.doneAt
      ? `<span class="${step.failed ? "bad" : "ok"}">${step.failed ? "失败" : "完成"}，用时 ${span(step.doneAt - step.at)}</span>`
      : step === report.pending || (report.pending && step.at === report.pending.at)
      ? `<span class="run">还没返回，已 ${span(report.generatedAt - step.at)}</span>`
      : '<span class="muted">没有记录到结果</span>';
    body = `${what} ${how}`;
  } else if (step.type === "text") {
    body = `说：<q>${esc(step.text)}</q>`;
  } else {
    body = "收到新指令";
  }
  return `<li><time>${hms(step.at)}</time><div>${body}</div></li>`;
}

function whipHtml(key, status) {
  const button = `<button class="whip-btn" data-whip="${esc(key)}">${whip && whip.key === key && whip.loading ? "啪！…" : "鞭策一下（汇报进度）"}</button>`;
  if (!whip || whip.key !== key || whip.loading) return button;
  if (whip.error) return `${button}<p class="whip-error">读不到进度：${esc(whip.error)}</p>`;
  const r = whip.data;
  const finished = status === "done" || status === "interrupted";
  let verdict;
  if (finished) verdict = `已经收工，最后一次动作在 ${ago(r.lastActivityAt, r.generatedAt)}。`;
  else if (r.pending)
    verdict = `正卡在 <b>${esc(r.pending.tool)}</b>${r.pending.hint ? "（" + esc(r.pending.hint) + "）" : ""}上，已经 <b>${span(r.generatedAt - r.pending.at)}</b> 没有返回。`;
  else verdict = `手上没有在跑的工具，已经 <b>${span(r.quietForMs)}</b> 没有新动作。`;
  const steps = r.steps.length ? r.steps.map((st) => stepHtml(st, r)).join("") : "<li><div>记录里没有找到步骤</div></li>";
  return (
    `${button}<div class="report"><p class="verdict">${verdict}</p>` +
    `<h3>最近 ${r.steps.length} 步</h3><ol class="steps">${steps}</ol>` +
    `<p class="report-note">读取于 ${hms(r.generatedAt)}，来自本地记录，没有打扰它。</p></div>`
  );
}

function renderDrawer(now) {
  const hit = findSelected();
  $("drawer").hidden = !hit;
  if (!hit) return;
  const { office, session, agent } = hit;
  const row = (k, v) => (v || v === 0 ? `<dt>${k}</dt><dd>${v}</dd>` : "");
  let html;
  if (agent) {
    html =
      `<h2>${esc(agent.name || agent.type)}</h2><div class="role">组员（子代理）· 属于「${esc(session.name)}」</div><dl>` +
      row("状态", (STATUS_LABEL[agent.status] || esc(agent.status)) + (agent.status === "done" ? "（待优化）" : "")) +
      row("任务", esc(agent.description)) +
      row("类型", esc(agent.type)) +
      row("当前动作", esc(activityText(agent.activity, agent.status))) +
      row("开始", clock(agent.startedAt)) +
      row("最后活动", `${clock(agent.lastActivityAt)}（${ago(agent.lastActivityAt, now)}）`) +
      row("运行方式", agent.background ? "后台" : "前台") +
      row("层级", agent.depth > 1 ? `第 ${agent.depth} 层` : "") +
      row("模型", esc(agent.model)) +
      row("ID", `<code>${esc(agent.id)}</code>`) +
      "</dl>" +
      whipHtml(selected, agent.status);
  } else {
    html =
      `<h2>${esc(session.name)}</h2><div class="role">组长（主 agent）· ${esc(office.name)} 区</div><dl>` +
      row("状态", `${STATUS_LABEL[session.status] || esc(session.status)}${session.rawStatus ? `（${esc(session.rawStatus)}${session.rawState ? " / " + esc(session.rawState) : ""}）` : ""}`) +
      row("类型", session.kind === "background" ? "后台 session" : "交互 session") +
      row("当前动作", esc(activityText(session.activity, session.status))) +
      row("目录", `<code>${esc(session.cwd)}</code>`) +
      row("开始", clock(session.startedAt)) +
      row("最后活动", `${clock(session.lastActivityAt)}（${ago(session.lastActivityAt, now)}）`) +
      row("子代理", `${session.subagents.length} 个`) +
      row("PID", session.pid) +
      row("后台 ID", session.jobId ? `<code>${esc(session.jobId)}</code>` : "") +
      row("Session ID", `<code>${esc(session.sessionId)}</code>`) +
      "</dl>" +
      whipHtml(selected, session.status);
  }
  setHtml($("drawerBody"), html);
}

// Crack the whip over a seat, then read that agent's recent steps.
async function crack(key) {
  cancelWalker(key); // the whip brings a wanderer straight back to the desk
  markAway();
  const [type, sessionId, agentId] = key.split(":");
  const seatEl = [...floor.querySelectorAll(".seat")].find((el) => el.dataset.key === key);
  if (seatEl) {
    seatEl.querySelector(".whip")?.remove();
    seatEl.insertAdjacentHTML(
      "beforeend",
      '<svg class="whip" viewBox="0 0 120 108" aria-hidden="true"><g class="whip-arm">' +
        '<path class="whip-lash" d="M112 104q-30-30-52-36q-18-5-28-22"/><path class="whip-handle" d="M118 108l-8-8"/></g>' +
        '<g class="whip-snap"><path d="M30 34l-9-6m9 6l-11 1m11-1l-4-10"/><text x="6" y="22">啪!</text></g></svg>'
    );
    seatEl.classList.remove("whipped");
    void seatEl.offsetWidth; // restart the animation when whipped twice in a row
    seatEl.classList.add("whipped");
    setTimeout(() => {
      seatEl.classList.remove("whipped");
      seatEl.querySelector(".whip")?.remove();
    }, 900);
  }
  whip = { key, loading: true };
  render();
  try {
    const query = `session=${encodeURIComponent(sessionId)}${type === "a" ? `&agent=${encodeURIComponent(agentId)}` : ""}`;
    const res = await fetch(`api/progress?${query}`, { cache: "no-store" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (whip && whip.key === key) whip = { key, data };
  } catch (err) {
    if (whip && whip.key === key) whip = { key, error: err.message };
  }
  render();
}

function accept(next) {
  state = next;
  $("pulse").className = `pulse ${state.error ? "bad" : "ok"} tick`;
  $("updated").textContent = `更新于 ${new Date(state.generatedAt).toLocaleTimeString("zh-CN", { hour12: false })}`;
  render();
}

async function refresh() {
  const pulse = $("pulse");
  try {
    const res = await fetch("api/state", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    accept(await res.json());
  } catch (err) {
    pulse.className = "pulse bad";
    $("error").hidden = false;
    $("error").textContent = `连不上本机服务：${err.message}。请确认 server.py 仍在运行。`;
  } finally {
    setTimeout(() => pulse.classList.remove("tick"), 700);
    setTimeout(refresh, REFRESH_MS);
  }
}

floor.addEventListener("click", (event) => {
  const more = event.target.closest("[data-expand]");
  if (more) {
    const id = more.dataset.expand;
    expanded.has(id) ? expanded.delete(id) : expanded.add(id);
    render();
    return;
  }
  const seatEl = event.target.closest(".seat");
  if (!seatEl || !seatEl.dataset.key) return; // empty desks have nothing to show
  selected = selected === seatEl.dataset.key ? null : seatEl.dataset.key;
  render();
});
$("drawer").addEventListener("click", (event) => {
  const button = event.target.closest("[data-whip]");
  if (button) crack(button.dataset.whip);
});
$("drawerClose").addEventListener("click", () => {
  selected = null;
  render();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && selected) {
    selected = null;
    render();
  }
});
$("layout").value = layout;
$("layout").addEventListener("change", (event) => {
  layout = event.target.value === "cards" ? "cards" : "map";
  try {
    localStorage.setItem("layout", layout);
  } catch {
    // not remembered, still applied
  }
  cancelWalkers();
  floor.replaceChildren(); // the two layouts do not share markup
  render();
});
function goFloor(step) {
  const next = Math.max(0, Math.min(floors - 1, floorNo + step));
  if (next === floorNo) return;
  floorNo = next;
  cancelWalkers(); // they belong to the floor that was on show
  render();
}
$("floorDown").addEventListener("click", () => goFloor(-1));
$("floorUp").addEventListener("click", () => goFloor(1));
$("window").addEventListener("change", render);
$("showDone").addEventListener("change", render);

if (window.INITIAL_STATE) accept(window.INITIAL_STATE);
setTimeout(refresh, window.INITIAL_STATE ? REFRESH_MS : 0);
