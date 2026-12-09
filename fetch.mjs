// 국토부 실거래가 → data.js 생성.  실행: node fetch.mjs [changwon|daegu]   (키는 .env, 원본 응답은 cache/ 에 저장돼 재실행이 빠름)
import fs from 'node:fs';

const env = !fs.existsSync('.env') ? process.env : Object.fromEntries(fs.readFileSync('.env', 'utf8').split(/\r?\n/).filter((l) => l.includes('='))
  .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const NAVER_ID = 'm3hq0l6jv7';
const CITIES = {
  changwon: { pre: '경상남도 창원시', out: '.', GU: { 48121: '의창구', 48123: '성산구', 48125: '마산합포구', 48127: '마산회원구', 48129: '진해구' } },
  // 군위군은 2023.7 대구 편입(27720). 편입 전 거래는 경북 코드라 빠짐
  daegu: { pre: '대구광역시', out: 'daegu', GU: { 27110: '중구', 27140: '동구', 27170: '서구', 27200: '남구', 27230: '북구', 27260: '수성구', 27290: '달서구', 27710: '달성군', 27720: '군위군' } },
  ulsan: { pre: '울산광역시', out: 'ulsan', GU: { 31110: '중구', 31140: '남구', 31170: '동구', 31200: '북구', 31710: '울주군' } },
  gyeongju: { pre: '경상북도', out: 'gyeongju', GU: { 47130: '경주시' } }, // 구가 없어 시 이름을 구 자리에
};
const CITY = CITIES[process.argv[2] || 'changwon'];
if (!CITY) throw new Error(`도시 이름: ${Object.keys(CITIES).join(', ')}`);
const { GU, pre: PRE, out: OUT } = CITY;
fs.mkdirSync(OUT, { recursive: true });
const SVC = {
  아파트: 'RTMSDataSvcAptTrade', // 상세(Dev)는 하루 35회 한도라 기본 사용
  빌라: 'RTMSDataSvcRHTrade2', // 엔드포인트 끝에 2가 붙음
  주택: 'RTMSDataSvcSHTrade',
  오피스텔: 'RTMSDataSvcOffiTrade',
};
const now = new Date(), prev = new Date(now.getFullYear(), now.getMonth() - 1, 1); // 이번 달은 신고가 덜 됐으니 지난달까지
const LAST_Y = prev.getFullYear(), LAST_M = prev.getMonth() + 1;
const YEARS = Array.from({ length: 10 }, (_, i) => LAST_Y - 9 + i);
const MONTHS = [];
for (const y of YEARS) for (let m = 1; m <= 12; m++) if (y < LAST_Y || m <= LAST_M) MONTHS.push(`${y}${String(m).padStart(2, '0')}`);

const RECENT = MONTHS.slice(-3); // 신고 기한(30일)이 있어 최근 3개월은 매번 새로 받음
fs.mkdirSync('cache', { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = (x, n) => (x.match(new RegExp(`<${n}>([^<]*)</${n}>`)) || [])[1]?.trim()
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') ?? '';
const median = (a) => { const s = [...a].sort((p, q) => p - q), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
console.assert(median([3, 1, 2]) === 2 && median([1, 2, 3, 4]) === 2.5, 'median');

async function get(url, init, tries = 4) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, init); if (r.ok) return await r.text(); throw new Error(`HTTP ${r.status}`); }
    catch (e) { if (i >= tries) throw e; await sleep(1000 * 2 ** i); }
  }
}

// ---- 1. 실거래가 받기 (캐시) ----
async function month(svc, lawd, ym) {
  const f = `cache/${svc}_${lawd}_${ym}.xml`;
  if (fs.existsSync(f) && !RECENT.includes(ym)) return fs.readFileSync(f, 'utf8');
  let all = '', page = 1, total = Infinity;
  while ((page - 1) * 1000 < total) {
    await sleep(250); // 초당 호출 제한(429) 피하기
    const x = await get(`https://apis.data.go.kr/1613000/${svc}/get${svc}?serviceKey=${encodeURIComponent(env.DATA_GO_KR_KEY)}&LAWD_CD=${lawd}&DEAL_YMD=${ym}&numOfRows=1000&pageNo=${page}`);
    const code = tag(x, 'resultCode') || tag(x, 'returnReasonCode');
    if (code !== '000') throw new Error(`${svc} ${lawd} ${ym}: ${tag(x, 'resultMsg') || tag(x, 'returnAuthMsg')}`);
    total = +tag(x, 'totalCount') || 0; all += x; page++;
  }
  fs.writeFileSync(f, all);
  return all;
}
async function pool(jobs, n, fn) {
  let i = 0, done = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < jobs.length) { const j = jobs[i++]; await fn(j); if (++done % 100 === 0) console.log(`  ${done}/${jobs.length}`); } }));
}

