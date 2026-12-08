// Ver 3.17(府中のトップを開けないとき3回までやり直す。履歴は利用日が過ぎた記録を外し、上限は4000件。除外コート番号を設定画面から決められる。当日の空きはLINEに送らない)
// テニスコート 空き監視スクリプト(GitHub Actions 用)
//   三鷹市   … コートチェッカー(mitaka-tennis-checker.user.js)と同じデータ
//               https://yoyaku-mitaka.jp/reservation/room-data/{roomId}/month?year=&month=
//   都立公園 … コートチェッカー(toei-tennis-checker.user.js)と同じデータ
//               https://kouen.sports.metro.tokyo.lg.jp/web/rsvWOpeInstSrchVacantAjaxAction.do
// を取得し、config.yml のサイトごとの条件に合う空き枠のうち「前回なかった枠」だけを LINE に通知する。
// LINE の設定(Secrets)が無いときは通知せず、ログと実行サマリーに出すだけ。

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

// 設定ページのURL(GitHub Pages)。リポジトリ名から自動で作る
const pageUrl = process.env.PAGE_URL || (process.env.GITHUB_REPOSITORY
  ? (([o, r]) => `https://${o.toLowerCase()}.github.io/${r}/`)(process.env.GITHUB_REPOSITORY.split('/'))
  : '');
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

const cfg = yaml.load(fs.readFileSync(path.join(__dirname, 'config.yml'), 'utf8')) || {};
// 設定画面の選択肢に出す施設の一覧。共有の条件で上書きする前の config.yml の施設を控えておく
const CATALOG_NAMES = {};
for (const id of ['mitaka', 'toei', 'fuchu']) CATALOG_NAMES[id] = ((cfg[id] || {}).facilities || []).map(f => f.name).filter(Boolean);
// 除外コート番号の初期値(config.yml のもの。設定画面に「いまの値」として出す)
const EXCL_DEFAULT = {};
for (const f of ((cfg.mitaka || {}).facilities || [])) if (f.name) EXCL_DEFAULT[f.name] = (f.exclude_courts || []).map(Number).filter(Number.isInteger);
// 施設ごとの「今日から何日後以降の空きだけ通知するか」(config.yml の notify_min_days。0 なら当日も通知)。共有の条件で上書きする前に控える。
// 書いていない施設は、当日の空きを通知しない(1)。近すぎる日の空きは、LINEに送らない(記録と一覧には残す)
const LEAD = {};
for (const id of ['mitaka', 'toei', 'fuchu']) for (const f of ((cfg[id] || {}).facilities || [])) if (f.name && f.notify_min_days != null && Number.isFinite(Number(f.notify_min_days))) LEAD[f.name] = Math.max(0, Number(f.notify_min_days));
const DEFAULT_NOTIFY_MIN_DAYS = 1;
const notifyMinDays = name => (name in LEAD) ? LEAD[name] : DEFAULT_NOTIFY_MIN_DAYS;
// 友達が決めた共有の条件(fetch-conditions.js が GAS から取ったもの)があれば、それで上書きする。
// 無い・読めない場合は config.yml のまま。施設の場所(room_id など)は config.yml の値を使う。
(function applyShared() {
  const f = process.env.SHARED_COND_FILE;
  if (!f || !fs.existsSync(f)) return;
  try {
    const sh = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const id of ['mitaka', 'toei', 'fuchu']) {
      const s = sh[id], base = cfg[id];
      if (!s || !base) continue;
      const byName = new Map((base.facilities || []).map(x => [x.name, x]));
      const wanted = s.facilities || [];
      // 府中は施設名で探すので、config.yml に無い名前もそのまま使う。三鷹・都立は場所の番号が要るので config.yml のものだけ
      const missing = wanted.filter(n => !byName.has(n));
      if (missing.length && id !== 'fuchu') console.log(`${id}: config.yml に無い施設は無視します: ${missing.join('・')}`);
      const pick = n => byName.get(n) || (id === 'fuchu' ? { name: n } : null);
      let facs = wanted.map(pick).filter(Boolean);
      // 設定画面で決めた除外コート番号(施設ごと)。決めていない施設は config.yml のまま
      if (id === 'mitaka' && s.exclude_courts && typeof s.exclude_courts === 'object') {
        facs = facs.map(f => Array.isArray(s.exclude_courts[f.name]) ? Object.assign({}, f, { exclude_courts: s.exclude_courts[f.name].map(Number).filter(Number.isInteger) }) : f);
      }
      const maxN = id === 'toei' ? (sh.limits && sh.limits.toei_max) : id === 'fuchu' ? (sh.limits && sh.limits.fuchu_max) : null;
      if (maxN && facs.length > maxN) { console.log(`${id}: 上限 ${maxN} を超えているので先頭 ${maxN} 件だけ見ます`); facs = facs.slice(0, maxN); }
      Object.assign(base, {
        enabled: s.enabled,
        weekdays: s.weekdays,
        exclude_holidays: s.exclude_holidays,
        time_from: s.time_from,
        days_ahead: s.days_ahead,
        date_from: s.date_from,
        facilities: facs,
      });
    }
    console.log('共有の条件で動きます');
  } catch (e) {
    console.log('共有の条件を読めなかったので config.yml で動きます: ' + e.message);
  }
})();
// LINEに日時を並べる上限(これを超えたら件数の要約だけ送る)
const LINE_MAX = Number(cfg.line_max_items || 10);
// 取られた枠を設定ページに取り消し線で残す時間
const GONE_KEEP_HOURS = Number(cfg.gone_keep_hours || 24);
const RELEASES_MAX = 4000; // 履歴(空きが出た・埋まった)の上限件数

const log = (...a) => console.log(...a);
const pad = n => String(n).padStart(2, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };

