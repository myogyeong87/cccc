import { useState, useEffect, useRef, useMemo } from "react";
import { domToBlob } from "modern-screenshot";
import { db } from "./firebase";
import {
  collection, collectionGroup, doc, getDocs, addDoc, deleteDoc, updateDoc, setDoc, onSnapshot, query, orderBy, serverTimestamp, arrayUnion
} from "firebase/firestore";

const C = {
  bg:      "#F0F4E8",
  bg2:     "#E8EDDC",
  bg3:     "#DDE5CE",
  white:   "#FFFFFF",
  text:    "#252B1E",
  sub:     "#6B8050",
  border:  "#C4D9A8",
  accent:  "#5C7A3E",
  accentBg:"#E0EAD0",
};

const TAG_COLORS = [
  "#C4622A", "#5C7A3E", "#B5756A", "#4A8A7A",
  "#9B6B3E", "#7A5C8A", "#3E7A6B", "#8A7A3E",
];

function tagColor(tag, allMoods) {
  const idx = allMoods.indexOf(tag);
  return TAG_COLORS[idx >= 0 ? idx % TAG_COLORS.length : 0];
}
function tagStyle(tag, allMoods) {
  const c = tagColor(tag, allMoods);
  return { borderRadius:12, padding:"3px 11px", fontSize:12, fontWeight:700,
    whiteSpace:"nowrap", flexShrink:0, background:c+"18", color:c, border:`1.5px solid ${c}33` };
}

const DEFAULT_MOODS = ["청량","응원","감성","설렘","신나는","밤","여름","힐링"];

function extractYoutubeId(url) {
  const ps = [/youtube\.com\/watch\?v=([^&]+)/,/youtu\.be\/([^?]+)/,/youtube\.com\/embed\/([^?]+)/];
  for (const p of ps) { const m=url.match(p); if(m) return m[1]; }
  return null;
}
function getMonthLabel(ms) {
  const [y,m]=ms.split("-"); return `${y}년 ${parseInt(m)}월`;
}
function getMonthShort(ms) {
  const [y,m]=ms.split("-"); return `${y.slice(2)}.${parseInt(m)}`;
}
// 기기 로컬 시간 기준 YYYY-MM-DD
function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}
function shiftMonth(ms, n) {
  const [y,m]=ms.split("-").map(Number);
  const d=new Date(y, m-1+n, 1);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}
function monthDiff(from, to) {
  const [fy,fm]=from.split("-").map(Number), [ty,tm]=to.split("-").map(Number);
  return (ty-fy)*12 + (tm-fm);
}
function normName(n) { return (n||"").trim().toLowerCase(); }

// 테마 담당: config/themeHosts = { order:[이름], baseMonth:"YYYY-MM", baseHost:이름, overrides:{ "YYYY-MM": 이름 } }
function isHostConfigured(cfg) { return !!(cfg?.order?.length && cfg.baseMonth); }
function rotationHost(cfg, month) {
  if (!isHostConfigured(cfg)) return null;
  const order = cfg.order, n = order.length;
  const base = Math.max(0, order.findIndex(x=>normName(x)===normName(cfg.baseHost)));
  return order[(((base + monthDiff(cfg.baseMonth, month)) % n) + n) % n];
}
function hostFor(cfg, month) {
  return cfg?.overrides?.[month] || rotationHost(cfg, month);
}

// ── 리캡 ──────────────────────────────────────────────
const RECAP_NAME = "리와인드";
const RECAP_ICON = "📼";

const TIME_SLOTS = [
  { key:"dawn",    label:"새벽", from:0,  to:5  },
  { key:"morning", label:"아침", from:6,  to:10 },
  { key:"day",     label:"낮",   from:11, to:16 },
  { key:"evening", label:"저녁", from:17, to:20 },
  { key:"night",   label:"밤",   from:21, to:23 },
];
function slotOf(h) { return TIME_SLOTS.find(t=>h>=t.from && h<=t.to).key; }

function createdMs(s) {
  return s.createdAt?.toMillis?.() ?? (s.createdAt?.seconds != null ? s.createdAt.seconds*1000 : null);
}
function songTags(s) { return [...new Set((s.mood||[]).map(m=>(m||"").trim()).filter(Boolean))]; }

// 공동 순위: 자기보다 많은 항목 수 + 1 이 limit 이하인 항목을 모두 포함
function rankTop(items, limit = 3) {
  const sorted = items.filter(x=>x.count>0).sort((a,b)=>b.count-a.count || a.label.localeCompare(b.label,"ko"));
  return sorted.map(x=>({...x, rank: 1 + sorted.filter(y=>y.count>x.count).length})).filter(x=>x.rank<=limit);
}
function groupBy(list, keyFn, labelFn) {
  const map = new Map();
  list.forEach(x => {
    const k = keyFn(x); if (!k) return;
    if (!map.has(k)) map.set(k, { key:k, label:labelFn(x), count:0, items:[] });
    const e = map.get(k); e.count++; e.items.push(x);
  });
  return [...map.values()];
}
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  a.forEach((v,k)=>{ na += v*v; if (b.has(k)) dot += v*b.get(k); });
  b.forEach(v=>{ nb += v*v; });
  return na && nb ? dot / Math.sqrt(na*nb) : 0;
}

// 사람끼리 짝지어 닮은 정도 계산 (높은 순)
function pairSims(list, vecOf) {
  const all = [];
  for (let i=0;i<list.length;i++) for (let j=i+1;j<list.length;j++)
    all.push({ a:list[i], b:list[j], sim:cosine(vecOf(list[i]), vecOf(list[j])) });
  return all.sort((x,y)=>y.sim-x.sim);
}
function bestPairs(all) {
  const best = all.length ? all[0].sim : 0;
  return best > 0 ? all.filter(x=>Math.abs(x.sim-best)<1e-9) : [];
}
function modeHour(entries) {
  const hours = Array(24).fill(0);
  entries.forEach(x=>hours[x.h]++);
  return hours.indexOf(Math.max(...hours));
}
function hourLabel(h) {
  if (h < 6) return `새벽 ${h}시`;
  if (h < 12) return `오전 ${h}시`;
  if (h === 12) return "낮 12시";
  if (h < 18) return `오후 ${h-12}시`;
  if (h < 21) return `저녁 ${h-12}시`;
  return `밤 ${h-12}시`;
}
const SLOT_TYPE = { dawn:"새벽형", morning:"아침형", day:"낮형", evening:"저녁형", night:"밤형" };
const SLOT_COLOR = { dawn:"#6A4CFF", morning:"#FFD166", day:"#2EE6C5", evening:"#FF7A5C", night:"#C9B8FF" };

function computeRecap({ allSongs, range, currentMonth, monthThemes, emojiSums, cmtCounts, cmtAuthors = [] }) {
  const year = currentMonth.slice(0,4);
  const songs = allSongs.filter(s => range==="month" ? s.month===currentMonth
    : range==="year" ? (s.month||"").startsWith(year) : true);

  const themeNames = new Set(Object.values(monthThemes||{}).map(t=>(t||"").trim()));
  const isThemeTag = t => /^\d{1,2}월의 테마$/.test(t) || themeNames.has(t);
  const tagsOf = s => songTags(s).filter(t=>!isThemeTag(t));
  const recKey = s => normName(s.recommender);
  const recLabel = s => (s.recommender||"").trim();

  // 가수 / DJ
  const artistGroups = groupBy(songs, s=>normName(s.artist), s=>(s.artist||"").trim());
  const artists = rankTop(artistGroups, 5);
  const djs = rankTop(groupBy(songs, recKey, recLabel), Infinity);

  // 사람별 취향
  const people = groupBy(songs, recKey, recLabel).map(p => {
    const tagMap = new Map();
    p.items.forEach(s => tagsOf(s).forEach(t => tagMap.set(t, (tagMap.get(t)||0)+1)));
    const dist = [...tagMap].map(([label,count])=>({key:label,label,count}))
      .sort((a,b)=>b.count-a.count || a.label.localeCompare(b.label,"ko"));
    const topTags = rankTop(dist);
    const nicknames = topTags.filter(t=>t.rank===1).map(t=>`${t.label} 수집가`);
    return { ...p, tagMap, dist, topTags, nicknames };
  }).sort((a,b)=>b.count-a.count || a.label.localeCompare(b.label,"ko"));
  const tasteMain = people.filter(p=>p.count>=3);
  const tasteRest = people.filter(p=>p.count<3);

  const pairsAll = pairSims(tasteMain.filter(p=>p.tagMap.size>0), p=>p.tagMap);
  const pairs = bestPairs(pairsAll);

  // 누가 어떤 가수를 좋아할까: 사람별로 2곡 이상 추천한 가수 중 1위
  const favArtists = people.map(p => ({
    person:p,
    top:rankTop(groupBy(p.items, s=>normName(s.artist), s=>(s.artist||"").trim()), 1).filter(x=>x.count>=2),
  })).filter(x=>x.top.length);
  // 같이 좋아하는 가수: 두 명 이상이 추천한 가수
  const sharedArtists = artistGroups
    .map(a => ({ ...a, people:[...new Map(a.items.map(s=>[recKey(s), recLabel(s)])).values()] }))
    .filter(a=>a.people.length>=2)
    .sort((a,b)=>b.people.length-a.people.length || b.count-a.count || a.label.localeCompare(b.label,"ko"));

  const tagOwners = new Map();
  people.forEach(p => p.tagMap.forEach((_,t) => tagOwners.set(t, [...(tagOwners.get(t)||[]), p])));
  const uniqueByPerson = new Map();
  tagOwners.forEach((owners, t) => {
    if (owners.length !== 1) return;
    const p = owners[0];
    uniqueByPerson.set(p.key, { person:p, tags:[...(uniqueByPerson.get(p.key)?.tags||[]), t] });
  });
  const uniqueTags = [...uniqueByPerson.values()]
    .map(u=>({...u, tags:u.tags.sort((a,b)=>a.localeCompare(b,"ko"))}))
    .sort((a,b)=>a.person.label.localeCompare(b.person.label,"ko"));

  // 곡 단위 1위 (동점 모두)
  const topSongs = valueFn => {
    const vals = songs.map(s=>({ song:s, value:valueFn(s) }));
    const best = Math.max(0, ...vals.map(v=>v.value));
    return best > 0 ? vals.filter(v=>v.value===best) : [];
  };
  const mostTagged = topSongs(s=>tagsOf(s).length);
  const mostReacted = topSongs(s=>emojiSums[s.id]||0);
  const mostCommented = topSongs(s=>cmtCounts[s.id]||0);

  const popularTags = rankTop(groupBy(songs.flatMap(s=>tagsOf(s).map(t=>({t}))), x=>x.t, x=>x.t));

  const dupes = groupBy(songs, s=>`${normName(s.title)}|${normName(s.artist)}`, s=>s.title)
    .filter(g=>g.count>=2)
    .map(g=>({ ...g, song:g.items[0],
      recommenders:[...new Map(g.items.map(s=>[recKey(s), recLabel(s)])).values()] }))
    .sort((a,b)=>b.count-a.count || a.label.localeCompare(b.label,"ko"));

  // 월별 추가 곡 수 (올해: 1월~이번 달, 전체: 첫 달~이번 달)
  let monthly = [];
  if (range !== "month") {
    const counts = {};
    songs.forEach(s => { if (s.month) counts[s.month] = (counts[s.month]||0)+1; });
    const keys = Object.keys(counts).sort();
    if (keys.length) {
      let m = range==="year" ? `${year}-01` : keys[0];
      const last = keys[keys.length-1] > currentMonth ? keys[keys.length-1] : currentMonth;
      while (m <= last) { monthly.push({ month:m, count:counts[m]||0 }); m = shiftMonth(m,1); }
    }
  }

  // 추가 시각: 노션에서 가져온 time 우선, 아니면 앱에서 추가한 createdAt.
  // 예전 CSV 가져오기는 createdAt이 가져온 시각이라, 몇 초 안에 몰려 저장된 곡은 제외
  const stamps = allSongs.map(createdMs).filter(v=>v!=null).sort((a,b)=>a-b);
  const isBatch = ms => {
    let lo=0, hi=stamps.length-1;
    while (lo<hi) { const mid=(lo+hi)>>1; if (stamps[mid]<ms-3000) lo=mid+1; else hi=mid; }
    let n=0; for (let i=lo;i<stamps.length && stamps[i]<=ms+3000;i++) n++;
    return n >= 2;
  };
  const timed = [];
  songs.forEach(s => {
    let h, m;
    if (typeof s.time==="string" && /^\d{2}:\d{2}$/.test(s.time)) { [h,m] = s.time.split(":").map(Number); }
    else if (!s.imported) {
      const ms = createdMs(s);
      if (ms==null || isBatch(ms)) return;
      const d = new Date(ms); h = d.getHours(); m = d.getMinutes();
    } else return;
    timed.push({ song:s, h, m, slot:slotOf(h) });
  });
  const slotCounts = TIME_SLOTS.map(t=>({ ...t, count:timed.filter(x=>x.slot===t.key).length }));
  const bestSlot = Math.max(...slotCounts.map(x=>x.count));
  // 시간대별 사람 순위 (전원). 1위는 그 시간대에 가장 자주 올린 시각도 같이
  const rankIn = slots => rankTop(groupBy(timed.filter(x=>slots.includes(x.slot)), x=>recKey(x.song), x=>recLabel(x.song)), Infinity)
    .map(x=>({ ...x, peakHour:modeHour(x.items) }));
  const owlRank = rankIn(["night","dawn"]);
  const earlyRank = rankIn(["morning"]);
  const owls = owlRank.filter(x=>x.rank===1);
  const earlyBirds = earlyRank.filter(x=>x.rank===1);

  // 우리들의 시계: 사람별 시간대 분포 (시간 기록 3곡 이상)
  const clock = groupBy(timed, x=>recKey(x.song), x=>recLabel(x.song))
    .filter(p=>p.count>=3)
    .map(p => {
      const slots = TIME_SLOTS.map(t=>({ ...t, count:p.items.filter(x=>x.slot===t.key).length }));
      const best = Math.max(...slots.map(x=>x.count));
      return { ...p, slots, types:slots.filter(x=>x.count===best).map(x=>SLOT_TYPE[x.key]), peakHour:modeHour(p.items),
        vec:new Map(slots.map(x=>[x.key, x.count])) };
    })
    .sort((a,b)=>b.count-a.count || a.label.localeCompare(b.label,"ko"));
  const timePairsAll = pairSims(clock, p=>p.vec);
  const timePairs = bestPairs(timePairsAll);

  // 매달 첫 곡: 날짜가 가장 이른 곡. 같은 날이면 시각으로 가리고, 시각을 모르면 그날 곡 모두 공동
  const minuteOf = new Map(timed.map(x=>[x.song.id, x.h*60+x.m]));
  const firstSongs = groupBy(songs, s=>s.month, s=>s.month).map(g => {
    const minDate = g.items.map(s=>s.date||"").filter(Boolean).sort()[0];
    let cand = minDate ? g.items.filter(s=>s.date===minDate)
      : [...g.items].sort((a,b)=>(createdMs(a)??Infinity)-(createdMs(b)??Infinity)).slice(0,1);
    if (cand.length>1 && cand.every(s=>minuteOf.has(s.id))) {
      const t = Math.min(...cand.map(s=>minuteOf.get(s.id)));
      cand = cand.filter(s=>minuteOf.get(s.id)===t);
    }
    return { month:g.key, songs:cand, tied:cand.length>1 };
  }).sort((a,b)=>a.month.localeCompare(b.month));
  // 한 달에 같은 사람이 공동 첫 곡을 여러 개 올렸어도 1번으로
  const firstRank = rankTop(groupBy(firstSongs.flatMap(f=>[...new Map(f.songs.map(s=>[recKey(s), s])).values()]),
    recKey, recLabel), Infinity);

  // 댓글 수다쟁이 (답글 포함, 이 범위 곡에 단 것만)
  const songIds = new Set(songs.map(s=>s.id));
  const talkers = rankTop(groupBy(cmtAuthors.filter(x=>songIds.has(x.songId)),
    x=>normName(x.nickname), x=>(x.nickname||"").trim()), Infinity);
  const lateList = timed.filter(x=>x.h<=5);
  const lateMax = Math.max(-1, ...lateList.map(x=>x.h*60+x.m));
  const latest = lateList.filter(x=>x.h*60+x.m===lateMax);

  return {
    total: songs.length, artistCount: artistGroups.length, peopleCount: people.length, artists, djs, tasteMain, tasteRest, pairs, uniqueTags,
    mostTagged, mostReacted, mostCommented, popularTags, dupes, monthly,
    timedCount: timed.length, slotCounts, bestSlot, owls, earlyBirds, latest,
    pairsAll, favArtists, sharedArtists, owlRank, earlyRank, clock, timePairs, timePairsAll, talkers, timed, songs, firstSongs, firstRank,
    tagsOf,
  };
}