const trades = []; // {type, gu, dong, key, name, jibun, y, pp(평당가 만원)}
const failed = [], missed = [];
for (const [type, svc] of Object.entries(SVC)) {
  console.log(`[${type}] 받는 중...`);
  const jobs = Object.keys(GU).flatMap((l) => MONTHS.map((ym) => [l, ym]));
  try { await month(svc, jobs[0][0], jobs.at(-1)[1]); } catch (e) { console.warn(`  건너뜀: ${e.message}`); failed.push(type); continue; }
  await pool(jobs, 2, async ([lawd, ym]) => {
    let x; try { x = await month(svc, lawd, ym); } catch (e) { missed.push(`${type} ${lawd} ${ym}`); return; }
    for (const it of x.match(/<item>[\s\S]*?<\/item>/g) || []) {
      if (tag(it, 'cdealType')) continue; // 해제(취소)된 거래 제외
      const price = +tag(it, 'dealAmount').replace(/,/g, '');
      const area = +(type === '주택' ? tag(it, 'totalFloorAr') : tag(it, 'excluUseAr'));
      if (!price || !area) continue;
      const dong = tag(it, 'umdNm'), jibun = tag(it, 'jibun'), name = tag(it, { 아파트: 'aptNm', 오피스텔: 'offiNm' }[type] || 'mhouseNm');
      trades.push({
        type, gu: GU[lawd], dong, jibun, name,
        key: type === '아파트' ? tag(it, 'aptSeq') || `${lawd}-${dong}-${name}` : `${lawd}-${dong}-${jibun}-${name}`,
        y: +ym.slice(0, 4), pp: price / (area / 3.3058), by: +tag(it, 'buildYear') || null,
        h: [+`${ym}${tag(it, 'dealDay').padStart(2, '0')}`, price, +area.toFixed(1), +tag(it, 'floor') || null], // 거래내역: 날짜, 가격(만원), 면적, 층
      });
    }
  });
}
console.log(`거래 ${trades.length.toLocaleString()}건`); if (missed.length) console.warn(`못 받은 달 ${missed.length}개:`, missed.slice(0, 10).join(", "));

// ---- 2. 묶기: 동(아파트 기준) / 건물(아파트·빌라 단지) / 주택(동별 평균) ----
function series(list) {
  return YEARS.map((y) => { const v = list.filter((t) => t.y === y).map((t) => t.pp); return v.length ? Math.round(median(v)) : null; });
}
const mode = (a) => { const c = {}; let best = null; for (const v of a) if ((c[v] = (c[v] || 0) + 1) > (c[best] || 0)) best = v; return best; }; // 준공연도: 단지 안에서 가장 많이 나온 값
console.assert(mode([2001, 2005, 2005]) === 2005 && mode([]) === null, 'mode');
// 정부별 상승률: 임기 첫 6개월 vs 마지막 6개월(진행 중이면 최근 6개월) 평당가 중앙값. 각 구간 거래 3건 미만이면 null
const TERMS = [[201705, 202205], [202205, 202504], [202506, 999999]]; // 문재인, 윤석열(파면 2025.4), 이재명 (취임월 기준)
const mi = (ym) => Math.floor(ym / 100) * 12 + (ym % 100) - 1; // yyyymm → 월 번호
const LAST_MI = mi(LAST_Y * 100 + LAST_M);
function terms(list) {
  return TERMS.map(([a, b]) => {
    const s0 = mi(a), e0 = Math.min(mi(b), LAST_MI);
    if (e0 - s0 < 11) return null; // 1년도 안 됐으면 비교 안 함
    const pick = (lo, hi) => list.filter((t) => { const m = mi(Math.floor(t.h[0] / 100)); return m >= lo && m <= hi; }).map((t) => t.pp);
    const p = pick(s0, s0 + 5), q = pick(e0 - 5, e0);
    return p.length >= 3 && q.length >= 3 ? +((median(q) / median(p) - 1) * 100).toFixed(1) : null;
  });
}
// 분기별 평당가 중앙값 (첫 달이 속한 분기부터). 거래 3건 미만인 분기는 null
const qOf = (ymd) => { const ym = Math.floor(ymd / 100); return Math.floor(ym / 100) * 4 + Math.floor(((ym % 100) - 1) / 3); };
const Q0 = qOf(+MONTHS[0] * 100 + 1), Q1 = qOf(+MONTHS.at(-1) * 100 + 1);
function qseries(list) {
  const b = {}; for (const t of list) (b[qOf(t.h[0])] ||= []).push(t.pp);
  return Array.from({ length: Q1 - Q0 + 1 }, (_, i) => b[Q0 + i]?.length >= 3 ? Math.round(median(b[Q0 + i])) : null);
}
console.assert(qOf(20200315) === 2020 * 4 && qOf(20201231) === 2020 * 4 + 3, 'qOf');
console.assert(mi(202001) === 2020 * 12 && mi(202012) - mi(202001) === 11, 'mi');
const group = (list, k) => list.reduce((m, t) => ((m[k(t)] ||= []).push(t), m), {});
const lastI = (s) => s.findLastIndex((v) => v != null);
const usable = (s) => lastI(s) >= s.length - 3 && s.filter((v) => v != null).length >= 3; // 최근 3년 안에 거래 있고 3개 연도 이상