// 日本時間の今日
const jst = new Date(Date.now() + 9 * 3600e3);
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const todayUtc = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate());
const startStr = ymd(new Date(todayUtc));
const label = ds => { const d = new Date(ds + 'T00:00:00Z'); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WD[d.getUTCDay()]})`; };
const addDays = (ds, n) => ymd(new Date(Date.parse(ds + 'T00:00:00Z') + n * 86400e3));

// ---------------- サイトごとの条件 ----------------
// 旧形式(三鷹だけ・トップに facilities)にも対応
function condOf(raw) {
  if (!raw || raw.enabled === false) return null;
  const facilities = (raw.facilities || []).filter(Boolean);
  if (!facilities.length) return null;
  const daysAhead = Number(raw.days_ahead || 30);
  return {
    facilities,
    weekdays: (raw.weekdays || WD).map(w => WD.indexOf(String(w))),
    weekdayLabels: (raw.weekdays || WD).map(String),
    excludeHolidays: !!raw.exclude_holidays,
    timeFrom: String(raw.time_from || '00:00'),
    fromMin: toMin(raw.time_from || '00:00'),
    daysAhead,
    endStr: addDays(startStr, daysAhead),
    dateFrom: raw.date_from ? String(raw.date_from) : '',
  };
}
const legacyMitaka = cfg.facilities ? {
  facilities: cfg.facilities, weekdays: cfg.weekdays, exclude_holidays: cfg.exclude_holidays,
  time_from: cfg.time_from, days_ahead: cfg.days_ahead, date_from: cfg.date_from,
} : null;

// 日付・曜日・祝日・時刻の共通チェック
function passDate(c, ds, holidays) {
  if (ds < startStr || ds > c.endStr) return false;
  if (c.dateFrom && ds < c.dateFrom) return false;
  if (!c.weekdays.includes(new Date(ds + 'T00:00:00Z').getUTCDay())) return false;
  if (c.excludeHolidays && holidays[ds]) return false;
  return true;
}

async function getJson(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(3000 * i);
    }
  }
}

// ================= 三鷹市 =================
const MITAKA = {
  id: 'mitaka',
  name: '三鷹',
  bookUrl: 'https://yoyaku-mitaka.jp/reservation',
  prefix: f => `${f.room_id}|`,
  facilities: c => c.facilities.filter(f => f.room_id),
  async collect(c, holidays) {
    const OPEN = 1; // timeslot.status === 1 が空き
    const hits = [], failed = [], seen = new Set();
    const months = [];
    for (let d = new Date(startStr.slice(0, 7) + '-01T00:00:00Z'); ymd(d) <= c.endStr; d.setUTCMonth(d.getUTCMonth() + 1)) {
      months.push([d.getUTCFullYear(), d.getUTCMonth() + 1]);
    }
    for (const f of this.facilities(c)) {
      const excluded = (f.exclude_courts || []).map(Number);
      for (const [y, m] of months) {
        let data;
        try {
          data = await getJson(`${this.bookUrl}/room-data/${f.room_id}/month?year=${y}&month=${m}`);
        } catch (e) {
          const from = `${y}-${pad(m)}-01`;
          failed.push({ prefix: this.prefix(f), from, to: addDays(ymd(new Date(Date.UTC(y, m, 1))), -1), msg: `${f.name} ${m}月: ${e.message}` });
          continue;
        }
        const tips = data.tooltip_data || {};
        for (const ds of Object.keys(data.dates || {}).sort()) {
          if (!passDate(c, ds, holidays)) continue;
          for (const u of (tips[ds] && tips[ds].units) || []) {
            const num = ((u.name || '').match(/(\d+)/) || [])[1];
            if (num && excluded.includes(Number(num))) continue;
            for (const ts of u.timeslots || []) {
              if (ts.status !== OPEN) continue;
              if (toMin(ts.start_time) < c.fromMin) continue;
              const key = `${f.room_id}|${ds}|${u.name}|${ts.start_time}`;
              if (seen.has(key)) continue; // 月をまたぐデータの重複を除く
              seen.add(key);
              hits.push({ site: 'mitaka', facility: f.name, date: ds, court: u.name || '', time: `${ts.start_time}-${ts.end_time}`, key });
            }
          }
        }
        await sleep(500); // サイトに負担をかけないよう少し間隔をあける
      }
    }
    return { hits, failed };
  },
  // 取られた枠の判定用(コート除外)
  courtOk(f, court) {
    const num = ((court || '').match(/(\d+)/) || [])[1];
    return !(num && (f.exclude_courts || []).map(Number).includes(Number(num)));
  },
};

// ================= 都立公園 =================
const TOEI = {
  id: 'toei',
  name: '都立公園',
  bookUrl: 'https://kouen.sports.metro.tokyo.lg.jp/web/',
  base: 'https://kouen.sports.metro.tokyo.lg.jp',
  prefix: f => `toei${f.bld}|`,
  facilities: c => c.facilities.filter(f => f.bld && f.inst),
  courtOk: () => true,
  // コートチェッカーと同じ判定(altの文字を優先)
  isAvailable(item) {
    const alt = item.alt || '', img = item.imgURL || '', s = item.status;
    if (alt) {
      if (alt.includes('期間外')) return false;
      if (alt === '空き' || alt === '一部空き') return true;
      return alt.includes('空き') && !alt.includes('予約') && !alt.includes('なし');
    }
    if (s === 700) return false;
    if (/calendar_(vacant|available|parttime)/.test(img)) return true;
    return img.includes('calendar_') && !/full|maintenance|holiday|non-operating|closed/.test(img);
  },
  async collect(c, holidays) {
    const hits = [], failed = [];
    // クッキー(セッション)を引き継ぐ
    const jar = {};
    const req = async (url, opt = {}) => {
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(url, {
        redirect: 'manual', signal: AbortSignal.timeout(30000), ...opt,
        headers: { 'User-Agent': UA, 'Accept-Language': 'ja', ...(cookie ? { Cookie: cookie } : {}), ...(opt.headers || {}) },
      });
      for (const ck of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [kv] = ck.split(';'); const i = kv.indexOf('=');
        jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        return req(new URL(res.headers.get('location'), url).href, { headers: opt.headers });
      }
      return res;
    };
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const intDay = ds => Number(ds.replace(/-/g, ''));
    const dsOf = n => { const s = String(n); return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`; };
    const hm = t => `${pad(Math.floor(t / 100))}:${pad(t % 100)}`;

    await req(this.base + '/web/');
    // 今週の月曜から
    const dow = new Date(startStr + 'T00:00:00Z').getUTCDay();
    const monday = addDays(startStr, -((dow + 6) % 7));

    for (const f of this.facilities(c)) {
      f._fails = 0;
      const t0 = Date.now(); let weeks = 0;
      let week = monday;
      for (let w = 0; w < 12 && week <= c.endStr; w++) {
        let data = null, reason = '';
        for (let attempt = 1; attempt <= 3 && !data; attempt++) {
          try {
            const useDay = intDay(week);
            await req(this.base + '/web/rsvWOpeInstSrchVacantAction.do', { method: 'POST', headers: form, body: [
              'displayNo=prwrc2000', 'displayNoFrm=prwrc2000', 'applyFlg=0', 'dayofweekClearFlg=1', 'timezoneClearFlg=1',
              'selectPpsClsCd=1000', 'selectPpsCd=1030', `selectBldCd=${f.bld}`, `selectInstCd=${f.inst}`, `iniBCd=${f.bld}`,
              `iniICd=${f.inst}_3`, `useDay=${useDay}`, 'selectSize=0', 'penaltyday=3', `selectAreaBcd=${f.bld}`, 'selectIcd=0',
              'initBcd=null', 'initIcd=null', 'initPpsClPpscd=null'].join('&') });
            await sleep(400); // コートチェッカーの既定値と同じ
            const res = await req(this.base + '/web/rsvWOpeInstSrchVacantAjaxAction.do', { method: 'POST',
              headers: { ...form, 'X-Requested-With': 'XMLHttpRequest' },
              body: ['displayNo=prwrc2000', `useDay=${useDay}`, `bldCd=${f.bld}`, `instCd=${f.inst}`, `transVacantMode=${f.mode || 11}`, 'clearFlag=0'].join('&') });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            // サイトは Shift_JIS で返すので、文字コードを合わせて読む
            const text = new TextDecoder('shift_jis').decode(await res.arrayBuffer());
            const j = JSON.parse(text);
            const items = (j.result || []).reduce((n, tz) => n + (tz.timeResult || []).length, 0);
            if (!items) { reason = 'データ0件'; await sleep(1000); continue; } // 空振りの可能性があるので取り直す
            data = j;
          } catch (e) { reason = e.message; await sleep(1500 * attempt); }
        }
        if (!data) {
          failed.push({ prefix: this.prefix(f), from: week, to: addDays(week, 6), msg: `${f.name} ${label(week)}の週: ${reason}` });
          // 2週続けて失敗したら、その施設は今回あきらめる(残りの週も「失敗」として前回の記録を残す)
          if (++f._fails >= 2) {
            failed.push({ prefix: this.prefix(f), from: addDays(week, 7), to: c.endStr, msg: `${f.name} 以降の週: 連続失敗のため中止` });
            break;
          }
        } else {
          f._fails = 0;
          for (const tz of data.result || []) for (const item of tz.timeResult || []) {
            if (!this.isAvailable(item)) continue;
            const ds = dsOf(item.useDay);
            if (!passDate(c, ds, holidays)) continue;
            if (Math.floor(item.startTime / 100) * 60 + item.startTime % 100 < c.fromMin) continue;
            const start = hm(item.startTime);
            hits.push({
              site: 'toei', facility: f.name, date: ds,
              court: item.alt === '一部空き' ? '一部空き' : '',
              time: `${start}-${hm(item.endTime)}`,
              key: `toei${f.bld}|${ds}||${start}`,
            });
          }
        }
        // 次の週(サイトが返す次週開始日。おかしければ+7日)
        const nw = data && data.nextWeekStartDay ? dsOf(data.nextWeekStartDay) : '';
        week = nw && nw > week ? nw : addDays(week, 7);
        weeks++;
        await sleep(300);
      }
      log(`  ${f.name}: ${weeks}週 ${Math.round((Date.now() - t0) / 1000)}秒`);
    }
    return { hits, failed };
  },
};