export default function PlaylistApp() {
  const [songs, setSongs] = useState([]);
  const [monthThemes, setMonthThemes] = useState({});
  const [savedMoods, setSavedMoods] = useState([]);     // Firestore config/moods.list
  const [removedMoods, setRemovedMoods] = useState([]); // 곡에 남아 있어도 목록에서 지운 태그
  const [moodsLoaded, setMoodsLoaded] = useState(false);
  const [songsLoaded, setSongsLoaded] = useState(false);
  const moodSyncRef = useRef("");
  const [selectedMonth, setSelectedMonth] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [playingId, setPlayingId] = useState(null);
  const [playlistMode, setPlaylistMode] = useState(false);
  const [playlistIdx, setPlaylistIdx] = useState(0);
  const [playlistType, setPlaylistType] = useState("month"); // "month"|"all"|"tag"
  const [tagPlayMood, setTagPlayMood] = useState(null);
  const [mixPlay, setMixPlay] = useState(null); // 리와인드 믹스 { title, songs }
  const [showTagPlay, setShowTagPlay] = useState(false);

  const [showAddSong, setShowAddSong] = useState(false);
  const [editSong, setEditSong] = useState(null);
  const [showThemeMgr, setShowThemeMgr] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [notif, setNotif] = useState(null);
  const [csvText, setCsvText] = useState("");

  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [showInstallBtn, setShowInstallBtn] = useState(false);
  const [showIosGuide, setShowIosGuide] = useState(false);

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  const isStandalone = window.navigator.standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;

  const [showArchiveDrop, setShowArchiveDrop] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [commentCounts, setCommentCounts] = useState({});
  const [editingTheme, setEditingTheme] = useState(null);
  const [editingThemeVal, setEditingThemeVal] = useState("");
  const [form, setForm] = useState({title:"",artist:"",youtubeUrl:"",mood:[],recommender:"",comment:"",date:localDateStr()});
  const [previewId, setPreviewId] = useState(null);
  const [inlineTag, setInlineTag] = useState("");
  const [themeForm, setThemeForm] = useState({month:"",theme:""});
  const [newTagInput, setNewTagInput] = useState("");

  // 닉네임
  const [nickname, setNickname] = useState(() => localStorage.getItem("cccc_nickname") || "");
  const [showNicknameSetup, setShowNicknameSetup] = useState(false);
  const [nicknameInput, setNicknameInput] = useState("");
  const [settingsNicknameInput, setSettingsNicknameInput] = useState("");

  // 설정 편집 모드
  const [themeEditMode, setThemeEditMode] = useState(false);
  const [tagEditMode, setTagEditMode] = useState(false);

  // 테마 담당 순서
  const [hostCfg, setHostCfg] = useState({});
  const [hostDraft, setHostDraft] = useState({order:[],baseMonth:"",baseHost:""});
  const [newHostName, setNewHostName] = useState("");

  // 리캡 화면 (홈 위에 덮어서 보여주므로 홈의 스크롤/펼침/재생 상태는 그대로 유지)
  const [view, setView] = useState("home");
  const pendingSongScrollRef = useRef(null);

  const currentMonth = localDateStr().slice(0,7);
  const activeMonth = selectedMonth || currentMonth;
  const months = [...new Set(songs.map(s=>s.month))].sort().reverse();
  const thisMonthSongs = songs.filter(s=>s.month===activeMonth);
  const yearSongs = songs.filter(s=>(s.month||"").startsWith(currentMonth.slice(0,4)));
  const yearSongCount = yearSongs.length;
  const yearPeopleCount = new Set(yearSongs.map(s=>normName(s.recommender)).filter(Boolean)).size;
  const searchResults = (() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return songs.filter(s =>
      s.title.toLowerCase().includes(q) ||
      s.artist.toLowerCase().includes(q) ||
      s.recommender.toLowerCase().includes(q)
    );
  })();

  // 태그 목록 = Firestore 목록 ∪ 곡에서 쓰인 무드 (목록에서 지운 태그는 제외)
  const moods = useMemo(() => {
    const out = [...savedMoods];
    const seen = new Set(out);
    songs.forEach(s => (s.mood||[]).forEach(m => {
      if (m && !seen.has(m) && !removedMoods.includes(m)) { seen.add(m); out.push(m); }
    }));
    return out;
  }, [savedMoods, removedMoods, songs]);

  async function saveMoodList(list, removed = removedMoods) {
    await setDoc(doc(db,"config","moods"),{ list, removed: removed.filter(r=>!list.includes(r)) });
  }

  // 곡에서 새로 발견된 태그를 Firestore 목록에도 한 번만 저장
  useEffect(() => {
    if (!moodsLoaded || !songsLoaded) return;
    const missing = moods.filter(m => !savedMoods.includes(m));
    if (missing.length === 0) return;
    const key = missing.join("|");
    if (moodSyncRef.current === key) return;
    moodSyncRef.current = key;
    saveMoodList(moods).catch(err => console.error("태그 목록 저장 실패:", err));
  }, [moods, savedMoods, moodsLoaded, songsLoaded]);

  const playlistSongs = thisMonthSongs.filter(s=>s.youtubeId&&s.youtubeId.length>5);
  const allPlaylistSongs = songs.filter(s=>s.youtubeId&&s.youtubeId.length>5);
  const tagPlaylistSongs = tagPlayMood
    ? songs.filter(s=>s.youtubeId&&s.youtubeId.length>5&&s.mood.includes(tagPlayMood))
    : [];
  const activeSongs = playlistType==="mix" ? (mixPlay?.songs||[])
    : playlistType==="all" ? allPlaylistSongs
    : playlistType==="tag" ? tagPlaylistSongs
    : playlistSongs;

  // 태그별 곡 수 (곡 데이터 기준)
  const tagCounts = {};
  const tagPlayCounts = {};
  songs.forEach(s => (s.mood||[]).forEach(m => {
    tagCounts[m] = (tagCounts[m]||0) + 1;
    if (s.youtubeId&&s.youtubeId.length>5) tagPlayCounts[m] = (tagPlayCounts[m]||0) + 1;
  }));

  const ytPlayerRef = useRef(null);
  const nextTrackRef = useRef(null);
  const playerWrapRef = useRef(null);
  const currentVideoId = playlistMode && activeSongs.length > 0 ? (activeSongs[playlistIdx]?.youtubeId ?? null) : null;

  useEffect(() => {
    if (!localStorage.getItem("cccc_nickname")) setShowNicknameSetup(true);
  }, []);

  useEffect(() => {
    if (window.__pwaPrompt) {
      setDeferredPrompt(window.__pwaPrompt);
      setShowInstallBtn(true);
      window.__pwaPrompt = null;
    }
    const handler = (e) => { e.preventDefault(); setDeferredPrompt(e); setShowInstallBtn(true); };
    window.addEventListener("beforeinstallprompt", handler);
    window.addEventListener("appinstalled", () => setShowInstallBtn(false));
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);

  async function handleInstall() {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    setDeferredPrompt(null);
    if (outcome === "accepted") setShowInstallBtn(false);
  }

  useEffect(() => {
    const unsubSongs = onSnapshot(collection(db, "songs"), snapshot => {
      const data = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      data.sort((a, b) => {
        const getMs = (s) => s.createdAt?.toMillis?.() ?? (s.createdAt?.seconds ? s.createdAt.seconds * 1000 : null);
        const aMs = getMs(a), bMs = getMs(b);
        if (aMs !== null && bMs !== null) return bMs - aMs;
        if (aMs !== null) return -1;
        if (bMs !== null) return 1;
        return b.date.localeCompare(a.date);
      });
      setSongs(data);
      setSongsLoaded(true);
    });
    const unsubThemes = onSnapshot(doc(db, "config", "monthThemes"), snapshot => {
      setMonthThemes(snapshot.exists() ? snapshot.data() : {});
    });
    const unsubMoods = onSnapshot(doc(db, "config", "moods"), snapshot => {
      if (snapshot.exists()) {
        setSavedMoods(snapshot.data().list || DEFAULT_MOODS);
        setRemovedMoods(snapshot.data().removed || []);
        setMoodsLoaded(true);
      } else {
        setDoc(doc(db, "config", "moods"), { list: DEFAULT_MOODS });
      }
    });
    const unsubHosts = onSnapshot(doc(db, "config", "themeHosts"), snapshot => {
      setHostCfg(snapshot.exists() ? snapshot.data() : {});
    });
    const unsubComments = onSnapshot(collectionGroup(db, "comments"), snapshot => {
      const counts = {};
      snapshot.docs.forEach(d => {
        const songId = d.ref.parent.parent.id;
        counts[songId] = (counts[songId] || 0) + 1 + (d.data().replies?.length || 0);
      });
      setCommentCounts(counts);
    });
    return () => { unsubSongs(); unsubThemes(); unsubMoods(); unsubHosts(); unsubComments(); };
  }, []);

  // 뒤로가기로 리캡 → 홈
  useEffect(() => {
    if (window.history.state?.view === "recap") window.history.replaceState(null, "");
    const onPop = (e) => setView(e.state?.view === "recap" ? "recap" : "home");
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (view !== "recap") return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [view]);

  useEffect(() => {
    if (view !== "home" || !pendingSongScrollRef.current) return;
    const id = pendingSongScrollRef.current;
    pendingSongScrollRef.current = null;
    requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ behavior:"smooth", block:"start" });
    });
  }, [view, expandedId, selectedMonth, playlistMode]);

  function openRecap() {
    window.history.pushState({ view:"recap" }, "");
    setView("recap");
  }
  function closeRecap() {
    if (window.history.state?.view === "recap") window.history.back();
    else setView("home");
  }
  function goToSongFromRecap(song) {
    setSelectedMonth(song.month === currentMonth ? null : song.month);
    setExpandedId(song.id);
    pendingSongScrollRef.current = `song-${song.id}`;
    closeRecap();
  }
  // 리와인드의 테마별 플레이리스트 → 그 달로 이동해서 연속재생
  function playThemeFromRecap(month) {
    setSelectedMonth(month === currentMonth ? null : month);
    setPlaylistType("month"); setPlaylistIdx(0); setPlaylistMode(true); setShowTagPlay(false);
    pendingSongScrollRef.current = "playlist-player";
    closeRecap();
  }
  function playMixFromRecap(mix) {
    setMixPlay(mix);
    setPlaylistType("mix"); setPlaylistIdx(0); setPlaylistMode(true); setShowTagPlay(false);
    pendingSongScrollRef.current = "playlist-player";
    closeRecap();
  }

  useEffect(()=>{ setPreviewId(form.youtubeUrl?extractYoutubeId(form.youtubeUrl):null); },[form.youtubeUrl]);

  useEffect(() => { nextTrackRef.current = nextTrack; });

  useEffect(() => {
    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);
    }
  }, []);

  useEffect(() => {
    if (!currentVideoId) {
      if (ytPlayerRef.current) {
        try { ytPlayerRef.current.destroy(); } catch (e) {}
        ytPlayerRef.current = null;
      }
      return;
    }
    if (!playerWrapRef.current) return;

    // 기존 플레이어 완전 제거 후 새 마운트 포인트 생성
    if (ytPlayerRef.current) {
      try { ytPlayerRef.current.destroy(); } catch (e) {}
      ytPlayerRef.current = null;
    }
    playerWrapRef.current.innerHTML = '';
    const el = document.createElement('div');
    playerWrapRef.current.appendChild(el);

    function createPlayer() {
      ytPlayerRef.current = new window.YT.Player(el, {
        videoId: currentVideoId,
        playerVars: { autoplay: 1, rel: 0 },
        events: {
          onReady: (ev) => {
            const iframe = ev.target.getIframe();
            iframe.style.width = '100%';
            iframe.style.height = '100%';
            iframe.style.border = 'none';
          },
          onStateChange: (event) => {
            if (event.data === window.YT.PlayerState.ENDED) nextTrackRef.current?.();
          }
        }
      });
    }

    if (window.YT?.Player) {
      createPlayer();
    } else {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (typeof prev === 'function') prev(); createPlayer(); };
    }
  }, [currentVideoId]);

  function toast(msg){ setNotif(msg); setTimeout(()=>setNotif(null),2500); }

  function saveNickname(val) {
    const trimmed = val.trim();
    if (!trimmed) return;
    localStorage.setItem("cccc_nickname", trimmed);
    setNickname(trimmed);
  }

  function handleNicknameSetup() {
    if (!nicknameInput.trim()) { toast("닉네임을 입력해주세요!"); return; }
    saveNickname(nicknameInput);
    setShowNicknameSetup(false);
    toast(`👋 환영해요, ${nicknameInput.trim()}님!`);
  }

  function openAddSong() {
    const stored = localStorage.getItem("cccc_nickname") || "";
    setForm({title:"",artist:"",youtubeUrl:"",mood:[],recommender:stored,comment:"",date:localDateStr()});
    setInlineTag("");
    setShowAddSong(true);
  }

  async function handleAddSong() {
    if(!form.title||!form.artist||!form.recommender){ toast("제목, 가수, 추천인은 필수예요!"); return; }
    const youtubeId=extractYoutubeId(form.youtubeUrl)||"";
    const date=form.date||localDateStr();
    await addDoc(collection(db,"songs"),{title:form.title,artist:form.artist,youtubeId,mood:form.mood,recommender:form.recommender,comment:form.comment,date,month:date.slice(0,7),createdAt:serverTimestamp()});
    setForm({title:"",artist:"",youtubeUrl:"",mood:[],recommender:"",comment:"",date:localDateStr()});
    setInlineTag(""); setShowAddSong(false); toast("🎵 곡이 추가됐어요!");
  }

  function toggleFormMood(m){ setForm(f=>({...f,mood:f.mood.includes(m)?f.mood.filter(x=>x!==m):[...f.mood,m]})); }

  async function addInlineTag(){
    const tag=inlineTag.trim(); if(!tag) return;
    if(!moods.includes(tag)){
      await saveMoodList([...moods,tag]);
    }
    if(!form.mood.includes(tag)) setForm(f=>({...f,mood:[...f.mood,tag]}));
    setInlineTag("");
  }

  function startPlaylist(){
    if(playlistSongs.length===0){ toast("재생할 곡이 없어요!"); return; }
    setPlaylistType("month"); setPlaylistMode(true); setPlaylistIdx(0); setShowTagPlay(false);
  }
  function startPlaylistAll(){
    if(allPlaylistSongs.length===0){ toast("재생할 곡이 없어요!"); return; }
    setPlaylistType("all"); setPlaylistMode(true); setPlaylistIdx(0); setShowTagPlay(false);
  }
  function startTagPlaylist(tag){
    const tagged = songs.filter(s=>s.youtubeId&&s.youtubeId.length>5&&s.mood.includes(tag));
    if(tagged.length===0){ toast("재생할 곡이 없어요!"); return; }
    setTagPlayMood(tag);
    setPlaylistType("tag"); setPlaylistMode(true); setPlaylistIdx(0); setShowTagPlay(false);
  }

  function nextTrack(){ if(playlistIdx<activeSongs.length-1) setPlaylistIdx(i=>i+1); else { setPlaylistMode(false); toast("🎵 플레이리스트 재생 완료!"); } }
  function prevTrack(){ if(playlistIdx>0) setPlaylistIdx(i=>i-1); }
  function stopPlaylist(){ setPlaylistMode(false); setPlaylistType("month"); }

  function exportCSV(){
    const header="제목,가수,유튜브ID,무드,추천인,코멘트,날짜,연월";
    const rows=thisMonthSongs.map(s=>[
      `"${s.title}"`,`"${s.artist}"`,s.youtubeId,
      `"${s.mood.join("|")}"`,`"${s.recommender}"`,`"${s.comment}"`,s.date,s.month
    ].join(","));
    return [header,...rows].join("\n");
  }
  function exportText(){
    return `${getMonthLabel(activeMonth)} ${monthThemes[activeMonth]||"플레이리스트"}\n`
      +"─".repeat(30)+"\n"
      +thisMonthSongs.map((s,i)=>`${String(i+1).padStart(2,"0")}. ${s.title} - ${s.artist}\n    추천: ${s.recommender} | ${s.mood.join(" ")}\n    ${s.youtubeId?"https://youtu.be/"+s.youtubeId:""}`).join("\n\n");
  }
  function exportLinks(){
    return thisMonthSongs.filter(s=>s.youtubeId).map((s,i)=>`${i+1}. ${s.title} - ${s.artist}\nhttps://youtu.be/${s.youtubeId}`).join("\n\n");
  }
  function copyToClipboard(text){ navigator.clipboard.writeText(text).then(()=>toast("📋 클립보드에 복사됐어요!")); }
  function downloadCSV(){
    const csv=exportCSV();
    const blob=new Blob(["﻿"+csv],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a"); a.href=url;
    a.download=`춘천춘천_${activeMonth}.csv`; a.click();
    URL.revokeObjectURL(url); toast("⬇️ CSV 다운로드 완료!");
  }

  function parseNotionCSVLine(line) {
    const cols = []; let cur = ""; let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { inQ = !inQ; }
      else if (ch === ',' && !inQ) { cols.push(cur.trim().replace(/^"|"$/g,"")); cur = ""; }
      else { cur += ch; }
    }
    cols.push(cur.trim().replace(/^"|"$/g,""));
    return cols;
  }
  function parseNotionDate(raw) {
    const m = raw.match(/(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/);
    if (m) {
      const y=m[1], mo=String(m[2]).padStart(2,"0"), d=String(m[3]).padStart(2,"0");
      return `${y}-${mo}-${d}`;
    }
    const iso = raw.match(/\d{4}-\d{2}-\d{2}/);
    if (iso) return iso[0];
    return localDateStr();
  }
  // 날짜 뒤의 시간 ("오후 10:26", "10:26 PM", "22:26") → "HH:MM" (24시간제), 없으면 null
  function parseNotionTime(raw) {
    let h, m;
    const ko = raw.match(/(오전|오후)\s*(\d{1,2}):(\d{2})/);
    const en = raw.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    const plain = raw.match(/(\d{1,2}):(\d{2})/);
    if (ko) { h = (+ko[2]) % 12 + (ko[1]==="오후" ? 12 : 0); m = +ko[3]; }
    else if (en) { h = (+en[1]) % 12 + (en[3].toUpperCase()==="PM" ? 12 : 0); m = +en[2]; }
    else if (plain) { h = +plain[1]; m = +plain[2]; }
    else return null;
    if (h > 23 || m > 59) return null;
    return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`;
  }
  async function handleImportCSV() {
    console.log("버튼 클릭됨");
    console.log("1. csvText:", csvText.slice(0,100));
    if (!csvText.trim()) { toast("CSV 내용을 붙여넣어 주세요!"); return; }
    const cleaned = csvText.replace(/^﻿/,"").trim();
    const lines = cleaned.split(/\r?\n/);
    console.log("2. lines:", lines.length, "/ header:", lines[0]?.slice(0,80));
    const header = parseNotionCSVLine(lines[0]);
    console.log("3. header 파싱 결과:", header);
    const fi = (keywords) => header.findIndex(h => keywords.some(k => h.includes(k)));
    const titleIdx   = fi(["제목","title","노래"]);
    const artistIdx  = fi(["가수","artist"]);
    const dateIdx    = fi(["날짜","date"]);
    const moodIdx    = fi(["무드","mood","태그","상황"]);
    const recIdx     = fi(["추천한","추천","recommender"]);
    const commentIdx = fi(["한 줄","코멘트","comment"]);
    const ytIdx      = fi(["youtube","유튜브","링크","url"]);
    console.log("4. 열 인덱스:", { titleIdx, artistIdx, dateIdx, moodIdx, recIdx, commentIdx, ytIdx });
    if (titleIdx === -1) { toast("'제목' 열을 찾지 못했어요!"); return; }
    const DUMMY_KEYWORDS = ["여기부터 입력","입력해주세요","테스트","test"];
    const newMoods = new Set();
    const imported = [];
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const cols = parseNotionCSVLine(lines[i]);
      const title = cols[titleIdx] || "";
      if (!title) continue;
      if (DUMMY_KEYWORDS.some(k => title.includes(k))) continue;
      const rawDate = dateIdx >= 0 ? cols[dateIdx] || "" : "";
      const date    = parseNotionDate(rawDate);
      const time    = parseNotionTime(rawDate);
      const month   = date.slice(0, 7);
      const moodRaw = moodIdx >= 0 ? cols[moodIdx] || "" : "";
      const mood    = moodRaw ? moodRaw.split(/[,|]/).map(m=>m.trim()).filter(Boolean) : [];
      mood.forEach(m => newMoods.add(m));
      const rawUrl   = ytIdx >= 0 ? cols[ytIdx] || "" : "";
      const youtubeId = extractYoutubeId(rawUrl) || "";
      imported.push({
        id: "imp_" + Date.now() + "_" + i,
        title,
        artist:      artistIdx  >= 0 ? cols[artistIdx]  || "" : "",
        youtubeId,
        mood,
        recommender: recIdx     >= 0 ? cols[recIdx]     || "" : "",
        comment:     commentIdx >= 0 ? cols[commentIdx] || "" : "",
        date, month,
        ...(time ? {time} : {}),
        imported: true, // createdAt은 가져온 시각이라 추가 시각 통계에서 제외
      });
    }
    console.log("5. imported:", imported.length, "곡 / 첫 번째:", imported[0]);
    if (imported.length === 0) { toast("가져올 수 있는 데이터가 없어요 😢"); return; }
    try {
      if (newMoods.size > 0) {
        const next = [...moods];
        newMoods.forEach(m => { if (!next.includes(m)) next.push(m); });
        console.log("6. 새 태그 저장 시도:", [...newMoods]);
        await saveMoodList(next);
        console.log("6. 새 태그 저장 완료");
      }
      const themeMap = {};
      imported.forEach(s => {
        s.mood.forEach(tag => {
          const tm = tag.match(/^(\d{1,2})월의 테마$/);
          if (tm) {
            const mo = String(tm[1]).padStart(2,"0");
            const key = s.month.slice(0,4) + "-" + mo;
            themeMap[key] = tag;
          }
        });
      });
      if (Object.keys(themeMap).length > 0) {
        console.log("7. 월별 테마 저장 시도:", themeMap);
        await setDoc(doc(db,"config","monthThemes"),{...monthThemes,...themeMap});
        console.log("7. 월별 테마 저장 완료");
      }
      console.log("8. Firestore addDoc 시작...");
      await Promise.all(imported.map(({id, ...songData}) => addDoc(collection(db,"songs"), {...songData, createdAt: serverTimestamp()})));
      console.log("9. Firestore 저장 완료!");
      setCsvText(""); setShowImport(false);
      toast(`✅ ${imported.length}곡 가져오기 완료!`);
    } catch(e) {
      console.error("❌ Firestore 오류:", e.code, e.message);
      toast(`❌ 저장 실패 (${e.code}): ${e.message}`);
    }
  }

  async function saveEditTheme(m) {
    if (!editingThemeVal.trim()) return;
    await setDoc(doc(db,"config","monthThemes"),{...monthThemes,[m]:editingThemeVal.trim()});
    setEditingTheme(null); toast("✅ 테마 수정됨!");
  }
  async function saveTheme() {
    if (!themeForm.month || !themeForm.theme) { toast("연월과 테마명을 입력해주세요!"); return; }
    const next={...monthThemes,[themeForm.month]:themeForm.theme};
    await setDoc(doc(db,"config","monthThemes"),next);
    toast(`✅ ${getMonthLabel(themeForm.month)} 테마 저장됨!`);
    setThemeForm({month:"",theme:""});
  }
  function toggleThemeEdit() {
    if (!themeEditMode) {
      setHostDraft({
        order: [...(hostCfg.order||[])],
        baseMonth: hostCfg.baseMonth || currentMonth,
        baseHost: hostCfg.baseHost || hostCfg.order?.[0] || "",
      });
      setNewHostName("");
    }
    setThemeEditMode(v=>!v);
  }
  function addHostName() {
    const name = newHostName.trim(); if (!name) return;
    if (hostDraft.order.some(x=>normName(x)===normName(name))) { toast("이미 있는 이름이에요!"); return; }
    setHostDraft(d=>({...d, order:[...d.order,name], baseHost: d.baseHost || name}));
    setNewHostName("");
  }
  function moveHost(i, dir) {
    setHostDraft(d=>{
      const j=i+dir; if (j<0||j>=d.order.length) return d;
      const order=[...d.order]; [order[i],order[j]]=[order[j],order[i]];
      return {...d, order};
    });
  }
  function removeHost(i) {
    setHostDraft(d=>{
      const order=d.order.filter((_,k)=>k!==i);
      const baseHost=order.some(x=>normName(x)===normName(d.baseHost)) ? d.baseHost : (order[0]||"");
      return {...d, order, baseHost};
    });
  }
  async function saveHostOrder() {
    const {order, baseMonth, baseHost} = hostDraft;
    if (order.length>0 && (!baseMonth || !baseHost)) { toast("기준 연월과 담당자를 골라주세요!"); return; }
    // 사람 목록이 바뀌면 지난 달 담당자는 이전 계산값으로 고정해서 과거 기록이 바뀌지 않게
    const overrides = {...(hostCfg.overrides||{})};
    const orderChanged = (hostCfg.order||[]).join("\n") !== order.join("\n");
    if (orderChanged && isHostConfigured(hostCfg)) {
      const pastMonths = new Set([...months, ...Object.keys(monthThemes)]);
      pastMonths.forEach(m => {
        if (m < currentMonth && !overrides[m]) {
          const h = rotationHost(hostCfg, m);
          if (h) overrides[m] = h;
        }
      });
    }
    await setDoc(doc(db,"config","themeHosts"),{order, baseMonth, baseHost, overrides});
    toast("✅ 테마 담당 순서 저장됨!");
  }
  async function setMonthHost(m, name) {
    const overrides = {...(hostCfg.overrides||{})};
    if (name) overrides[m] = name; else delete overrides[m];
    await setDoc(doc(db,"config","themeHosts"),{...hostCfg, overrides});
  }
  async function addGlobalTag(){
    const tag=newTagInput.trim(); if(!tag) return;
    if(moods.includes(tag)){ toast("이미 있는 태그예요!"); return; }
    await saveMoodList([...moods,tag]);
    setNewTagInput(""); toast(`✅ "${tag}" 태그 추가됨!`);
  }
  async function deleteGlobalTag(tag){
    const used = tagCounts[tag] || 0;
    if (used > 0 && !window.confirm(`${used}곡에서 사용 중이에요. 정말 목록에서 지울까요?`)) return;
    // 곡에 적힌 무드는 그대로 두고, 자동 합치기로 다시 생기지 않게 removed에 기록
    await saveMoodList(moods.filter(x=>x!==tag), used > 0 ? [...removedMoods, tag] : removedMoods);
  }
  async function handleDelete(id){
    if(!window.confirm("이 곡을 삭제할까요?")) return;
    await deleteDoc(doc(db,"songs",id));
    setExpandedId(null);
    toast("🗑️ 삭제됐어요!");
  }
  function openEdit(song){
    setEditSong({...song, youtubeUrl: song.youtubeId ? `https://youtu.be/${song.youtubeId}` : ""});
  }
  async function handleEditSave(){
    if(!editSong.title||!editSong.artist||!editSong.recommender){ toast("제목, 가수, 추천인은 필수예요!"); return; }
    const youtubeId = extractYoutubeId(editSong.youtubeUrl)||editSong.youtubeId||"";
    const {id, youtubeUrl, ...rest} = editSong;
    const month = (rest.date||"").slice(0,7)||rest.month;
    await updateDoc(doc(db,"songs",id),{...rest,youtubeId,month});
    setEditSong(null);
    toast("✅ 수정됐어요!");
  }
  function toggleEditMood(m){
    setEditSong(f=>({...f, mood: f.mood.includes(m)?f.mood.filter(x=>x!==m):[...f.mood,m]}));
  }

  return (
    <div style={s.root}>

      {/* 닉네임 초기 설정 */}
      {showNicknameSetup && (
        <Modal onClose={()=>setShowNicknameSetup(false)}>
          <h2 style={s.modalTitle}>👋 환영해요!</h2>
          <p style={{fontSize:14,color:C.sub,marginBottom:4}}>춘천춘천 플레이리스트에 오신 걸 환영해요.</p>
          <p style={{fontSize:13,color:C.sub,marginBottom:16}}>곡 추가할 때 쓸 닉네임을 입력해주세요.<br/>지금 건너뛰고 나중에 설정에서 바꿔도 돼요.</p>
          <FL>닉네임</FL>
          <input style={s.input} placeholder="예: 춘천이"
            value={nicknameInput} onChange={e=>setNicknameInput(e.target.value)}
            onKeyDown={e=>e.key==="Enter"&&handleNicknameSetup()} autoFocus/>
          <div style={s.modalBtns}>
            <button style={s.cancelBtn} onClick={()=>setShowNicknameSetup(false)}>나중에</button>
            <button style={s.submitBtn} onClick={handleNicknameSetup}>시작하기 🎵</button>
          </div>
        </Modal>
      )}

      {/* 헤더 */}
      <header style={s.header}>
        <div style={s.headerInner}>
          <button style={s.logoBtn} onClick={()=>setSelectedMonth(null)}>
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 8v8M12 6v12M15 9v6M6 10v4M18 10v4" stroke="#5C7A3E" strokeWidth="2" strokeLinecap="round"/>
            </svg>
            <div>
              <div style={s.logoTitle}>춘천춘천</div>
              <div style={s.logoSub}>플레이리스트</div>
            </div>
          </button>
          <div style={{display:"flex",gap:8,alignItems:"center"}}>
            {!isStandalone && showInstallBtn && (
              <button style={s.installBtn} onClick={handleInstall}>📲 설치</button>
            )}
            {!isStandalone && isIOS && (
              <button style={s.installBtn} onClick={()=>setShowIosGuide(true)}>📲 설치</button>
            )}
            <button style={s.mgmtBtn} onClick={()=>setShowThemeMgr(true)}>⚙️ 설정</button>
            <button style={s.addBtn} onClick={openAddSong}>+ 곡 추가</button>
          </div>
        </div>
      </header>

      <main style={s.main}>

        {/* 히어로 배너 (곡 수 배지 제거) */}
        <div style={s.hero}>
          <div style={s.heroLeft}>
            <span style={s.heroMonth}>{getMonthLabel(activeMonth)}</span>
            {isHostConfigured(hostCfg)&&(
              <div style={s.heroHost}>
                <div>테마 담당 <b style={{color:C.accent}}>{hostFor(hostCfg,activeMonth)}</b></div>
                {activeMonth===currentMonth&&(
                  <div style={{opacity:0.8}}>다음 달은 {hostFor(hostCfg,shiftMonth(currentMonth,1))}</div>
                )}
              </div>
            )}
            <h1 style={s.heroTitle}>{monthThemes[activeMonth]||"이달의 플레이리스트"}</h1>
            {selectedMonth&&(
              <button style={s.backBtn} onClick={()=>setSelectedMonth(null)}>← 이번 달로</button>
            )}
          </div>
        </div>

        {/* 재생 바 */}
        <div style={s.playbar}>
          <div style={{fontSize:11,color:C.sub,fontWeight:600,marginBottom:8,letterSpacing:0.3}}>🎶 연속재생</div>
          <div style={{display:"flex",gap:6,width:"100%"}}>
            <button
              style={{...s.playbarBtn,...(playlistMode&&playlistType==="month"?s.playbarBtnActive:{})}}
              onClick={startPlaylist}>
              <span>▶ 이번 달</span>
              <span style={s.playbarCount}>{playlistSongs.length}곡</span>
            </button>
            <button
              style={{...s.playbarBtn,...(playlistMode&&playlistType==="all"?s.playbarBtnActive:{})}}
              onClick={startPlaylistAll}>
              <span>▶ 전체</span>
              <span style={s.playbarCount}>{allPlaylistSongs.length}곡</span>
            </button>
            <button
              style={{...s.playbarBtn,...(showTagPlay||playlistType==="tag"?s.playbarBtnActive:{})}}
              onClick={()=>setShowTagPlay(v=>!v)}>
              <span>🏷️ 태그</span>
              <span style={s.playbarCount}>선택</span>
            </button>
          </div>
          {showTagPlay && (
            <div style={{width:"100%",marginTop:10,paddingTop:10,borderTop:`1px solid ${C.border}`}}>
              <div style={{display:"flex",flexWrap:"wrap",gap:7}}>
                {moods.filter(m=>tagPlayCounts[m]>0).map(m=>(
                  <button key={m}
                    style={{...tagStyle(m,moods), cursor:"pointer", padding:"6px 13px", fontSize:13,
                      outline: playlistMode&&playlistType==="tag"&&tagPlayMood===m?`2px solid ${tagColor(m,moods)}`:"none",
                      outlineOffset:2}}
                    onClick={()=>startTagPlaylist(m)}>
                    {m} <span style={{fontWeight:500,opacity:0.75}}>{tagPlayCounts[m]}</span>
                  </button>
                ))}
              </div>
              <button style={{...s.cancelBtn,marginTop:10,padding:"6px 14px",fontSize:12,width:"auto",display:"inline-block"}}
                onClick={()=>setShowTagPlay(false)}>접기</button>
            </div>
          )}
        </div>

        {/* 연속재생 플레이어 */}
        {playlistMode && activeSongs.length>0 && (
          <div id="playlist-player" style={{...s.playerCard,scrollMarginTop:72}}>
            <div style={s.playerHeader}>
              <div>
                <div style={s.playerTitle}>🎵 {activeSongs[playlistIdx].title}</div>
                <div style={s.playerArtist}>🎤 {activeSongs[playlistIdx].artist} · {activeSongs[playlistIdx].recommender}
                  {playlistType==="all"&&<span style={{marginLeft:6,fontSize:11,color:C.accent,fontWeight:700}}>전체재생</span>}
                  {playlistType==="tag"&&<span style={{marginLeft:6,fontSize:11,color:C.accent,fontWeight:700}}>#{tagPlayMood}</span>}
                  {playlistType==="mix"&&<span style={{marginLeft:6,fontSize:11,color:C.accent,fontWeight:700}}>{mixPlay?.title}</span>}
                </div>
              </div>
              <button style={s.playerClose} onClick={stopPlaylist}>✕</button>
            </div>
            <div style={s.playerWrap} ref={playerWrapRef}/>
            <div style={s.playerControls}>
              <button style={s.playerNavBtn} onClick={prevTrack} disabled={playlistIdx===0}>⏮ 이전</button>
              <span style={s.playerCounter}>{playlistIdx+1} / {activeSongs.length}</span>
              <button style={s.playerNavBtn} onClick={nextTrack}>
                {playlistIdx===activeSongs.length-1?"⏹ 종료":"다음 ⏭"}
              </button>
            </div>
          </div>
        )}

        {/* 곡 목록 (무드 필터 제거 — 전월 포함 thisMonthSongs 표시) */}
        <div style={s.list}>
          {thisMonthSongs.length===0&&(
            <div style={s.empty}><div style={{fontSize:40}}>🎶</div><div style={{marginTop:10}}>아직 곡이 없어요</div></div>
          )}
          {thisMonthSongs.map((song,i)=>(
            <SongRow key={song.id} song={song} index={i+1} moods={moods}
              expanded={expandedId===song.id} playing={playingId===song.id}
              commentCount={commentCounts[song.id]||0}
              onToggle={()=>{setExpandedId(expandedId===song.id?null:song.id); if(playingId===song.id)setPlayingId(null);}}
              onPlay={()=>setPlayingId(playingId===song.id?null:song.id)}
              onEdit={openEdit} onDelete={handleDelete}/>
          ))}
        </div>

        {/* 돌아보기: 리캡 + 아카이브 드롭다운 + 검색 */}
        <section style={s.archive}>
          <div style={s.groupLabel}>돌아보기</div>
          <button style={s.recapCard} onClick={openRecap}>
            <span style={{...s.recapBlob,background:"#7C5CFF",top:-60,left:-50}}/>
            <span style={{...s.recapBlob,background:"#2EE6C5",top:-70,right:-60,width:200}}/>
            <span style={{...s.recapBlob,background:"#FF6A5C",bottom:-90,right:40,width:180}}/>
            <span style={s.recapGrain}/>
            <span style={{position:"relative",display:"block"}}>
              <span style={{display:"block",fontSize:13,fontWeight:900,color:"#CDF564",letterSpacing:1}}>{currentMonth.slice(0,4)}</span>
              <span style={{display:"block",fontSize:24,fontWeight:900,color:"#fff",marginTop:2,letterSpacing:-0.5}}>춘천춘천 {RECAP_NAME}</span>
              <span style={{display:"block",fontSize:13,color:"rgba(255,255,255,0.75)",marginTop:6}}>
                {currentMonth.endsWith("-12") ? `✦ 올해의 ${RECAP_NAME}가 열렸어요` : "우리가 함께 들은 한 해를 되감아 봐요"}
              </span>
              <span style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginTop:18,gap:10}}>
                <span style={{fontSize:13,fontWeight:700,color:"rgba(255,255,255,0.85)"}}>{yearSongCount}곡 · {yearPeopleCount}명</span>
                <span style={s.recapOpen}>열어보기 →</span>
              </span>
            </span>
          </button>

          {months.filter(m=>m!==currentMonth).length>0&&(
            <>
              <div style={{display:"flex",alignItems:"center",gap:10}}>
                <h2 style={{...s.sectionTitle,marginBottom:0}}>📦 지난 플레이리스트</h2>
                <button style={s.archiveDropBtn} onClick={()=>setShowArchiveDrop(v=>!v)}>
                  {selectedMonth?getMonthShort(selectedMonth):"월 선택"} {showArchiveDrop?"▲":"▼"}
                </button>
              </div>
              {showArchiveDrop&&(
                <div style={s.archiveDropList}>
                  {months.filter(m=>m!==currentMonth).map(m=>{
                    const cnt=songs.filter(s=>s.month===m).length;
                    const active=selectedMonth===m;
                    return (
                      <button key={m} style={{...s.archiveDropItem,...(active?s.archiveDropItemActive:{})}}
                        onClick={()=>{setSelectedMonth(active?null:m);setShowArchiveDrop(false);window.scrollTo({top:0,behavior:"smooth"});}}>
                        <span style={{...s.archiveDropMonth,color:active?"#fff":C.text}}>{getMonthShort(m)}</span>
                        <span style={{...s.archiveDropTheme,color:active?C.accentBg:C.accent}}>{monthThemes[m]||""}</span>
                        <span style={{fontSize:12,color:active?"rgba(255,255,255,0.7)":C.sub,flexShrink:0}}>{cnt}곡</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* 검색 */}
          <div style={s.searchBox}>
            <span style={s.searchIcon}>🔍</span>
            <input style={s.searchInput} placeholder="제목, 가수, 추천인으로 검색"
              value={searchQuery} onChange={e=>setSearchQuery(e.target.value)}/>
            {searchQuery&&(
              <button style={s.searchClearBtn} onClick={()=>setSearchQuery("")}>✕</button>
            )}
          </div>
          {searchQuery.trim()&&(
            <div style={{...s.list,marginTop:12}}>
              {searchResults.length===0&&(
                <div style={s.empty}><div style={{fontSize:32}}>🔍</div><div style={{marginTop:8}}>검색 결과가 없어요</div></div>
              )}
              {searchResults.map((song,i)=>(
                <SongRow key={song.id} song={song} index={i+1} moods={moods}
                  expanded={expandedId===song.id} playing={playingId===song.id}
                  commentCount={commentCounts[song.id]||0}
                  onToggle={()=>{setExpandedId(expandedId===song.id?null:song.id); if(playingId===song.id)setPlayingId(null);}}
                  onPlay={()=>setPlayingId(playingId===song.id?null:song.id)}
                  onEdit={openEdit} onDelete={handleDelete}/>
              ))}
            </div>
          )}
        </section>
      </main>

      {/* 곡 추가 모달 */}
      {showAddSong&&(
        <Modal onClose={()=>setShowAddSong(false)}>
          <h2 style={s.modalTitle}>🎵 새 곡 추가</h2>
          <FL>유튜브 링크</FL>
          <input style={s.input} placeholder="https://youtube.com/watch?v=..."
            value={form.youtubeUrl} onChange={e=>setForm(f=>({...f,youtubeUrl:e.target.value}))}/>
          {previewId&&(
            <div style={{display:"flex",alignItems:"center",gap:10,marginTop:8}}>
              <img src={`https://img.youtube.com/vi/${previewId}/mqdefault.jpg`}
                style={{width:80,height:45,objectFit:"cover",borderRadius:6}} alt="preview"/>
              <span style={{fontSize:13,color:"#4CAF50",fontWeight:700}}>✅ 썸네일 확인됨</span>
            </div>
          )}
          <FL>곡 제목 *</FL>
          <input style={s.input} placeholder="곡 제목" value={form.title} onChange={e=>setForm(f=>({...f,title:e.target.value}))}/>
          <FL>가수 *</FL>
          <input style={s.input} placeholder="아티스트명" value={form.artist} onChange={e=>setForm(f=>({...f,artist:e.target.value}))}/>
          <FL>추천인 *</FL>
          <input style={s.input} placeholder="내 닉네임" value={form.recommender} onChange={e=>setForm(f=>({...f,recommender:e.target.value}))}/>
          <FL>날짜</FL>
          <input style={s.input} type="date" value={form.date} onChange={e=>setForm(f=>({...f,date:e.target.value}))}/>
          <FL>무드 태그</FL>
          <div style={s.chipRow}>
            {moods.map(m=>(
              <button key={m} style={{...s.chip,...(form.mood.includes(m)?s.chipActive:{})}}
                onClick={()=>toggleFormMood(m)}>
                <span style={{...s.chipDot,background:tagColor(m,moods)}}/>{m}
              </button>
            ))}
          </div>
          <div style={s.inlineTagRow}>
            <input style={{...s.input,flex:1,fontSize:13}} placeholder="새 태그 직접 입력 후 Enter"
              value={inlineTag} onChange={e=>setInlineTag(e.target.value)}
              onKeyDown={e=>e.key==="Enter"&&addInlineTag()}/>
            <button style={s.inlineTagBtn} onClick={addInlineTag}>+ 추가</button>
          </div>
          {form.mood.length>0&&(
            <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8,alignItems:"center"}}>
              <span style={{fontSize:12,color:C.sub}}>선택됨:</span>
              {form.mood.map(m=><span key={m} style={tagStyle(m,moods)}>{m}</span>)}
            </div>
          )}
          <FL>한 줄 코멘트</FL>
          <textarea style={s.textarea} placeholder="이 곡을 추천하는 이유!"
            value={form.comment} onChange={e=>setForm(f=>({...f,comment:e.target.value}))}/>
          <div style={s.modalBtns}>
            <button style={s.cancelBtn} onClick={()=>setShowAddSong(false)}>취소</button>
            <button style={s.submitBtn} onClick={handleAddSong}>추가하기 🎵</button>
          </div>
        </Modal>
      )}

      {/* 내보내기 모달 */}
      {showExport&&(
        <Modal onClose={()=>setShowExport(false)}>
          <h2 style={{...s.modalTitle,color:C.accent}}>⬆ 내보내기</h2>
          <p style={{fontSize:13,color:C.sub,marginBottom:16}}>{getMonthLabel(activeMonth)} · {thisMonthSongs.length}곡</p>
          <div style={s.exportGrid}>
            <ExportCard icon="📊" title="CSV 다운로드" desc="엑셀·노션에 바로 붙여넣기" color={C.accent} onClick={downloadCSV}/>
            <ExportCard icon="📋" title="텍스트 복사" desc="단톡방·메모 공유용" color={C.sub} onClick={()=>copyToClipboard(exportText())}/>
            <ExportCard icon="🔗" title="링크 목록 복사" desc="유튜브 링크만 모아서" color={C.text} onClick={()=>copyToClipboard(exportLinks())}/>
          </div>
          <div style={{marginTop:16,background:C.accentBg,borderRadius:12,padding:14}}>
            <div style={{fontSize:12,color:C.accent,fontWeight:700,marginBottom:8}}>미리보기</div>
            <pre style={{fontSize:11,color:C.sub,overflow:"auto",maxHeight:120,margin:0,whiteSpace:"pre-wrap"}}>
              {exportText().slice(0,300)}{exportText().length>300?"...":""}
            </pre>
          </div>
          <button style={{...s.cancelBtn,marginTop:14,width:"100%"}} onClick={()=>setShowExport(false)}>닫기</button>
        </Modal>
      )}

      {/* 가져오기 모달 */}
      {showImport&&(
        <Modal onClose={()=>setShowImport(false)}>
          <h2 style={{...s.modalTitle,color:C.accent}}>⬇ 노션 CSV 가져오기</h2>
          <div style={s.importGuide}>
            <p style={{fontWeight:700,fontSize:14,marginBottom:8}}>📌 노션에서 내보내는 방법</p>
            <ol style={{fontSize:13,color:C.sub,lineHeight:2,paddingLeft:18,margin:0}}>
              <li>노션 플레이리스트 DB 열기</li>
              <li>우측 상단 <b>···</b> → <b>내보내기</b></li>
              <li>형식: <b>CSV</b> 선택 후 다운로드</li>
              <li>파일 열어서 전체 복사 (Ctrl+A → Ctrl+C)</li>
              <li>아래에 붙여넣기</li>
            </ol>
          </div>
          <FL>CSV 내용 붙여넣기</FL>
          <textarea style={{...s.textarea,minHeight:140,fontFamily:"monospace",fontSize:12}}
            placeholder={"제목,가수,유튜브 링크,무드,추천한 사람,한 줄 코멘트,날짜\nSELFISH,..."}
            value={csvText} onChange={e=>setCsvText(e.target.value)}/>
          <div style={{fontSize:12,color:C.sub,marginTop:8,lineHeight:1.6}}>
            💡 열 이름에 <b>제목/title, 가수/artist, 링크/url</b> 등이 포함되면 자동 인식해요.
          </div>
          <div style={s.modalBtns}>
            <button style={s.cancelBtn} onClick={()=>setShowImport(false)}>취소</button>
            <button style={{...s.submitBtn,background:C.sub}} onClick={handleImportCSV}>가져오기 ✅</button>
          </div>
        </Modal>
      )}

      {/* 설정 모달 */}
      {showThemeMgr&&(
        <Modal onClose={()=>setShowThemeMgr(false)}>
          <h2 style={s.modalTitle}>⚙️ 설정</h2>

          {/* 닉네임 변경 */}
          <div style={s.mgmtBox}>
            <h3 style={s.mgmtSub}>👤 내 닉네임</h3>
            <div style={{fontSize:14,color:C.text,marginBottom:10}}>
              현재: <strong style={{color:C.accent}}>{nickname||"미설정"}</strong>
            </div>
            <div style={{display:"flex",gap:8}}>
              <input style={{...s.input,flex:1}} placeholder="새 닉네임"
                value={settingsNicknameInput} onChange={e=>setSettingsNicknameInput(e.target.value)}
                onKeyDown={e=>{if(e.key==="Enter"&&settingsNicknameInput.trim()){saveNickname(settingsNicknameInput);setSettingsNicknameInput("");toast("✅ 닉네임이 변경됐어요!");}}}/>
              <button style={s.submitBtn} onClick={()=>{
                if(!settingsNicknameInput.trim()){toast("닉네임을 입력해주세요!");return;}
                saveNickname(settingsNicknameInput);
                setSettingsNicknameInput("");
                toast("✅ 닉네임이 변경됐어요!");
              }}>변경</button>
            </div>
          </div>

          {/* 월별 테마 */}
          <div style={s.mgmtBox}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
              <h3 style={{...s.mgmtSub,marginBottom:0}}>📅 월별 테마 설정</h3>
              <button style={themeEditMode?s.editActiveBtn:s.editToggleBtn}
                onClick={toggleThemeEdit}>
                {themeEditMode?"완료":"편집"}
              </button>
            </div>
            <div style={s.themeList}>
              {Object.entries(monthThemes).sort().reverse().map(([m,theme])=>(
                <div key={m} style={s.themeRow}>
                  <span style={s.themeRowMonth}>{getMonthShort(m)}</span>
                  {editingTheme===m ? (
                    <>
                      <input style={{...s.input,flex:1,padding:"4px 8px",fontSize:13}}
                        value={editingThemeVal} autoFocus
                        onChange={e=>setEditingThemeVal(e.target.value)}
                        onKeyDown={e=>e.key==="Enter"&&saveEditTheme(m)}/>
                      <button style={s.delBtn} onClick={()=>saveEditTheme(m)}>✅</button>
                      <button style={s.delBtn} onClick={()=>setEditingTheme(null)}>✕</button>
                    </>
                  ) : (
                    <>
                      <span style={s.themeRowContent}>{theme}</span>
                      {themeEditMode&&(isHostConfigured(hostCfg)||hostCfg.overrides?.[m]) ? (
                        <select style={s.themeRowHostSelect} value={hostCfg.overrides?.[m]||""}
                          onChange={e=>setMonthHost(m,e.target.value)}>
                          <option value="">{rotationHost(hostCfg,m)||"자동"}</option>
                          {[...new Set([...(hostCfg.order||[]), ...(hostCfg.overrides?.[m]?[hostCfg.overrides[m]]:[])])].map(n=>(
                            <option key={n} value={n}>{n}</option>
                          ))}
                        </select>
                      ) : (
                        <span style={s.themeRowHost}>{hostFor(hostCfg,m)||""}</span>
                      )}
                      {themeEditMode&&<>
                        <button style={s.delBtn} onClick={()=>{setEditingTheme(m);setEditingThemeVal(theme);}}>✏️</button>
                        <button style={s.delBtn} onClick={async()=>{const n={...monthThemes};delete n[m];await setDoc(doc(db,"config","monthThemes"),n);}}>✕</button>
                      </>}
                    </>
                  )}
                </div>
              ))}
            </div>
            <div style={{display:"flex",gap:8,marginTop:12,flexWrap:"wrap"}}>
              <input style={{...s.input,flex:1,minWidth:120}} type="month" value={themeForm.month}
                onChange={e=>setThemeForm(f=>({...f,month:e.target.value}))}/>
              <input style={{...s.input,flex:2,minWidth:130}} placeholder="테마명 (예: 여름의 시작)"
                value={themeForm.theme} onChange={e=>setThemeForm(f=>({...f,theme:e.target.value}))}/>
              <button style={s.submitBtn} onClick={saveTheme}>저장</button>
            </div>
          </div>

          {/* 테마 담당 순서 */}
          <div style={s.mgmtBox}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
              <h3 style={{...s.mgmtSub,marginBottom:0}}>🔁 테마 담당 순서</h3>
              <button style={themeEditMode?s.editActiveBtn:s.editToggleBtn}
                onClick={toggleThemeEdit}>
                {themeEditMode?"완료":"편집"}
              </button>
            </div>
            {!themeEditMode ? (
              isHostConfigured(hostCfg) ? (
                <>
                  <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                    {hostCfg.order.map((n,i)=>(
                      <span key={n} style={s.hostChip}><span style={{color:C.sub,fontWeight:500}}>{i+1}</span> {n}</span>
                    ))}
                  </div>
                  <div style={{fontSize:12,color:C.sub,marginTop:10}}>
                    기준: {getMonthLabel(hostCfg.baseMonth)} {hostCfg.baseHost} 담당
                  </div>
                </>
              ) : (
                <div style={{fontSize:13,color:C.sub}}>아직 설정하지 않았어요. 편집을 눌러 순서를 정해주세요.</div>
              )
            ) : (
              <>
                {hostDraft.order.map((n,i)=>(
                  <div key={n} style={s.hostRow}>
                    <span style={{width:22,fontSize:12,color:C.sub,fontWeight:700,flexShrink:0}}>{i+1}</span>
                    <span style={{flex:1,fontSize:14,fontWeight:600,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{n}</span>
                    <button style={s.delBtn} disabled={i===0} onClick={()=>moveHost(i,-1)}>▲</button>
                    <button style={s.delBtn} disabled={i===hostDraft.order.length-1} onClick={()=>moveHost(i,1)}>▼</button>
                    <button style={s.delBtn} onClick={()=>removeHost(i)}>✕</button>
                  </div>
                ))}
                <div style={{display:"flex",gap:8,marginTop:10}}>
                  <input style={{...s.input,flex:1}} placeholder="이름 추가"
                    value={newHostName} onChange={e=>setNewHostName(e.target.value)}
                    onKeyDown={e=>e.key==="Enter"&&addHostName()}/>
                  <button style={s.submitBtn} onClick={addHostName}>추가</button>
                </div>
                {hostDraft.order.length>0&&(
                  <>
                    <FL>기준 (이 달의 담당자)</FL>
                    <div style={{display:"flex",gap:8}}>
                      <input style={{...s.input,flex:1,minWidth:0}} type="month" value={hostDraft.baseMonth}
                        onChange={e=>setHostDraft(d=>({...d,baseMonth:e.target.value}))}/>
                      <select style={{...s.input,flex:1,minWidth:0}} value={hostDraft.baseHost}
                        onChange={e=>setHostDraft(d=>({...d,baseHost:e.target.value}))}>
                        {hostDraft.order.map(n=><option key={n} value={n}>{n}</option>)}
                      </select>
                    </div>
                  </>
                )}
                <button style={{...s.submitBtn,width:"100%",marginTop:12}} onClick={saveHostOrder}>순서 저장</button>
              </>
            )}
          </div>

          {/* 무드 태그 */}
          <div style={s.mgmtBox}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
              <h3 style={{...s.mgmtSub,marginBottom:0}}>🏷️ 무드 태그 관리</h3>
              <button style={tagEditMode?s.editActiveBtn:s.editToggleBtn}
                onClick={()=>setTagEditMode(v=>!v)}>
                {tagEditMode?"완료":"편집"}
              </button>
            </div>
            <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:12}}>
              {moods.map(m=>(
                <div key={m} style={{display:"flex",alignItems:"center",gap:2}}>
                  <span style={tagStyle(m,moods)}>{m} <span style={{fontWeight:500,opacity:0.75}}>{tagCounts[m]||0}</span></span>
                  {tagEditMode&&(
                    <button style={s.delBtn} onClick={()=>deleteGlobalTag(m)}>✕</button>
                  )}
                </div>
              ))}
            </div>
            <div style={{display:"flex",gap:8}}>
              <input style={{...s.input,flex:1}} placeholder="새 태그 이름"
                value={newTagInput} onChange={e=>setNewTagInput(e.target.value)}
                onKeyDown={e=>e.key==="Enter"&&addGlobalTag()}/>
              <button style={s.submitBtn} onClick={addGlobalTag}>추가</button>
            </div>
          </div>

          {/* 내보내기/가져오기 */}
          <div style={s.mgmtBox}>
            <h3 style={s.mgmtSub}>📤 내보내기 / 가져오기</h3>
            <div style={{display:"flex",gap:10,flexWrap:"wrap"}}>
              <button style={{...s.blueBtn,flex:1,borderRadius:12,padding:"12px 0",fontSize:14}}
                onClick={()=>{setShowThemeMgr(false);setShowExport(true);}}>⬆ 내보내기</button>
              <button style={{...s.blueBtn,flex:1,borderRadius:12,padding:"12px 0",fontSize:14,background:C.sub}}
                onClick={()=>{setShowThemeMgr(false);setShowImport(true);}}>⬇ 노션 가져오기</button>
            </div>
          </div>
          <button style={{...s.cancelBtn,marginTop:4,width:"100%"}} onClick={()=>setShowThemeMgr(false)}>닫기</button>
        </Modal>
      )}

      {/* 수정 모달 */}
      {editSong&&(
        <Modal onClose={()=>setEditSong(null)}>
          <h2 style={s.modalTitle}>✏️ 곡 수정</h2>
          <FL>유튜브 링크</FL>
          <input style={s.input} placeholder="https://youtube.com/watch?v=..."
            value={editSong.youtubeUrl||""} onChange={e=>setEditSong(f=>({...f,youtubeUrl:e.target.value}))}/>
          {editSong.youtubeUrl&&extractYoutubeId(editSong.youtubeUrl)&&(
            <div style={{display:"flex",alignItems:"center",gap:10,marginTop:8}}>
              <img src={`https://img.youtube.com/vi/${extractYoutubeId(editSong.youtubeUrl)}/mqdefault.jpg`}
                style={{width:80,height:45,objectFit:"cover",borderRadius:6}} alt="preview"/>
              <span style={{fontSize:13,color:"#4CAF50",fontWeight:700}}>✅ 썸네일 확인됨</span>
            </div>
          )}
          <FL>곡 제목 *</FL>
          <input style={s.input} value={editSong.title}
            onChange={e=>setEditSong(f=>({...f,title:e.target.value}))}/>
          <FL>가수 *</FL>
          <input style={s.input} value={editSong.artist}
            onChange={e=>setEditSong(f=>({...f,artist:e.target.value}))}/>
          <FL>추천인 *</FL>
          <input style={s.input} value={editSong.recommender}
            onChange={e=>setEditSong(f=>({...f,recommender:e.target.value}))}/>
          <FL>날짜</FL>
          <input style={s.input} type="date" value={editSong.date||""}
            onChange={e=>setEditSong(f=>({...f,date:e.target.value}))}/>
          <FL>무드 태그</FL>
          <div style={s.chipRow}>
            {[...new Set([...moods, ...editSong.mood])].map(m=>{
              const isDeleted=!moods.includes(m);
              return (
                <button key={m} style={{...s.chip,...(editSong.mood.includes(m)?s.chipActive:{}), ...(isDeleted?{opacity:0.5,textDecoration:"line-through"}:{})}}
                  onClick={()=>toggleEditMood(m)}>
                  <span style={{...s.chipDot,background:tagColor(m,moods)}}/>{m}
                </button>
              );
            })}
          </div>
          <FL>한 줄 코멘트</FL>
          <textarea style={s.textarea} value={editSong.comment||""}
            onChange={e=>setEditSong(f=>({...f,comment:e.target.value}))}/>
          <div style={s.modalBtns}>
            <button style={s.cancelBtn} onClick={()=>setEditSong(null)}>취소</button>
            <button style={s.submitBtn} onClick={handleEditSave}>저장하기 ✅</button>
          </div>
        </Modal>
      )}

      {/* iOS 설치 가이드 */}
      {showIosGuide&&(
        <Modal onClose={()=>setShowIosGuide(false)}>
          <h2 style={s.modalTitle}>📲 홈 화면에 추가하기</h2>
          <p style={{fontSize:13,color:C.sub,marginBottom:20}}>Safari에서 아래 순서대로 따라하면 앱처럼 사용할 수 있어요!</p>
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            <div style={s.iosStep}>
              <div style={s.iosNum}>1</div>
              <div>
                <div style={s.iosStepTitle}>하단 공유 버튼 탭</div>
                <div style={s.iosStepDesc}>Safari 하단 가운데 <span style={s.iosIcon}>□↑</span> 버튼을 눌러요</div>
              </div>
            </div>
            <div style={s.iosStep}>
              <div style={s.iosNum}>2</div>
              <div>
                <div style={s.iosStepTitle}>"홈 화면에 추가" 선택</div>
                <div style={s.iosStepDesc}>스크롤해서 <span style={s.iosIcon}>⊕ 홈 화면에 추가</span> 를 찾아 탭해요</div>
              </div>
            </div>
            <div style={s.iosStep}>
              <div style={s.iosNum}>3</div>
              <div>
                <div style={s.iosStepTitle}>"추가" 탭</div>
                <div style={s.iosStepDesc}>오른쪽 위 <span style={s.iosIcon}>추가</span> 를 누르면 완료!</div>
              </div>
            </div>
          </div>
          <div style={{marginTop:20,background:C.accentBg,borderRadius:12,padding:"12px 16px",fontSize:13,color:C.accent,fontWeight:600}}>
            💡 Chrome이 아닌 <b>Safari</b>에서만 홈 화면 추가가 가능해요
          </div>
          <button style={{...s.cancelBtn,marginTop:16,width:"100%"}} onClick={()=>setShowIosGuide(false)}>닫기</button>
        </Modal>
      )}

      {view==="recap"&&(
        <RecapView songs={songs} monthThemes={monthThemes} moods={moods} currentMonth={currentMonth}
          onBack={closeRecap} onSongClick={goToSongFromRecap} onPlayTheme={playThemeFromRecap} onPlayMix={playMixFromRecap}/>
      )}

      {notif&&<div style={s.toast}>{notif}</div>}
    </div>
  );
}

function ExportCard({icon,title,desc,color,onClick}){
  return (
    <button style={{...s.exportCard,borderColor:color+"44"}} onClick={onClick}>
      <span style={{fontSize:24}}>{icon}</span>
      <div>
        <div style={{fontWeight:700,fontSize:14,color}}>{title}</div>
        <div style={{fontSize:12,color:C.sub}}>{desc}</div>
      </div>
    </button>
  );
}

function Modal({children,onClose}){
  return (
    <div style={s.overlay} onClick={onClose}>
      <div style={s.modal} onClick={e=>e.stopPropagation()}>
        <div style={s.modalHandle}/>{children}
      </div>
    </div>
  );
}

function FL({children}){
  return <label style={{display:"block",fontSize:13,color:C.sub,marginBottom:5,marginTop:14,fontWeight:700}}>{children}</label>;
}

function SongRow({song,index,moods,expanded,playing,commentCount,onToggle,onPlay,onEdit,onDelete}){
  const hasThumb=song.youtubeId&&song.youtubeId.length>5;
  const thumbUrl=hasThumb?`https://img.youtube.com/vi/${song.youtubeId}/mqdefault.jpg`:null;
  const ytLink=`https://www.youtube.com/watch?v=${song.youtubeId}`;
  return (
    <div id={`song-${song.id}`} style={s.row}>
      <div style={s.rowMain} onClick={onToggle}>
        <span style={s.rowNum}>{String(index).padStart(2,"0")}</span>
        <div style={s.rowThumb}>
          {thumbUrl?<img src={thumbUrl} alt={song.title} style={s.rowThumbImg}/>
            :<div style={s.rowThumbEmpty}>♪</div>}
        </div>
        <div style={s.rowInfo}>
          <div style={expanded ? s.rowTitleExpanded : s.rowTitle}>{song.title}</div>
          <div style={s.rowArtist}>{song.artist} · <span style={{color:C.accent,fontWeight:600}}>{song.recommender}</span></div>
        </div>
        {!!commentCount&&<span style={s.commentBadge}>💬 {commentCount}</span>}
        {song.mood[0]&&<span style={tagStyle(song.mood[0],moods)}>{song.mood[0]}</span>}
        <span style={s.chevron}>{expanded?"▲":"▼"}</span>
      </div>
      {expanded&&(
        <div style={s.rowDetail}>
          {hasThumb&&(
            <div style={{marginTop:10,marginBottom:10}}>
              {playing?(
                <>
                  <div style={s.playerWrap}>
                    <iframe key={song.youtubeId}
                      src={`https://www.youtube.com/embed/${song.youtubeId}?autoplay=1`}
                      style={s.iframe} allow="autoplay; encrypted-media" allowFullScreen title={song.title}/>
                  </div>
                  <div style={{display:"flex",gap:8,marginTop:8}}>
                    <button style={s.stopBtn} onClick={e=>{e.stopPropagation();onPlay();}}>⏹ 닫기</button>
                    <a href={ytLink} target="_blank" rel="noopener noreferrer" style={s.ytBtn}>↗ 유튜브 앱으로</a>
                  </div>
                </>
              ):(
                <>
                  <div style={{position:"relative",borderRadius:10,overflow:"hidden",cursor:"pointer"}}
                    onClick={e=>{e.stopPropagation();onPlay();}}>
                    <img src={thumbUrl} alt={song.title} style={{width:"100%",display:"block",aspectRatio:"16/9",objectFit:"cover"}}/>
                    <div style={s.playOverlay}>
                      <div style={s.playBtn}>▶</div>
                      <span style={s.playLabel}>앱에서 재생</span>
                    </div>
                  </div>
                  <a href={ytLink} target="_blank" rel="noopener noreferrer"
                    style={{...s.ytBtn,display:"block",textAlign:"center",marginTop:8}}>↗ 유튜브 앱으로 열기</a>
                </>
              )}
            </div>
          )}
          <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:12,marginBottom:12}}>
            {song.mood.map(m=><span key={m} style={tagStyle(m,moods)}>{m}</span>)}
          </div>
          {song.comment&&<p style={{...s.detailComment,textAlign:"left",wordBreak:"keep-all",overflowWrap:"anywhere"}}>💬 {song.comment}</p>}
          <div style={s.detailFooter}>
            <span>👤 {song.recommender}</span>
            <span>{song.date}</span>
          </div>
          <div style={{display:"flex",gap:8,marginTop:12}}>
            <button style={s.editBtn} onClick={e=>{e.stopPropagation();onEdit(song);}}>✏️ 수정</button>
            <button style={s.deleteBtn} onClick={e=>{e.stopPropagation();onDelete(song.id);}}>🗑️ 삭제</button>
          </div>
          <ReactionSection songId={song.id}/>
        </div>
      )}
    </div>
  );
}

const EMOJI_LIST = ['👍','😍','🎵','🔥','ㅠㅠ'];

function ReactionSection({ songId }) {
  const [emojiCounts, setEmojiCounts] = useState({});
  const [myEmojis, setMyEmojis] = useState(() => {
    try { return JSON.parse(localStorage.getItem(`cccc_e_${songId}`) || '[]'); } catch { return []; }
  });
  const [comments, setComments] = useState([]);
  const [nickname, setNickname] = useState(() => localStorage.getItem('cccc_nickname') || '');
  const [commentText, setCommentText] = useState('');
  const [replyingId, setReplyingId] = useState(null);
  const [replyNickname, setReplyNickname] = useState(() => localStorage.getItem('cccc_nickname') || '');
  const [replyText, setReplyText] = useState('');

  useEffect(() => {
    const unsubReact = onSnapshot(doc(db,'reactions',songId), snap => {
      setEmojiCounts(snap.exists() ? (snap.data().emojis || {}) : {});
    });
    const unsubCmt = onSnapshot(
      query(collection(db,'reactions',songId,'comments'), orderBy('createdAt','desc')),
      snap => setComments(snap.docs.map(d => ({id:d.id,...d.data()})))
    );
    return () => { unsubReact(); unsubCmt(); };
  }, [songId]);

  async function handleEmoji(emoji) {
    const pressed = myEmojis.includes(emoji);
    const next = pressed ? myEmojis.filter(e=>e!==emoji) : [...myEmojis,emoji];
    setMyEmojis(next);
    localStorage.setItem(`cccc_e_${songId}`, JSON.stringify(next));
    await setDoc(doc(db,'reactions',songId),
      { emojis: {...emojiCounts, [emoji]: Math.max(0,(emojiCounts[emoji]||0)+(pressed?-1:1))} },
      { merge: true }
    );
  }

  async function handleComment(e) {
    e.stopPropagation();
    if (!nickname.trim() || !commentText.trim()) return;
    localStorage.setItem('cccc_nickname', nickname.trim());
    await addDoc(collection(db,'reactions',songId,'comments'), {
      nickname: nickname.trim(),
      text: commentText.trim(),
      date: localDateStr(),
      createdAt: Date.now(),
    });
    setCommentText('');
  }

  async function handleReply(e, commentId) {
    e.stopPropagation();
    if (!replyNickname.trim() || !replyText.trim()) return;
    localStorage.setItem('cccc_nickname', replyNickname.trim());
    await updateDoc(doc(db,'reactions',songId,'comments',commentId), {
      replies: arrayUnion({
        nickname: replyNickname.trim(),
        text: replyText.trim(),
        date: localDateStr(),
        createdAt: Date.now(),
      })
    });
    setReplyText('');
    setReplyingId(null);
  }

  return (
    <div style={{borderTop:`1px solid ${C.border}`,marginTop:14,paddingTop:14}}>
      <div style={{display:'flex',gap:6,flexWrap:'wrap',marginBottom:12}}>
        {EMOJI_LIST.map(emoji => {
          const active = myEmojis.includes(emoji);
          const count = emojiCounts[emoji] || 0;
          return (
            <button key={emoji}
              onClick={e=>{e.stopPropagation();handleEmoji(emoji);}}
              style={{background:active?C.accentBg:C.white,border:`1.5px solid ${active?C.accent:C.border}`,
                borderRadius:20,padding:'5px 10px',cursor:'pointer',fontSize:14,
                display:'flex',alignItems:'center',gap:4,
                fontWeight:active?700:500,color:active?C.accent:C.sub}}>
              {emoji}{count>0&&<span style={{fontSize:12}}>{count}</span>}
            </button>
          );
        })}
      </div>
      {comments.length>0&&(
        <div style={{marginBottom:10,display:'flex',flexDirection:'column',gap:6,textAlign:'left'}}>
          {comments.map(c=>(
            <div key={c.id}>
              <div style={{background:C.bg2,borderRadius:10,padding:'8px 12px',fontSize:13,display:'flex',alignItems:'flex-start',gap:6}}>
                <div style={{flex:1,minWidth:0}}>
                  <div style={s.cmtHead}>
                    <span style={{fontWeight:700,color:C.accent}}>{c.nickname}</span>
                    <span style={{fontSize:11,color:C.sub}}>{c.date}</span>
                  </div>
                  <div style={s.cmtText}>{c.text}</div>
                  <button onClick={e=>{e.stopPropagation();setReplyingId(replyingId===c.id?null:c.id);setReplyText('');}}
                    style={{display:'block',textAlign:'left',background:'none',border:'none',color:C.sub,fontSize:11,fontWeight:700,cursor:'pointer',padding:'4px 0 0',marginLeft:0}}>
                    ↳ 답글 달기
                  </button>
                </div>
                <button onClick={async e=>{e.stopPropagation();if(!window.confirm("댓글을 삭제할까요?"))return;await deleteDoc(doc(db,'reactions',songId,'comments',c.id));}}
                  style={{background:'none',border:'none',color:C.sub,fontSize:12,cursor:'pointer',padding:'0 2px',flexShrink:0,lineHeight:1}}>✕</button>
              </div>

              {c.replies?.length>0&&(
                <div style={{display:'flex',flexDirection:'column',gap:5,marginTop:5,marginLeft:18}}>
                  {c.replies.map((r,ri)=>(
                    <div key={ri} style={{background:C.white,border:`1px solid ${C.border}`,borderRadius:10,padding:'6px 10px',fontSize:12.5}}>
                      <div style={s.cmtHead}>
                        <span style={{fontWeight:700,color:C.accent}}>{r.nickname}</span>
                        <span style={{fontSize:10.5,color:C.sub}}>{r.date}</span>
                      </div>
                      <div style={s.cmtText}>{r.text}</div>
                    </div>
                  ))}
                </div>
              )}

              {replyingId===c.id&&(
                <div style={{display:'flex',gap:6,alignItems:'center',marginTop:6,marginLeft:18}} onClick={e=>e.stopPropagation()}>
                  <input style={{...s.input,width:70,flexShrink:0,padding:'6px 10px',fontSize:12.5}}
                    placeholder="닉네임" value={replyNickname} onChange={e=>setReplyNickname(e.target.value)}/>
                  <input style={{...s.input,flex:1,padding:'6px 10px',fontSize:12.5}}
                    placeholder="답글 남기기" value={replyText}
                    onChange={e=>setReplyText(e.target.value)}
                    onKeyDown={e=>e.key==='Enter'&&handleReply(e,c.id)}/>
                  <button style={{...s.submitBtn,flex:'none',padding:'6px 12px',fontSize:12.5,whiteSpace:'nowrap'}}
                    onClick={e=>handleReply(e,c.id)}>등록</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <div style={{display:'flex',gap:6,alignItems:'center'}} onClick={e=>e.stopPropagation()}>
        <input style={{...s.input,width:70,flexShrink:0,padding:'7px 10px',fontSize:13}}
          placeholder="닉네임" value={nickname} onChange={e=>setNickname(e.target.value)}/>
        <input style={{...s.input,flex:1,padding:'7px 10px',fontSize:13}}
          placeholder="댓글 남기기" value={commentText}
          onChange={e=>setCommentText(e.target.value)}
          onKeyDown={e=>e.key==='Enter'&&handleComment(e)}/>
        <button style={{...s.submitBtn,flex:'none',padding:'7px 14px',fontSize:13,whiteSpace:'nowrap'}}
          onClick={handleComment}>등록</button>
      </div>
    </div>
  );
}

const RECAP_RANGES = [["month","이번 달"],["year","올해"],["all","전체"]];

// 스토리 카드 색 조합 (배경 / 강조 글자 / 흐르는 빛 3개)
const STORY_THEMES = [
  { bg:"#15121c", fg:"#CDF564", blobs:["#7C5CFF","#2EE6C5","#FF6A5C"] },
  { bg:"#1b1314", fg:"#FFA48E", blobs:["#FF4D6D","#3A86FF","#38E07B"] },
  { bg:"#12101f", fg:"#B9ACFF", blobs:["#5B3CFF","#C6F432","#FF9F1C"] },
  { bg:"#0f1916", fg:"#7FF0D4", blobs:["#1FBF8F","#FF5FA2","#4361EE"] },
  { bg:"#2B1380", fg:"#FFFFFF", blobs:["#6A4CFF","#A6F15B","#FF7AD9"] },
];
const GRAIN = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/></filter><rect width='100%25' height='100%25' filter='url(%23n)'/></svg>")`;
const STORY_CSS = `
@keyframes rcIn { from { opacity:0; transform:translateY(18px) scale(0.98); } to { opacity:1; transform:none; } }
@keyframes rcDrift1 { 0%,100% { transform:translate(0,0) scale(1); } 50% { transform:translate(8%,6%) scale(1.15); } }
@keyframes rcDrift2 { 0%,100% { transform:translate(0,0) scale(1.1); } 50% { transform:translate(-10%,4%) scale(0.95); } }
@keyframes rcDrift3 { 0%,100% { transform:translate(0,0) scale(1); } 50% { transform:translate(6%,-8%) scale(1.2); } }
.rc-in { animation: rcIn .45s cubic-bezier(.2,.8,.2,1) both; }
.rc-scroll::-webkit-scrollbar { display:none; }
`;

function RecapView({ songs, monthThemes, moods, currentMonth, onBack, onSongClick, onPlayTheme, onPlayMix }) {
  // 연 시점의 곡 목록으로 계산하고, 반응/댓글은 연 시점에 한 번만 불러옴
  const [snapshotSongs] = useState(songs);
  const [range, setRange] = useState("month");
  const [extra, setExtra] = useState(null);
  const [openPerson, setOpenPerson] = useState(null);
  const [curKey, setCurKey] = useState("intro");
  const [saving, setSaving] = useState(false);
  const touchRef = useRef(null);
  const screenRef = useRef(null);

  useEffect(() => {
    let alive = true;
    Promise.all([getDocs(collection(db,"reactions")), getDocs(collectionGroup(db,"comments"))])
      .then(([reactSnap, cmtSnap]) => {
        const emojiSums = {}, cmtCounts = {}, cmtAuthors = [];
        reactSnap.docs.forEach(d => {
          emojiSums[d.id] = Object.values(d.data().emojis||{}).reduce((a,b)=>a+(Number(b)||0),0);
        });
        cmtSnap.docs.forEach(d => {
          const songId = d.ref.parent.parent.id, c = d.data();
          cmtCounts[songId] = (cmtCounts[songId]||0) + 1 + (c.replies?.length||0);
          [c, ...(c.replies||[])].forEach(x => { if (x.nickname) cmtAuthors.push({ songId, nickname:x.nickname }); });
        });
        if (alive) setExtra({ emojiSums, cmtCounts, cmtAuthors });
      })
      .catch(err => { console.error("리캡 반응/댓글 불러오기 실패:", err); if (alive) setExtra({ emojiSums:{}, cmtCounts:{}, cmtAuthors:[] }); });
    return () => { alive = false; };
  }, []);

  const r = useMemo(() => computeRecap({
    allSongs: snapshotSongs, range, currentMonth, monthThemes,
    emojiSums: extra?.emojiSums||{}, cmtCounts: extra?.cmtCounts||{}, cmtAuthors: extra?.cmtAuthors||[],
  }), [snapshotSongs, range, currentMonth, monthThemes, extra]);

  const year = currentMonth.slice(0,4);
  const period = range==="month" ? `${parseInt(currentMonth.slice(5))}월` : range==="year" ? `${year}년` : "지금까지";
  const headerTitle = range==="month" ? `${parseInt(currentMonth.slice(5))}월의 ${RECAP_NAME}` : range==="year" ? `${year} ${RECAP_NAME}` : `전체 ${RECAP_NAME}`;
  const djTitle = range==="month" ? "이달의 DJ" : range==="year" ? "올해의 DJ" : "최고의 DJ";
  const names = list => list.map(x=>x.label).join(", ");
  const firsts = items => items.filter(x=>x.rank===1);
  const fmtTime = (h,m) => `${h}:${String(m).padStart(2,"0")}`;
  const showTime = r.timedCount >= 3;
  const timeNote = `시간 기록이 있는 ${r.timedCount}곡 기준`;

  const songItem = (song, value) => (
    <StorySong key={song.id} song={song} value={value} onClick={()=>onSongClick(song)}/>
  );
  const tagChips = tags => (
    <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:8}}>
      {tags.map(t=><span key={t} style={darkTagStyle(t,moods)}>{t}</span>)}
    </div>
  );

  // 슬라이드 목록: { key, icon, eyebrow, title, big, sub, note, body }
  const slides = [{ key:"intro" }];
  if (r.total > 0) {
    if (r.artists.length) slides.push({ key:"artist", icon:"🎤", eyebrow:"가장 많이 담긴 가수",
      title:names(firsts(r.artists)), sub:`${firsts(r.artists)[0].count}곡이나 담겼어요`,
      body:<StoryRank items={r.artists} unit="곡"/> });
    if (r.djs.length) slides.push({ key:"dj", icon:"🎧", eyebrow:djTitle,
      title:`${names(firsts(r.djs))} 님`, sub:`가장 많이 추천했어요 · ${firsts(r.djs)[0].count}곡`,
      body:<StoryRank items={r.djs} unit="곡"/> });
    if (r.firstSongs.length===1) {
      const f = r.firstSongs[0];
      slides.push({ key:"first", icon:"🚩", eyebrow:"이번 달 첫 곡",
        title:`${[...new Set(f.songs.map(s=>(s.recommender||"").trim()))].join(", ")} 님이 열었어요`,
        sub:f.tied ? "같은 날 올라와서 함께 첫 곡이에요" : "이번 달 플레이리스트의 문을 연 곡",
        body:<div>{f.songs.map(s=>songItem(s, s.date))}</div> });
    } else if (r.firstRank.length) slides.push({ key:"first", icon:"🚩", eyebrow:"매달 첫 곡을 연 사람",
      title:`${names(firsts(r.firstRank))} 님`, sub:`${firsts(r.firstRank)[0].count}번이나 그 달의 첫 곡을 올렸어요`,
      note:"같은 날 올라와 순서를 알 수 없는 곡은 함께 쳤어요",
      body:(
        <div>
          <StoryRank items={r.firstRank} unit="번"/>
          <div style={{marginTop:18,display:"flex",flexDirection:"column",gap:2}}>
            {r.firstSongs.map(f=>f.songs.map((s,i)=>(
              <button key={s.id} style={st.firstRow} onClick={()=>onSongClick(s)}>
                <span style={{width:40,flexShrink:0,opacity:0.6,fontWeight:700}}>{i===0?getMonthShort(f.month):""}</span>
                <span style={{flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{s.title}</span>
                <span style={{flexShrink:0,fontWeight:800,color:"var(--rc-fg)"}}>{(s.recommender||"").trim()}</span>
              </button>
            )))}
          </div>
        </div>
      ) });
    if (r.favArtists.length) slides.push({ key:"favArtist", icon:"💘", eyebrow:"누가 어떤 가수를 좋아할까",
      title:"각자의 최애 가수", sub:"한 사람이 2곡 이상 추천한 가수 중 1위예요",
      body:(
        <div style={{borderTop:"1px solid rgba(255,255,255,0.25)"}}>
          {r.favArtists.map(x=>(
            <div key={x.person.key} style={{...st.listRow,display:"flex",alignItems:"center",gap:12}}>
              <span style={{width:72,flexShrink:0,fontSize:14,fontWeight:700,opacity:0.85,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.person.label}</span>
              <span style={{flex:1,minWidth:0,fontSize:18,fontWeight:900,color:"var(--rc-fg)",wordBreak:"keep-all",overflowWrap:"anywhere"}}>
                {x.top.map(t=>t.label).join(", ")}
              </span>
              <span style={{fontSize:13,fontWeight:700,opacity:0.75,flexShrink:0}}>{x.top[0].count}곡</span>
            </div>
          ))}
        </div>
      ) });
    if (r.sharedArtists.length) slides.push({ key:"sharedArtist", icon:"🤝", eyebrow:"같이 좋아하는 가수",
      title:names(r.sharedArtists.slice(0,1)), sub:`${r.sharedArtists[0].people.length}명이 함께 추천했어요`,
      body:(
        <div style={{borderTop:"1px solid rgba(255,255,255,0.25)"}}>
          {r.sharedArtists.slice(0,8).map(a=>(
            <div key={a.key} style={st.listRow}>
              <div style={{display:"flex",alignItems:"baseline",gap:10}}>
                <span style={{flex:1,minWidth:0,fontSize:17,fontWeight:900,color:"var(--rc-fg)",wordBreak:"keep-all"}}>{a.label}</span>
                <span style={{fontSize:13,fontWeight:700,opacity:0.75,flexShrink:0}}>{a.count}곡</span>
              </div>
              <div style={{display:"flex",flexWrap:"wrap",gap:6,marginTop:6}}>
                {a.people.map(n=><span key={n} style={st.personChip}>{n}</span>)}
              </div>
            </div>
          ))}
        </div>
      ) });
    if (r.tasteMain.length) slides.push({ key:"taste", icon:"🎨", eyebrow:"사람별 취향", title:"우리는 이런 노래를 모았어요",
      note: r.tasteRest.length ? `${r.tasteRest.map(p=>p.label).join(", ")} 님은 곡이 더 쌓이면 보여요` : null,
      body:(
        <div style={{display:"flex",flexDirection:"column"}}>
          {r.tasteMain.map(p=>{
            const open = openPerson===p.key;
            return (
              <div key={p.key} style={st.listRow}>
                <button style={st.personHead} onClick={()=>setOpenPerson(open?null:p.key)}>
                  <span style={{fontWeight:900,fontSize:17}}>{p.label}</span>
                  <span style={{fontSize:12,opacity:0.6}}>{p.count}곡</span>
                  {p.nicknames.map(n=><span key={n} style={st.nickname}>{n}</span>)}
                  <span style={{flex:1}}/>
                  {p.dist.length>0&&<span style={{fontSize:10,opacity:0.5}}>{open?"▲":"▼"}</span>}
                </button>
                {p.topTags.length===0
                  ? <div style={{...st.note,marginTop:6}}>아직 태그가 없어요</div>
                  : !open && tagChips(p.topTags.map(t=>t.label))}
                {open&&(
                  <div style={{marginTop:10,display:"flex",flexDirection:"column",gap:6}}>
                    {p.dist.map(t=>(
                      <StoryBar key={t.key} label={t.label} count={t.count} max={p.dist[0].count}
                        color={tagColor(t.label,moods)}/>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) });
    if (r.pairs.length) slides.push({ key:"pair", icon:"💞", eyebrow:"취향 짝꿍",
      title:r.pairs.map(x=>`${x.a.label} & ${x.b.label}`).join("\n"),
      big:`${Math.round(r.pairs[0].sim*100)}%`, sub:"태그로 본 취향이 가장 닮았어요",
      body: r.pairsAll.length>1 ? <SimList title="다른 친구들은?" pairs={r.pairsAll}/> : null });
    if (r.uniqueTags.length) slides.push({ key:"unique", icon:"✨", eyebrow:"나만의 태그",
      title:"이 태그는 딱 한 사람만 붙였어요",
      body:(
        <div>
          {r.uniqueTags.map(u=>(
            <div key={u.person.key} style={st.listRow}>
              <div style={{fontWeight:900,fontSize:16}}>{u.person.label}</div>
              {tagChips(u.tags)}
            </div>
          ))}
        </div>
      ) });
    if (r.mostTagged.length) slides.push({ key:"tagged", icon:"🏷️", eyebrow:"태그를 가장 많이 얻은 곡",
      big:`${r.mostTagged[0].value}개`, sub:"이 곡엔 할 말이 많았나 봐요",
      body:(
        <div>
          {r.mostTagged.map(({song})=>(
            <div key={song.id} style={{marginBottom:12}}>
              {songItem(song)}
              {tagChips(r.tagsOf(song))}
            </div>
          ))}
        </div>
      ) });
    if (r.popularTags.length) slides.push({ key:"popular", icon:"🔥", eyebrow:"인기 태그",
      title:firsts(r.popularTags).map(t=>`#${t.label}`).join(" "), sub:"가장 많이 붙은 태그예요",
      body:<StoryRank items={r.popularTags} unit="곡"/> });
    if (extra && r.mostReacted.length) slides.push({ key:"react", icon:"😍", eyebrow:"반응을 가장 많이 받은 곡",
      big:`${r.mostReacted[0].value}개`, sub:"모두의 마음을 움직인 곡",
      body:<div>{r.mostReacted.map(({song})=>songItem(song))}</div> });
    if (extra && r.mostCommented.length) slides.push({ key:"cmt", icon:"💬", eyebrow:"댓글이 가장 많이 달린 곡",
      big:`${r.mostCommented[0].value}개`, sub:"답글까지 포함해서 세었어요",
      body:<div>{r.mostCommented.map(({song})=>songItem(song))}</div> });
    if (extra && r.talkers.length) slides.push({ key:"talker", icon:"🗣️", eyebrow:"댓글 수다쟁이",
      title:`${names(firsts(r.talkers))} 님`, sub:`댓글과 답글을 ${firsts(r.talkers)[0].count}개 남겼어요`,
      body:<StoryRank items={r.talkers} unit="개"/> });
    if (r.dupes.length) slides.push({ key:"dupe", icon:"🙈", eyebrow:"두 번 이상 추천된 곡",
      title:"마음이 통했어요", sub:`${r.dupes.length}곡이 여러 번 추천됐어요`,
      body:(
        <div>
          {r.dupes.map(g=>songItem(g.song, `${g.count}번 · ${g.recommenders.join(", ")}`))}
        </div>
      ) });
    if (r.monthly.length) {
      const maxMonthly = Math.max(1, ...r.monthly.map(x=>x.count));
      const busiest = r.monthly.filter(x=>x.count===maxMonthly);
      slides.push({ key:"monthly", icon:"📊", eyebrow:"월별 추가 곡 수",
        title:`${busiest.map(x=>range==="all"?getMonthLabel(x.month):`${parseInt(x.month.slice(5))}월`).join(", ")}이 가장 뜨거웠어요`,
        sub:`${maxMonthly}곡이 모였어요`,
        body:(
          <div style={{display:"flex",flexDirection:"column",gap:6}}>
            {r.monthly.map(x=>(
              <StoryBar key={x.month} label={getMonthShort(x.month)} count={x.count} max={maxMonthly}
                top={x.count===maxMonthly} unit="곡"/>
            ))}
          </div>
        ) });
    }
    if (showTime) {
      const maxSlot = Math.max(1, r.bestSlot);
      slides.push({ key:"slot", icon:"🌙", eyebrow:"가장 많이 추가한 시간대",
        title:`주로 ${r.slotCounts.filter(x=>x.count===r.bestSlot).map(x=>x.label).join(", ")}에 노래를 골랐어요`,
        note:timeNote,
        body:(
          <div style={{display:"flex",flexDirection:"column",gap:6}}>
            {r.slotCounts.map(x=>(
              <StoryBar key={x.key} label={x.label} count={x.count} max={maxSlot} top={x.count===r.bestSlot} unit="곡"/>
            ))}
          </div>
        ) });
      if (r.clock.length) slides.push({ key:"clock", icon:"⏰", eyebrow:"우리들의 시계",
        title:"누가 언제 노래를 올릴까", note:timeNote,
        body:(
          <div>
            <div style={{display:"flex",flexWrap:"wrap",gap:"4px 12px",marginBottom:6,fontSize:11.5,opacity:0.85}}>
              {TIME_SLOTS.map(t=>(
                <span key={t.key} style={{display:"flex",alignItems:"center",gap:5}}>
                  <span style={{width:9,height:9,borderRadius:3,background:SLOT_COLOR[t.key]}}/>{t.label} {t.from}~{t.to}시
                </span>
              ))}
            </div>
            {r.clock.map(p=>(
              <div key={p.key} style={st.listRow}>
                <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                  <span style={{fontSize:16,fontWeight:900}}>{p.label}</span>
                  {p.types.map(t=><span key={t} style={st.nickname}>{t}</span>)}
                  <span style={{flex:1}}/>
                  <span style={{fontSize:12,opacity:0.75}}>주로 {hourLabel(p.peakHour)}쯤</span>
                </div>
                <div style={{display:"flex",height:12,borderRadius:6,overflow:"hidden",marginTop:8,background:"rgba(255,255,255,0.12)"}}>
                  {p.slots.filter(x=>x.count).map(x=>(
                    <div key={x.key} style={{width:`${x.count/p.count*100}%`,background:SLOT_COLOR[x.key]}}/>
                  ))}
                </div>
                <div style={{fontSize:11.5,opacity:0.65,marginTop:5}}>
                  {p.slots.filter(x=>x.count).map(x=>`${x.label} ${x.count}`).join(" · ")}
                </div>
              </div>
            ))}
          </div>
        ) });
      if (r.timePairs.length) slides.push({ key:"timePair", icon:"🌗", eyebrow:"비슷한 시간에 깨어 있는 사이",
        title:r.timePairs.map(x=>`${x.a.label} & ${x.b.label}`).join("\n"),
        big:`${Math.round(r.timePairs[0].sim*100)}%`, sub:"노래를 올리는 시간대가 가장 닮았어요", note:timeNote,
        body: r.timePairsAll.length>1 ? <SimList title="다른 친구들은?" pairs={r.timePairsAll}/> : null });
      if (r.owls.length) slides.push({ key:"owl", icon:"🦉", eyebrow:"올빼미",
        title:`${names(r.owls)} 님`, sub:`밤과 새벽에 ${r.owls[0].count}곡 · 주로 ${hourLabel(r.owls[0].peakHour)}쯤`, note:timeNote,
        body:<StoryRank items={r.owlRank} unit="곡" detail={x=>`${hourLabel(x.peakHour)}쯤`}/> });
      if (r.earlyBirds.length) slides.push({ key:"early", icon:"🌅", eyebrow:"아침형",
        title:`${names(r.earlyBirds)} 님`, sub:`아침에 ${r.earlyBirds[0].count}곡 · 주로 ${hourLabel(r.earlyBirds[0].peakHour)}쯤`, note:timeNote,
        body:<StoryRank items={r.earlyRank} unit="곡" detail={x=>`${hourLabel(x.peakHour)}쯤`}/> });
      if (r.latest.length) slides.push({ key:"late", icon:"🕒", eyebrow:"가장 늦은 시각에 추가된 곡",
        big:`새벽 ${fmtTime(r.latest[0].h, r.latest[0].m)}`, sub:"이 시간까지 깨어 있었네요", note:timeNote,
        body:<div>{r.latest.map(x=>songItem(x.song))}</div> });
    }
    // 리와인드 믹스: 기록을 바탕으로 새 테마를 만들어 플레이리스트로
    const playable = s => s.youtubeId && s.youtubeId.length>5;
    const byDate = (a,b) => (a.date||"").localeCompare(b.date||"");
    const mixes = [];
    const addMix = (key, icon, title, desc, list) => {
      const songsOk = [...new Map(list.filter(playable).map(s=>[s.id,s])).values()];
      if (songsOk.length >= 3) mixes.push({ key, icon, title, desc, songs:songsOk });
    };
    if (showTime) {
      addMix("night", "🌙", "잠 못 드는 밤 믹스", "밤 9시부터 새벽 5시 사이에 올라온 곡",
        r.timed.filter(x=>x.slot==="night"||x.slot==="dawn").map(x=>x.song).sort(byDate));
      addMix("morning", "☀️", "상쾌한 아침 믹스", "아침 6시부터 10시 사이에 올라온 곡",
        r.timed.filter(x=>x.slot==="morning").map(x=>x.song).sort(byDate));
    }
    r.popularTags.slice(0,3).forEach(t => addMix(`tag-${t.key}`, "🏷️", `#${t.label} 믹스`, `'${t.label}' 태그가 붙은 곡`,
      r.songs.filter(s=>r.tagsOf(s).includes(t.label)).sort(byDate)));
    if (r.pairs.length) {
      const { a, b } = r.pairs[0];
      const common = new Set([...a.tagMap.keys()].filter(t=>b.tagMap.has(t)));
      addMix("pair", "💞", `${a.label} × ${b.label} 믹스`, "취향 짝꿍이 둘 다 좋아한 분위기의 곡",
        [...a.items, ...b.items].filter(s=>r.tagsOf(s).some(t=>common.has(t))).sort(byDate));
    }
    if (r.sharedArtists.length) addMix("shared", "🤝", "모두의 가수 믹스", "두 명 이상이 추천한 가수의 곡",
      r.sharedArtists.flatMap(a=>a.items).sort(byDate));
    if (extra) {
      const love = s => (extra.emojiSums[s.id]||0) + (extra.cmtCounts[s.id]||0);
      addMix("loved", "😍", "사랑받은 곡 믹스", "반응과 댓글이 많이 달린 곡 순서대로",
        r.songs.filter(s=>love(s)>0).sort((x,y)=>love(y)-love(x)).slice(0,20));
    }
    if (mixes.length) slides.push({ key:"mixes", icon:"🎛️", eyebrow:"리와인드 믹스",
      title:"우리 기록으로 만든 새 플레이리스트", sub:"누르면 바로 이어서 들을 수 있어요",
      body:(
        <div>
          {mixes.map(m=>(
            <button key={m.key} style={st.song} onClick={()=>onPlayMix({ title:m.title, songs:m.songs })}>
              <span style={st.mixIcon}>{m.icon}</span>
              <span style={{flex:1,minWidth:0}}>
                <span style={{display:"block",fontSize:16,fontWeight:900,color:"var(--rc-fg)",wordBreak:"keep-all",overflowWrap:"anywhere"}}>{m.title}</span>
                <span style={{display:"block",fontSize:12,opacity:0.75,marginTop:3}}>{m.desc} · {m.songs.length}곡</span>
              </span>
              <span style={st.playCircle}>▶</span>
            </button>
          ))}
        </div>
      ) });
    // 테마별 플레이리스트: 범위 안의 달마다 그 달 테마로 모인 곡을 한 번에 재생
    const themeLists = [...new Set(snapshotSongs.map(s=>s.month).filter(Boolean))]
      .filter(m => range==="month" ? m===currentMonth : range==="year" ? m.startsWith(year) : true)
      .sort()
      .map(m => {
        const list = snapshotSongs.filter(s=>s.month===m);
        return { month:m, theme:(monthThemes[m]||"").trim(), count:list.length,
          playable:list.filter(s=>s.youtubeId&&s.youtubeId.length>5).length };
      });
    if (themeLists.length) slides.push({ key:"themes", icon:"💿", eyebrow:"테마별 플레이리스트",
      title: themeLists.length===1 ? (themeLists[0].theme || getMonthLabel(themeLists[0].month)) : `${themeLists.length}개의 테마를 지나왔어요`,
      sub:"누르면 그 테마의 곡을 이어서 들을 수 있어요",
      body:(
        <div>
          {themeLists.map(t=>(
            <button key={t.month} style={{...st.song,opacity:t.playable?1:0.45}} disabled={!t.playable}
              onClick={()=>onPlayTheme(t.month)}>
              <span style={{flex:1,minWidth:0}}>
                <span style={{display:"block",fontSize:12,fontWeight:700,opacity:0.7}}>{getMonthLabel(t.month)}</span>
                <span style={{display:"block",fontSize:17,fontWeight:900,color:"var(--rc-fg)",marginTop:2,wordBreak:"keep-all",overflowWrap:"anywhere"}}>
                  {t.theme || "테마 없음"}
                </span>
                <span style={{display:"block",fontSize:12,opacity:0.75,marginTop:3}}>
                  {t.count}곡{t.playable<t.count?` · 재생 가능 ${t.playable}곡`:""}
                </span>
              </span>
              <span style={st.playCircle}>▶</span>
            </button>
          ))}
        </div>
      ) });
    slides.push({ key:"outro" });
  }

  const idx = Math.max(0, slides.findIndex(x=>x.key===curKey));
  const slide = slides[idx];
  const theme = STORY_THEMES[idx % STORY_THEMES.length];
  const go = d => {
    const n = idx + d;
    if (n >= 0 && n < slides.length) setCurKey(slides[n].key);
  };

  useEffect(() => {
    const onKey = e => {
      if (e.key==="ArrowRight") go(1);
      else if (e.key==="ArrowLeft") go(-1);
      else if (e.key==="Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // 화면 왼쪽 30%를 누르면 이전, 나머지는 다음. 버튼을 누를 땐 넘기지 않음
  function onTap(e) {
    if (e.target.closest("button")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    go(e.clientX - rect.left < rect.width*0.3 ? -1 : 1);
  }
  function onTouchStart(e) { const t = e.touches[0]; touchRef.current = { x:t.clientX, y:t.clientY }; }
  function onTouchEnd(e) {
    const s0 = touchRef.current; touchRef.current = null;
    if (!s0) return;
    const t = e.changedTouches[0], dx = t.clientX - s0.x, dy = t.clientY - s0.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)*1.5) go(dx < 0 ? 1 : -1);
  }

  // 지금 보이는 카드를 이미지로 저장 (스크롤에 가려진 부분까지 펼쳐서)
  async function saveImage() {
    const el = screenRef.current;
    if (!el || saving) return;
    setSaving(true);
    try {
      const scroller = el.querySelector(".rc-scroll");
      const hidden = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
      const blob = await domToBlob(el, {
        scale: 2,
        backgroundColor: theme.bg,
        height: el.clientHeight + hidden,
        style: { position:"relative", inset:"auto" },
        onCloneNode: cloned => {
          cloned.querySelectorAll("*").forEach(n => { n.style.animation = "none"; n.style.transition = "none"; });
          // 버튼 같은 조작용 요소는 자리만 남기고 숨김
          cloned.querySelectorAll("[data-noshot]").forEach(n => { n.style.visibility = "hidden"; });
          const sc = cloned.querySelector(".rc-scroll");
          if (sc) sc.style.overflow = "visible";
        },
      });
      const file = new File([blob], `${headerTitle}-${idx+1}.png`, { type:"image/png" });
      // 휴대폰은 공유 시트(사진 저장/인스타 등), 컴퓨터는 바로 다운로드
      const mobile = window.matchMedia("(pointer: coarse)").matches;
      if (mobile && navigator.canShare?.({ files:[file] })) {
        try { await navigator.share({ files:[file], title:headerTitle }); return; }
        catch (err) { if (err.name === "AbortError") return; }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = file.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error("리캡 이미지 저장 실패:", err);
      alert("이미지를 만들지 못했어요. 잠시 후 다시 시도해 주세요.");
    } finally {
      setSaving(false);
    }
  }

  let content;
  if (slide.key==="intro") {
    content = (
      <div style={st.center}>
        <div style={{fontSize:56,lineHeight:1,marginBottom:18}}>{RECAP_ICON}</div>
        <div style={{...st.eyebrow,color:theme.fg}}>{period} 우리가 모은 노래</div>
        <div style={{...st.big,color:theme.fg,textShadow:`0 0 32px ${theme.fg}66`}}>{r.total}곡</div>
        {r.total>0
          ? <div style={st.sub}>{r.peopleCount}명이 {r.artistCount}팀의 가수를 데려왔어요</div>
          : <div style={st.sub}>아직 보여줄 기록이 없어요</div>}
        <div style={st.rangeTabs}>
          {RECAP_RANGES.map(([k,label])=>(
            <button key={k} style={{...st.rangeTab,...(range===k?{background:theme.fg,color:theme.bg,borderColor:theme.fg}:{})}}
              onClick={()=>{setRange(k);setOpenPerson(null);}}>{label}</button>
          ))}
        </div>
        {r.total>0&&(
          <button style={{...st.pillBtn,background:"#fff",color:"#111",marginTop:28}} onClick={()=>go(1)} data-noshot>시작하기</button>
        )}
        {!extra&&<div style={{...st.note,marginTop:16}}>반응과 댓글을 불러오는 중…</div>}
      </div>
    );
  } else if (slide.key==="outro") {
    content = (
      <div style={st.center}>
        <div style={{fontSize:56,lineHeight:1,marginBottom:18}}>🎶</div>
        <div style={{...st.title,color:theme.fg}}>{period}도<br/>함께 들어줘서 고마워요</div>
        <div style={st.sub}>{r.total}곡의 플레이리스트가 쌓였어요</div>
        <div style={{display:"flex",gap:10,marginTop:32,justifyContent:"center",flexWrap:"wrap"}} data-noshot>
          <button style={{...st.pillBtn,background:"transparent",color:"#fff",border:"1.5px solid rgba(255,255,255,0.5)"}}
            onClick={()=>setCurKey("intro")}>처음부터 다시</button>
          <button style={{...st.pillBtn,background:"#fff",color:"#111"}} onClick={onBack}>홈으로</button>
        </div>
      </div>
    );
  } else {
    content = (
      <div style={slide.body ? st.withBody : st.center}>
        <div style={{textAlign:"center"}}>
          {slide.icon&&<div style={{fontSize:44,lineHeight:1,marginBottom:14}}>{slide.icon}</div>}
          <div style={{...st.eyebrow,color:theme.fg}}>{slide.eyebrow}</div>
          {slide.title&&<div style={{...st.title,color:slide.big?"#fff":theme.fg}}>{slide.title}</div>}
          {slide.big&&<div style={{...st.big,color:theme.fg,textShadow:`0 0 32px ${theme.fg}66`}}>{slide.big}</div>}
          {slide.sub&&<div style={st.sub}>{slide.sub}</div>}
        </div>
        {slide.body&&<div style={{marginTop:26,"--rc-fg":theme.fg}}>{slide.body}</div>}
        {slide.note&&<div style={{...st.note,textAlign:"center",marginTop:18}}>{slide.note}</div>}
      </div>
    );
  }

  return (
    <div ref={screenRef} style={{...st.screen,background:theme.bg}} onClick={onTap} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <style>{STORY_CSS}</style>
      <div key={"bg-"+slide.key} style={st.bgLayer}>
        <div style={{...st.blob,background:theme.blobs[0],top:"-18%",left:"-25%",animation:"rcDrift1 14s ease-in-out infinite"}}/>
        <div style={{...st.blob,background:theme.blobs[1],top:"-10%",right:"-35%",width:"80vmax",animation:"rcDrift2 18s ease-in-out infinite"}}/>
        <div style={{...st.blob,background:theme.blobs[2],bottom:"-30%",left:"-10%",width:"90vmax",animation:"rcDrift3 16s ease-in-out infinite"}}/>
        <div style={st.dim}/>
        <div style={st.grain}/>
      </div>
      <div style={st.frame}>
        <div style={st.progress} data-noshot>
          {slides.map((x,i)=>(
            <div key={x.key} style={st.seg}>
              <div style={{...st.segFill,width:i<=idx?"100%":"0%"}}/>
            </div>
          ))}
        </div>
        <div style={st.topRow}>
          <button style={{...st.closeBtn,opacity:saving?0.5:1}} onClick={saveImage} disabled={saving}
            aria-label="이미지로 저장" title="이미지로 저장" data-noshot>{saving ? "…" : "⤓"}</button>
          <div style={st.topTitle}>{headerTitle}</div>
          <button style={st.closeBtn} onClick={onBack} aria-label="닫기" data-noshot>✕</button>
        </div>
        <div className="rc-scroll" style={st.body}>
          <div key={slide.key+"|"+range} className="rc-in" style={st.inner}>{content}</div>
        </div>
        <div style={st.footer} data-noshot>
          {idx===0&&slides.length>1 ? "화면을 누르거나 옆으로 밀어서 넘겨요" : `${idx+1} / ${slides.length}`}
        </div>
      </div>
    </div>
  );
}

function darkTagStyle(tag, allMoods) {
  const c = tagColor(tag, allMoods);
  return { borderRadius:12, padding:"4px 11px", fontSize:12, fontWeight:700, whiteSpace:"nowrap",
    background:c+"55", color:"#fff", border:`1px solid ${c}` };
}

// 짝꿍 1위 아래에 나머지 조합의 닮은 정도
function SimList({ title, pairs }) {
  return (
    <div>
      <div style={{fontSize:13,fontWeight:800,opacity:0.8,marginBottom:8,textAlign:"center"}}>{title}</div>
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        {pairs.map(x=>{
          const pct = Math.round(x.sim*100);
          return (
            <div key={x.a.key+"|"+x.b.key} style={{display:"flex",alignItems:"center",gap:10}}>
              <span style={{width:118,flexShrink:0,fontSize:13,fontWeight:700,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                {x.a.label} & {x.b.label}
              </span>
              <div style={{flex:1,height:10,background:"rgba(255,255,255,0.12)",borderRadius:5,overflow:"hidden"}}>
                <div style={{width:`${pct}%`,height:"100%",background:"var(--rc-fg)",borderRadius:5,opacity:0.4+0.6*x.sim}}/>
              </div>
              <span style={{width:38,flexShrink:0,textAlign:"right",fontSize:13,fontWeight:800}}>{pct}%</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StoryRank({ items, unit, detail }) {
  return (
    <div style={{borderTop:"1px solid rgba(255,255,255,0.25)"}}>
      {items.map(x=>{
        const top = x.rank===1;
        return (
          <div key={x.key} style={{display:"flex",alignItems:"center",gap:14,padding:"13px 4px",borderBottom:"1px solid rgba(255,255,255,0.25)",minWidth:0}}>
            <span style={{width:18,fontSize:15,fontWeight:600,opacity:0.8,flexShrink:0}}>{x.rank}</span>
            <span style={{flex:1,minWidth:0,fontSize:top?22:18,fontWeight:900,color:top?"var(--rc-fg)":"#fff",
              overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.label}</span>
            {detail&&<span style={{fontSize:12,opacity:0.65,flexShrink:0}}>{detail(x)}</span>}
            <span style={{fontSize:13,fontWeight:700,opacity:0.75,flexShrink:0}}>{x.count}{unit}</span>
          </div>
        );
      })}
    </div>
  );
}

function StorySong({ song, value, onClick }) {
  const thumb = song.youtubeId && song.youtubeId.length>5 ? `https://img.youtube.com/vi/${song.youtubeId}/mqdefault.jpg` : null;
  return (
    <button style={st.song} onClick={onClick}>
      <span style={st.songThumb}>
        {thumb ? <img src={thumb} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}}/> : "🎵"}
      </span>
      <span style={{flex:1,minWidth:0}}>
        <span style={{display:"block",fontSize:16,fontWeight:900,color:"var(--rc-fg)",wordBreak:"keep-all",overflowWrap:"anywhere"}}>{song.title}</span>
        <span style={{display:"block",fontSize:13,opacity:0.75,marginTop:2}}>{song.artist}</span>
        {value&&<span style={{display:"block",fontSize:12,fontWeight:700,marginTop:4,opacity:0.9}}>{value}</span>}
      </span>
      <span style={{fontSize:16,opacity:0.5,flexShrink:0}}>›</span>
    </button>
  );
}

function StoryBar({ label, count, max, top, color, unit = "" }) {
  const c = color || (top ? "var(--rc-fg)" : "rgba(255,255,255,0.45)");
  return (
    <div style={{display:"flex",alignItems:"center",gap:10}}>
      <span style={{width:56,flexShrink:0,fontSize:13,fontWeight:top?900:600,color:top?"var(--rc-fg)":"rgba(255,255,255,0.8)",
        overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{label}</span>
      <div style={{flex:1,height:12,background:"rgba(255,255,255,0.12)",borderRadius:6,overflow:"hidden"}}>
        <div style={{width:`${max?count/max*100:0}%`,height:"100%",background:c,borderRadius:6}}/>
      </div>
      <span style={{width:40,flexShrink:0,textAlign:"right",fontSize:13,fontWeight:700,color:top?"var(--rc-fg)":"rgba(255,255,255,0.8)"}}>{count}{unit}</span>
    </div>
  );
}

const st = {
  screen:{ position:"fixed",inset:0,zIndex:150,overflow:"hidden",color:"#fff",transition:"background .5s",userSelect:"none",
    WebkitTapHighlightColor:"transparent",fontFamily:"'Noto Sans KR','Apple SD Gothic Neo',sans-serif",colorScheme:"dark" },
  bgLayer:{ position:"absolute",inset:0,overflow:"hidden",pointerEvents:"none",animation:"rcIn .6s ease both" },
  blob:{ position:"absolute",width:"70vmax",height:"55vmax",borderRadius:"50%",filter:"blur(70px)",opacity:0.55 },
  dim:{ position:"absolute",top:"28%",bottom:"22%",left:0,right:0,background:"radial-gradient(ellipse at center, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0) 70%)" },
  grain:{ position:"absolute",inset:0,backgroundImage:GRAIN,opacity:0.16,mixBlendMode:"overlay" },
  frame:{ position:"relative",height:"100%",maxWidth:480,margin:"0 auto",display:"flex",flexDirection:"column",
    padding:"max(10px, env(safe-area-inset-top)) 0 max(12px, env(safe-area-inset-bottom))",boxSizing:"border-box" },
  progress:{ display:"flex",gap:3,padding:"0 12px" },
  seg:{ flex:1,height:3,borderRadius:2,background:"rgba(255,255,255,0.28)",overflow:"hidden" },
  segFill:{ height:"100%",background:"#fff",transition:"width .3s" },
  topRow:{ display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 12px 0" },
  topTitle:{ fontSize:15,fontWeight:900,letterSpacing:0.5 },
  closeBtn:{ width:36,height:36,borderRadius:"50%",border:"none",background:"rgba(255,255,255,0.14)",color:"#fff",fontSize:16,cursor:"pointer",backdropFilter:"blur(8px)" },
  body:{ flex:1,minHeight:0,overflowY:"auto",display:"flex",flexDirection:"column",scrollbarWidth:"none",WebkitOverflowScrolling:"touch" },
  inner:{ margin:"auto 0",padding:"24px 24px",boxSizing:"border-box",width:"100%" },
  center:{ textAlign:"center" },
  withBody:{ textAlign:"left" },
  eyebrow:{ fontSize:15,fontWeight:800,letterSpacing:0.3 },
  title:{ fontSize:28,fontWeight:900,lineHeight:1.3,marginTop:10,wordBreak:"keep-all",whiteSpace:"pre-line" },
  big:{ fontSize:"clamp(56px, 20vw, 96px)",fontWeight:900,lineHeight:1.05,letterSpacing:-2,marginTop:8 },
  sub:{ fontSize:15,fontWeight:600,opacity:0.85,marginTop:12,lineHeight:1.5,wordBreak:"keep-all" },
  note:{ fontSize:12,opacity:0.6 },
  rangeTabs:{ display:"flex",gap:8,justifyContent:"center",marginTop:30 },
  rangeTab:{ background:"rgba(255,255,255,0.1)",border:"1px solid rgba(255,255,255,0.35)",borderRadius:20,padding:"8px 16px",color:"#fff",fontWeight:800,fontSize:13,cursor:"pointer" },
  pillBtn:{ border:"none",borderRadius:28,padding:"14px 30px",fontWeight:900,fontSize:15,cursor:"pointer" },
  footer:{ textAlign:"center",fontSize:12,opacity:0.55,padding:"6px 0 2px",fontWeight:600 },
  listRow:{ padding:"14px 2px",borderBottom:"1px solid rgba(255,255,255,0.2)" },
  personHead:{ width:"100%",display:"flex",alignItems:"center",flexWrap:"wrap",gap:8,background:"none",border:"none",padding:0,cursor:"pointer",textAlign:"left",color:"#fff" },
  nickname:{ background:"var(--rc-fg)",color:"#111",borderRadius:12,padding:"2px 9px",fontSize:11.5,fontWeight:900 },
  song:{ width:"100%",display:"flex",alignItems:"center",gap:12,background:"rgba(255,255,255,0.08)",border:"1px solid rgba(255,255,255,0.14)",
    borderRadius:14,padding:10,marginBottom:8,cursor:"pointer",textAlign:"left",color:"#fff",backdropFilter:"blur(6px)" },
  firstRow:{ display:"flex",alignItems:"center",gap:10,width:"100%",background:"none",border:"none",padding:"5px 2px",
    color:"#fff",fontSize:13,textAlign:"left",cursor:"pointer" },
  personChip:{ background:"rgba(255,255,255,0.14)",border:"1px solid rgba(255,255,255,0.3)",borderRadius:12,padding:"2px 10px",fontSize:12,fontWeight:700 },
  mixIcon:{ width:52,height:52,borderRadius:10,flexShrink:0,background:"rgba(255,255,255,0.12)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:24 },
  playCircle:{ width:40,height:40,borderRadius:"50%",background:"var(--rc-fg)",color:"#111",fontSize:14,flexShrink:0,
    display:"flex",alignItems:"center",justifyContent:"center",paddingLeft:2,boxSizing:"border-box" },
  songThumb:{ width:64,height:64,borderRadius:8,overflow:"hidden",flexShrink:0,background:"rgba(255,255,255,0.12)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:22 },
};

const s = {
  root:{ minHeight:"100vh", background:C.bg, colorScheme:"light", fontFamily:"'Noto Sans KR','Apple SD Gothic Neo',sans-serif", color:C.text },
  header:{ position:"sticky",top:0,zIndex:100,background:"rgba(240,244,232,0.96)",backdropFilter:"blur(14px)",borderBottom:`1px solid ${C.border}` },
  headerInner:{ maxWidth:700,margin:"0 auto",padding:"10px 16px",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:8 },
  logoBtn:{ background:"none",border:"none",cursor:"pointer",display:"flex",alignItems:"center",gap:10,padding:0 },
  logoTitle:{ fontSize:18,fontWeight:900,color:C.text,lineHeight:1.1 },
  logoSub:{ fontSize:11,color:C.sub,letterSpacing:1 },
  addBtn:{ background:C.accent,border:"none",borderRadius:22,padding:"8px 16px",color:"#fff",fontWeight:800,fontSize:13,cursor:"pointer" },
  installBtn:{ background:C.accent,border:"none",borderRadius:22,padding:"8px 16px",color:"#fff",fontWeight:800,fontSize:13,cursor:"pointer" },
  blueBtn:{ background:C.accent,border:"none",borderRadius:22,padding:"8px 14px",color:"#fff",fontWeight:700,fontSize:12,cursor:"pointer" },
  mgmtBtn:{ background:C.white,border:`1px solid ${C.border}`,borderRadius:22,padding:"8px 12px",color:C.sub,fontWeight:600,fontSize:13,cursor:"pointer" },
  main:{ maxWidth:700,margin:"0 auto",padding:"0 16px 60px" },
  hero:{ background:C.bg2,border:`1px solid ${C.border}`,borderRadius:16,padding:"24px 20px 20px",margin:"18px 0 0" },
  heroLeft:{ display:"flex",flexDirection:"column",alignItems:"flex-start" },
  heroMonth:{ fontSize:12,color:C.sub,fontWeight:600,letterSpacing:1 },
  heroHost:{ fontSize:12,color:C.sub,marginTop:4,lineHeight:1.5 },
  heroTitle:{ fontSize:22,fontWeight:900,margin:"4px 0 4px",color:C.text },
  backBtn:{ background:C.bg3,border:`1px solid ${C.border}`,borderRadius:12,padding:"4px 12px",color:C.sub,fontSize:12,cursor:"pointer",fontWeight:700 },
  playbar:{ background:C.bg2,border:`1px solid ${C.border}`,borderRadius:12,padding:"12px 16px",margin:"12px 0",display:"flex",flexDirection:"column",gap:0 },
  playbarBtn:{ flex:1,background:C.white,border:`1px solid ${C.border}`,borderRadius:10,padding:"8px 4px",color:C.accent,fontWeight:700,fontSize:13,cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:2 },
  playbarBtnActive:{ background:C.accent,border:`1px solid ${C.accent}`,color:"#fff" },
  playbarCount:{ fontWeight:500,opacity:0.75,fontSize:11 },
  playerCard:{ background:C.white,border:`1px solid ${C.border}`,borderRadius:16,padding:16,marginBottom:16 },
  playerHeader:{ display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:10 },
  playerTitle:{ fontWeight:800,fontSize:15,color:C.text },
  playerArtist:{ fontSize:12,color:C.sub,marginTop:3 },
  playerClose:{ background:"none",border:"none",fontSize:16,color:C.sub,cursor:"pointer",padding:"0 4px" },
  playerWrap:{ width:"100%",aspectRatio:"16/9",borderRadius:10,overflow:"hidden",background:"#000" },
  iframe:{ width:"100%",height:"100%",border:"none" },
  playerControls:{ display:"flex",alignItems:"center",justifyContent:"space-between",marginTop:10 },
  playerNavBtn:{ background:C.bg2,border:`1px solid ${C.border}`,borderRadius:10,padding:"8px 16px",color:C.accent,fontWeight:700,fontSize:13,cursor:"pointer" },
  playerCounter:{ fontSize:13,color:C.sub,fontWeight:600 },
  chipRow:{ display:"flex",flexWrap:"wrap",gap:7,margin:"14px 0 4px" },
  chip:{ background:C.white,border:`1px solid ${C.border}`,borderRadius:20,padding:"5px 12px",color:C.sub,fontSize:13,cursor:"pointer",fontWeight:500,display:"flex",alignItems:"center",gap:5 },
  chipActive:{ background:C.accent,border:`1px solid ${C.accent}`,color:"#fff",fontWeight:700 },
  chipDot:{ width:7,height:7,borderRadius:"50%",flexShrink:0 },
  list:{ display:"flex",flexDirection:"column",gap:8 },
  empty:{ textAlign:"center",padding:"48px 0",color:C.sub,display:"flex",flexDirection:"column",alignItems:"center" },
  row:{ scrollMarginTop:72,background:C.white,borderRadius:14,overflow:"hidden",boxShadow:"0 1px 4px rgba(0,0,0,0.06)",border:`1px solid ${C.border}` },
  rowMain:{ display:"flex",alignItems:"center",gap:12,padding:"12px 14px",cursor:"pointer" },
  rowNum:{ fontSize:12,color:C.border,fontWeight:700,minWidth:22 },
  rowThumb:{ flexShrink:0,width:52,height:52,borderRadius:8,overflow:"hidden" },
  rowThumbImg:{ width:"100%",height:"100%",objectFit:"cover" },
  rowThumbEmpty:{ width:"100%",height:"100%",background:C.bg2,display:"flex",alignItems:"center",justifyContent:"center",color:C.sub,fontSize:20 },
  rowInfo:{ flex:1,minWidth:0 },
  rowTitle:{ fontWeight:700,fontSize:15,color:C.text,whiteSpace:"normal",overflow:"hidden",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical" },
  rowTitleExpanded:{ fontWeight:700,fontSize:15,color:C.text,whiteSpace:"normal" },
  rowArtist:{ fontSize:12,color:C.sub,marginTop:2 },
  chevron:{ fontSize:10,color:C.border,flexShrink:0 },
  rowDetail:{ padding:"0 14px 16px",borderTop:`1px solid ${C.border}` },
  playOverlay:{ position:"absolute",inset:0,background:"rgba(0,0,0,0.3)",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:6 },
  playBtn:{ width:50,height:50,borderRadius:"50%",background:C.white,display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,color:C.accent,boxShadow:"0 2px 12px rgba(0,0,0,0.2)" },
  playLabel:{ color:"#fff",fontSize:13,fontWeight:700 },
  stopBtn:{ flex:1,background:C.bg,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 0",fontSize:13,cursor:"pointer",fontWeight:600,color:C.text },
  ytBtn:{ flex:1,background:"#FF0000",color:"#fff",border:"none",borderRadius:8,padding:"8px 0",fontSize:13,cursor:"pointer",fontWeight:700,textDecoration:"none",display:"flex",alignItems:"center",justifyContent:"center" },
  detailComment:{ fontSize:14,color:C.sub,lineHeight:1.6,margin:"8px 0 12px",background:C.bg2,borderRadius:10,padding:"10px 14px",whiteSpace:"pre-wrap" },
  detailFooter:{ display:"flex",justifyContent:"space-between",fontSize:12,color:C.sub,paddingTop:10,borderTop:`1px solid ${C.border}` },
  archive:{ marginTop:36,paddingTop:18,borderTop:`1px solid ${C.border}` },
  groupLabel:{ fontSize:12,fontWeight:800,color:C.sub,letterSpacing:1,marginBottom:12 },
  recapCard:{ position:"relative",overflow:"hidden",display:"block",width:"100%",background:"#15121c",border:"none",borderRadius:20,
    padding:"20px 20px 18px",cursor:"pointer",textAlign:"left",marginBottom:20,boxSizing:"border-box",boxShadow:"0 6px 20px rgba(21,18,28,0.25)" },
  recapBlob:{ position:"absolute",width:220,height:160,borderRadius:"50%",filter:"blur(40px)",opacity:0.6,pointerEvents:"none" },
  recapGrain:{ position:"absolute",inset:0,backgroundImage:GRAIN,opacity:0.18,mixBlendMode:"overlay",pointerEvents:"none" },
  recapOpen:{ background:"#fff",color:"#15121c",borderRadius:20,padding:"8px 16px",fontSize:13,fontWeight:900,flexShrink:0 },
  sectionTitle:{ fontSize:16,fontWeight:800,marginBottom:14,color:C.text },
  archiveDropBtn:{ background:C.bg2,border:`1px solid ${C.border}`,borderRadius:20,padding:"6px 14px",cursor:"pointer",fontSize:13,fontWeight:700,color:C.accent,display:"flex",alignItems:"center",gap:6,whiteSpace:"nowrap" },
  archiveDropList:{ marginTop:10,border:`1px solid ${C.border}`,borderRadius:14,background:C.white,maxHeight:260,overflowY:"auto" },
  archiveDropItem:{ width:"100%",height:48,padding:"0 16px",textAlign:"left",cursor:"pointer",display:"flex",alignItems:"center",gap:10,background:"none",border:"none",borderBottom:`1px solid ${C.border}`,boxSizing:"border-box" },
  archiveDropItemActive:{ background:C.accent },
  archiveDropMonth:{ fontWeight:700,fontSize:14,width:56,flexShrink:0 },
  archiveDropTheme:{ flex:1,fontSize:12,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",minWidth:0 },
  searchBox:{ display:"flex",alignItems:"center",gap:8,background:C.white,border:`1px solid ${C.border}`,borderRadius:12,padding:"10px 14px",marginTop:16 },
  searchIcon:{ fontSize:15,flexShrink:0,color:C.sub },
  searchInput:{ flex:1,border:"none",outline:"none",background:"none",fontSize:14,color:C.text,minWidth:0 },
  searchClearBtn:{ background:"none",border:"none",color:C.sub,fontSize:14,cursor:"pointer",padding:"0 2px",flexShrink:0 },
  cmtHead:{ display:"flex",alignItems:"baseline",gap:6,marginBottom:2 },
  cmtText:{ color:C.text,lineHeight:1.5,whiteSpace:"pre-wrap",wordBreak:"keep-all",overflowWrap:"anywhere" },
  commentBadge:{ fontSize:12,color:C.sub,fontWeight:600,flexShrink:0,whiteSpace:"nowrap" },
  overlay:{ position:"fixed",inset:0,zIndex:200,background:"rgba(37,43,30,0.45)",backdropFilter:"blur(6px)",display:"flex",alignItems:"flex-end",justifyContent:"center" },
  modal:{ background:C.bg,borderRadius:"22px 22px 0 0",padding:"20px 20px 40px",width:"100%",maxWidth:640,maxHeight:"92vh",overflowY:"auto" },
  modalHandle:{ width:36,height:4,background:C.border,borderRadius:2,margin:"0 auto 16px" },
  modalTitle:{ fontSize:18,fontWeight:900,marginBottom:4,color:C.text },
  input:{ width:"100%",background:C.white,border:`1px solid ${C.border}`,borderRadius:10,padding:"10px 14px",color:C.text,fontSize:14,boxSizing:"border-box",outline:"none" },
  textarea:{ width:"100%",background:C.white,border:`1px solid ${C.border}`,borderRadius:10,padding:"10px 14px",color:C.text,fontSize:14,boxSizing:"border-box",minHeight:72,resize:"vertical",outline:"none" },
  inlineTagRow:{ display:"flex",gap:8,marginTop:10 },
  inlineTagBtn:{ background:C.accent,border:"none",borderRadius:10,padding:"10px 14px",color:"#fff",fontWeight:700,fontSize:13,cursor:"pointer",whiteSpace:"nowrap" },
  modalBtns:{ display:"flex",gap:10,marginTop:20 },
  cancelBtn:{ flex:1,background:C.bg2,border:`1px solid ${C.border}`,borderRadius:12,padding:14,color:C.sub,fontSize:15,cursor:"pointer" },
  submitBtn:{ flex:1,background:C.accent,border:"none",borderRadius:12,padding:"12px 16px",color:"#fff",fontWeight:800,fontSize:14,cursor:"pointer" },
  exportGrid:{ display:"flex",flexDirection:"column",gap:10,marginBottom:4 },
  exportCard:{ background:C.white,border:`1px solid ${C.border}`,borderRadius:12,padding:"14px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:14,textAlign:"left" },
  importGuide:{ background:C.bg2,border:`1px solid ${C.border}`,borderRadius:12,padding:14,marginBottom:4 },
  mgmtBox:{ background:C.bg2,borderRadius:12,padding:16,marginBottom:14 },
  mgmtSub:{ fontSize:15,fontWeight:800,marginBottom:10,color:C.text },
  themeList:{ maxHeight:240,overflowY:"auto" },
  themeRow:{ display:"flex",alignItems:"flex-start",gap:8,padding:"8px 0",borderBottom:`1px solid ${C.border}`,textAlign:"left" },
  themeRowMonth:{ fontWeight:700,fontSize:14,width:56,flexShrink:0,color:C.text,textAlign:"left" },
  themeRowContent:{ flex:1,fontSize:13,color:C.accent,fontWeight:600,textAlign:"left",overflow:"hidden",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical" },
  themeRowHost:{ width:64,flexShrink:0,fontSize:12,color:C.sub,fontWeight:600,textAlign:"right",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",paddingTop:1 },
  themeRowHostSelect:{ width:64,flexShrink:0,fontSize:12,color:C.accent,fontWeight:600,background:C.white,border:`1px solid ${C.border}`,borderRadius:6,padding:"1px 2px" },
  hostChip:{ background:C.white,border:`1px solid ${C.border}`,borderRadius:14,padding:"4px 10px",fontSize:13,fontWeight:700,color:C.text },
  hostRow:{ display:"flex",alignItems:"center",gap:4,padding:"6px 0",borderBottom:`1px solid ${C.border}` },
  delBtn:{ background:"none",border:"none",color:C.sub,fontSize:13,cursor:"pointer",padding:"2px 6px",fontWeight:700 },
  editToggleBtn:{ background:"none",border:`1px solid ${C.border}`,borderRadius:14,padding:"4px 12px",color:C.sub,fontSize:12,fontWeight:700,cursor:"pointer" },
  editActiveBtn:{ background:C.accent,border:`1px solid ${C.accent}`,borderRadius:14,padding:"4px 12px",color:"#fff",fontSize:12,fontWeight:700,cursor:"pointer" },
  toast:{ position:"fixed",bottom:28,left:"50%",transform:"translateX(-50%)",background:C.text,borderRadius:20,padding:"12px 24px",color:"#fff",fontSize:14,fontWeight:700,zIndex:300,whiteSpace:"nowrap",boxShadow:"0 4px 20px rgba(0,0,0,0.2)" },
  iosStep:{ display:"flex",alignItems:"flex-start",gap:14,padding:"12px 14px",background:C.bg2,borderRadius:12 },
  iosNum:{ width:28,height:28,borderRadius:"50%",background:C.accent,color:"#fff",display:"flex",alignItems:"center",justifyContent:"center",fontWeight:900,fontSize:14,flexShrink:0 },
  iosStepTitle:{ fontWeight:700,fontSize:14,color:C.text,marginBottom:3 },
  iosStepDesc:{ fontSize:13,color:C.sub,lineHeight:1.5 },
  iosIcon:{ background:C.border,borderRadius:6,padding:"1px 6px",fontSize:12,fontWeight:700,color:C.text },
  editBtn:{ flex:1,background:C.bg2,border:`1px solid ${C.border}`,borderRadius:8,padding:"8px 0",fontSize:13,cursor:"pointer",fontWeight:600,color:C.accent },
  deleteBtn:{ flex:1,background:"#FEF2F2",border:"1px solid #FECACA",borderRadius:8,padding:"8px 0",fontSize:13,cursor:"pointer",fontWeight:600,color:"#DC2626" },
};