// ---- 3. 좌표 (캐시) ----
const GEO_F = `${OUT}/geocache.json`;
const geo = fs.existsSync(GEO_F) ? JSON.parse(fs.readFileSync(GEO_F, 'utf8')) : {};
let geoFail = 0;
async function geocode(q) {
  if (q in geo) return geo[q];
  try { return await geocode1(q); } catch { geoFail++; return null; } // 한도 초과 등: 저장 안 하고 다음 실행 때 다시 시도
}
async function geocode1(q) {
  const r = JSON.parse(await get(`https://maps.apigw.ntruss.com/map-geocode/v2/geocode?query=${encodeURIComponent(q)}`,
    { headers: { 'x-ncp-apigw-api-key-id': NAVER_ID, 'x-ncp-apigw-api-key': env.NCP_CLIENT_SECRET } }));
  const a = r.addresses?.[0];
  geo[q] = a ? [+(+a.y).toFixed(5), +(+a.x).toFixed(5)] : null;
  return geo[q];
}

const DONGS = [];
for (const [k, list] of Object.entries(group(trades.filter((t) => t.type === '아파트'), (t) => `${t.gu}|${t.dong}`))) {
  const [gu, name] = k.split('|'), s = series(list);
  if (usable(s)) DONGS.push({ name, gu, s, n: list.length, t: terms(list), q: qseries(list) });
}
const BUILDINGS = [];
for (const list of Object.values(group(trades.filter((t) => t.type !== '주택'), (t) => t.key))) {
  const t = list[0], s = series(list);
  BUILDINGS.push({ name: t.name || `${t.dong} ${t.jibun}`, type: t.type, gu: t.gu, dong: t.dong, jibun: t.jibun, s, n: list.length, list, by: mode(list.map((x) => x.by).filter(Boolean)), t: terms(list) });
}
for (const [k, list] of Object.entries(group(trades.filter((t) => t.type === '주택'), (t) => `${t.gu}|${t.dong}`))) {
  const [gu, dong] = k.split('|'), s = series(list);
  if (usable(s) && list.length >= 10) BUILDINGS.push({ name: `${dong} 단독·다가구 평균`, type: '주택', gu, dong, s, n: list.length, area: true, list, t: terms(list) });
}

console.log(`좌표 변환: 동 ${DONGS.length}곳, 건물 ${BUILDINGS.length}곳`);
const geoJobs = [...DONGS.map((d) => [d, `${PRE} ${d.gu} ${d.name}`]),
  ...BUILDINGS.map((b) => [b, b.area ? `${PRE} ${b.gu} ${b.dong}` : `${PRE} ${b.gu} ${b.dong} ${b.jibun}`])];