// ================= 府中市 =================
// 画面を1枚ずつ進める作り(ASP.NET)なので、ブラウザ(Playwright)で
// コートチェッカー(fuchu-tennis-checker.user.js)と同じ操作をする。
const FUCHU = {
  id: 'fuchu',
  name: '府中',
  bookUrl: 'https://shisetsu.city.fuchu.tokyo.jp/web/Home/WgR_ModeSelect',
  prefix: f => `fuchu:${f.name}|`,
  facilities: c => c.facilities.filter(f => f.name),
  courtOk: () => true,
  async collect(c, holidays) {
    const { chromium } = require('playwright');
    const DEBUG_DIR = path.join(__dirname, 'debug');
    const hits = [], failed = [], seen = new Set();
    const facs = this.facilities(c);
    // 全角英数・波ダッシュ・空白をそろえて施設名を比べる
    const norm = s => String(s).replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[～〜~]/g, '~').replace(/\s/g, '');
    const matchFac = raw => { const r = norm(raw); return facs.find(f => { const n = norm(f.name); return r.includes(n) || n.includes(r); }); };

    const browser = await chromium.launch();
    const ctx = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', userAgent: UA, viewport: { width: 1280, height: 1600 } });
    // 「このページを離れますか?」のダイアログを出させない(コートチェッカーと同じ対策)
    await ctx.addInitScript(() => {
      const orig = window.addEventListener;
      window.addEventListener = function (t, fn, o) { if (t === 'beforeunload') return; return orig.call(this, t, fn, o); };
      try { Object.defineProperty(window, 'onbeforeunload', { get: () => null, set: () => {}, configurable: true }); } catch (e) {}
    });
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept().catch(() => {}));
    page.setDefaultTimeout(60000);
    let stepName = '開始';
    const step = n => { stepName = n; log(`  府中: ${n}`); };

    // 画面遷移(サイトに負担をかけないよう、遷移のあと1秒あける)
    const nav = async fn => {
      await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), fn()]);
      await sleep(1000);
    };
    // ASP.NET のポストバック(コートチェッカーの formSubmit と同じ)
    const submit = (target, arg = '') => nav(() => page.evaluate(([t, a]) => {
      const f = document.querySelector('form');
      const et = f.querySelector('input[name="__EVENTTARGET"]'), ea = f.querySelector('input[name="__EVENTARGUMENT"]');
      if (et) et.value = t;
      if (ea) ea.value = a;
      f.submit();
    }, [target, arg]));
    const check = (id, on = true) => page.evaluate(([id, on]) => {
      const el = document.getElementById(id);
      if (!el) return null;
      if (el.checked !== on) { const l = document.querySelector(`label[for="${id}"]`); (l || el).click(); }
      if (el.checked !== on) { el.checked = on; el.dispatchEvent(new Event('change', { bubbles: true })); }
      return el.checked;
    }, [id, on]);
    // リンク(href="javascript:__doPostBack('x','y')")をたどる
    const followLink = async text => {
      const href = await page.evaluate(t => {
        const a = [...document.querySelectorAll('a')].find(x => x.textContent.trim() === t) ||
          [...document.querySelectorAll('a')].find(x => x.textContent.trim().includes(t));
        return a ? a.getAttribute('href') || '' : null;
      }, text);
      if (href == null) return false;
      const m = href.match(/__doPostBack\('([^']*)'\s*,\s*'([^']*)'\)/);
      if (m) await submit(m[1], m[2]);
      else await nav(() => page.goto(new URL(href, page.url()).href));
      return true;
    };

    // カレンダー画面の絞り込み(1か月表示・曜日・全時間帯)→「表示」
    const YOBI = { 月: 'checkYobi1', 火: 'checkYobi2', 水: 'checkYobi3', 木: 'checkYobi4', 金: 'checkYobi5', 土: 'checkYobi6', 日: 'checkYobi7' };
    const applyFilters = async () => {
      await page.waitForSelector('#btnHyoji', { state: 'attached' });
      await check('radioPeriod1month');
      for (const [w, id] of Object.entries(YOBI)) await check(id, c.weekdayLabels.includes(w));
      await check('checkYobi8', !c.excludeHolidays); // 祝日
      await check('radioJikan4'); // 全時間帯(時刻はこちらで絞る)
      await sleep(300);
      await submit('hyouji');
    };

    // カレンダーの表を読む(コートチェッカーの parseCalendar と同じ考え方)
    const parseCalendar = () => page.evaluate(() => {
      const out = [];
      let y = new Date().getFullYear(), m = new Date().getMonth() + 1, cols = [];
      for (const table of document.querySelectorAll('table')) for (const row of table.querySelectorAll('tr')) {
        const cells = [...row.querySelectorAll('th, td')];
        if (!cells.length) continue;
        const first = cells[0].textContent.trim();
        const ym = first.match(/(\d{4})年(\d{1,2})月/);
        if (ym) {
          y = +ym[1]; m = +ym[2]; cols = [];
          cells.forEach((cell, ci) => {
            if (!(cell.className || '').split(' ').includes('day')) return;
            const dm = cell.textContent.trim().match(/^(\d{1,2})([月火水木金土日])$/);
            if (!dm) return;
            let day = +dm[1], mo = m, yr = y;
            if (cols.length && day < cols[cols.length - 1].day && day <= 15) { mo++; if (mo > 12) { mo = 1; yr++; } }
            if (cols.length && cols[cols.length - 1].mo !== m) { mo = cols[cols.length - 1].mo; yr = cols[cols.length - 1].yr; }
            cols.push({ ci, day, mo, yr });
          });
          continue;
        }
        if (!cols.length || !first || first.length < 3 || first === '施設名' || first === '定員') continue;
        for (const dc of cols) {
          if (dc.ci >= cells.length) continue;
          const t = cells[dc.ci].textContent.trim();
          const cb = cells[dc.ci].querySelector('input[type="checkbox"]');
          out.push({
            fac: first, ds: `${dc.yr}-${String(dc.mo).padStart(2, '0')}-${String(dc.day).padStart(2, '0')}`,
            open: t.includes('○') || t.includes('△'), cb: cb ? cb.id : '',
          });
        }
      }
      return out;
    });

    // 時間帯の画面を読む(コートチェッカーの parseTimeslots と同じ考え方)
    const parseTimeslots = () => page.evaluate(() => {
      const out = [];
      for (const h4 of document.querySelectorAll('h4')) {
        const fac = h4.textContent.trim();
        if (!fac) continue;
        let table = null;
        for (let sib = h4.nextElementSibling; sib && !table; sib = sib.nextElementSibling) {
          table = sib.tagName === 'TABLE' ? sib : sib.querySelector('table');
        }
        if (!table && h4.parentElement) table = h4.parentElement.querySelector('table');
        if (!table) continue;
        const rows = [...table.querySelectorAll('tr')];
        if (!rows.length) continue;
        const head = [...rows[0].querySelectorAll('th, td')];
        const dateText = head[0] ? head[0].textContent.trim() : '';
        const cols = [];
        head.forEach((cell, ci) => {
          if (ci <= 1) return;
          const mm = cell.textContent.trim().match(/(\d{1,2}:\d{2})[～〜~]+(\d{1,2}:\d{2})/);
          if (mm) cols.push({ ci, start: mm[1], end: mm[2] });
        });
        for (const row of rows.slice(1)) {
          const cells = [...row.querySelectorAll('th, td')];
          if (!cells.length) continue;
          const men = cells[0].textContent.trim();
          for (const col of cols) {
            if (col.ci >= cells.length) continue;
            const t = cells[col.ci].textContent.trim();
            if (t.includes('○') || t.includes('△')) out.push({ fac, dateText, men, start: col.start, end: col.end });
          }
        }
      }
      return out;
    });
    const hhmm = t => { const [h, m] = t.split(':'); return `${pad(+h)}:${m}`; };
    // 時間帯の画面の日付の文字から YYYY-MM-DD を作る(選んだ日付の中から月日で探す)
    const dateOf = (text, candidates) => {
      let m = text.match(/(\d{4})[年\/.-](\d{1,2})[月\/.-](\d{1,2})/);
      if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
      m = text.match(/(\d{1,2})[月\/](\d{1,2})/);
      if (m) return candidates.find(ds => ds.slice(5) === `${pad(+m[1])}-${pad(+m[2])}`) || '';
      return candidates.length === 1 ? candidates[0] : '';
    };

    try {
      step('トップを開く');
      // サイトが最初の応答を返さないことがたまにある(about:blank のまま60秒待って失敗する)。短めに待って、数回やり直す
      for (let attempt = 1; ; attempt++) {
        try { await page.goto(this.bookUrl, { waitUntil: 'load', timeout: 45000 }); break; }
        catch (e) {
          if (attempt >= 3) throw e;
          log(`  府中: トップを開けず、やり直します(${attempt}回目の失敗: ${String(e.message).split('\n')[0]})`);
          await sleep(5000 * attempt);
        }
      }
      await sleep(1000);
      step('テニスを選ぶ');
      await page.waitForSelector('#category_06', { state: 'attached' });
      await nav(() => page.evaluate(() => document.getElementById('category_06').click()));
      step('庭球場を選ぶ');
      await page.waitForSelector('#checkShisetsu206001', { state: 'attached' });
      await check('checkShisetsu206001');
      await sleep(300);
      await submit('next');

      for (let month = 0; month < 4; month++) {
        step(`カレンダー(${month + 1}か月目)の絞り込み`);
        await applyFilters();
        step(`カレンダー(${month + 1}か月目)を読む`);
        await page.waitForSelector('#btnHyoji', { state: 'attached' });
        const cal = await parseCalendar();
        const lastDs = cal.map(x => x.ds).sort().pop() || '';
        const targets = cal.filter(x => x.open && x.cb && matchFac(x.fac) && passDate(c, x.ds, holidays));
        log(`  府中: 表 ${cal.length}マス / 対象施設の空き ${targets.length}日 (〜${lastDs})`);

        for (let b = 0; b < targets.length; b += 30) {
          const batch = targets.slice(b, b + 30);
          step(`時間帯を見る ${b + 1}〜${b + batch.length}件目`);
          await page.waitForSelector('#btnHyoji', { state: 'attached' });
          // チェックをいったん全部外して、今回の分だけ付ける
          await page.evaluate(ids => {
            for (const el of document.querySelectorAll('table input[type="checkbox"]:checked')) {
              if (ids.includes(el.id)) continue;
              const l = document.querySelector(`label[for="${el.id}"]`); (l || el).click();
              if (el.checked) { el.checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); }
            }
          }, batch.map(x => x.cb));
          let n = 0;
          for (const x of batch) if (await check(x.cb)) n++;
          if (!n) { log('  府中: チェックできなかったので飛ばします'); continue; }
          await sleep(500);
          await submit('next');
          await page.waitForSelector('h4', { state: 'attached', timeout: 30000 }).catch(() => {});
          const cands = [...new Set(batch.map(x => x.ds))];
          for (const s of await parseTimeslots()) {
            const f = matchFac(s.fac) || matchFac(batch.find(x => norm(x.fac) === norm(s.fac))?.fac || '');
            if (!f) continue;
            const ds = dateOf(s.dateText, cands.filter(d => batch.some(x => x.ds === d && matchFac(x.fac) === f)));
            if (!ds || !passDate(c, ds, holidays)) continue;
            const start = hhmm(s.start);
            if (toMin(start) < c.fromMin) continue;
            const key = `fuchu:${f.name}|${ds}|${s.men}|${start}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hits.push({ site: 'fuchu', facility: f.name, date: ds, court: s.men, time: `${start}-${hhmm(s.end)}`, key });
          }
          log(`  府中: ここまで ${hits.length}枠`);
          step('カレンダーに戻る');
          if (!(await followLink('施設別空き状況'))) throw new Error('カレンダーへ戻るリンクが見つかりません');
        }

        if (!lastDs || lastDs >= c.endStr) break;
        step('翌月へ');
        if (!(await followLink('次へ'))) throw new Error('「次へ」(翌月)のリンクが見つかりません');
      }
    } catch (e) {
      log(`  府中: 「${stepName}」で失敗: ${e.message} / ${page.url()}`);
      fs.mkdirSync(DEBUG_DIR, { recursive: true });
      await page.screenshot({ path: path.join(DEBUG_DIR, 'fuchu-error.png'), fullPage: true }).catch(() => {});
      fs.writeFileSync(path.join(DEBUG_DIR, 'fuchu-error.html'), await page.content().catch(() => ''));
      // 失敗した回は、全施設の前回の記録を残す(途中までに見つけた空きはそのまま使う)
      for (const f of facs) failed.push({ prefix: this.prefix(f), from: startStr, to: c.endStr, msg: `${f.name}: 「${stepName}」で失敗(${e.message})` });
    } finally {
      await browser.close();
    }
    return { hits, failed };
  },
};

const SITES = [
  { mod: MITAKA, cond: condOf(cfg.mitaka || legacyMitaka) },
  { mod: TOEI, cond: condOf(cfg.toei) },
  { mod: FUCHU, cond: condOf(cfg.fuchu) },
].filter(s => s.cond);
// node watch.js mitaka / node watch.js toei … そのサイトだけ処理する(重い都立公園に三鷹の通知が引きずられないよう分ける)
const ONLY = process.argv[2] || '';
const HANDLED = new Set(ONLY ? [ONLY] : ['mitaka', 'toei', 'fuchu']);
const RUN = SITES.filter(s => HANDLED.has(s.mod.id));
const siteOfKey = k => String(k).startsWith('toei') ? 'toei' : String(k).startsWith('fuchu:') ? 'fuchu' : 'mitaka';
const mine = k => HANDLED.has(siteOfKey(k));

// ---------------- LINE ----------------
// LINE_USER_ID の書き方で送り先が変わる
//   all            → botを友だち追加している全員に送信(ブロードキャスト)
//   Uxxxx          → その1人だけに送信
//   Uxxxx,Uyyyy    → 書いた複数人に送信
let lineError = null;
async function pushLine(text) {
  const token = process.env.LINE_TOKEN, toRaw = (process.env.LINE_USER_ID || '').trim();
  if (!token || !toRaw) { log('LINE未設定のため通知はスキップ'); return; }
  const messages = [{ type: 'text', text: text.slice(0, 4900) }];
  const ids = toRaw.split(/[,\s]+/).filter(Boolean);
  let endpoint, body;
  if (toRaw.toLowerCase() === 'all') { endpoint = 'broadcast'; body = { messages }; }
  else if (ids.length === 1) { endpoint = 'push'; body = { to: ids[0], messages }; }
  else { endpoint = 'multicast'; body = { to: ids, messages }; }
  log(`LINE送信先: ${endpoint === 'broadcast' ? '友だち全員' : ids.length + '人'}`);
  const r = await fetch(`https://api.line.me/v2/bot/message/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const detail = r.ok ? 'OK' : await r.text();
  log('LINE送信:', r.status, detail);
  if (!r.ok) {
    process.exitCode = 1;
    lineError = r.status === 429 && /monthly limit/i.test(detail)
      ? '今月のLINE無料枠(通数の上限)に達したため、通知を送れませんでした'
      : `LINE送信エラー(${r.status})`;
    summary(`### ❌ ${lineError}\n${detail}`);
  }
}

// 今月のLINE使用数(上限/使用済み)と友だち数を調べる
async function lineQuota() {
  const token = process.env.LINE_TOKEN;
  if (!token) return null;
  try {
    const h = { headers: { Authorization: `Bearer ${token}` } };
    // LINEの統計は前日分までなので昨日の日付で問い合わせ
    const y = new Date(Date.now() + 9 * 3600e3 - 86400e3).toISOString().slice(0, 10).replace(/-/g, '');
    const [q, c, f] = await Promise.all([
      fetch('https://api.line.me/v2/bot/message/quota', h).then(r => r.json()),
      fetch('https://api.line.me/v2/bot/message/quota/consumption', h).then(r => r.json()),
      fetch(`https://api.line.me/v2/bot/insight/followers?date=${y}`, h).then(r => r.json()).catch(() => ({})),
    ]);
    const reach = f.status === 'ready' ? (f.targetedReaches ?? (f.followers != null ? f.followers - (f.blocks || 0) : null)) : null;
    return { limit: q.type === 'limited' ? q.value : null, used: c.totalUsage ?? null, reach };
  } catch (e) { log('LINE使用数の取得に失敗:', e.message); return null; }
}

function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

// 同じ施設・日・時間のコートをまとめて1行に
function group(list) {
  const map = new Map();
  for (const h of list) {
    const k = `${h.facility}|${h.date}|${h.time}`;
    if (!map.has(k)) map.set(k, { ...h, courts: [] });
    if (h.court) map.get(k).courts.push(h.court);
  }
  return [...map.values()].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
}
const lineOf = g => `・${label(g.date)} ${g.time} ${g.courts.join('・')}`.trimEnd();

// ---------------- 前回の記録(GAS の Drive に置く) ----------------
// 前回の記録は GAS から読み、今回の結果も GAS に書く(リポジトリの state.json は使わない)。
// 読めないときは、空から始めると今の空きが全部「新しい空き」として通知されてしまうので、何もせずに止める。
// 書けないときは、次回に同じ空きがまた通知されるので、リトライしてもだめならエラーで終わらせる(ログで気づけるように)。
const STATE_VOLATILE = ['checkedAt', 'runOpenAt']; // 巡回ごとに決め直す項目は、前回の分を引き継がない
let STATE_CUR = null;                              // いま持っている記録(読んだもの、または今回書き換えたもの)

async function gasPost(body, tries = 3) {
  const url = process.env.GAS_URL;
  let lastErr = new Error('応答なし');
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'follow',
      });
      const txt = await res.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (e) { /* 応答がJSONでない */ }
      if (j && j.ok === true) return j;
      lastErr = new Error(`応答が想定外(${res.status}) ${txt.slice(0, 120)}`);
      if (j && j.error === 'invalid token') break; // 鍵が違うのは、やり直しても同じ
    } catch (e) { lastErr = e; }
    if (i < tries) await sleep(3000 * i);
  }
  throw lastErr;
}

async function loadState() {
  const url = process.env.GAS_URL, token = process.env.GAS_WRITE_TOKEN;
  if (!url || !token) throw new Error('GAS_URL / GAS_WRITE_TOKEN の設定がありません');
  const j = await gasPost({ action: 'getState', token });
  if (!j.exists) {
    if (process.env.ALLOW_EMPTY_STATE === 'true') { log('前回の記録がまだありません(空から始めます)'); return { keys: [] }; }
    throw new Error('前回の記録が GAS に見つかりません。空から始めると今の空きが全部「新しい空き」として通知されるため、止めました(初めて動かすときだけ、ALLOW_EMPTY_STATE=true を付けます)');
  }
  const d = j.data || {};
  STATE_VOLATILE.forEach(k => { delete d[k]; });
  return d;
}

// 記録を GAS に保存する。extra: 今回の巡回で決まる項目(runOpenAt や、画面に出す条件・施設の一覧)
async function saveState(extra = {}) {
  const token = process.env.GAS_WRITE_TOKEN;
  try {
    const data = { ...(STATE_CUR || {}), checkedAt: new Date().toISOString(), ...extra };
    await gasPost({ token, data });
    log('GASへの保存: 成功');
  } catch (e) {
    log('GASへの保存: 失敗 ' + e.message + '(次回の巡回で、同じ空きがもう一度通知されることがあります)');
    process.exitCode = 1;
  }
}