await pool(geoJobs, 5, async ([o, q]) => { const c = await geocode(q); if (c) [o.lat, o.lng] = c; });
// 택지지구 블록 지번(BL-29-1 등)은 주소로 안 잡힘 → 동 중심에라도 표시 (위치는 대략)
await pool(BUILDINGS.filter((b) => b.lat == null && !b.area), 5, async (b) => { const c = await geocode(`${PRE} ${b.gu} ${b.dong}`); if (c) { [b.lat, b.lng] = c; b.approx = 1; } });
fs.writeFileSync(GEO_F, JSON.stringify(geo));
if (geoFail) console.warn(`좌표 요청 실패 ${geoFail}건 (NCP 한도 확인) → 다음 실행 때 다시 시도`);
const placed = (o) => o.lat != null;
const lost = [...DONGS, ...BUILDINGS].filter((o) => !placed(o));
if (lost.length) console.warn(`좌표 못 찾음 ${lost.length}곳 (지도에서 제외):`, lost.slice(0, 10).map((o) => `${o.dong || o.name} ${o.jibun || ''}`).join(', '));

// ---- 4. 동네 요약 (데이터로 쓴 사실만) ----
const pctOf = (s) => { const i = s.findIndex((v) => v != null); return (s[lastI(s)] / s[i] - 1) * 100; };
for (const d of DONGS) {
  const top = BUILDINGS.filter((b) => b.dong === d.name && b.type === '아파트' && usable(b.s)).sort((a, b) => pctOf(b.s) - pctOf(a.s)).slice(0, 2);
  d.why = `${YEARS[0]}~${YEARS.at(-1)} 아파트 거래 ${d.n.toLocaleString()}건 기준. `
    + (top.length ? `상승을 이끈 단지: ${top.map((b) => `${b.name}(${pctOf(b.s) >= 0 ? '+' : ''}${pctOf(b.s).toFixed(0)}%)`).join(', ')}.` : '');
}

// 거래내역은 크니까 따로 저장하고 패널을 열 때 불러옴 (BUILDINGS 순서와 같음)
for (const b of BUILDINGS) b.hist = b.list.map((t) => t.h).sort((p, q) => q[0] - p[0]);
const out = `// 자동 생성 (node fetch.mjs). 출처: 국토교통부 실거래가. 값 = 연도별 평당가 중앙값(만원/3.3㎡), 거래 없는 해는 null.
window.YEARS = ${JSON.stringify(YEARS)};
window.SOURCE = ${JSON.stringify(`국토교통부 실거래가 · ${MONTHS[0].slice(0, 4)}.${MONTHS[0].slice(4)}~${MONTHS.at(-1).slice(0, 4)}.${MONTHS.at(-1).slice(4)}${failed.length ? ` · ${failed.join('·')} 제외` : ''}`)};
window.CITYQ = ${JSON.stringify({ q0: +MONTHS[0], q: qseries(trades.filter((t) => t.type === '아파트')), t: terms(trades.filter((t) => t.type === '아파트')) })}; // 도시 전체 아파트: 분기 시세(q0=시작 yyyymm), 정부별 상승률
window.DONGS = ${JSON.stringify(DONGS.filter(placed).map(({ name, gu, lat, lng, s, why, t, q }) => ({ name, gu, lat, lng, s, why, t, q })))};
window.BUILDINGS = ${JSON.stringify(BUILDINGS.filter(placed).map(({ name, type, dong, lat, lng, s, n, hist, approx, by, t }) => ({ name, type, dong, lat, lng, s, n, lt: hist[0], t, ...(by && { by }), ...(approx && { approx }) })))};
`;
// 키 만료·장애로 데이터가 크게 빠졌으면 기존 data.js를 덮어쓰지 않음
if (failed.includes('아파트') || failed.includes('주택') || missed.length > 10) { console.error(`중단: 실패한 종류 [${failed}], 못 받은 달 ${missed.length}개 → data.js 유지`); process.exit(1); }
fs.writeFileSync(`${OUT}/data.js`, out);
fs.writeFileSync(`${OUT}/trades.json`, JSON.stringify(BUILDINGS.filter(placed).map((b) => b.hist)));
console.log(`data.js 저장: 동 ${DONGS.filter(placed).length}, 건물 ${BUILDINGS.filter(placed).length}${failed.length ? ` (실패한 종류: ${failed.join(', ')})` : ''}`);