// ---------------- メイン ----------------
(async () => {
  const reset = process.env.RESET === 'true';
  console.log('Ver 3.17');
  let prevAll;
  try { prevAll = await loadState(); } catch (e) { log('前回の記録を読めません: ' + e.message); process.exit(1); }
  STATE_CUR = prevAll;
  // 他のサイトの記録はそのまま残し、このサイトの分だけ入れ替える
  const others = {
    keys: (prevAll.keys || []).filter(k => !mine(k)),
    slots: (prevAll.slots || []).filter(x => !mine(x.key)),
    gone: (prevAll.gone || []).filter(x => !mine(x.key)),
  };
  const prev = reset ? { keys: [], slots: [], gone: [], line: prevAll.line } : {
    keys: (prevAll.keys || []).filter(mine),
    slots: (prevAll.slots || []).filter(x => mine(x.key)),
    gone: (prevAll.gone || []).filter(x => mine(x.key)),
    line: prevAll.line,
  };
  // 監視しているサイト・施設の一覧(設定ページの設定どおり。データの有無には関係なく全部)
  const watchList = ['mitaka', 'toei', 'fuchu'].flatMap(id => {
    const sec = cfg[id];
    if (!sec || sec.enabled === false) return [];
    return (sec.facilities || []).filter(f => f.name && f.enabled !== false).map(f => ({ site: id, name: f.name }));
  });
  // 巡回の条件(結果の画面に「今この条件で巡回中」として出す。設定の値そのまま)
  const conditions = {};
  ['mitaka', 'toei', 'fuchu'].forEach(id => {
    const sec = cfg[id] || (id === 'mitaka' ? legacyMitaka : null);
    if (!sec || sec.enabled === false) return;
    conditions[id] = {
      weekdays: sec.weekdays || [],
      exclude_holidays: !!sec.exclude_holidays,
      time_from: sec.time_from || '',
      days_ahead: sec.days_ahead || null,
      date_from: sec.date_from || '',
      facilities: (sec.facilities || []).filter(f => f.name && f.enabled !== false).map(f => f.name),
    };
    // 予約できない直近の日数(画面で色を変えるのに使う)。該当する施設だけ入れる
    const lead = {};
    (sec.facilities || []).filter(f => f.name && f.enabled !== false && LEAD[f.name] > 0).forEach(f => { lead[f.name] = LEAD[f.name]; });
    if (Object.keys(lead).length) conditions[id].lead = lead;
    // 除外コートがある施設(画面で「除」のマークを出すのに使う)
    const excl = {};
    (sec.facilities || []).filter(f => f.name && f.enabled !== false && (f.exclude_courts || []).length).forEach(f => { excl[f.name] = f.exclude_courts.map(Number); });
    if (Object.keys(excl).length) conditions[id].exclude = excl;
  });
  // 設定画面で選べる施設の一覧(監視オフの施設も含む。config.yml の名前そのまま)
  const catalog = ['mitaka', 'toei', 'fuchu'].map(id => ({ site: id, names: CATALOG_NAMES[id].length ? CATALOG_NAMES[id] : ((cfg[id] || (id === 'mitaka' ? legacyMitaka : null) || {}).facilities || []).map(f => f.name).filter(Boolean) , ...(id === 'mitaka' ? { exclude: EXCL_DEFAULT } : {}) }));
  const writeState = st => { STATE_CUR = {
    updated: new Date().toISOString(),
    facilities: watchList,
    conditions,
    catalog,
    keys: [...others.keys, ...st.keys].sort(),
    slots: [...others.slots, ...st.slots].sort((a, b) => (a.date + a.time + a.facility + a.court).localeCompare(b.date + b.time + b.facility + b.court)),
    gone: [...others.gone, ...st.gone].sort((a, b) => (a.date + a.time + a.court).localeCompare(b.date + b.time + b.court)),
    line: st.line,
    releases: st.releases || prevAll.releases || [],
  }; };

  if (!RUN.length) {
    // このサイトは監視オフ → 残っている記録を消して終わり
    log(`${ONLY || '全サイト'}: 監視オフ`);
    if (prev.keys.length || prev.slots.length || prev.gone.length) writeState({ keys: [], slots: [], gone: [], line: prevAll.line || null });
    // 監視オフでも、設定画面に出す条件と施設の一覧は GAS に送る(送らないと一覧が古いままになる)
    await saveState({ conditions, catalog });
    return;
  }

  let holidays = {};
  if (RUN.some(s => s.cond.excludeHolidays)) {
    try { holidays = await getJson('https://holidays-jp.github.io/api/v1/date.json'); }
    catch (e) { log('祝日データの取得に失敗(祝日除外なしで続行):', e.message); }
  }

  const hits = [], failed = [];
  let allFailed = true;
  for (const { mod, cond: c } of RUN) {
    log(`[${mod.name}] ${mod.facilities(c).map(f => f.name).join('・')} / ${c.weekdayLabels.join('')} / ${c.timeFrom}以降 / ${startStr}〜${c.endStr}`);
    const t0 = Date.now();
    try {
      const r = await mod.collect(c, holidays);
      log(`[${mod.name}] 所要 ${Math.round((Date.now() - t0) / 1000)}秒`);
      hits.push(...r.hits); failed.push(...r.failed);
      if (r.hits.length || !r.failed.length) allFailed = false;
      log(`[${mod.name}] 空き ${r.hits.length} 枠${r.failed.length ? ` / 取得失敗 ${r.failed.length} 件` : ''}`);
    } catch (e) {
      log(`[${mod.name}] エラー:`, e.message);
      for (const f of mod.facilities(c)) failed.push({ prefix: mod.prefix(f), from: startStr, to: c.endStr, msg: `${f.name}: ${e.message}` });
    }
  }

  if (failed.length) {
    log('取得エラー:\n' + failed.map(e => e.msg).join('\n'));
    summary('### ⚠️ 取得エラー\n' + failed.map(e => `- ${e.msg}`).join('\n'));
    if (allFailed) process.exit(1); // 全部失敗 → 前回結果を消さないようにここで終了
  }

  if (reset) log('基準をリセット: 今の空きをすべて通知します');
  const fresh = hits.filter(h => !prev.keys.includes(h.key));
  // LINEに送るのは、今日から notify_min_days 日後以降の空きだけ(書いていない施設は、当日は送らない)。近すぎる枠は、記録と一覧にだけ残す
  const notifiable = h => h.date >= addDays(startStr, notifyMinDays(h.facility));
  const freshN = fresh.filter(notifiable);

  log(`条件に合う空き: ${hits.length} 枠 / うち新規: ${fresh.length} 枠${freshN.length < fresh.length ? `(通知するのは ${freshN.length} 枠。当日など近すぎる ${fresh.length - freshN.length} 枠は通知しません)` : ''}`);
  const all = group(hits), freshKeys = new Set(fresh.map(h => `${h.facility}|${h.date}|${h.time}`));
  const mark = g => freshKeys.has(`${g.facility}|${g.date}|${g.time}`) ? '🆕 ' : '';
  all.forEach(g => log(`${mark(g) || '   '}${g.facility} ${lineOf(g).slice(1)}`));
  summary(`### 条件に合う空き ${hits.length} 枠(新規 ${fresh.length} 枠)\n` +
    (all.length ? all.map(g => `- ${mark(g)}${g.facility} ${lineOf(g).slice(1)}`).join('\n') : '- なし'));

  const runAt = new Date().toISOString(); // この回の時刻(通知のリンクにも入れて、同じ回の枠を目印にする)
  const newReleases = fresh.map(h => ({ type: 'open', at: runAt, site: h.site || 'mitaka', facility: h.facility, date: h.date, time: h.time, court: h.court, key: h.key }));

  if (freshN.length) {
    // ?openExternalBrowser=1 … LINE内ブラウザではなく、いつものブラウザ(Safariなど)で開かせるLINEの機能
    const ext = u => u + (u.includes('?') ? '&' : '?') + 'openExternalBrowser=1';
    const sitesInFresh = RUN.filter(s => freshN.some(h => h.site === s.mod.id)).map(s => s.mod);
    const viewUrl = pageUrl ? pageUrl.replace(/\/?$/, '/') + 'view/' : '';
    // 以前あった「今の空き一覧」(直下のページ)のリンクは、通知から外した(ページ自体は残してある)
    const links = (viewUrl ? `\n\n空き一覧(合言葉が必要)\n${viewUrl}?openExternalBrowser=1#n=${encodeURIComponent(runAt)}` : '') +
      sitesInFresh.map(m => `\n\n${m.name}の予約サイト\n${ext(m.bookUrl)}`).join('');
    let text;
    if (freshN.length > LINE_MAX) {
      // 多いときは要約だけ(詳しくは一覧ページで)
      const cnt = {};
      freshN.forEach(h => cnt[h.facility] = (cnt[h.facility] || 0) + 1);
      const dates = freshN.map(h => h.date).sort();
      text = `🎾 新しい空きが ${freshN.length}枠 出ました\n` +
        Object.entries(cnt).map(([f, n]) => `${f} ${n}枠`).join('・') +
        `\n(${label(dates[0])}〜${label(dates[dates.length - 1])})` + links;
    } else {
      const byFac = {};
      group(freshN).forEach(g => (byFac[g.facility] ||= []).push(lineOf(g)));
      text = '🎾 コートに空きが出ました\n\n' +
        Object.entries(byFac).map(([f, ls]) => `【${f}】\n${ls.join('\n')}`).join('\n\n') + links;
    }
    await pushLine(text);
  }

  // 取得に失敗した施設・期間の枠は前回の記録を残す(復旧時に誤って「新規」扱いしないため)
  const inFailed = k => failed.some(e => k.startsWith(e.prefix) && (d => d >= e.from && d <= e.to)(k.split('|')[1]));
  const failedKeys = (prev.keys || []).filter(inFailed);
  // 設定ページ(index.html)で表示する一覧。中身が変わったときだけ保存する
  const keys = [...new Set([...hits.map(h => h.key), ...failedKeys])].sort();
  const prevSlots = prev.slots || [];
  const keep = prevSlots.filter(s => failedKeys.includes(s.key) && !hits.some(h => h.key === s.key));
  const slots = [...hits, ...keep].map(({ site, facility, date, court, time, key }) => ({ site: site || 'mitaka', facility, date, court, time, key }))
    .sort((a, b) => (a.date + a.time + a.facility + a.court).localeCompare(b.date + b.time + b.facility + b.court));

  // LINEの使用状況(設定ページに表示)。エラーは次に送信が成功するまで残す
  const quota = await lineQuota();
  const month = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7);
  const prevLine = prev.line || {};
  if (quota && quota.reach == null && prev.line && prev.line.reach != null) quota.reach = prev.line.reach;
  const line = quota ? { ...quota, month, error: lineError || (freshN.length ? null : (prevLine.month === month ? prevLine.error || null : null)) } : (prev.line || null);
  if (quota) log(`LINE今月の使用数: ${quota.used}${quota.limit ? ' / ' + quota.limit : ''}通`);
  if (line && line.limit && line.used >= line.limit && !line.error) line.error = '今月のLINE無料枠を使い切りました。月末まで通知は届きません';
  if (line && line.limit && line.used < line.limit && /使い切りました|上限/.test(line.error || '') && !lineError) line.error = null;

  // 取られた枠(前回あって今回なくなった枠)。条件を変えて対象外になっただけの枠は含めない
  const nowIso = new Date().toISOString();
  const stillTarget = sl => {
    for (const { mod, cond: c } of RUN) {
      const f = mod.facilities(c).find(x => sl.key && sl.key.startsWith(mod.prefix(x)));
      if (!f) continue;
      if (!mod.courtOk(f, sl.court)) return false;
      if (!passDate(c, sl.date, holidays)) return false;
      return toMin(String(sl.time).split('-')[0]) >= c.fromMin;
    }
    return false;
  };
  const nowKeys = new Set(slots.map(x => x.key));
  const goneNow = prevSlots.filter(x => x.key && !nowKeys.has(x.key) && stillTarget(x))
    .map(x => ({ site: x.site || 'mitaka', facility: x.facility, date: x.date, court: x.court, time: x.time, key: x.key, goneAt: nowIso }));
  const limit = Date.now() - GONE_KEEP_HOURS * 3600e3;
  const gone = [...(prev.gone || []), ...goneNow]
    .filter((x, i, a) => !nowKeys.has(x.key) && x.date >= startStr && new Date(x.goneAt) >= limit &&
      a.findIndex(y => y.key === x.key) === i)
    .sort((a, b) => (a.date + a.time + a.court).localeCompare(b.date + b.time + b.court));
  if (goneNow.length) log(`取られた枠: ${goneNow.length} 枠`);
  // 出た時刻と埋まった時刻を、同じ記録(releases)に並べて残す(空いていた期間を出すため)
  const goneReleases = goneNow.map(g => ({ type: 'gone', at: g.goneAt, site: g.site, facility: g.facility, date: g.date, time: g.time, court: g.court, key: g.key }));
  // 利用日が過ぎた枠の記録は、もう使わないので外す(日付がない古い形式の記録は残す)。上限は新しい RELEASES_MAX 件
  const releases = [...(prevAll.releases || []), ...newReleases, ...goneReleases].filter(r => !r.date || r.date >= startStr).slice(-RELEASES_MAX);

  const same = JSON.stringify(keys) === JSON.stringify([...(prev.keys || [])].sort()) && prev.slots &&
    JSON.stringify(slots) === JSON.stringify(prevSlots) &&
    JSON.stringify(line) === JSON.stringify(prev.line || null) &&
    JSON.stringify(gone) === JSON.stringify(prev.gone || []) &&
    releases.length === (prevAll.releases || []).length; // 利用日が過ぎた記録を外したときも書き直す
  if (same && !reset) log('空き状況に変化なし(記録の中身は変えません)');
  else writeState({ keys, slots, gone, line, releases });
  await saveState({ runOpenAt: fresh.length ? runAt : null, conditions, catalog }); // 変化がない回も、最新の記録を GAS に送る(巡回した時刻を残すため)。今回の巡回で新しく見つかったときだけ runOpenAt を付ける
})();
