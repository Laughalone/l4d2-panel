(() => {
  const $ = (id) => document.getElementById(id);
  const FALLBACK_STATUS_MS = 15000;
  const MIN_STATUS_DELAY_MS = 1000;
  const STATUS_JITTER_MS = 500;
  const ADMIN_VIEWS = ['dashboard', 'plugins', 'workshop', 'files', 'logs', 'maintenance', 'tls', 'accounts', 'audit'];
  const state = {
    mode: 'public',
    user: null,
    csrf: '',
    me: null,
    mustChangePassword: false,
    changePassForced: false,
    accounts: [],
    auditScope: 'user',
    auditUser: '',
    auditReqSeq: 0,
    mapsLoaded: false,
    mapsData: null,
    selectedMap: null,
    view: 'dashboard',
    logTimer: null,
    logGroup: 'server',
    logGroupTouched: false,
    logGroups: { server: [], sourcemod: [] },
    logSelected: null,
    history: [],
    histIndex: 0,
    plugins: [],
    unmatchedSources: [],
    selectedPlugin: null,
    pluginTab: 'info',
    pluginInfo: null,
    pluginSource: null,
    pluginCompiled: null,
    pluginCfg: null,
    pluginFiles: null,
    pluginFileOpen: null,
    pluginTransList: null,
    pluginTransFile: null,
    pluginTransSelectedFile: null,
    pluginTransLang: '',
    pluginTransAddedLangs: [],
    pluginTransDrafts: {},
    pluginTransLimit: 300,
    pluginTransNeedsReload: false,
    pluginTransSaving: false,
    pickerRoot: '',
    pickerRootLabel: 'left4dead2',
    pickerDir: '',
    pickerSelected: null,
    pickerPreviewReady: false,
    pickerChecked: new Map(),
    pickerCurrentFiles: [],
    file: null,
    editLocks: {},
    root: '',
    rootLabel: 'left4dead2',
    dir: '',
    update: null,
    updateTimer: null,
    updateDialogMode: 'apply',
    tls: null,
    tlsAuthAction: null,
    workshopData: null,
    workshopJob: null,
    workshopJobTimer: null,
    workshopLinkFile: null,
    workshopSteamcmdDirty: false,
    launchCmdDirty: false,
    launchRunning: false,
    launchRestartTimer: null,
  };
  const ACTIONS = {
    'login.ok': '登入成功',
    'login.fail': '登入失敗',
    'login.lock': '登入鎖定',
    logout: '登出',
    rcon: 'RCON 指令',
    changelevel: '更換地圖',
    'plugin.compile': '編譯插件',
    'plugin.deploy': '部署插件',
    'plugin.rollback': '還原備份',
    'plugin.enable': '啟用插件',
    'plugin.disable': '停用插件',
    'plugin.reload': '重載插件',
    'plugin.source.save': '儲存插件原始碼',
    'plugin.source.push': '推送插件原始碼',
    'plugin.cfg.save': '儲存插件設定檔',
    'plugin.cfg.apply': '套用插件設定檔',
    'plugin.cfg.sync': '同步插件設定檔參數',
    'plugin.files.link': '連結插件相關檔案',
    'plugin.files.unlink': '取消連結插件檔案',
    'plugin.files.save': '儲存插件相關檔案',
    'plugin.files.denied': '拒絕插件檔案修改存取',
    'plugin.translations.save': '儲存插件翻譯檔',
    'plugin.translations.reload': '重新載入翻譯檔',
    'file.save': '儲存檔案',
    'file.denied': '拒絕檔案修改存取',
    'git.commit': 'Git 提交',
    'git.pull': 'Git 拉取',
    'git.push': 'Git 推送',
    'server.start': '啟動伺服器',
    'server.stop': '停止伺服器',
    'server.save': '儲存啟動參數',
    'launch.denied': '拒絕修改啟動參數存取',
    'server.autostart': '開機自動啟動伺服器',
    'server.autostart.save': '儲存開機自動啟動設定',
    'server.kill': '強制結束伺服器',
    'server.restart': '重啟伺服器',
    'server.crash-restart': '異常停止後自動啟動',
    'player.kick': '踢出玩家',
    'player.ban': '封禁玩家',
    'update.check': '檢查更新',
    'update.apply': '更新面板',
    'update.rollback': '回復面板更新',
    'update.denied': '拒絕面板更新操作',
    'logs.purge': '自動清除日誌',
    'tls.settings': '儲存 HTTPS 設定',
    'tls.issue': '申請 HTTPS 憑證',
    'tls.denied': '拒絕 HTTPS 憑證存取',
    'duckdns.update': '更新 DuckDNS IP',
    'account.create': '建立帳號',
    'account.delete': '刪除帳號',
    'account.reset_password': '重設密碼',
    'account.password_change': '變更密碼',
    'account.forced_change_completed': '完成強制變更密碼',
    'account.denied': '拒絕帳號管理存取',
    'workshop.download': '下載工作坊地圖',
    'workshop.update': '更新工作坊地圖',
    'workshop.enable': '啟用工作坊 VPK',
    'workshop.disable': '停用工作坊 VPK',
    'workshop.delete': '刪除工作坊 VPK',
    'workshop.link': '連結工作坊項目',
    'workshop.unlink': '取消連結工作坊',
    'workshop.settings': '儲存工作坊設定',
    'workshop.check': '檢查工作坊更新',
    'workshop.denied': '拒絕工作坊管理存取',
  };

  function toast(message, kind) {
    const el = document.createElement('div');
    el.className = `toast ${kind || ''}`;
    el.textContent = message;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 5200);
  }

  function banner(message) {
    const el = $('banner');
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = message;
  }

  function readCookie(name) {
    for (const part of document.cookie.split(';')) {
      const index = part.indexOf('=');
      if (index === -1) continue;
      if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
    }
    return '';
  }

  async function api(path, options = {}) {
    const method = options.method || 'GET';
    const headers = {};
    if (options.body) headers['Content-Type'] = 'application/json';
    const csrf = options.csrf || state.csrf;
    if (csrf && method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = csrf;
    let res;
    try {
      res = await fetch(path, {
        method,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
        credentials: 'same-origin',
      });
    } catch {
      throw new Error('無法連線到面板。');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !options.allow401) {
      if (data.code !== 'BAD_PASSWORD') handleAuthExpired();
      const err = new Error(data.error || '尚未登入');
      err.status = 401;
      err.code = data.code;
      throw err;
    }
    if (res.status === 403 && data.code === 'PASSWORD_CHANGE_REQUIRED') {
      enforceForcedPasswordChange();
      const err = new Error(data.error || '請先變更密碼。');
      err.status = 403;
      err.code = data.code;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(data.error || '請求失敗');
      err.status = res.status;
      err.code = data.code;
      if (data.details) err.details = data.details;
      throw err;
    }
    return data;
  }

  function stopUpdatePoll() {
    releaseAllSoftLocks();
    if (state.updateTimer) clearInterval(state.updateTimer);
    state.updateTimer = null;
  }

  function hashView() {
    const name = (location.hash || '').replace(/^#\/?/, '');
    return ADMIN_VIEWS.includes(name) ? name : null;
  }

  function updatePublicAdminButton() {
    const btn = $('publicAdminBtn');
    if (btn) btn.textContent = state.user ? '管理後台' : '管理員登入';
  }

  function publicBanner(message) {
    const el = $('publicBanner');
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = message;
  }

  function setPublicCountdown(text) {
    const el = $('publicCountdown');
    if (el && el.textContent !== text) el.textContent = text;
  }

  function computeStatusSchedule(data, nowMs) {
    if (data && typeof data.nextUpdateAt === 'number' && typeof data.serverNow === 'number') {
      const remainingMs = data.nextUpdateAt - data.serverNow;
      return {
        targetLocalAt: nowMs + remainingMs,
        fetchDelayMs: Math.max(MIN_STATUS_DELAY_MS, remainingMs + STATUS_JITTER_MS),
      };
    }
    return {
      targetLocalAt: nowMs + FALLBACK_STATUS_MS,
      fetchDelayMs: FALLBACK_STATUS_MS,
    };
  }

  function createStatusScheduler({ fetcher, onData, onError, setCountdown }) {
    let active = false;
    let fetchTimer = null;
    let countdownTimer = null;
    let targetLocalAt = 0;
    let inFlight = false;
    let generation = 0;

    function clearTimers() {
      if (fetchTimer) {
        clearTimeout(fetchTimer);
        fetchTimer = null;
      }
      if (countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    }

    function renderCountdown() {
      if (!active) {
        setCountdown('');
        return;
      }
      if (inFlight) {
        setCountdown('更新中');
        return;
      }
      if (document.hidden || !targetLocalAt) {
        setCountdown('');
        return;
      }
      const remainingMs = targetLocalAt - Date.now();
      if (remainingMs <= 0) {
        setCountdown('即將更新');
        return;
      }
      setCountdown(`${Math.ceil(remainingMs / 1000)} 秒後更新`);
    }

    function ensureCountdownTimer() {
      if (countdownTimer || !active || document.hidden) return;
      countdownTimer = setInterval(renderCountdown, 500);
    }

    function scheduleFetch(delayMs) {
      if (fetchTimer) {
        clearTimeout(fetchTimer);
        fetchTimer = null;
      }
      if (!active || document.hidden) return;
      const gen = generation;
      fetchTimer = setTimeout(() => {
        fetchTimer = null;
        if (active && gen === generation && !document.hidden) refresh();
      }, delayMs);
    }

    async function refresh(options) {
      if (!active || inFlight) return;
      if (fetchTimer) {
        clearTimeout(fetchTimer);
        fetchTimer = null;
      }
      inFlight = true;
      const gen = generation;
      renderCountdown();
      let delayMs = FALLBACK_STATUS_MS;
      try {
        const data = await fetcher(options);
        if (!active || gen !== generation) return;
        onData(data);
        const sched = computeStatusSchedule(data, Date.now());
        targetLocalAt = sched.targetLocalAt;
        delayMs = sched.fetchDelayMs;
      } catch (err) {
        if (!active || gen !== generation) return;
        onError(err);
        targetLocalAt = Date.now() + FALLBACK_STATUS_MS;
        delayMs = FALLBACK_STATUS_MS;
      } finally {
        if (!active || gen !== generation) return;
        inFlight = false;
        if (!document.hidden) {
          ensureCountdownTimer();
          scheduleFetch(delayMs);
        }
        renderCountdown();
      }
    }

    function start() {
      stop();
      active = true;
      if (!document.hidden) {
        ensureCountdownTimer();
        refresh();
      }
    }

    function stop() {
      active = false;
      generation += 1;
      clearTimers();
      targetLocalAt = 0;
      inFlight = false;
      setCountdown('');
    }

    function handleVisibilityChange() {
      if (!active) return;
      if (document.hidden) {
        clearTimers();
        renderCountdown();
      } else {
        ensureCountdownTimer();
        refresh();
      }
    }

    return { start, stop, refresh, handleVisibilityChange };
  }

  function formatMapTitle(data) {
    const rawMap = data && typeof data.map === 'string' ? data.map : '';
    const info = data && data.mapInfo && typeof data.mapInfo === 'object' ? data.mapInfo : null;
    let titleText = rawMap || '—';
    if (info) {
      if (info.campaign && info.chapter) titleText = `${info.campaign} — ${info.chapter}`;
      else if (info.campaign) titleText = info.campaign;
      else if (info.chapter) titleText = info.chapter;
    }
    return titleText;
  }

  function renderCurrentMapCard({ nameEl, subEl, linkEl, coverEl, data }) {
    const rawMap = data && typeof data.map === 'string' ? data.map : '';
    const info = data && data.mapInfo && typeof data.mapInfo === 'object' ? data.mapInfo : null;
    const titleText = formatMapTitle(data);
    if (nameEl) {
      nameEl.replaceChildren();
      if (info && info.campaign && info.chapter) {
        const campSpan = document.createElement('span');
        campSpan.className = 'map-card-campaign';
        campSpan.textContent = info.campaign;
        const chapSpan = document.createElement('span');
        chapSpan.className = 'map-card-chapter';
        chapSpan.textContent = info.chapter;
        nameEl.append(campSpan, chapSpan);
      } else {
        nameEl.textContent = titleText;
      }
    }
    if (subEl) {
      if (rawMap && titleText !== rawMap) {
        subEl.textContent = rawMap;
        subEl.hidden = false;
      } else {
        subEl.textContent = '';
        subEl.hidden = true;
      }
    }
    if (linkEl) {
      const safeUrl = info && typeof info.workshopUrl === 'string'
        && info.workshopUrl.startsWith('https://steamcommunity.com/')
        ? info.workshopUrl
        : '';
      if (safeUrl) {
        linkEl.href = safeUrl;
        linkEl.hidden = false;
      } else {
        linkEl.removeAttribute('href');
        linkEl.hidden = true;
      }
    }
    if (coverEl) {
      const previewUrl = info && typeof info.previewUrl === 'string'
        && info.previewUrl.startsWith('/api/public/map-preview?')
        ? info.previewUrl
        : '';
      if (previewUrl) {
        if (coverEl.dataset.src !== previewUrl) {
          coverEl.dataset.src = previewUrl;
          coverEl.src = previewUrl;
        }
        coverEl.alt = titleText;
        coverEl.hidden = coverEl.dataset.failed === previewUrl;
      } else {
        coverEl.hidden = true;
        coverEl.removeAttribute('src');
        delete coverEl.dataset.src;
        delete coverEl.dataset.failed;
      }
    }
  }

  for (const imgId of ['publicMapCover', 'mapCover']) {
    const imgEl = $(imgId);
    if (imgEl) {
      imgEl.addEventListener('error', () => {
        if (imgEl.dataset.src) imgEl.dataset.failed = imgEl.dataset.src;
        imgEl.hidden = true;
      });
      imgEl.addEventListener('load', () => {
        delete imgEl.dataset.failed;
        if (imgEl.dataset.src) imgEl.hidden = false;
      });
    }
  }

  function renderCountryCell(td, player, isBot) {
    td.replaceChildren();
    if (isBot) {
      const dash = document.createElement('span');
      dash.className = 'muted';
      dash.textContent = '—';
      td.appendChild(dash);
      return;
    }
    const code = typeof player?.countryCode === 'string' ? player.countryCode.trim().toUpperCase() : '';
    const name = typeof player?.countryName === 'string' ? player.countryName.trim() : '';
    if (!code && !name) {
      const dash = document.createElement('span');
      dash.className = 'muted';
      dash.textContent = '—';
      td.appendChild(dash);
      return;
    }
    const wrap = document.createElement('span');
    wrap.className = 'country-cell';
    if (code === 'LAN') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 20 15');
      svg.setAttribute('width', '18');
      svg.setAttribute('height', '13');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', 'country-lan-icon');
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '1');
      rect.setAttribute('y', '1');
      rect.setAttribute('width', '18');
      rect.setAttribute('height', '13');
      rect.setAttribute('rx', '2');
      rect.setAttribute('fill', 'none');
      rect.setAttribute('stroke', 'currentColor');
      rect.setAttribute('stroke-width', '1.4');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M5 10.5h10M10 4.5v6M6.5 7.5h7');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.3');
      path.setAttribute('stroke-linecap', 'round');
      svg.appendChild(rect);
      svg.appendChild(path);
      wrap.appendChild(svg);
    } else if (/^[A-Z]{2}$/.test(code)) {
      const img = document.createElement('img');
      img.className = 'country-flag';
      img.src = `/api/public/flag/${encodeURIComponent(code)}`;
      img.alt = name || code;
      img.width = 18;
      img.height = 13;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => {
        const badge = document.createElement('span');
        badge.className = 'country-code-fallback';
        badge.textContent = code;
        img.replaceWith(badge);
      }, { once: true });
      wrap.appendChild(img);
    }
    const label = document.createElement('span');
    label.className = 'country-name';
    label.textContent = name || code;
    wrap.appendChild(label);
    td.appendChild(wrap);
  }

  function renderPublicStatus(data) {
    const pill = $('publicStatusPill');
    if (data.online === true) {
      pill.textContent = '運作中';
      pill.className = 'pill status-dot ok';
      $('publicHostname').textContent = data.hostname || '—';
      renderCurrentMapCard({
        nameEl: $('publicMap'),
        subEl: $('publicMapSub'),
        linkEl: $('publicMapLink'),
        coverEl: $('publicMapCover'),
        data,
      });
      if (data.players != null && data.maxPlayers != null) {
        $('publicPlayers').textContent = `${data.players} / ${data.maxPlayers}`;
      } else if (data.players != null) {
        $('publicPlayers').textContent = String(data.players);
      } else {
        $('publicPlayers').textContent = '—';
      }
      $('publicOnlineText').textContent = '運作中';
      $('publicOnlineText').className = 'stat-status-pill status-dot ok';
    } else if (data.online === false) {
      pill.textContent = '已離線';
      pill.className = 'pill status-dot bad';
      $('publicHostname').textContent = '—';
      renderCurrentMapCard({
        nameEl: $('publicMap'),
        subEl: $('publicMapSub'),
        linkEl: $('publicMapLink'),
        coverEl: $('publicMapCover'),
        data: null,
      });
      $('publicPlayers').textContent = '—';
      $('publicOnlineText').textContent = '已離線';
      $('publicOnlineText').className = 'stat-status-pill status-dot bad';
    } else {
      pill.textContent = '檢查中';
      pill.className = 'pill status-dot';
      $('publicHostname').textContent = '—';
      renderCurrentMapCard({
        nameEl: $('publicMap'),
        subEl: $('publicMapSub'),
        linkEl: $('publicMapLink'),
        coverEl: $('publicMapCover'),
        data: null,
      });
      $('publicPlayers').textContent = '—';
      $('publicOnlineText').textContent = '已離線';
      $('publicOnlineText').className = 'stat-status-pill status-dot bad';
    }
    $('publicUpdatedAt').textContent = data.updatedAt ? `更新於 ${formatTime(data.updatedAt)}` : '';

    const list = Array.isArray(data.list) ? data.list : [];
    const body = $('publicPlayerRows');
    body.replaceChildren();
    const table = $('publicPlayersTable');
    const empty = $('publicPlayersEmpty');
    if (list.length > 0) {
      table.hidden = false;
      empty.hidden = true;
      for (const player of list) {
        const tr = document.createElement('tr');
        const nameTd = document.createElement('td');
        nameTd.dataset.label = '名稱';
        nameTd.textContent = player.name || '—';
        tr.appendChild(nameTd);

        const countryTd = document.createElement('td');
        countryTd.dataset.label = '國家';
        renderCountryCell(countryTd, player, false);
        tr.appendChild(countryTd);

        const pingTd = document.createElement('td');
        pingTd.dataset.label = '延遲';
        pingTd.textContent = player.ping !== '' && player.ping != null ? `${player.ping} ms` : '—';
        tr.appendChild(pingTd);

        const connTd = document.createElement('td');
        connTd.dataset.label = '連線時間';
        connTd.textContent = player.connected || '—';
        tr.appendChild(connTd);

        body.appendChild(tr);
      }
    } else {
      table.hidden = true;
      empty.hidden = false;
      if (data.online === true) empty.textContent = '目前沒有玩家在線。';
      else if (data.online === false) empty.textContent = '伺服器目前離線。';
      else empty.textContent = '正在取得伺服器狀態…';
    }
  }

  const FEED_TYPE_META = {
    chat: { label: '聊天', cls: 'chat' },
    boss: { label: '坦克', cls: 'boss' },
    tank: { label: '坦克', cls: 'boss' },
    witch: { label: '女巫', cls: 'witch' },
    combat: { label: '戰況', cls: 'combat' },
    map: { label: '地圖', cls: 'map' },
    join: { label: '加入', cls: 'join' },
    leave: { label: '離開', cls: 'leave' },
    system: { label: '系統', cls: 'system' },
  };
  let publicFeedItems = [];
  let publicFeedAvailable = false;
  let publicFeedFilter = 'all';

  function formatFeedClock(tsSec) {
    if (!Number.isFinite(tsSec) || tsSec <= 0) return '--:--';
    const d = new Date(tsSec * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function matchesFeedFilter(item, filter) {
    if (filter === 'all') return true;
    if (filter === 'chat') return item.type === 'chat';
    if (filter === 'combat') return item.type === 'boss' || item.type === 'tank' || item.type === 'witch' || item.type === 'combat';
    if (filter === 'world') return item.type === 'join' || item.type === 'leave' || item.type === 'map';
    return true;
  }

  function renderFeedRows(listEl, emptyEl, items, filter) {
    if (!listEl || !emptyEl) return;
    const filtered = (items || []).filter((it) => matchesFeedFilter(it, filter));
    listEl.replaceChildren();
    emptyEl.hidden = filtered.length > 0;
    for (let i = filtered.length - 1; i >= 0; i -= 1) {
      const it = filtered[i];
      const meta = FEED_TYPE_META[it.type] || { label: '動態', cls: 'system' };
      const row = document.createElement('div');
      row.className = `feed-item${it.type === 'chat' ? ' is-chat' : ''}`;

      const timeEl = document.createElement('span');
      timeEl.className = 'feed-time';
      timeEl.textContent = formatFeedClock(it.ts);

      const tagEl = document.createElement('span');
      tagEl.className = `feed-tag ${meta.cls}`;
      tagEl.textContent = meta.label;

      row.append(timeEl, tagEl);
      if (it.actor) {
        const actorEl = document.createElement('span');
        actorEl.className = 'feed-actor';
        actorEl.textContent = it.type === 'chat' ? `${it.actor}：` : it.actor;
        row.appendChild(actorEl);
      }
      const textEl = document.createElement('span');
      textEl.className = 'feed-text';
      textEl.textContent = it.text || '';
      row.appendChild(textEl);
      listEl.appendChild(row);
    }
  }

  function renderPublicFeed() {
    const card = $('publicFeedCard');
    const list = $('publicFeedList');
    const empty = $('publicFeedEmpty');
    if (!card || !list || !empty) return;
    card.hidden = !publicFeedAvailable;
    if (!publicFeedAvailable) return;
    renderFeedRows(list, empty, publicFeedItems, publicFeedFilter);
  }

  let adminFeedItems = [];
  let adminFeedPlugin = { installed: false, enabled: false, disabled: false, status: 'missing' };
  let adminFeedCanInstall = false;
  let adminFeedFilter = 'all';

  function renderAdminFeed() {
    const setup = $('adminFeedSetup');
    const titleEl = $('adminFeedSetupTitle');
    const descEl = $('adminFeedSetupDesc');
    const installBtn = $('adminFeedInstallBtn');
    const opNote = $('adminFeedOperatorNote');
    const list = $('adminFeedList');
    const empty = $('adminFeedEmpty');
    if (!list || !empty) return;

    const enabled = Boolean(adminFeedPlugin && adminFeedPlugin.enabled);
    const disabled = Boolean(adminFeedPlugin && adminFeedPlugin.disabled);
    const outdated = Boolean(adminFeedPlugin && adminFeedPlugin.outdated);
    const showUpdateBanner = enabled && outdated && adminFeedCanInstall;
    if (setup) {
      setup.hidden = enabled && !showUpdateBanner;
      if (!enabled || showUpdateBanner) {
        const curVer = adminFeedPlugin && adminFeedPlugin.installedVersion ? `v${adminFeedPlugin.installedVersion}` : '舊版';
        const newVer = adminFeedPlugin && adminFeedPlugin.bundledVersion ? `v${adminFeedPlugin.bundledVersion}` : '新版';
        if (titleEl) {
          if (showUpdateBanner) {
            titleEl.textContent = `文字實況插件有新版本（${curVer} → ${newVer}）`;
          } else {
            titleEl.textContent = disabled
              ? '文字實況插件目前已停用'
              : '尚未安裝文字實況插件（l4d2_panel_feed.smx）';
          }
        }
        if (descEl) {
          if (showUpdateBanner) {
            descEl.textContent = '點擊右側按鈕將自動同步面板內建原始碼、重新編譯部署、透過 RCON 熱重載，並自動綁定更新來源。';
          } else {
            descEl.textContent = disabled
              ? '啟用並載入 l4d2_panel_feed.smx 後，前台與後台即可即時顯示玩家聊天與遊戲戰況。'
              : '點擊右側按鈕將自動編譯、部署、透過 RCON 載入插件並綁定面板更新來源。';
          }
        }
        if (installBtn) {
          installBtn.hidden = !adminFeedCanInstall;
          if (!installBtn.disabled) {
            if (showUpdateBanner) {
              installBtn.textContent = '一鍵更新並重載';
            } else {
              installBtn.textContent = disabled && !outdated ? '一鍵啟用並載入' : '一鍵安裝並載入';
            }
          }
        }
        if (opNote) opNote.hidden = adminFeedCanInstall;
      }
    }
    if (!enabled && adminFeedItems.length === 0) {
      list.replaceChildren();
      empty.hidden = true;
      return;
    }
    renderFeedRows(list, empty, adminFeedItems, adminFeedFilter);
  }

  async function loadAdminFeed() {
    if (!state.user) return;
    try {
      const data = await api('/api/feed?limit=50');
      adminFeedItems = Array.isArray(data && data.items) ? data.items : [];
      adminFeedPlugin = (data && data.plugin) || { installed: false, enabled: false, disabled: false, status: 'missing' };
      adminFeedCanInstall = Boolean(data && data.canInstall);
      renderAdminFeed();
    } catch {
      // Keep previous admin feed state on transient error
    }
  }

  document.querySelectorAll('[data-admin-feed-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      adminFeedFilter = btn.dataset.adminFeedFilter || 'all';
      document.querySelectorAll('[data-admin-feed-filter]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderAdminFeed();
    });
  });

  if ($('adminFeedInstallBtn')) {
    $('adminFeedInstallBtn').addEventListener('click', async () => {
      const btn = $('adminFeedInstallBtn');
      const isUpdate = Boolean(adminFeedPlugin && adminFeedPlugin.enabled && adminFeedPlugin.outdated);
      const isEnable = Boolean(adminFeedPlugin && adminFeedPlugin.disabled && !adminFeedPlugin.enabled && !adminFeedPlugin.outdated);
      const ok = await confirmAction({
        title: isUpdate ? '更新文字實況插件' : (isEnable ? '啟用文字實況插件' : '安裝文字實況插件'),
        body: isUpdate
          ? '將同步面板內建的最新 l4d2_panel_feed.sp 到伺服器 scripting 目錄，重新編譯部署、透過 RCON 熱重載，並綁定面板更新來源。'
          : (isEnable
            ? '將把 l4d2_panel_feed.smx 移回啟用資料夾，並嘗試透過 RCON 立即載入與綁定更新來源。'
            : '將複製內建的 l4d2_panel_feed.sp 到伺服器 scripting 目錄，使用本機 spcomp.exe 編譯部署至 plugins/、透過 RCON 載入並綁定面板更新來源。'),
      });
      if (!ok) return;
      btn.disabled = true;
      btn.textContent = isUpdate ? '編譯更新並重載中…' : (isEnable ? '啟用並載入中…' : '編譯安裝並載入中…');
      try {
        const res = await api('/api/feed/install', { method: 'POST', body: { confirm: true } });
        if (res.plugin) adminFeedPlugin = res.plugin;
        toast(
          res.rconLoaded
            ? (isUpdate ? '已更新並透過 RCON 熱重載文字實況插件！' : (isEnable ? '已啟用並透過 RCON 載入文字實況插件！' : '已安裝並透過 RCON 載入文字實況插件！'))
            : (isUpdate ? '已編譯更新插件（伺服器啟動後將自動載入）。' : (isEnable ? '已啟用插件（伺服器啟動後將自動載入）。' : '已編譯安裝插件（伺服器啟動後將自動載入）。')),
          'ok',
        );
        await loadAdminFeed();
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
        renderAdminFeed();
      }
    });
  }

  async function loadPublicFeed() {
    try {
      const data = await api('/api/public/feed?limit=50', { allow401: true });
      publicFeedAvailable = Boolean(data && data.available);
      publicFeedItems = Array.isArray(data && data.items) ? data.items : [];
      renderPublicFeed();
    } catch {
      // Keep previous feed on transient error
    }
  }

  document.querySelectorAll('[data-feed-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      publicFeedFilter = btn.dataset.feedFilter || 'all';
      document.querySelectorAll('[data-feed-filter]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      renderPublicFeed();
    });
  });

  const publicStatusScheduler = createStatusScheduler({
    fetcher: () => api('/api/public/status', { allow401: true }),
    onData: (data) => {
      publicBanner('');
      renderPublicStatus(data);
      loadPublicFeed();
    },
    onError: (err) => {
      publicBanner(err.message);
    },
    setCountdown: setPublicCountdown,
  });

  function refreshPublicStatus() {
    return publicStatusScheduler.refresh();
  }

  function startPublicStatus() {
    if (state.mode !== 'public') {
      publicStatusScheduler.stop();
      return;
    }
    publicStatusScheduler.start();
  }

  function stopPublicStatus() {
    publicStatusScheduler.stop();
  }

  function closeLoginModal() {
    const dialog = $('loginDialog');
    if (dialog && dialog.open) dialog.close();
  }

  function openLoginModal() {
    $('loginError').hidden = true;
    $('loginError').textContent = '';
    $('password').value = '';
    prepareLogin();
    const dialog = $('loginDialog');
    if (dialog && !dialog.open) dialog.showModal();
    $('username').focus();
  }

  const SURFACE_LABELS = {
    'plugin-source': '插件原始碼',
    'plugin-cfg': '插件設定檔',
    'plugin-extra': '其他設定檔',
    'plugin-trans': '插件翻譯檔',
    files: '檔案編輯器',
  };

  function clearEditLockBanner(bannerEl) {
    if (!bannerEl) return;
    bannerEl.hidden = true;
    bannerEl.textContent = '';
  }

  function renderEditLockBanner(bannerEl, otherEditors) {
    if (!bannerEl) return;
    if (!Array.isArray(otherEditors) || otherEditors.length === 0) {
      clearEditLockBanner(bannerEl);
      return;
    }
    const text = otherEditors
      .map((ed) => {
        const where = SURFACE_LABELS[ed.surface] || ed.surface;
        return `${ed.username}（${where}，${formatTime(ed.acquiredAt)} 開始）`;
      })
      .join('、');
    bannerEl.hidden = false;
    bannerEl.textContent = `提醒：${text} 目前也在編輯此檔案，儲存前請留意是否可能覆蓋彼此的變更。`;
  }

  async function releaseSoftLock(surface) {
    const slot = state.editLocks[surface];
    if (!slot) return;
    if (slot.timer) clearInterval(slot.timer);
    const prevPath = slot.gameRel;
    delete state.editLocks[surface];
    if (slot.bannerEl) clearEditLockBanner(slot.bannerEl);
    if (!prevPath || !state.csrf) return;
    try {
      await api('/api/edit-locks/release', {
        method: 'POST',
        body: { path: prevPath },
      });
    } catch {
      // Ignore release errors when closing or switching files.
    }
  }

  function releaseAllSoftLocks() {
    for (const surface of Object.keys(state.editLocks)) {
      const slot = state.editLocks[surface];
      if (slot && slot.timer) clearInterval(slot.timer);
      if (slot && slot.bannerEl) clearEditLockBanner(slot.bannerEl);
      delete state.editLocks[surface];
    }
    if (!state.csrf) return;
    api('/api/edit-locks/release', { method: 'POST', body: {} }).catch(() => {});
  }

  async function acquireSoftLock(surface, gameRel, bannerEl, { readonly = false } = {}) {
    await releaseSoftLock(surface);
    if (!gameRel) return;
    const slot = { gameRel, bannerEl, readonly, timer: null };
    state.editLocks[surface] = slot;
    const ping = async () => {
      if (state.editLocks[surface] !== slot) return;
      try {
        const data = await api('/api/edit-locks/touch', {
          method: 'POST',
          body: { path: gameRel, surface, readonly },
        });
        if (state.editLocks[surface] !== slot) return;
        renderEditLockBanner(bannerEl, data.otherEditors || []);
      } catch {
        // Keep editor usable if lock heartbeat fails.
      }
    };
    await ping();
    if (state.editLocks[surface] === slot) {
      slot.timer = setInterval(ping, 30 * 1000);
    }
  }

  function roleLabel(role) {
    if (role === 'owner') return '擁有者';
    if (role === 'operator') return '操作員';
    return role || '—';
  }

  function clearGeneratedPasswordModal() {
    if ($('genPassInput')) $('genPassInput').value = '';
    if ($('genPassAccount')) $('genPassAccount').textContent = '';
  }

  function closeGeneratedPasswordModal() {
    clearGeneratedPasswordModal();
    const dialog = $('generatedPasswordDialog');
    if (dialog && dialog.open) dialog.close();
  }

  function openGeneratedPasswordModal({ title, username, password }) {
    $('genPassTitle').textContent = title || '一次性密碼';
    $('genPassAccount').textContent = `帳號：${username}`;
    $('genPassInput').value = password || '';
    const dialog = $('generatedPasswordDialog');
    if (dialog && !dialog.open) dialog.showModal();
    $('genPassInput').focus();
    $('genPassInput').select();
  }

  function clearChangePasswordInputs() {
    if ($('changeCurrentPass')) $('changeCurrentPass').value = '';
    if ($('changeNewPass')) $('changeNewPass').value = '';
    if ($('changeConfirmPass')) $('changeConfirmPass').value = '';
    if ($('changePassError')) {
      $('changePassError').hidden = true;
      $('changePassError').textContent = '';
    }
  }

  function closeChangePasswordModal() {
    state.changePassForced = false;
    clearChangePasswordInputs();
    const dialog = $('changePasswordDialog');
    if (dialog && dialog.open) dialog.close();
  }

  function openChangePasswordModal({ forced = false } = {}) {
    state.changePassForced = Boolean(forced);
    clearChangePasswordInputs();
    $('changePassTitle').textContent = forced ? '請先變更密碼' : '變更密碼';
    $('changePassNotice').hidden = !forced;
    $('changePassCancel').hidden = forced;
    $('changePassLogout').hidden = !forced;
    const dialog = $('changePasswordDialog');
    if (dialog && !dialog.open) dialog.showModal();
    $('changeCurrentPass').focus();
  }

  function enforceForcedPasswordChange() {
    state.mustChangePassword = true;
    if (state.me && state.me.user) state.me.user.mustChangePassword = true;
    stopStatus();
    stopLogs();
    stopWorkshopJobPoll();
    stopLaunchJobPoll();
    stopUpdatePoll();
    stopPublicStatus();
    closePluginDetail();
    closeLoginModal();
    if ($('workshopLinkDialog') && $('workshopLinkDialog').open) $('workshopLinkDialog').close();
    if ($('tlsAuthDialog') && $('tlsAuthDialog').open) $('tlsAuthDialog').close();
    if ($('pluginDeployDialog') && $('pluginDeployDialog').open) $('pluginDeployDialog').close();
    if ($('pluginPushDialog') && $('pluginPushDialog').open) $('pluginPushDialog').close();
    if ($('pluginFilePickerDialog') && $('pluginFilePickerDialog').open) $('pluginFilePickerDialog').close();
    if ($('pluginPushPassword')) $('pluginPushPassword').value = '';
    closeGeneratedPasswordModal();
    $('publicView').hidden = true;
    $('appView').hidden = false;
    document.querySelectorAll('[data-view]').forEach((el) => {
      el.hidden = true;
    });
    openChangePasswordModal({ forced: true });
  }

  function canEditFiles() {
    return Boolean(state.me && state.me.user && state.me.user.role === 'owner');
  }

  function canManageLaunch() {
    return Boolean(state.me && state.me.canManageLaunch);
  }

  function canManageWorkshop() {
    if (!state.me) return false;
    if (typeof state.me.canManageWorkshop === 'boolean') return state.me.canManageWorkshop;
    return Boolean(state.me.user && (state.me.user.role === 'owner' || state.me.user.role === 'operator'));
  }

  function canManageWorkshopSettings() {
    if (!state.me) return false;
    if (typeof state.me.canManageWorkshopSettings === 'boolean') return state.me.canManageWorkshopSettings;
    return Boolean(state.me.user && state.me.user.role === 'owner');
  }

  function canDeleteWorkshop() {
    if (!state.me) return false;
    if (typeof state.me.canDeleteWorkshop === 'boolean') return state.me.canDeleteWorkshop;
    return Boolean(state.me.user && state.me.user.role === 'owner');
  }

  function canManageUpdates() {
    if (!state.me) return false;
    if (typeof state.me.canManageUpdates === 'boolean') return state.me.canManageUpdates;
    return Boolean(state.me.user && state.me.user.role === 'owner');
  }

  function applyUpdatePermissions() {
    const canManage = canManageUpdates();
    const checkBtn = $('updateCheckBtn');
    const rollbackBtn = $('updateRollbackBtn');
    const nowBtn = $('updateNowBtn');
    const banner = $('updateBanner');
    if (checkBtn) {
      checkBtn.hidden = !canManage;
      checkBtn.disabled = !canManage;
    }
    if (!canManage) {
      if (rollbackBtn) rollbackBtn.hidden = true;
      if (nowBtn) nowBtn.hidden = true;
      if (banner) banner.hidden = true;
    }
    const isOwnerUser = Boolean(state.user && state.user.role === 'owner');
    const compileBtn = $('pluginCompileBtn');
    const deployBtn = $('pluginDeployBtn');
    const saveCompileCb = $('pluginSaveAlsoCompile');
    if (compileBtn) compileBtn.hidden = !isOwnerUser;
    if (deployBtn) deployBtn.hidden = !isOwnerUser;
    if (saveCompileCb) {
      saveCompileCb.checked = false;
      const lbl = saveCompileCb.closest('label');
      if (lbl) lbl.hidden = !isOwnerUser;
    }
  }

  function applyWorkshopPermissions() {
    const canManage = canManageWorkshop();
    const canSettings = canManageWorkshopSettings();
    const steamcmdForm = $('workshopSteamcmdForm');
    const pathEl = $('workshopSteamcmdPath');
    const saveBtn = $('workshopSteamcmdSaveBtn');
    const dlForm = $('workshopDownloadForm');
    if (steamcmdForm) steamcmdForm.hidden = !canSettings;
    if (pathEl) {
      pathEl.readOnly = !canSettings;
      if (!canSettings) pathEl.value = '';
    }
    if (saveBtn) {
      saveBtn.hidden = !canSettings;
      saveBtn.disabled = !canSettings;
    }
    if (dlForm) dlForm.hidden = !canManage;
    const dlTab = $('workshopTabDownload');
    const stTab = $('workshopTabSettings');
    if (dlTab) dlTab.hidden = !canManage;
    if (stTab) stTab.hidden = !canSettings;
    if (state.workshopSubtab === 'download' && !canManage) setWorkshopSubtab('installed');
    if (state.workshopSubtab === 'settings' && !canSettings) setWorkshopSubtab('installed');
  }

  function applyLaunchPermissions() {
    const canManage = canManageLaunch();
    const formEl = $('launchForm');
    const introEl = $('launchCardIntro');
    if (formEl) formEl.hidden = !canManage;
    if (introEl) introEl.hidden = !canManage;
    const cmdEl = $('launchCommandLine');
    const saveBtn = $('launchSave');
    const noteEl = $('launchReadOnlyNote');
    const autoEnabled = $('autoStartEnabled');
    const autoDelay = $('autoStartDelay');
    const autoSave = $('autoStartSave');
    if (cmdEl) cmdEl.readOnly = !canManage;
    if (saveBtn) {
      saveBtn.hidden = !canManage;
      saveBtn.disabled = !canManage;
    }
    if (noteEl) noteEl.hidden = canManage;
    if (autoEnabled) autoEnabled.disabled = !canManage;
    if (autoDelay) {
      autoDelay.disabled = !canManage;
      autoDelay.readOnly = !canManage;
    }
    if (autoSave) {
      autoSave.hidden = !canManage;
      autoSave.disabled = !canManage;
    }
    const crashEl = $('crashRestartEnabled');
    if (crashEl) crashEl.disabled = !canManage;
  }

  function applyFilePermissions() {
    const owner = canEditFiles();
    const pushBtn = $('pushBtn');
    const diffBtn = $('diffBtn');
    const note = $('fileReadOnlyNote');
    const editor = $('editor');
    if (pushBtn) {
      pushBtn.hidden = !owner;
      pushBtn.disabled = !owner;
    }
    if (note) note.hidden = owner;
    if (diffBtn) {
      diffBtn.hidden = !owner;
      const canSave = owner && Boolean(state.file && state.file.readable !== false && !state.file.invalidUtf8);
      diffBtn.disabled = !canSave;
    }
    if (editor) {
      const readOnly = !owner || Boolean(state.file && state.file.invalidUtf8);
      editor.readOnly = readOnly;
    }
    applyPluginFileEditorPermissions();
    const installOpenBtn = $('pluginInstallOpenBtn');
    if (installOpenBtn) installOpenBtn.hidden = !owner;
    const checkUpdatesBtn = $('pluginCheckUpdatesBtn');
    if (checkUpdatesBtn) checkUpdatesBtn.hidden = !owner;
    const sourceReposBtn = $('pluginSourceReposBtn');
    if (sourceReposBtn) sourceReposBtn.hidden = !owner;
    const updateFilterWrap = $('pluginUpdateFilterWrap');
    if (updateFilterWrap) updateFilterWrap.hidden = !owner;
    if (!owner && $('pluginUpdateFilter')) $('pluginUpdateFilter').checked = false;
    const checkedColHead = $('pluginCheckedColHead');
    if (checkedColHead) checkedColHead.hidden = !owner;
    const navMaint = $('navMaintenance');
    if (navMaint) navMaint.hidden = !owner;
  }

  function clearSessionState() {
    state.user = null;
    state.csrf = '';
    state.me = null;
    state.mustChangePassword = false;
    state.changePassForced = false;
    state.accounts = [];
    state.auditScope = 'user';
    state.auditUser = '';
    state.auditReqSeq += 1;
    renderAuditTabs();
    updateAuditTabCounts(null);
    state.mapsLoaded = false;
    state.mapsData = null;
    state.selectedMap = null;
    state.file = null;
    state.root = '';
    state.rootLabel = 'left4dead2';
    state.dir = '';
    state.workshopData = null;
    state.workshopJob = null;
    state.workshopLinkFile = null;
    state.workshopSteamcmdDirty = false;
    stopWorkshopJobPoll();
    if ($('navAccounts')) $('navAccounts').hidden = true;
    if ($('navTls')) $('navTls').hidden = true;
    if ($('editorTitle')) {
      $('editorTitle').textContent = '尚未開啟檔案';
      $('editorTitle').title = '';
    }
    if ($('editor')) {
      $('editor').value = '';
      $('editor').disabled = true;
      $('editor').hidden = false;
    }
    if ($('fileInfoBox')) $('fileInfoBox').hidden = true;
    if ($('fileEncodingNote')) $('fileEncodingNote').hidden = true;
    if ($('fileTruncatedNote')) $('fileTruncatedNote').hidden = true;
    applyFilePermissions();
    applyLaunchPermissions();
    applyWorkshopPermissions();
    applyUpdatePermissions();
    if ($('workshopLinkDialog') && $('workshopLinkDialog').open) $('workshopLinkDialog').close();
    if ($('tlsAuthDialog') && $('tlsAuthDialog').open) $('tlsAuthDialog').close();
    if ($('pluginDeployDialog') && $('pluginDeployDialog').open) $('pluginDeployDialog').close();
    if ($('pluginPushDialog') && $('pluginPushDialog').open) $('pluginPushDialog').close();
    if ($('pluginFilePickerDialog') && $('pluginFilePickerDialog').open) $('pluginFilePickerDialog').close();
    if ($('pluginPushPassword')) $('pluginPushPassword').value = '';
    closeGeneratedPasswordModal();
    closeChangePasswordModal();
    closePluginDetail();
  }

  function showPublic() {
    state.mode = 'public';
    stopStatus();
    stopLogs();
    stopWorkshopJobPoll();
    stopUpdatePoll();
    closePluginDetail();
    closeChangePasswordModal();
    closeGeneratedPasswordModal();
    $('appView').hidden = true;
    $('publicView').hidden = false;
    updatePublicAdminButton();
    startPublicStatus();
  }

  function handleAuthExpired() {
    clearSessionState();
    showPublic();
    openLoginModal();
  }

  function applyMe(me) {
    state.user = me.user.username;
    state.csrf = me.csrfToken;
    state.me = me;
    state.mustChangePassword = Boolean(me.user.mustChangePassword);
    $('who').textContent = `${state.user}（${roleLabel(me.user.role)}）`;
    $('versionPill').textContent = `版本 ${me.version || '—'}`;
    if ($('navAccounts')) $('navAccounts').hidden = !me.canManageAccounts;
    if ($('navTls')) $('navTls').hidden = !me.canManageTls;
    applyFilePermissions();
    applyLaunchPermissions();
    applyWorkshopPermissions();
    applyUpdatePermissions();
    updatePublicAdminButton();
  }

  function showApp() {
    state.mode = 'admin';
    stopPublicStatus();
    closeLoginModal();
    $('publicView').hidden = true;
    $('appView').hidden = false;
    if (state.me && state.me.user) {
      $('who').textContent = `${state.user}（${roleLabel(state.me.user.role)}）`;
    } else {
      $('who').textContent = state.user || '';
    }
    if (state.mustChangePassword) {
      enforceForcedPasswordChange();
      return;
    }
    route();
    loadLaunch().catch(() => {});
    if (canManageUpdates()) {
      refreshUpdate().catch(() => {});
      startUpdatePoll();
    }
    if (!state.mapsLoaded) {
      state.mapsLoaded = true;
      loadMaps().catch((err) => {
        state.mapsLoaded = false;
        toast(err.message, 'bad');
      });
    }
  }

  function syncNavigation() {
    const target = hashView();
    if (target) {
      if (state.user) {
        if (state.mustChangePassword) {
          enforceForcedPasswordChange();
          return;
        }
        if (state.mode !== 'admin') showApp();
        else route();
      } else {
        if (state.mode !== 'public') showPublic();
        openLoginModal();
      }
      return;
    }
    if (state.mode !== 'public') showPublic();
  }

  function confirmAction({
    title,
    body,
    danger,
    okLabel,
    withReason = false,
    withDuration = false,
  }) {
    $('confirmTitle').textContent = title;
    $('confirmBody').textContent = body;
    $('confirmOk').textContent = okLabel || '確定';
    $('confirmOk').className = danger ? 'danger' : 'primary';
    const hasExtra = Boolean(withReason || withDuration);
    $('confirmExtra').hidden = !hasExtra;
    $('confirmDurationWrap').hidden = !withDuration;
    $('confirmReasonWrap').hidden = !withReason;
    $('confirmReason').value = '';
    $('confirmDuration').value = '1440';
    const dialog = $('confirmDialog');
    return new Promise((resolve) => {
      const onClose = () => {
        dialog.removeEventListener('close', onClose);
        const accepted = dialog.returnValue === 'ok';
        if (!hasExtra) {
          resolve(accepted);
          return;
        }
        if (!accepted) {
          resolve(null);
          return;
        }
        resolve({
          ok: true,
          reason: $('confirmReason').value,
          minutes: Number($('confirmDuration').value),
        });
      };
      dialog.addEventListener('close', onClose);
      dialog.showModal();
      if (withReason) $('confirmReason').focus();
    });
  }

  function formatTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString('zh-TW', { hour12: false });
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
  }

  function route() {
    if (state.mustChangePassword) {
      enforceForcedPasswordChange();
      return;
    }
    const name = (location.hash || '#/dashboard').replace(/^#\//, '');
    let view = ADMIN_VIEWS.includes(name) ? name : 'dashboard';
    if (view === 'accounts' && !(state.me && state.me.canManageAccounts)) {
      view = 'dashboard';
      history.replaceState(null, '', '/#/dashboard');
    }
    if (view === 'tls' && !(state.me && state.me.canManageTls)) {
      view = 'dashboard';
      history.replaceState(null, '', '/#/dashboard');
    }
    if (view === 'maintenance' && !canEditFiles()) {
      view = 'dashboard';
      history.replaceState(null, '', '/#/dashboard');
    }
    state.view = view;
    document.querySelectorAll('[data-view]').forEach((el) => {
      el.hidden = el.dataset.view !== view;
    });
    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.classList.toggle('active', el.dataset.nav === view);
    });
    banner('');
    if (view !== 'dashboard') stopStatus();
    if (view !== 'logs') stopLogs();
    if (view !== 'workshop') stopWorkshopJobPoll();
    if (view !== 'plugins' && state.selectedPlugin) closePluginDetail();
    if (view === 'dashboard') {
      startStatus();
      loadLaunch();
    }
    if (view === 'plugins') loadPlugins();
    if (view === 'workshop') {
      applyWorkshopPermissions();
      loadWorkshop();
    }
    if (view === 'files') {
      applyFilePermissions();
      loadFileRoots();
    }
    if (view === 'logs') loadLogList();
    if (view === 'maintenance') { loadServerInstallStatus(); loadPlatformStatus(); loadServerCfg(); loadServerBackups(); }
    if (view === 'tls') loadTls();
    if (view === 'accounts') loadAccounts();
    if (view === 'audit') loadAudit();
  }

  function setStatusCountdown(text) {
    const el = $('statusCountdown');
    if (el && el.textContent !== text) el.textContent = text;
  }

  function renderAdminStatus(data) {
    const pill = $('connPill');
    if (data.online === true) {
      banner('');
      pill.textContent = '線上';
      pill.className = 'pill ok';
      $('hostname').textContent = data.hostname || '—';
      renderCurrentMapCard({
        nameEl: $('mapName'),
        subEl: $('mapSub'),
        linkEl: $('mapLink'),
        coverEl: $('mapCover'),
        data,
      });
      const humans = data.humans == null ? '?' : data.humans;
      const max = data.maxPlayers == null ? '?' : data.maxPlayers;
      $('playerCount').textContent = `${humans} / ${max}`;
      $('onlineText').textContent = '已連線';
      $('onlineText').className = 'stat-status-pill compact status-dot ok';
    } else if (data.online === false) {
      pill.textContent = '離線';
      pill.className = 'pill bad';
      $('onlineText').textContent = '未連線';
      $('onlineText').className = 'stat-status-pill compact status-dot bad';
      $('hostname').textContent = '—';
      $('mapName').textContent = '—';
      $('playerCount').textContent = '—';
      banner(data.error || '無法連線至 RCON。');
    } else {
      banner('');
      pill.textContent = '檢查中';
      pill.className = 'pill';
      $('onlineText').textContent = '未連線';
      $('onlineText').className = 'stat-status-pill compact status-dot bad';
      $('hostname').textContent = '—';
      $('mapName').textContent = '—';
      $('playerCount').textContent = '—';
    }
    updateQuickBarFromStatus(data);
    loadAdminFeed();
    $('statusRaw').textContent = data.raw || data.error || '';
    const body = $('playerRows');
    body.replaceChildren();
    const players = data.players || [];
    const empty = $('playersEmpty');
    empty.hidden = players.length > 0;
    if (players.length === 0) {
      empty.textContent = data.online == null ? '正在取得伺服器狀態…' : '尚無玩家資料。';
    }
    for (const player of players) {
      const tr = document.createElement('tr');
      const isBot = String(player.uniqueid || '').trim().toUpperCase() === 'BOT';
      const nameTd = document.createElement('td');
      nameTd.textContent = player.name || '';
      tr.appendChild(nameTd);

      const countryTd = document.createElement('td');
      renderCountryCell(countryTd, player, isBot);
      tr.appendChild(countryTd);

      for (const value of [player.uniqueid, player.connected, player.ping, player.state]) {
        const td = document.createElement('td');
        td.textContent = value || '';
        tr.appendChild(td);
      }
      const actionTd = document.createElement('td');
      const hasUserid = Number.isInteger(player.userid) && player.userid > 0;
      if (!isBot && hasUserid) {
        const wrap = document.createElement('div');
        wrap.className = 'player-actions';
        const kickBtn = document.createElement('button');
        kickBtn.type = 'button';
        kickBtn.className = 'ghost';
        kickBtn.textContent = '踢出';
        kickBtn.addEventListener('click', () => handlePlayerModeration('kick', player));
        const banBtn = document.createElement('button');
        banBtn.type = 'button';
        banBtn.className = 'danger';
        banBtn.textContent = '封禁';
        banBtn.addEventListener('click', () => handlePlayerModeration('ban', player));
        wrap.append(kickBtn, banBtn);
        actionTd.appendChild(wrap);
      }
      tr.appendChild(actionTd);
      body.appendChild(tr);
    }
  }

  function banDurationLabel(minutes) {
    if (minutes === 0) return '永久';
    if (minutes === 30) return '30 分鐘';
    if (minutes === 60) return '1 小時';
    if (minutes === 1440) return '1 天';
    if (minutes === 10080) return '7 天';
    return `${minutes} 分鐘`;
  }

  async function handlePlayerModeration(mode, player) {
    const isBan = mode === 'ban';
    const identity = player.uniqueid ? `${player.name}（${player.uniqueid}）` : player.name;
    const choice = await confirmAction({
      title: isBan ? '封禁玩家' : '踢出玩家',
      body: isBan
        ? `確定要封禁玩家 ${identity}？`
        : `確定要踢出玩家 ${identity}？`,
      danger: true,
      okLabel: isBan ? '確認封禁' : '確認踢出',
      withReason: true,
      withDuration: isBan,
    });
    if (!choice) return;
    const rawReason = choice.reason || '';
    if (/["\;\x00-\x1f\x7f]/.test(rawReason)) {
      toast('原因不可包含引號、分號、換行或控制字元。', 'bad');
      return;
    }
    const reason = rawReason.trim();
    if (reason.length > 80) {
      toast('原因最多 80 個字元。', 'bad');
      return;
    }
    try {
      const endpoint = isBan ? '/api/players/ban' : '/api/players/kick';
      const payload = isBan
        ? { userid: player.userid, minutes: choice.minutes, reason, confirm: true }
        : { userid: player.userid, reason, confirm: true };
      const data = await api(endpoint, { method: 'POST', body: payload });
      if (data.status) renderAdminStatus(data.status);
      else refreshStatus({ force: true });
      toast(
        isBan
          ? `已封禁 ${player.name}（${banDurationLabel(choice.minutes)}）。`
          : `已踢出 ${player.name}。`,
        'ok',
      );
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  const adminStatusScheduler = createStatusScheduler({
    fetcher: (options) => (
      options && options.force
        ? api('/api/status/refresh', { method: 'POST', body: {} })
        : api('/api/status')
    ),
    onData: (data) => {
      renderAdminStatus(data);
      if (state.mode === 'admin' && state.view === 'dashboard') {
        refreshLaunchState().catch(() => {});
      }
    },
    onError: (err) => {
      if (err.status !== 401) banner(err.message);
    },
    setCountdown: setStatusCountdown,
  });

  function refreshStatus(options) {
    return adminStatusScheduler.refresh(options);
  }

  function startStatus() {
    if (state.mode !== 'admin' || state.view !== 'dashboard') {
      adminStatusScheduler.stop();
      return;
    }
    adminStatusScheduler.start();
  }

  function stopStatus() {
    adminStatusScheduler.stop();
  }

  function formatClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-TW', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function updateSelectedMapUI() {
    const textEl = $('mapSelectedText');
    const submitBtn = $('mapSubmitBtn');
    const sel = state.selectedMap;
    if (submitBtn) submitBtn.disabled = !sel;
    if (textEl) {
      if (!sel) {
        textEl.textContent = '請選擇地圖';
      } else {
        const base = sel.label ? `已選：${sel.label}（${sel.name}）` : `已選：${sel.name}`;
        textEl.textContent = sel.vpk && sel.vpk.file ? `${base} · ${sel.vpk.file}` : base;
      }
    }
  }

  function renderMaps() {
    const container = $('mapGroups');
    const emptyEl = $('mapEmpty');
    if (!container) return;
    const query = ($('mapFilter')?.value || '').trim().toLowerCase();
    const groups = Array.isArray(state.mapsData?.groups) ? state.mapsData.groups : [];
    container.replaceChildren();
    let totalRendered = 0;

    for (const group of groups) {
      const vpkBlob = group.vpk ? `${group.vpk.file || ''} ${group.vpk.workshopId || ''}`.toLowerCase() : '';
      const titleMatch = query && (String(group.title || '').toLowerCase().includes(query) || vpkBlob.includes(query));
      const filtered = query && !titleMatch
        ? (group.maps || []).filter((map) => (
          String(map.name || '').toLowerCase().includes(query)
          || (map.label && String(map.label).toLowerCase().includes(query))
        ))
        : (group.maps || []);
      if (filtered.length === 0) continue;
      totalRendered += filtered.length;

      const details = document.createElement('details');
      details.className = 'map-group';
      details.open = query ? true : group.id !== 'official-other';

      const summary = document.createElement('summary');
      summary.className = 'map-group-title';
      summary.textContent = `${group.title}（${filtered.length}）`;
      details.appendChild(summary);

      if (group.vpk && group.vpk.file) {
        const metaRow = document.createElement('div');
        metaRow.className = 'map-vpk-meta';
        const vpkSpan = document.createElement('span');
        vpkSpan.className = 'muted small';
        vpkSpan.textContent = `VPK：${group.vpk.file}`;
        metaRow.appendChild(vpkSpan);
        if (group.vpk.pendingRestart) {
          const pend = document.createElement('span');
          pend.className = 'badge warn';
          pend.textContent = '待重啟載入';
          metaRow.appendChild(pend);
        }
        const safeUrl = typeof group.vpk.workshopUrl === 'string'
          && group.vpk.workshopUrl.startsWith('https://steamcommunity.com/')
          ? group.vpk.workshopUrl
          : '';
        if (safeUrl) {
          const link = document.createElement('a');
          link.className = 'small';
          link.href = safeUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = '工作坊頁面';
          metaRow.appendChild(link);
        }
        details.appendChild(metaRow);
      }

      const list = document.createElement('div');
      list.className = 'map-group-list';

      for (const map of filtered) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'map-item';
        btn.dataset.mapName = map.name;
        btn.title = map.name;
        if (state.selectedMap && state.selectedMap.name === map.name) {
          btn.classList.add('active');
        }
        if (map.label) {
          const labelSpan = document.createElement('span');
          labelSpan.className = 'map-item-label';
          labelSpan.textContent = map.label;
          btn.appendChild(labelSpan);

          const codeSpan = document.createElement('span');
          codeSpan.className = 'map-item-code muted small';
          codeSpan.textContent = map.name;
          btn.appendChild(codeSpan);
        } else {
          const codeSpan = document.createElement('span');
          codeSpan.className = 'map-item-code-only';
          codeSpan.textContent = map.name;
          btn.appendChild(codeSpan);
        }
        btn.addEventListener('click', () => {
          state.selectedMap = { name: map.name, label: map.label || null, groupTitle: group.title, vpk: group.vpk || null };
          container.querySelectorAll('.map-item.active').forEach((el) => el.classList.remove('active'));
          btn.classList.add('active');
          updateSelectedMapUI();
        });
        list.appendChild(btn);
      }

      details.appendChild(list);
      container.appendChild(details);
    }

    if (emptyEl) emptyEl.hidden = totalRendered > 0;
    updateSelectedMapUI();
  }


  const CHANGELEVEL_LINK_ALLOW = new Set([
    'https://forums.alliedmods.net/showthread.php?p=2669850',
    'https://github.com/Target5150/MoYu_Server_Stupid_Plugins',
  ]);

  function renderChangelevelStatus(info) {
    const el = $('mapChangelevelStatus');
    if (!el) return;
    el.replaceChildren();
    const notes = Array.isArray(info && info.notes) ? info.notes : [];
    if (!notes.length) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    for (const note of notes) {
      const p = document.createElement('p');
      const level = note && (note.level === 'ok' || note.level === 'info') ? note.level : 'warn';
      p.className = `banner small ${level}`;
      const text = document.createElement('span');
      text.textContent = note && note.text ? String(note.text) : '';
      p.appendChild(text);
      const href = note && typeof note.href === 'string' ? note.href : '';
      if (href && CHANGELEVEL_LINK_ALLOW.has(href)) {
        p.appendChild(document.createTextNode(' '));
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = (note.linkLabel && String(note.linkLabel)) || href;
        p.appendChild(a);
      }
      el.appendChild(p);
    }
  }

  async function loadMaps({ refresh = false } = {}) {
    const refreshBtn = $('mapRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const data = await api(refresh ? '/api/maps?refresh=1' : '/api/maps');
      state.mapsData = data;
      const statusEl = $('mapStatus');
      if (statusEl) {
        const sourceText = data.source === 'rcon' ? '伺服器 maps * 清單' : '檔案掃描（離線備援）';
        const clock = formatClock(data.fetchedAt);
        statusEl.textContent = `來源：${sourceText}${clock ? `・更新於 ${clock}` : ''}`;
      }
      const warnEl = $('mapWarning');
      if (warnEl) {
        if (data.warning) {
          warnEl.textContent = data.warning;
          warnEl.hidden = false;
        } else {
          warnEl.textContent = '';
          warnEl.hidden = true;
        }
      }
      renderChangelevelStatus(data.changelevel);
      const groups = Array.isArray(data.groups) ? data.groups : [];
      let foundSelected = null;
      let firstAvailable = null;
      for (const group of groups) {
        for (const map of (group.maps || [])) {
          const item = { name: map.name, label: map.label || null, groupTitle: group.title };
          if (!firstAvailable) firstAvailable = item;
          if (state.selectedMap && state.selectedMap.name === map.name) {
            foundSelected = item;
          }
        }
      }
      state.selectedMap = foundSelected || firstAvailable;
      renderMaps();
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function appendConsole(command, output, ok) {
    const el = $('consoleOut');
    el.textContent += `${ok ? '>' : '!'} ${command}\n${output || ''}\n`;
    el.scrollTop = el.scrollHeight;
  }

  const CONSOLE_PRESET_GROUPS = [
    {
      label: '伺服器狀態與地圖',
      items: [
        { command: 'status', desc: '伺服器狀態與玩家列表' },
        { command: 'stats', desc: '伺服器效能統計' },
        { command: 'maps *', desc: '列出可用地圖' },
        { command: 'hostname', desc: '查看伺服器名稱' },
        { command: 'version', desc: '查看遊戲版本' },
        { command: 'sv_cheats', desc: '查看作弊開關狀態' },
        { command: 'sv_tags', desc: '查看伺服器標籤' },
        { command: 'cvarlist ', desc: '列出 CVar（可接前綴）' },
      ],
    },
    {
      label: '玩家與管理',
      items: [
        { command: 'say ', desc: '全服廣播訊息' },
        { command: 'sm_say ', desc: 'SourceMod 全服廣播' },
        { command: 'sm_csay ', desc: '畫面中央廣播' },
        { command: 'kick ', desc: '踢除玩家（名稱或 #userid）' },
        { command: 'sm_kick ', desc: 'SourceMod 踢除玩家' },
        { command: 'sm_slay ', desc: '處死指定玩家' },
        { command: 'sm_map ', desc: 'SourceMod 切換地圖' },
        { command: 'changelevel ', desc: '原生切換地圖' },
      ],
    },
    {
      label: 'SourceMod / Metamod',
      items: [
        { command: 'sm plugins list', desc: '列出已載入插件' },
        { command: 'sm plugins reload ', desc: '重新載入指定插件' },
        { command: 'sm plugins refresh', desc: '重新掃描插件目錄' },
        { command: 'sm version', desc: '查看 SourceMod 版本' },
        { command: 'sm exts list', desc: '列出擴充模組' },
        { command: 'sm_cvar ', desc: '讀取或設定 CVar' },
        { command: 'meta list', desc: '列出 Metamod 插件' },
        { command: 'meta version', desc: '查看 Metamod 版本' },
      ],
    },
    {
      label: '設定與回合',
      items: [
        { command: 'exec server.cfg', desc: '重新執行 server.cfg' },
        { command: 'mp_restartgame 1', desc: '重新開始目前回合' },
      ],
    },
  ];

  function renderConsolePresets() {
    const select = $('consolePreset');
    if (!select) return;
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '常用命令…';
    select.appendChild(placeholder);
    for (const group of CONSOLE_PRESET_GROUPS) {
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.label;
      for (const item of group.items) {
        const opt = document.createElement('option');
        opt.value = item.command;
        opt.textContent = `${item.command.trim()} — ${item.desc}`;
        optgroup.appendChild(opt);
      }
      select.appendChild(optgroup);
    }
    select.addEventListener('change', () => {
      const cmd = select.value;
      if (!cmd) return;
      const input = $('consoleIn');
      input.value = cmd;
      select.value = '';
      input.focus();
      input.setSelectionRange(cmd.length, cmd.length);
    });
  }

  async function sendRcon(command, target) {
    const data = await api('/api/rcon', { method: 'POST', body: { command } });
    if (target) target.textContent = data.output || '（沒有輸出）';
    return data.output || '';
  }

  function formatCfgSyncTooltip(sync) {
    if (!sync) return '';
    if (sync.status === 'uncertain') {
      return '原始碼有無法靜態解析的參數名稱，未標為未同步。';
    }
    if (sync.status === 'out_of_sync') {
      const missing = Number(sync.missing) || 0;
      const obsolete = Number(sync.obsolete) || 0;
      const unresolved = Number(sync.unresolvedCount) || 0;
      if (unresolved > 0 && missing > 0) {
        return `缺 ${missing} 項（另有 ${unresolved} 處參數名稱無法靜態解析）`;
      }
      const parts = [];
      if (missing > 0) parts.push(`缺 ${missing} 項`);
      if (obsolete > 0) parts.push(`多 ${obsolete} 項`);
      return parts.join('、');
    }
    return '';
  }

  function pluginBadges(item) {
    const flags = [];
    if (item.where === 'enabled') flags.push(['啟用中', 'ok', '']);
    else if (item.where === 'disabled') flags.push(['已停用', '', '']);
    else if (item.where === 'both') flags.push(['兩邊都有同名檔', 'bad', '']);
    if (item.hasSource) flags.push(['有源碼', 'ok', '']);
    else flags.push(['無源碼', 'warn', '']);
    if (item.cfgSync && item.cfgSync.status === 'out_of_sync') {
      flags.push(['設定檔未同步', 'warn', formatCfgSyncTooltip(item.cfgSync)]);
    } else if (item.cfgSync && item.cfgSync.status === 'uncertain') {
      flags.push(['比對不確定', 'muted', formatCfgSyncTooltip(item.cfgSync)]);
    }
    if (canEditFiles()) {
      const srcRec = state.pluginSources && state.pluginSources[item.binaryName];
      const catRec = state.pluginCatalogMatches && state.pluginCatalogMatches[item.binaryName];
      if (srcRec && srcRec.lastCheck && srcRec.lastCheck.status === 'update_available') {
        const tip = srcRec.lastCheck.remoteLabel ? `遠端版本：${srcRec.lastCheck.remoteLabel}` : '偵測到新版本';
        flags.push(['有更新', 'warn', tip]);
      } else if (catRec && catRec.status === 'update_available') {
        const tip = catRec.remoteLabel ? `遠端版本：${catRec.remoteLabel}` : '來源庫偵測到新版本';
        flags.push(['有更新', 'warn', tip]);
      }
    }
    return flags;
  }

  function findSelectedPluginItem() {
    if (!state.selectedPlugin) return null;
    return state.plugins.find((item) => item.binaryName === state.selectedPlugin) || null;
  }

  function renderPluginDetailHeader(item) {
    $('pluginDetailTitle').textContent = item.binaryName;
    $('pluginDetailTitle').title = item.binaryName;
    const badgesEl = $('pluginDetailBadges');
    badgesEl.replaceChildren();
    for (const [label, kind, title] of pluginBadges(item)) {
      const badge = document.createElement('span');
      badge.className = kind ? `badge ${kind}` : 'badge';
      badge.textContent = label;
      if (title) badge.title = title;
      badgesEl.appendChild(badge);
    }
    const reloadBtn = $('pluginDetailReloadBtn');
    if (reloadBtn) {
      reloadBtn.hidden = item.where !== 'enabled';
    }
    const updateSrcBtn = $('pluginUpdateFromSourceBtn');
    if (updateSrcBtn) {
      updateSrcBtn.hidden = !canEditFiles();
    }
  }

  function renderPluginTabs() {
    document.querySelectorAll('#pluginDetailTabs [data-plugin-tab]').forEach((button) => {
      const active = button.dataset.pluginTab === state.pluginTab;
      button.className = active ? 'primary' : 'ghost';
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('pluginInfoPane').hidden = state.pluginTab !== 'info';
    $('pluginSourcePane').hidden = state.pluginTab !== 'source';
    $('pluginCfgPane').hidden = state.pluginTab !== 'cfg';
    if ($('pluginFilesPane')) $('pluginFilesPane').hidden = state.pluginTab !== 'files';
    if ($('pluginTranslationsPane')) $('pluginTranslationsPane').hidden = state.pluginTab !== 'translations';
  }

  function updateSourceGutter() {
    const editor = $('pluginSourceEditor');
    const gutter = $('pluginSourceGutter');
    if (!editor || !gutter) return;
    const count = Math.max(1, editor.value.split('\n').length);
    const nums = [];
    for (let i = 1; i <= count; i += 1) nums.push(String(i));
    gutter.textContent = nums.join('\n');
    gutter.scrollTop = editor.scrollTop;
  }

  function updateSourceDirtyState() {
    const editor = $('pluginSourceEditor');
    const dirty = Boolean(state.pluginSource && editor.value !== state.pluginSource.text);
    $('pluginSourceDirty').hidden = !dirty;
    if (dirty) {
      state.pluginCompiled = null;
      $('pluginDeployBtn').disabled = true;
    } else {
      const canDeploy = Boolean(
        state.pluginCompiled
        && state.pluginSource
        && state.pluginCompiled.plugin === state.selectedPlugin
        && state.pluginCompiled.sourceHash === state.pluginSource.hash,
      );
      $('pluginDeployBtn').disabled = !canDeploy;
    }
  }

  function renderCompileOutput(text) {
    const out = $('pluginCompileOut');
    out.replaceChildren();
    if (!text) {
      out.hidden = true;
      return;
    }
    out.hidden = false;
    const lines = String(text).split(/\r?\n/);
    for (const line of lines) {
      const span = document.createElement('span');
      if (/\b(?:fatal\s+)?error\b|:\s*error\s+\d+/i.test(line)) {
        span.className = 'compile-err';
      } else if (/\bwarning\b|:\s*warning\s+\d+/i.test(line)) {
        span.className = 'compile-warn';
      } else {
        span.className = 'compile-line';
      }
      span.textContent = line;
      out.appendChild(span);
    }
  }

  function closePluginDetail() {
    const wasOpen = Boolean(state.selectedPlugin) || ($('pluginDetailCard') && !$('pluginDetailCard').hidden);
    state.selectedPlugin = null;
    state.pluginInfo = null;
    state.pluginSource = null;
    state.pluginCompiled = null;
    state.pluginCfg = null;
    state.pluginFiles = null;
    state.pluginFileOpen = null;
    resetPluginTranslationsState();
    if ($('pluginFilePickerDialog') && $('pluginFilePickerDialog').open) $('pluginFilePickerDialog').close();
    if ($('pluginDetailCard')) $('pluginDetailCard').hidden = true;
    if ($('pluginDetailBackdrop')) $('pluginDetailBackdrop').hidden = true;
    document.body.classList.remove('drawer-open');
    if (wasOpen) renderPlugins();
  }

  async function selectPlugin(item) {
    releaseSoftLock('plugin-source');
    releaseSoftLock('plugin-cfg');
    releaseSoftLock('plugin-extra');
    releaseSoftLock('plugin-trans');
    state.selectedPlugin = item.binaryName;
    state.pluginInfo = null;
    state.pluginSource = null;
    state.pluginCompiled = null;
    state.pluginCfg = null;
    state.pluginFiles = null;
    state.pluginFileOpen = null;
    $('backupName').value = item.binaryName;
    $('pluginDetailBackdrop').hidden = false;
    $('pluginDetailCard').hidden = false;
    $('pluginDetailCard').scrollTop = 0;
    document.body.classList.add('drawer-open');
    $('pluginDeployBtn').disabled = true;
    renderCompileOutput('');
    $('pluginCfgOut').hidden = true;
    $('pluginCfgOut').textContent = '';
    $('pluginCfgMatchNote').hidden = true;
    $('pluginCfgMatchNote').textContent = '';
    $('pluginCfgSyncNote').hidden = true;
    $('pluginCfgSyncNote').textContent = '';
    $('pluginCfgSyncCard').hidden = true;
    closePluginFileEditor();
    resetPluginTranslationsState();
    renderPluginDetailHeader(item);
    state.pluginTab = 'info';
    renderPluginTabs();
    renderPlugins();
    await loadPluginInfo(item);
  }

  async function switchPluginTab(tab) {
    const item = findSelectedPluginItem();
    if (!item) return;
    state.pluginTab = tab;
    renderPluginTabs();
    if (tab === 'info') {
      if (!state.pluginInfo || state.pluginInfo.plugin !== item.binaryName) {
        await loadPluginInfo(item);
      }
    } else if (tab === 'source') {
      if (!state.pluginSource || state.pluginSource.plugin !== item.binaryName) {
        await loadPluginSource(item);
      }
    } else if (tab === 'cfg') {
      if (!state.pluginCfg || state.pluginCfg.plugin !== item.binaryName) {
        await loadPluginCfg(item);
      }
    } else if (tab === 'files') {
      if (!state.pluginFiles || state.pluginFiles.plugin !== item.binaryName) {
        await loadPluginFiles(item);
      }
    } else if (tab === 'translations') {
      if (!state.pluginTransList || state.pluginTransList.plugin !== item.binaryName) {
        await loadPluginTranslations(item);
      }
    }
  }

  function renderPluginInfo(data) {
    const pane = $('pluginInfoPane');
    pane.replaceChildren();

    const metaSec = document.createElement('div');
    metaSec.className = 'plugin-info-section';
    const metaTitle = document.createElement('h4');
    metaTitle.textContent = '插件基本資訊';
    metaSec.appendChild(metaTitle);

    if (!data.info || !data.info.found) {
      const p = document.createElement('p');
      p.className = 'muted';
      if (!data.hasSource) {
        const isEnabled = data.binary && (data.binary.where === 'enabled' || data.binary.where === 'both');
        p.textContent = isEnabled
          ? `無源碼，且無法透過 RCON 讀取 sm plugins info${data.rconInfoError ? `（${data.rconInfoError}）` : ''}。`
          : '無源碼且插件已停用，無法讀取基本資訊。';
      } else {
        p.textContent = '此原始碼未定義 Plugin myinfo。';
      }
      metaSec.appendChild(p);
    } else {
      if (data.info.source === 'rcon') {
        const note = document.createElement('p');
        note.className = 'muted small';
        note.textContent = '無源碼，以下資訊透過 RCON sm plugins info 即時取得。';
        metaSec.appendChild(note);
      }
      const dl = document.createElement('dl');
      dl.className = 'file-info-grid plugin-info-grid';
      const resolved = data.info.resolved || {};
      const fields = [
        ['名稱', 'name'],
        ['作者', 'author'],
        ['版本', 'version'],
        ['說明', 'description'],
        ['網址', 'url'],
      ];
      if (data.info.source === 'rcon') {
        if (data.info.status) fields.push(['執行狀態', 'status']);
        if (data.info.loadError) fields.push(['載入錯誤', 'loadError']);
        if (data.info.timestamp) fields.push(['編譯時間', 'timestamp']);
      }
      for (const [label, key] of fields) {
        const dt = document.createElement('dt');
        dt.textContent = label;
        const dd = document.createElement('dd');
        const val = data.info[key];
        const isUnresolved = Boolean(val) && resolved[key] === false;
        if (!val) {
          dd.textContent = '—';
          dd.className = 'muted';
        } else if (key === 'url' && !isUnresolved && /^https?:\/\//i.test(val)) {
          const a = document.createElement('a');
          a.href = val;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = val;
          dd.appendChild(a);
        } else {
          dd.textContent = val;
          if (isUnresolved) {
            dd.className = 'muted';
            dd.title = '無法從源碼解析，顯示原始運算式';
          }
        }
        dl.append(dt, dd);
      }
      metaSec.appendChild(dl);
    }

    const fileSec = document.createElement('div');
    fileSec.className = 'plugin-info-section';
    const fileTitle = document.createElement('h4');
    fileTitle.textContent = '檔案';
    fileSec.appendChild(fileTitle);

    const fileDl = document.createElement('dl');
    fileDl.className = 'file-info-grid plugin-info-grid';
    const bin = data.binary || {};
    const whereText = bin.where === 'enabled'
      ? '啟用中'
      : bin.where === 'disabled'
        ? '已停用'
        : bin.where === 'both'
          ? '兩邊都有同名檔'
          : '—';
    const binPath = bin.where === 'disabled'
      ? `plugins/disabled/${bin.rel || data.plugin}`
      : `plugins/${bin.rel || data.plugin}`;
    const srcText = data.source && data.source.rel
      ? `scripting/${data.source.rel}`
      : '無源碼';
    let cfgText = '—';
    if (data.cfg) {
      if (data.cfg.rel) {
        cfgText = data.cfg.matchedByName
          ? `cfg/${data.cfg.rel}（依名稱比對）`
          : `cfg/${data.cfg.rel}（${data.cfg.exists ? '已存在' : '尚未建立'}）`;
      } else if (data.cfg.message) {
        cfgText = `—（${data.cfg.message}）`;
      }
    }

    const fileRows = [
      ['.smx 檔案與狀態', `${binPath}（${whereText}）`, true],
      ['.smx 大小與時間', `${formatBytes(bin.size)} · ${formatTime(bin.mtime)}`, false],
      ['原始碼路徑', srcText, Boolean(data.source && data.source.rel)],
      ['設定檔路徑', cfgText, Boolean(data.cfg && data.cfg.rel)],
    ];
    if (data.cvarCount != null) {
      fileRows.push(['源碼參數數量', `${data.cvarCount} 個`, false]);
    }
    for (const [label, value, isMono] of fileRows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      if (isMono) dd.className = 'mono';
      dd.textContent = value;
      fileDl.append(dt, dd);
    }
    fileSec.appendChild(fileDl);

    const srcSec = document.createElement('div');
    srcSec.className = 'plugin-info-section';
    if (!canEditFiles()) {
      pane.append(metaSec, fileSec);
      return;
    }
    const srcTitle = document.createElement('h4');
    srcTitle.textContent = '更新來源';
    srcSec.appendChild(srcTitle);
    const linkedSrc = state.pluginSources && state.pluginSources[data.plugin];
    const catMatch = state.pluginCatalogMatches && state.pluginCatalogMatches[data.plugin];
    if (linkedSrc) {
      const srcDl = document.createElement('dl');
      srcDl.className = 'file-info-grid plugin-info-grid';
      const dtUrl = document.createElement('dt');
      dtUrl.textContent = '來源網址';
      const ddUrl = document.createElement('dd');
      const a = document.createElement('a');
      a.href = linkedSrc.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = linkedSrc.url;
      ddUrl.appendChild(a);
      srcDl.append(dtUrl, ddUrl);

      const dtSt = document.createElement('dt');
      dtSt.textContent = '更新狀態';
      const ddSt = document.createElement('dd');
      const lc = linkedSrc.lastCheck;
      if (!lc) {
        ddSt.textContent = '尚未檢查';
        ddSt.className = 'muted';
      } else if (lc.status === 'update_available') {
        ddSt.textContent = `有可用更新${lc.remoteLabel ? `（${lc.remoteLabel}）` : ''} · 檢查於 ${formatTime(lc.checkedAt)}`;
      } else if (lc.status === 'error') {
        ddSt.textContent = `檢查失敗（${lc.error || '未知錯誤'}）`;
      } else {
        ddSt.textContent = `已是最新${lc.remoteLabel ? `（${lc.remoteLabel}）` : ''} · 檢查於 ${formatTime(lc.checkedAt)}`;
      }
      srcDl.append(dtSt, ddSt);
      srcSec.appendChild(srcDl);

      if (canEditFiles()) {
        const btnRow = document.createElement('div');
        btnRow.className = 'row wrap';
        const updBtn = document.createElement('button');
        updBtn.type = 'button';
        updBtn.className = lc && lc.status === 'update_available' ? 'primary small-btn' : 'ghost small-btn';
        updBtn.textContent = '立即更新';
        updBtn.addEventListener('click', () => {
          openPluginInstallDialog(linkedSrc.url);
          runInstallStageUrl(linkedSrc.url);
        });
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'ghost small-btn';
        editBtn.textContent = '修改來源';
        editBtn.addEventListener('click', () => openPluginSourceLinkDialog(data.plugin, linkedSrc.url));
        const unlinkBtn = document.createElement('button');
        unlinkBtn.type = 'button';
        unlinkBtn.className = 'ghost small-btn';
        unlinkBtn.textContent = '解除連結';
        unlinkBtn.addEventListener('click', () => unlinkPluginSource(data.plugin));
        btnRow.append(updBtn, editBtn, unlinkBtn);
        srcSec.appendChild(btnRow);
      }
    } else {
      if (catMatch) {
        const catDl = document.createElement('dl');
        catDl.className = 'file-info-grid plugin-info-grid';
        const dtCat = document.createElement('dt');
        dtCat.textContent = '來源庫配對';
        const ddCat = document.createElement('dd');
        const catLink = document.createElement('a');
        catLink.href = catMatch.installUrl;
        catLink.target = '_blank';
        catLink.rel = 'noopener noreferrer';
        catLink.textContent = `${catMatch.repoLabel} (${catMatch.spPath})`;
        ddCat.appendChild(catLink);
        const dtCatSt = document.createElement('dt');
        dtCatSt.textContent = '更新狀態';
        const ddCatSt = document.createElement('dd');
        ddCatSt.textContent = catMatch.status === 'update_available'
          ? `有可用更新（${catMatch.remoteLabel || '偵測到新版'}） · 檢查於 ${formatTime(catMatch.checkedAt)}`
          : `已是最新（${catMatch.remoteLabel || '版本一致'}） · 檢查於 ${formatTime(catMatch.checkedAt)}`;
        catDl.append(dtCat, ddCat, dtCatSt, ddCatSt);
        srcSec.appendChild(catDl);
        const catBtnRow = document.createElement('div');
        catBtnRow.className = 'row wrap';
        const catUpdBtn = document.createElement('button');
        catUpdBtn.type = 'button';
        catUpdBtn.className = catMatch.status === 'update_available' ? 'primary small-btn' : 'ghost small-btn';
        catUpdBtn.textContent = '從來源庫立即更新';
        catUpdBtn.addEventListener('click', () => {
          openPluginInstallDialog(catMatch.installUrl);
          runInstallStageUrl(catMatch.installUrl);
        });
        catBtnRow.appendChild(catUpdBtn);
        srcSec.appendChild(catBtnRow);
      } else {
        const pNone = document.createElement('p');
        pNone.className = 'muted small';
        pNone.textContent = '尚未連結 GitHub 或 AlliedModders 更新來源。';
        srcSec.appendChild(pNone);
      }
      if (canEditFiles()) {
        const btnRow = document.createElement('div');
        btnRow.className = 'row wrap';
        const detectedUrl = (data.info && typeof data.info.url === 'string' && /^https?:\/\/(github\.com|forums\.alliedmods\.net)\//i.test(data.info.url))
          ? data.info.url.replace(/^http:\/\//i, 'https://')
          : '';
        if (detectedUrl) {
          const quickBind = document.createElement('button');
          quickBind.type = 'button';
          quickBind.className = 'primary small-btn';
          quickBind.textContent = '一鍵綁定偵測到的網址';
          quickBind.title = detectedUrl;
          quickBind.addEventListener('click', () => linkPluginSourceDirect(data.plugin, detectedUrl));
          btnRow.appendChild(quickBind);
        }
        const bindBtn = document.createElement('button');
        bindBtn.type = 'button';
        bindBtn.className = 'ghost small-btn';
        bindBtn.textContent = '手動連結來源網址';
        bindBtn.addEventListener('click', () => openPluginSourceLinkDialog(data.plugin, detectedUrl));
        btnRow.appendChild(bindBtn);
        srcSec.appendChild(btnRow);
      }
    }

    pane.append(metaSec, fileSec, srcSec);
  }

  async function loadPluginInfo(item) {
    const pluginName = item.binaryName;
    const pane = $('pluginInfoPane');
    pane.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'muted';
    loading.textContent = '載入基本資訊中…';
    pane.appendChild(loading);
    try {
      const data = await api(`/api/plugins/info?plugin=${encodeURIComponent(pluginName)}`);
      if (state.selectedPlugin !== pluginName) return;
      state.pluginInfo = data;
      renderPluginInfo(data);
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      pane.replaceChildren();
      const errP = document.createElement('p');
      errP.className = 'banner';
      errP.textContent = err.message;
      pane.appendChild(errP);
    }
  }

  async function loadPluginSource(item) {
    const pluginName = item.binaryName;
    if (!item.hasSource) {
      $('pluginSourceEmpty').hidden = false;
      $('pluginSourceEmpty').textContent = '此插件沒有對應的 .sp 原始碼。';
      $('pluginSourceBody').hidden = true;
      return;
    }
    $('pluginSourceEmpty').hidden = true;
    $('pluginSourceBody').hidden = false;
    $('pluginSourceMeta').textContent = '載入原始碼中…';
    $('pluginSourceEditor').value = '';
    $('pluginSourceEditor').disabled = true;
    $('pluginSourceSaveBtn').disabled = true;
    $('pluginCompileBtn').disabled = true;
    $('pluginDeployBtn').disabled = true;
    $('pluginPushBtn').disabled = true;
    updateSourceGutter();
    try {
      const data = await api(`/api/plugins/source?plugin=${encodeURIComponent(pluginName)}`);
      if (state.selectedPlugin !== pluginName) return;
      state.pluginSource = data;
      const metaText = data.invalidUtf8
        ? `scripting/${data.sourceRel} · 修改時間 ${formatTime(data.mtime)} · 非 UTF-8 編碼，僅能檢視與編譯，無法在面板儲存`
        : `scripting/${data.sourceRel} · 修改時間 ${formatTime(data.mtime)}`;
      $('pluginSourceMeta').textContent = metaText;
      $('pluginSourceMeta').title = `scripting/${data.sourceRel}`;
      $('pluginSourceEditor').value = data.text;
      $('pluginSourceEditor').disabled = false;
      $('pluginSourceEditor').readOnly = Boolean(data.invalidUtf8);
      $('pluginSourceSaveBtn').disabled = Boolean(data.invalidUtf8);
      $('pluginCompileBtn').disabled = false;
      $('pluginPushBtn').disabled = false;
      $('pluginSourceDirty').hidden = true;
      updateSourceGutter();
      updateSourceDirtyState();
      acquireSoftLock('plugin-source', `addons/sourcemod/scripting/${data.sourceRel}`, $('pluginSourceLockBanner'), { readonly: Boolean(data.invalidUtf8) });
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      $('pluginSourceBody').hidden = true;
      $('pluginSourceEmpty').hidden = false;
      $('pluginSourceEmpty').textContent = err.message;
    }
  }

  async function savePluginSource() {
    const item = findSelectedPluginItem();
    if (!item || !state.pluginSource) return;
    const text = $('pluginSourceEditor').value;
    $('pluginSourceSaveBtn').disabled = true;
    try {
      const data = await api('/api/plugins/source', {
        method: 'POST',
        body: {
          plugin: item.binaryName,
          text,
          newline: state.pluginSource.newline,
          bom: state.pluginSource.bom,
          baseMtime: state.pluginSource.mtime,
          hash: state.pluginSource.hash,
        },
      });
      if (state.selectedPlugin !== item.binaryName) return;
      state.pluginSource.text = text;
      state.pluginSource.mtime = data.mtime;
      state.pluginSource.hash = data.hash;
      state.pluginInfo = null;
      state.pluginCfg = null;
      $('pluginSourceMeta').textContent = `scripting/${data.sourceRel} · 修改時間 ${formatTime(data.mtime)}`;
      state.pluginCompiled = null;
      updateSourceDirtyState();
      toast(data.unchanged ? '內容沒有變更。' : '原始碼已儲存並備份。', 'ok');
      if (!data.unchanged) loadPlugins().catch(() => {});
      if (state.user && state.user.role === 'owner' && $('pluginSaveAlsoCompile').checked) {
        await compilePluginSource();
      }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('pluginSourceSaveBtn').disabled = false;
    }
  }

  async function compilePluginSource() {
    const item = findSelectedPluginItem();
    if (!item || !state.pluginSource) return;
    if ($('pluginSourceEditor').value !== state.pluginSource.text) {
      toast('原始碼尚未儲存，請先按「儲存」再編譯。', 'bad');
      return;
    }
    $('pluginCompileBtn').disabled = true;
    $('pluginDeployBtn').disabled = true;
    try {
      const data = await api('/api/plugins/compile', {
        method: 'POST',
        body: { names: [state.pluginSource.sourceRel] },
      });
      if (state.selectedPlugin !== item.binaryName) return;
      const result = (data.results || [])[0];
      if (!result) {
        renderCompileOutput('未取得編譯結果。');
        toast('編譯失敗。', 'bad');
        return;
      }
      const header = `# ${result.name} ${result.ok ? '編譯成功' : '編譯失敗'}`;
      renderCompileOutput(`${header}\n${result.output || '（沒有輸出）'}`);
      if (result.ok && result.staged) {
        state.pluginCompiled = {
          plugin: item.binaryName,
          stagedName: result.staged.name,
          sourceHash: state.pluginSource.hash,
        };
        updateSourceDirtyState();
        toast('編譯成功，可以發佈到 plugins。', 'ok');
      } else {
        state.pluginCompiled = null;
        updateSourceDirtyState();
        toast('編譯失敗，請查看下方輸出。', 'bad');
      }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('pluginCompileBtn').disabled = false;
    }
  }

  function openPluginDeployDialog() {
    const item = findSelectedPluginItem();
    if (!item || !state.pluginCompiled || state.pluginCompiled.plugin !== item.binaryName) {
      toast('請先編譯成功後再發佈。', 'bad');
      return;
    }
    $('pluginDeployBody').textContent = `將暫存的 ${state.pluginCompiled.stagedName} 發佈到 plugins/${item.binaryName}。若已有同名檔會先自動備份。`;
    $('pluginDeployReload').checked = false;
    $('pluginDeployDialog').showModal();
  }

  async function submitPluginDeploy(event) {
    event.preventDefault();
    const item = findSelectedPluginItem();
    if (!item || !state.pluginCompiled) {
      $('pluginDeployDialog').close();
      return;
    }
    const reload = $('pluginDeployReload').checked;
    $('pluginDeployConfirm').disabled = true;
    try {
      const data = await api('/api/plugins/deploy', {
        method: 'POST',
        body: {
          name: item.binaryName,
          stagedName: state.pluginCompiled.stagedName,
          confirm: true,
          reload,
        },
      });
      $('pluginDeployDialog').close();
      const lines = [data.disabledAlso ? '發佈完成（注意：disabled 資料夾仍有同名檔）。' : '發佈完成。'];
      if (reload && data.reload) {
        lines.push(`refresh: ${data.reload.refresh.ok ? (data.reload.refresh.output || 'OK') : data.reload.refresh.error}`);
        lines.push(`reload: ${data.reload.reload.ok ? (data.reload.reload.output || 'OK') : data.reload.reload.error}`);
      }
      renderCompileOutput(lines.join('\n'));
      toast('已發佈到 plugins。', 'ok');
      await loadPlugins();
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('pluginDeployConfirm').disabled = false;
    }
  }

  function openPluginPushDialog() {
    const item = findSelectedPluginItem();
    if (!item || !state.pluginSource) return;
    if ($('pluginSourceEditor').value !== state.pluginSource.text) {
      toast('原始碼有未儲存的修改，請先儲存後再推送。', 'bad');
      return;
    }
    $('pluginPushBody').textContent = `只會提交並推送 scripting/${state.pluginSource.sourceRel}，不會包含其他未追蹤檔案。請輸入提交訊息與面板密碼。`;
    $('pluginPushMessage').value = `更新 ${state.pluginSource.sourceRel}`;
    $('pluginPushPassword').value = '';
    $('pluginPushError').hidden = true;
    $('pluginPushError').textContent = '';
    $('pluginPushDialog').showModal();
    $('pluginPushMessage').focus();
    $('pluginPushMessage').select();
  }

  async function submitPluginPush(event) {
    event.preventDefault();
    const item = findSelectedPluginItem();
    if (!item || !state.pluginSource) {
      $('pluginPushDialog').close();
      return;
    }
    const message = $('pluginPushMessage').value.trim();
    const password = $('pluginPushPassword').value;
    const errEl = $('pluginPushError');
    errEl.hidden = true;
    errEl.textContent = '';
    if (!message) {
      errEl.hidden = false;
      errEl.textContent = '請填寫提交訊息。';
      return;
    }
    $('pluginPushConfirm').disabled = true;
    $('pluginPushConfirm').textContent = '推送中…';
    try {
      const data = await api('/api/plugins/source/push', {
        method: 'POST',
        allow401: true,
        body: {
          plugin: item.binaryName,
          message,
          password,
        },
      });
      $('pluginPushPassword').value = '';
      $('pluginPushDialog').close();
      if (data.nothing) {
        toast(data.message || '沒有變更可提交。', 'ok');
      } else {
        toast('已提交並推送到 GitHub。', 'ok');
      }
      loadGit().catch(() => {});
    } catch (err) {
      if (err.status === 401 && err.code === 'AUTH_REQUIRED') {
        $('pluginPushDialog').close();
        handleAuthExpired();
        return;
      }
      errEl.hidden = false;
      errEl.textContent = err.message;
    } finally {
      $('pluginPushPassword').value = '';
      $('pluginPushConfirm').disabled = false;
      $('pluginPushConfirm').textContent = '確認提交並推送';
    }
  }

  function hasUnsavedCfgEdits() {
    const rows = [...document.querySelectorAll('#pluginCfgRows tr')];
    for (const tr of rows) {
      const input = tr.querySelector('input');
      if (input && input.value !== input.dataset.origValue) return true;
      const helpInput = tr.querySelector('textarea.cfg-help-input');
      if (helpInput && helpInput.value !== helpInput.dataset.origHelp) return true;
    }
    return false;
  }

  function normalizeCfgText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function autosizeTextarea(el) {
    if (!el || !el.isConnected) return;
    const minRows = 2;
    el.style.height = 'auto';
    const h = el.scrollHeight;
    if (h > 0) {
      el.style.height = `${h + 2}px`;
    } else {
      el.style.height = '';
      el.rows = Math.max(minRows, el.value.split('\n').length);
    }
  }

  function watchTextareaWidth(el) {
    if (typeof ResizeObserver !== 'function') return;
    let lastWidth = -1;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      if (w > 0 && w !== lastWidth) {
        lastWidth = w;
        autosizeTextarea(el);
      }
    });
    ro.observe(el);
  }

  function buildCfgTableRow(entry, { disabled = false, onChange = null } = {}) {
    const tr = document.createElement('tr');
    tr.className = 'cfg-row';
    tr.dataset.cfgIndex = String(entry.index);
    tr.dataset.cfgName = entry.name;
    tr.dataset.cfgEditable = entry.editable === false ? 'false' : 'true';
    const rowDisabled = Boolean(disabled) || entry.editable === false;

    const nameTd = document.createElement('td');
    nameTd.className = 'cfg-name';
    nameTd.textContent = entry.name;

    const valTd = document.createElement('td');
    valTd.className = 'cfg-val';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = entry.value;
    input.dataset.origValue = entry.value;
    input.disabled = rowDisabled;
    input.setAttribute('aria-label', `${entry.name} 的值`);
    if (entry.editable === false) input.title = '這一行不是一般的 cvar 設定，僅供檢視。';
    valTd.appendChild(input);

    const helpTd = document.createElement('td');
    helpTd.className = 'cfg-help';
    const origHelp = entry.help || '';
    const helpInput = document.createElement('textarea');
    helpInput.className = 'cfg-help-input';
    helpInput.rows = Math.max(2, origHelp.split('\n').length);
    helpInput.value = origHelp;
    helpInput.dataset.origHelp = origHelp;
    helpInput.placeholder = '（尚無說明，可在此新增）';
    helpInput.disabled = rowDisabled;
    helpInput.setAttribute('aria-label', `${entry.name} 的說明`);
    if (entry.editable === false) helpInput.title = '這一行不是一般的 cvar 設定，僅供檢視。';
    helpTd.appendChild(helpInput);

    if (entry.meta) {
      const metaEl = document.createElement('div');
      metaEl.className = 'cfg-help-meta';
      metaEl.textContent = entry.meta;
      metaEl.title = entry.meta;
      helpTd.appendChild(metaEl);
    }

    let srcWrap = null;
    let srcText = null;
    let srcToggle = null;
    const sourceDescription = typeof entry.sourceDescription === 'string' ? entry.sourceDescription : '';
    if (sourceDescription) {
      srcWrap = document.createElement('div');
      srcWrap.className = 'cfg-help-source';
      const label = document.createElement('span');
      label.className = 'cfg-help-source-label';
      label.textContent = '源碼說明：';
      srcText = document.createElement('span');
      srcText.className = 'cfg-help-source-text collapsed';
      srcText.textContent = sourceDescription;
      srcToggle = document.createElement('button');
      srcToggle.type = 'button';
      srcToggle.className = 'cfg-toggle';
      srcToggle.textContent = '展開';
      srcToggle.setAttribute('aria-expanded', 'false');
      srcToggle.hidden = sourceDescription.length <= 80 && !sourceDescription.includes('\n');
      srcToggle.addEventListener('click', () => {
        const collapsed = srcText.classList.toggle('collapsed');
        srcToggle.textContent = collapsed ? '展開' : '收合';
        srcToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      });
      srcWrap.append(label, srcText, srcToggle);
      helpTd.appendChild(srcWrap);
    }

    const refreshSourceHint = () => {
      if (!srcWrap) return;
      srcWrap.hidden = normalizeCfgText(sourceDescription) === normalizeCfgText(helpInput.value);
    };

    tr.refreshCfgLayout = () => {
      refreshSourceHint();
      autosizeTextarea(helpInput);
    };

    const syncChanged = () => {
      const dirty = input.value !== input.dataset.origValue || helpInput.value !== helpInput.dataset.origHelp;
      tr.classList.toggle('cfg-changed', dirty);
      if (onChange) onChange();
    };
    input.addEventListener('input', syncChanged);
    helpInput.addEventListener('input', () => {
      autosizeTextarea(helpInput);
      refreshSourceHint();
      syncChanged();
    });

    refreshSourceHint();
    watchTextareaWidth(helpInput);

    tr.append(nameTd, valTd, helpTd);
    return tr;
  }

  function collectCfgTableChanges(rows) {
    const changes = [];
    for (const tr of rows) {
      const input = tr.querySelector('input');
      const helpInput = tr.querySelector('textarea.cfg-help-input');
      if (!input && !helpInput) continue;
      const valueChanged = Boolean(input && input.value !== input.dataset.origValue);
      const helpChanged = Boolean(helpInput && helpInput.value !== helpInput.dataset.origHelp);
      if (!valueChanged && !helpChanged) continue;
      const item = {
        index: Number(tr.dataset.cfgIndex),
        name: tr.dataset.cfgName,
      };
      if (valueChanged) item.value = input.value;
      if (helpChanged) item.help = helpInput.value;
      changes.push(item);
    }
    return changes;
  }

  function syncCfgRowsAfterSave(rows, updatedEntries) {
    const canSyncEntries = Array.isArray(updatedEntries) && updatedEntries.length === rows.length;
    for (let i = 0; i < rows.length; i += 1) {
      const tr = rows[i];
      const input = tr.querySelector('input');
      const helpInput = tr.querySelector('textarea.cfg-help-input');
      if (canSyncEntries) {
        const ent = updatedEntries[i];
        tr.dataset.cfgIndex = String(ent.index);
        if (input) {
          input.value = ent.value;
          input.dataset.origValue = ent.value;
        }
        if (helpInput) {
          helpInput.value = ent.help || '';
          helpInput.dataset.origHelp = ent.help || '';
        }
        if (typeof tr.refreshCfgLayout === 'function') tr.refreshCfgLayout();
      } else {
        if (input) input.dataset.origValue = input.value;
        if (helpInput) helpInput.dataset.origHelp = helpInput.value;
      }
      tr.classList.remove('cfg-changed');
    }
  }

  function getSelectedSyncNames(listId) {
    const list = $(listId);
    if (!list) return [];
    return [...list.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)')]
      .map((cb) => cb.dataset.cvarName)
      .filter(Boolean);
  }

  function updateCfgSyncButtons() {
    const data = state.pluginCfg;
    if (!data || !data.sync || !data.sync.available) return;
    const addSelected = getSelectedSyncNames('pluginCfgSyncMissingList');
    const removeSelected = getSelectedSyncNames('pluginCfgSyncObsoleteList');
    const dirty = hasUnsavedCfgEdits();
    const isCreate = Boolean(!data.exists && data.sync.canCreate);
    const applyBtn = $('pluginCfgSyncApplyBtn');
    const createBtn = $('pluginCfgSyncCreateBtn');
    const dirtyWarn = $('pluginCfgSyncDirtyWarn');

    if (isCreate) {
      applyBtn.hidden = true;
      createBtn.hidden = false;
      createBtn.disabled = addSelected.length === 0;
      dirtyWarn.hidden = true;
    } else {
      createBtn.hidden = true;
      applyBtn.hidden = false;
      dirtyWarn.hidden = !dirty;
      applyBtn.disabled = Boolean(data.invalidUtf8) || dirty || (addSelected.length === 0 && removeSelected.length === 0);
    }
  }

  function toggleCfgSyncGroup(listId) {
    const list = $(listId);
    if (!list) return;
    const boxes = [...list.querySelectorAll('input[type="checkbox"]:not(:disabled)')];
    if (boxes.length === 0) return;
    const allChecked = boxes.every((cb) => cb.checked);
    for (const cb of boxes) cb.checked = !allChecked;
    updateCfgSyncButtons();
  }

  function renderPluginCfgSync(data) {
    const card = $('pluginCfgSyncCard');
    const syncNote = $('pluginCfgSyncNote');
    const notesBox = $('pluginCfgSyncNotes');
    const missingWrap = $('pluginCfgSyncMissingWrap');
    const missingList = $('pluginCfgSyncMissingList');
    const obsoleteWrap = $('pluginCfgSyncObsoleteWrap');
    const obsoleteList = $('pluginCfgSyncObsoleteList');

    notesBox.replaceChildren();
    missingList.replaceChildren();
    obsoleteList.replaceChildren();
    missingWrap.hidden = true;
    obsoleteWrap.hidden = true;
    syncNote.hidden = true;
    syncNote.textContent = '';

    const sync = data && data.sync;
    if (!sync || !sync.available) {
      card.hidden = true;
      if (data && data.matchedByName && (!data.sourceRel || sync?.reason === 'NO_SOURCE')) {
        syncNote.hidden = false;
        syncNote.textContent = '無源碼，無法與原始碼同步參數。';
      }
      return;
    }

    const isCreate = Boolean(!data.exists && sync.canCreate);
    const missing = Array.isArray(sync.missing) ? sync.missing : [];
    const obsolete = Array.isArray(sync.obsolete) ? sync.obsolete : [];
    const hasAnything = Boolean(isCreate || missing.length > 0 || obsolete.length > 0);
    if (!hasAnything) {
      card.hidden = true;
      return;
    }

    card.hidden = false;

    const noteLines = [...(Array.isArray(sync.notes) ? sync.notes : [])];
    noteLines.push('只會比對 .sp 與其 include 檔；若參數是用變數組出來的，請勿直接移除。');
    for (const text of noteLines) {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.textContent = text;
      notesBox.appendChild(p);
    }

    if (missing.length > 0) {
      missingWrap.hidden = false;
      $('pluginCfgSyncMissingTitle').textContent = isCreate
        ? `將寫入新設定檔的源碼參數（${missing.length}）`
        : `源碼有、設定檔沒有（新增，${missing.length}）`;
      for (const cvar of missing) {
        const row = document.createElement('label');
        row.className = cvar.unsafe ? 'cfg-sync-row unsafe' : 'cfg-sync-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.cvarName = cvar.name;
        cb.disabled = Boolean(cvar.unsafe) || Boolean(data.invalidUtf8);
        cb.checked = isCreate && !cvar.unsafe;
        cb.addEventListener('change', updateCfgSyncButtons);

        const body = document.createElement('div');
        body.className = 'cfg-sync-body';
        const head = document.createElement('div');
        head.className = 'cfg-sync-head';
        const nameEl = document.createElement('span');
        nameEl.className = 'cfg-sync-name';
        nameEl.textContent = cvar.name;
        const valEl = document.createElement('span');
        valEl.className = 'cfg-sync-val';
        valEl.textContent = `預設 "${cvar.defaultValue}"`;
        head.append(nameEl, valEl);

        const rangeBits = [];
        if (cvar.hasMin && cvar.min != null) rangeBits.push(`Min ${cvar.min}`);
        if (cvar.hasMax && cvar.max != null) rangeBits.push(`Max ${cvar.max}`);
        if (rangeBits.length > 0) {
          const rangeEl = document.createElement('span');
          rangeEl.className = 'cfg-sync-range';
          rangeEl.textContent = `(${rangeBits.join(' / ')})`;
          head.appendChild(rangeEl);
        }
        body.appendChild(head);

        if (cvar.description) {
          const descEl = document.createElement('div');
          descEl.className = 'cfg-sync-desc cell-ellipsis';
          descEl.textContent = cvar.description.replace(/\r?\n/g, ' ');
          descEl.title = cvar.description;
          body.appendChild(descEl);
        }
        if (cvar.unsafe && cvar.unsafeReason) {
          const reasonEl = document.createElement('div');
          reasonEl.className = 'cfg-sync-reason';
          reasonEl.textContent = `無法自動寫入：${cvar.unsafeReason}`;
          body.appendChild(reasonEl);
        }
        row.append(cb, body);
        missingList.appendChild(row);
      }
    }

    if (!isCreate && obsolete.length > 0) {
      obsoleteWrap.hidden = false;
      $('pluginCfgSyncObsoleteTitle').textContent = `設定檔有、源碼沒有（可能已廢棄，${obsolete.length}）`;
      for (const item of obsolete) {
        const row = document.createElement('label');
        row.className = 'cfg-sync-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.cvarName = item.name;
        cb.disabled = Boolean(data.invalidUtf8);
        cb.addEventListener('change', updateCfgSyncButtons);

        const body = document.createElement('div');
        body.className = 'cfg-sync-body';
        const head = document.createElement('div');
        head.className = 'cfg-sync-head';
        const nameEl = document.createElement('span');
        nameEl.className = 'cfg-sync-name';
        nameEl.textContent = item.name;
        const valEl = document.createElement('span');
        valEl.className = 'cfg-sync-val';
        valEl.textContent = `目前值 "${item.value}"`;
        head.append(nameEl, valEl);
        body.appendChild(head);

        row.append(cb, body);
        obsoleteList.appendChild(row);
      }
    }

    updateCfgSyncButtons();
  }

  async function applyPluginCfgSync(createMode) {
    const item = findSelectedPluginItem();
    const data = state.pluginCfg;
    if (!item || !data || !data.sync || !data.sync.available) return;
    if (!createMode && hasUnsavedCfgEdits()) {
      toast('請先儲存上方修改後再執行同步。', 'bad');
      return;
    }
    const add = getSelectedSyncNames('pluginCfgSyncMissingList');
    const remove = createMode ? [] : getSelectedSyncNames('pluginCfgSyncObsoleteList');
    if (createMode && add.length === 0) {
      toast('請至少勾選一個要寫入的參數。', 'bad');
      return;
    }
    if (!createMode && add.length === 0 && remove.length === 0) {
      toast('請至少勾選一個要新增或移除的參數。', 'bad');
      return;
    }

    let confirmTitle;
    let confirmBody;
    if (createMode) {
      confirmTitle = '建立設定檔';
      confirmBody = `確定要依原始碼建立設定檔 cfg/${data.cfgRel}，共寫入 ${add.length} 個參數？\n\n新增（${add.length}）：${add.join('、')}`;
    } else {
      confirmTitle = '套用設定檔同步';
      const parts = [`即將同步 cfg/${data.cfgRel}，寫入前會先自動備份目前的設定檔。`];
      if (add.length > 0) parts.push(`新增（${add.length}）：${add.join('、')}`);
      if (remove.length > 0) parts.push(`移除（${remove.length}）：${remove.join('、')}`);
      confirmBody = parts.join('\n\n');
    }

    const ok = await confirmAction({
      title: confirmTitle,
      body: confirmBody,
      danger: remove.length > 0,
      okLabel: createMode ? '確認建立' : '確認同步',
    });
    if (!ok) return;

    $('pluginCfgSyncApplyBtn').disabled = true;
    $('pluginCfgSyncCreateBtn').disabled = true;
    try {
      const res = await api('/api/plugins/cfg/sync', {
        method: 'POST',
        body: {
          plugin: item.binaryName,
          hash: createMode ? null : data.hash,
          add,
          remove,
          create: Boolean(createMode),
          confirm: true,
        },
      });
      if (state.selectedPlugin !== item.binaryName) return;
      const lines = [];
      if (createMode) {
        lines.push(`已建立設定檔 cfg/${res.cfgRel}（寫入 ${res.added.length} 個參數）。`);
      } else {
        if (res.added.length > 0) lines.push(`已新增（${res.added.length}）：${res.added.join('、')}`);
        if (res.removed.length > 0) lines.push(`已移除（${res.removed.length}）：${res.removed.join('、')}`);
        if (res.backup && res.backup.id) lines.push(`已先建立備份：${res.backup.id}`);
      }
      toast(createMode ? '已建立設定檔。' : '設定檔參數同步完成。', 'ok');
      state.pluginInfo = null;
      await loadPluginCfg(item);
      await loadPlugins();
      if (state.selectedPlugin === item.binaryName) {
        $('pluginCfgOut').hidden = false;
        $('pluginCfgOut').textContent = lines.join('\n');
      }
    } catch (err) {
      toast(err.message, 'bad');
      updateCfgSyncButtons();
    }
  }

  function formatPluginCfgMeta(data) {
    if (data.matchedByName) {
      return `設定檔：cfg/${data.cfgRel}（依名稱比對 · 修改時間 ${formatTime(data.mtime)}）`;
    }
    if (data.sourceRel && data.autoExec && data.autoExec.line) {
      return `設定檔：cfg/${data.cfgRel}（來源：${data.sourceRel} 第 ${data.autoExec.line} 行 · 修改時間 ${formatTime(data.mtime)}）`;
    }
    return `設定檔：cfg/${data.cfgRel}（修改時間 ${formatTime(data.mtime)}）`;
  }

  async function loadPluginCfg(item) {
    const pluginName = item.binaryName;
    $('pluginCfgMeta').hidden = true;
    $('pluginCfgMatchNote').hidden = true;
    $('pluginCfgMatchNote').textContent = '';
    $('pluginCfgStatus').hidden = true;
    $('pluginCfgTableWrap').hidden = true;
    $('pluginCfgActions').hidden = true;
    $('pluginCfgOut').hidden = true;
    $('pluginCfgOut').textContent = '';
    $('pluginCfgSyncNote').hidden = true;
    $('pluginCfgSyncNote').textContent = '';
    $('pluginCfgSyncCard').hidden = true;
    $('pluginCfgRows').replaceChildren();
    try {
      const data = await api(`/api/plugins/cfg?plugin=${encodeURIComponent(pluginName)}`);
      if (state.selectedPlugin !== pluginName) return;
      state.pluginCfg = data;
      if (data.reason) {
        const canCreate = Boolean(data.reason === 'CFG_MISSING' && data.sync && data.sync.canCreate);
        if (!canCreate) {
          $('pluginCfgStatus').hidden = false;
          $('pluginCfgStatus').textContent = data.message || data.reason;
        }
        if (data.cfgRel && data.autoExec && data.autoExec.line) {
          $('pluginCfgMeta').hidden = false;
          $('pluginCfgMeta').textContent = `預期路徑：cfg/${data.cfgRel}（來源：${data.sourceRel} 第 ${data.autoExec.line} 行）`;
        } else if (data.autoExec && data.autoExec.line) {
          $('pluginCfgMeta').hidden = false;
          $('pluginCfgMeta').textContent = `來源：${data.sourceRel} 第 ${data.autoExec.line} 行`;
        }
        renderPluginCfgSync(data);
        return;
      }
      $('pluginCfgMeta').hidden = false;
      $('pluginCfgMeta').textContent = formatPluginCfgMeta(data);
      acquireSoftLock('plugin-cfg', `cfg/${data.cfgRel}`, $('pluginCfgLockBanner'), { readonly: Boolean(data.invalidUtf8) });
      if (data.matchedByName && data.matchNote) {
        $('pluginCfgMatchNote').hidden = false;
        $('pluginCfgMatchNote').textContent = data.matchNote;
      }
      if (data.invalidUtf8) {
        $('pluginCfgStatus').hidden = false;
        $('pluginCfgStatus').textContent = '設定檔不是有效的 UTF-8 編碼，為避免毀損檔案已停用儲存。';
      }
      const tbody = $('pluginCfgRows');
      tbody.replaceChildren();
      for (const entry of data.entries || []) {
        tbody.appendChild(buildCfgTableRow(entry, {
          disabled: Boolean(data.invalidUtf8),
          onChange: updateCfgSyncButtons,
        }));
      }
      if ((data.entries || []).length === 0) {
        $('pluginCfgStatus').hidden = false;
        $('pluginCfgStatus').textContent = '設定檔內沒有可編輯的設定項目。';
      }
      $('pluginCfgTableWrap').hidden = (data.entries || []).length === 0;
      $('pluginCfgActions').hidden = (data.entries || []).length === 0;
      $('pluginCfgSaveBtn').disabled = Boolean(data.invalidUtf8);
      $('pluginCfgApply').checked = false;
      renderPluginCfgSync(data);
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      $('pluginCfgStatus').hidden = false;
      $('pluginCfgStatus').textContent = err.message;
    }
  }

  async function savePluginCfg() {
    const item = findSelectedPluginItem();
    if (!item || !state.pluginCfg || !state.pluginCfg.exists) return;
    const rows = [...document.querySelectorAll('#pluginCfgRows tr')];
    const changes = collectCfgTableChanges(rows);
    if (changes.length === 0) {
      toast('沒有任何變更。', 'ok');
      return;
    }
    const apply = $('pluginCfgApply').checked;
    $('pluginCfgSaveBtn').disabled = true;
    try {
      const data = await api('/api/plugins/cfg', {
        method: 'POST',
        body: {
          plugin: item.binaryName,
          changes,
          hash: state.pluginCfg.hash,
          apply,
        },
      });
      if (state.selectedPlugin !== item.binaryName) return;
      state.pluginCfg.hash = data.hash;
      state.pluginCfg.mtime = data.mtime;
      $('pluginCfgMeta').textContent = formatPluginCfgMeta(state.pluginCfg);
      syncCfgRowsAfterSave(rows, data.entries);
      updateCfgSyncButtons();
      if (Array.isArray(data.applyResults) && data.applyResults.length > 0) {
        const lines = data.applyResults.map((res) => {
          if (res.skipped) return `${res.name}: 略過（${res.error}）`;
          if (res.ok) return `${res.name} "${res.value}": 已套用${res.output ? ` — ${res.output.trim()}` : ''}`;
          return `${res.name}: 套用失敗（${res.error || 'RCON 錯誤'}）`;
        });
        $('pluginCfgOut').hidden = false;
        $('pluginCfgOut').textContent = lines.join('\n');
      } else {
        $('pluginCfgOut').hidden = true;
        $('pluginCfgOut').textContent = '';
      }
      const appliedRcon = Array.isArray(data.applyResults) && data.applyResults.length > 0;
      toast(appliedRcon ? '設定已儲存並送出 RCON 套用。' : '設定已儲存並備份（換圖或重啟後生效）。', 'ok');
      loadPlugins().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('pluginCfgSaveBtn').disabled = Boolean(state.pluginCfg && state.pluginCfg.invalidUtf8);
    }
  }

  function applyPluginFileEditorPermissions() {
    const owner = canEditFiles();
    const open = state.pluginFileOpen;
    const readOnlyNote = $('pluginFilesReadOnlyNote');
    const saveBtn = $('pluginFilesSaveBtn');
    const actionsEl = $('pluginFilesEditorActions');
    const textEl = $('pluginFilesTextEditor');
    if (readOnlyNote) {
      readOnlyNote.hidden = !open || open.readable === false || owner;
    }
    const editable = Boolean(open && open.readable !== false && !open.invalidUtf8 && owner);
    if (actionsEl) {
      actionsEl.hidden = !open || open.readable === false;
    }
    if (saveBtn) {
      saveBtn.disabled = !editable;
    }
    if (textEl && open && open.editor === 'text') {
      textEl.readOnly = !editable;
    }
    if (open && open.editor === 'cvar') {
      document.querySelectorAll('#pluginFilesCfgRows tr').forEach((tr) => {
        const rowEditable = tr.dataset.cfgEditable !== 'false';
        const rowDisabled = !editable || !rowEditable;
        const input = tr.querySelector('input');
        if (input) input.disabled = rowDisabled;
        const helpInput = tr.querySelector('textarea.cfg-help-input');
        if (helpInput) helpInput.disabled = rowDisabled;
      });
    }
  }

  function closePluginFileEditor() {
    releaseSoftLock('plugin-extra');
    state.pluginFileOpen = null;
    if ($('pluginFilesEditorCard')) $('pluginFilesEditorCard').hidden = true;
    if ($('pluginFilesEditorTitle')) {
      $('pluginFilesEditorTitle').textContent = '—';
      $('pluginFilesEditorTitle').title = '';
    }
    if ($('pluginFilesReadOnlyNote')) $('pluginFilesReadOnlyNote').hidden = true;
    if ($('pluginFilesEditorStatus')) {
      $('pluginFilesEditorStatus').hidden = true;
      $('pluginFilesEditorStatus').textContent = '';
    }
    if ($('pluginFilesInfoBox')) {
      $('pluginFilesInfoBox').hidden = true;
      $('pluginFilesInfoBox').replaceChildren();
    }
    if ($('pluginFilesCfgWrap')) $('pluginFilesCfgWrap').hidden = true;
    if ($('pluginFilesCfgRows')) $('pluginFilesCfgRows').replaceChildren();
    if ($('pluginFilesTextEditor')) {
      $('pluginFilesTextEditor').hidden = true;
      $('pluginFilesTextEditor').value = '';
    }
    if ($('pluginFilesEditorActions')) $('pluginFilesEditorActions').hidden = true;
    updateActivePluginFileRow();
  }

  function updateActivePluginFileRow() {
    const activeRel = state.pluginFileOpen ? state.pluginFileOpen.gameRel : '';
    document.querySelectorAll('#pluginFilesList .plugin-files-row[data-game-rel]').forEach((row) => {
      row.classList.toggle('active', Boolean(activeRel) && row.dataset.gameRel === activeRel);
    });
  }

  function pluginFileKindBadge(kind) {
    if (kind === 'missing') return ['找不到檔案', 'bad'];
    if (kind === 'cvar') return ['設定表', 'ok'];
    if (kind === 'binary') return ['二進位', 'warn'];
    return null;
  }

  function renderPluginFiles(data) {
    const list = $('pluginFilesList');
    const empty = $('pluginFilesEmpty');
    const suggestWrap = $('pluginFilesSuggestWrap');
    const suggestList = $('pluginFilesSuggestList');
    list.replaceChildren();
    suggestList.replaceChildren();

    const files = Array.isArray(data.files) ? data.files : [];
    empty.hidden = files.length > 0;

    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'plugin-files-row';
      row.dataset.gameRel = file.gameRel;

      const main = document.createElement('div');
      main.className = 'plugin-files-main';
      const pathEl = document.createElement('div');
      pathEl.className = 'plugin-files-path cell-ellipsis';
      pathEl.textContent = file.gameRel;
      pathEl.title = file.gameRel;
      const metaEl = document.createElement('div');
      metaEl.className = 'plugin-files-meta';

      const kindBadge = pluginFileKindBadge(file.kind);
      if (kindBadge) {
        const badge = document.createElement('span');
        badge.className = `badge ${kindBadge[1]}`;
        badge.textContent = kindBadge[0];
        metaEl.appendChild(badge);
      }
      if (file.outOfScope) {
        const scopeBadge = document.createElement('span');
        scopeBadge.className = 'badge warn';
        scopeBadge.textContent = '不在常用目錄';
        metaEl.appendChild(scopeBadge);
      }
      const infoSpan = document.createElement('span');
      if (file.exists) {
        infoSpan.textContent = `${formatBytes(file.size)} · ${formatTime(file.mtime)}`;
      } else {
        infoSpan.textContent = '磁碟上找不到此檔案，可取消連結。';
      }
      metaEl.appendChild(infoSpan);
      main.append(pathEl, metaEl);

      const actions = document.createElement('div');
      actions.className = 'plugin-files-actions';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ghost small-btn';
      openBtn.textContent = '開啟';
      openBtn.disabled = !file.exists;
      openBtn.addEventListener('click', () => openPluginExtraFile(file.gameRel));

      const unlinkBtn = document.createElement('button');
      unlinkBtn.type = 'button';
      unlinkBtn.className = 'danger small-btn';
      unlinkBtn.textContent = '移除連結';
      unlinkBtn.addEventListener('click', () => unlinkPluginFile(data.plugin, file.gameRel));

      actions.append(openBtn, unlinkBtn);
      row.append(main, actions);
      list.appendChild(row);
    }

    const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    suggestWrap.hidden = suggestions.length === 0;
    for (const item of suggestions) {
      const row = document.createElement('div');
      row.className = 'plugin-files-row';

      const main = document.createElement('div');
      main.className = 'plugin-files-main';
      const pathEl = document.createElement('div');
      pathEl.className = 'plugin-files-path cell-ellipsis';
      pathEl.textContent = item.gameRel;
      pathEl.title = item.gameRel;
      const metaEl = document.createElement('div');
      metaEl.className = 'plugin-files-meta';
      metaEl.textContent = item.reasonText || (item.reason === 'source' ? '原始碼中提及此路徑' : '檔名與插件名稱相符');
      main.append(pathEl, metaEl);

      const actions = document.createElement('div');
      actions.className = 'plugin-files-actions';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'ghost small-btn';
      addBtn.textContent = '加入';
      addBtn.addEventListener('click', () => linkPluginFile(data.plugin, item.gameRel));
      actions.appendChild(addBtn);

      row.append(main, actions);
      suggestList.appendChild(row);
    }

    updateActivePluginFileRow();
  }

  async function loadPluginFiles(item, { keepEditor = false } = {}) {
    const pluginName = item.binaryName;
    $('pluginFilesStatus').hidden = true;
    $('pluginFilesStatus').textContent = '';
    if (!keepEditor) {
      closePluginFileEditor();
    }
    try {
      const data = await api(`/api/plugins/files?plugin=${encodeURIComponent(pluginName)}`);
      if (state.selectedPlugin !== pluginName) return;
      state.pluginFiles = data;
      renderPluginFiles(data);
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      $('pluginFilesStatus').hidden = false;
      $('pluginFilesStatus').textContent = err.message;
    }
  }

  async function linkPluginFile(pluginName, gameRel, { fromPicker = false } = {}) {
    try {
      const res = await api('/api/plugins/files/link', {
        method: 'POST',
        body: { plugin: pluginName, path: gameRel, confirm: true },
      });
      if (fromPicker) closePluginFilePicker();
      toast(res.added ? `已加入 ${res.file.gameRel}。` : `${res.file.gameRel} 已在連結清單中。`, 'ok');
      const item = findSelectedPluginItem();
      if (item && item.binaryName === pluginName) {
        await loadPluginFiles(item, { keepEditor: true });
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function linkPluginFilesBatch(pluginName, paths, { fromPicker = false } = {}) {
    try {
      const res = await api('/api/plugins/files/link-batch', {
        method: 'POST',
        body: { plugin: pluginName, paths, confirm: true },
      });
      if (fromPicker) closePluginFilePicker();
      const added = Number(res.addedCount || 0);
      const skipped = Number(res.skippedCount || 0);
      const msg = skipped > 0
        ? `已加入 ${added} 個檔案（${skipped} 個原本已在清單中）。`
        : `已加入 ${added} 個檔案。`;
      toast(msg, 'ok');
      const item = findSelectedPluginItem();
      if (item && item.binaryName === pluginName) {
        await loadPluginFiles(item, { keepEditor: true });
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function unlinkPluginFile(pluginName, gameRel) {
    const ok = await confirmAction({
      title: '移除連結',
      body: `確定要取消連結 ${gameRel}？\n只會從這個插件取消連結，不會刪除檔案。`,
      danger: true,
      okLabel: '確認移除連結',
    });
    if (!ok) return;
    try {
      await api('/api/plugins/files/unlink', {
        method: 'POST',
        body: { plugin: pluginName, path: gameRel, confirm: true },
      });
      toast(`已取消連結 ${gameRel}（未刪除檔案）。`, 'ok');
      if (state.pluginFileOpen && state.pluginFileOpen.gameRel.toLowerCase() === gameRel.toLowerCase()) {
        closePluginFileEditor();
      }
      const item = findSelectedPluginItem();
      if (item && item.binaryName === pluginName) {
        await loadPluginFiles(item, { keepEditor: true });
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function renderPluginFileInfoBox(data) {
    const box = $('pluginFilesInfoBox');
    box.replaceChildren();
    const msg = document.createElement('p');
    msg.className = 'banner warn';
    msg.textContent = data.reason === 'TOO_LARGE'
      ? '檔案過大，無法在面板開啟。'
      : '這是二進位或不支援的檔案，僅供檢視資訊，無法在面板開啟。';
    const dl = document.createElement('dl');
    dl.className = 'file-info-grid';
    const rows = [
      ['路徑', data.gameRel || '—'],
      ['大小', formatBytes(data.size)],
      ['修改時間', formatTime(data.mtime)],
    ];
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dd.title = value;
      dl.append(dt, dd);
    }
    box.append(msg, dl);
    box.hidden = false;
  }

  async function openPluginExtraFile(gameRel) {
    const item = findSelectedPluginItem();
    if (!item) return;
    const pluginName = item.binaryName;
    $('pluginFilesEditorCard').hidden = false;
    $('pluginFilesEditorTitle').textContent = gameRel;
    $('pluginFilesEditorTitle').title = gameRel;
    $('pluginFilesReadOnlyNote').hidden = true;
    $('pluginFilesEditorStatus').hidden = true;
    $('pluginFilesEditorStatus').textContent = '';
    $('pluginFilesInfoBox').hidden = true;
    $('pluginFilesInfoBox').replaceChildren();
    $('pluginFilesCfgWrap').hidden = true;
    $('pluginFilesCfgRows').replaceChildren();
    $('pluginFilesTextEditor').hidden = true;
    $('pluginFilesTextEditor').value = '';
    $('pluginFilesEditorActions').hidden = true;

    try {
      const data = await api(
        `/api/plugins/files/content?plugin=${encodeURIComponent(pluginName)}&path=${encodeURIComponent(gameRel)}`,
      );
      if (state.selectedPlugin !== pluginName) return;
      state.pluginFileOpen = { ...data, plugin: pluginName };
      $('pluginFilesEditorTitle').textContent = data.gameRel || gameRel;
      $('pluginFilesEditorTitle').title = data.gameRel || gameRel;
      updateActivePluginFileRow();

      acquireSoftLock('plugin-extra', data.gameRel || gameRel, $('pluginFilesLockBanner'), {
        readonly: !canEditFiles() || Boolean(data.invalidUtf8) || data.readable === false,
      });
      if (data.readable === false) {
        renderPluginFileInfoBox(data);
        applyPluginFileEditorPermissions();
        return;
      }

      if (data.invalidUtf8) {
        $('pluginFilesEditorStatus').hidden = false;
        $('pluginFilesEditorStatus').textContent = '此檔案不是有效的 UTF-8 編碼，僅供檢視，無法在面板儲存。';
      }

      if (data.editor === 'cvar') {
        const tbody = $('pluginFilesCfgRows');
        tbody.replaceChildren();
        for (const entry of data.entries || []) {
          tbody.appendChild(buildCfgTableRow(entry, {
            disabled: !canEditFiles() || Boolean(data.invalidUtf8),
          }));
        }
        $('pluginFilesCfgWrap').hidden = false;
      } else {
        const editor = $('pluginFilesTextEditor');
        editor.hidden = false;
        editor.value = data.text || '';
      }

      applyPluginFileEditorPermissions();
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      state.pluginFileOpen = null;
      $('pluginFilesEditorStatus').hidden = false;
      $('pluginFilesEditorStatus').textContent = err.message;
      updateActivePluginFileRow();
    }
  }

  async function savePluginExtraFile() {
    const open = state.pluginFileOpen;
    const item = findSelectedPluginItem();
    if (!open || !item || !canEditFiles() || open.readable === false || open.invalidUtf8) return;

    let payload;
    let rows = [];
    if (open.editor === 'cvar') {
      rows = [...document.querySelectorAll('#pluginFilesCfgRows tr')];
      const changes = collectCfgTableChanges(rows);
      if (changes.length === 0) {
        toast('沒有任何變更。', 'ok');
        return;
      }
      payload = {
        plugin: item.binaryName,
        path: open.gameRel,
        changes,
        hash: open.hash,
        baseMtime: open.mtime,
      };
    } else {
      const text = $('pluginFilesTextEditor').value;
      payload = {
        plugin: item.binaryName,
        path: open.gameRel,
        text,
        newline: open.newline,
        bom: open.bom,
        hash: open.hash,
        baseMtime: open.mtime,
      };
    }

    $('pluginFilesSaveBtn').disabled = true;
    try {
      const saved = await api('/api/plugins/files/save', {
        method: 'POST',
        body: payload,
      });
      if (!state.pluginFileOpen || state.pluginFileOpen.gameRel !== open.gameRel) return;
      state.pluginFileOpen.hash = saved.hash;
      state.pluginFileOpen.mtime = saved.mtime;
      if (open.editor === 'cvar') {
        syncCfgRowsAfterSave(rows, saved.entries);
      } else {
        state.pluginFileOpen.text = payload.text;
      }
      toast(saved.unchanged ? '內容沒有變更。' : '檔案已儲存並備份。', 'ok');
      await loadPluginFiles(item, { keepEditor: true });
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      applyPluginFileEditorPermissions();
    }
  }

  function updatePickerBatchBar() {
    const count = state.pickerChecked.size;
    const countEl = $('pluginFilePickerCount');
    const selectAllBtn = $('pluginFilePickerSelectAllBtn');
    const clearBtn = $('pluginFilePickerClearBtn');
    const linkBtn = $('pluginFilePickerLinkBtn');
    if (countEl) {
      countEl.textContent = count > 0 ? `已勾選 ${count} 個檔案` : '尚未勾選檔案';
    }
    if (selectAllBtn) {
      selectAllBtn.disabled = state.pickerCurrentFiles.length === 0;
    }
    if (clearBtn) {
      clearBtn.hidden = count === 0;
    }
    if (linkBtn) {
      if (count > 0) {
        linkBtn.disabled = false;
        linkBtn.textContent = `連結已選 (${count})`;
      } else if (state.pickerSelected && state.pickerPreviewReady) {
        linkBtn.disabled = false;
        linkBtn.textContent = '連結此檔案';
      } else {
        linkBtn.disabled = true;
        linkBtn.textContent = '連結此檔案';
      }
    }
  }

  function closePluginFilePicker() {
    const dialog = $('pluginFilePickerDialog');
    if (dialog && dialog.open) dialog.close();
    state.pickerChecked.clear();
    state.pickerCurrentFiles = [];
    clearPickerPreview();
    state.pickerDir = '';
  }

  function clearPickerPreview() {
    state.pickerSelected = null;
    state.pickerPreviewReady = false;
    const wrap = $('pluginFilePickerPreviewWrap');
    const title = $('pluginFilePickerPreviewTitle');
    const meta = $('pluginFilePickerPreviewMeta');
    const note = $('pluginFilePickerPreviewNote');
    const pre = $('pluginFilePickerPreview');
    if (wrap) wrap.hidden = true;
    if (title) title.textContent = '檔案預覽';
    if (meta) meta.textContent = '';
    if (note) {
      note.hidden = true;
      note.textContent = '';
    }
    if (pre) {
      pre.hidden = true;
      pre.textContent = '';
    }
    document.querySelectorAll('#pluginFilePickerList .file-btn.selected').forEach((el) => {
      el.classList.remove('selected');
    });
    updatePickerBatchBar();
  }

  function pickerPreviewReasonText(reason) {
    if (reason === 'BINARY') return '這不是文字檔，無法預覽內容。';
    if (reason === 'TOO_LARGE') return '檔案超過 1.5 MB，無法預覽。';
    if (reason === 'INVALID_UTF8') return '此檔案不是有效的 UTF-8 編碼，無法預覽內容。';
    return '無法預覽此檔案。';
  }

  async function selectPickerFile(file, button) {
    state.pickerSelected = file;
    state.pickerPreviewReady = false;
    document.querySelectorAll('#pluginFilePickerList .file-btn.selected').forEach((el) => {
      el.classList.remove('selected');
    });
    if (button) button.classList.add('selected');
    const wrap = $('pluginFilePickerPreviewWrap');
    const title = $('pluginFilePickerPreviewTitle');
    const meta = $('pluginFilePickerPreviewMeta');
    const note = $('pluginFilePickerPreviewNote');
    const pre = $('pluginFilePickerPreview');
    wrap.hidden = false;
    title.textContent = file.path;
    meta.textContent = formatBytes(file.size);
    note.hidden = false;
    note.textContent = '正在載入預覽…';
    pre.hidden = true;
    pre.textContent = '';
    updatePickerBatchBar();
    try {
      const data = await api(`/api/plugins/files/preview?path=${encodeURIComponent(file.path)}`);
      if (!state.pickerSelected || state.pickerSelected.path !== file.path) return;
      meta.textContent = data.size != null ? formatBytes(data.size) : formatBytes(file.size);
      if (data.readable) {
        pre.hidden = false;
        pre.textContent = data.text || '';
        if (data.truncated) {
          note.hidden = false;
          note.textContent = data.truncatedNote || '內容過長，僅顯示前面部分。';
        } else {
          note.hidden = true;
          note.textContent = '';
        }
      } else {
        pre.hidden = true;
        pre.textContent = '';
        note.hidden = false;
        note.textContent = pickerPreviewReasonText(data.reason);
      }
      state.pickerPreviewReady = true;
      updatePickerBatchBar();
    } catch (err) {
      if (!state.pickerSelected || state.pickerSelected.path !== file.path) return;
      pre.hidden = true;
      pre.textContent = '';
      note.hidden = false;
      note.textContent = err.message;
      state.pickerPreviewReady = false;
      updatePickerBatchBar();
    }
  }

  async function confirmPickerLink() {
    const item = findSelectedPluginItem();
    if (!item) return;
    if (state.pickerChecked.size > 0) {
      const paths = Array.from(state.pickerChecked.keys());
      const previewList = paths.slice(0, 5).join('\n');
      const suffix = paths.length > 5 ? `\n…等共 ${paths.length} 個檔案` : '';
      const ok = await confirmAction({
        title: `批次連結 ${paths.length} 個檔案`,
        body: `確定要將以下檔案連結至 ${item.binaryName}？\n${previewList}${suffix}`,
        okLabel: '確認連結',
      });
      if (!ok) return;
      await linkPluginFilesBatch(item.binaryName, paths, { fromPicker: true });
      return;
    }
    const file = state.pickerSelected;
    if (!file || !state.pickerPreviewReady) return;
    const ok = await confirmAction({
      title: '連結檔案',
      body: `確定要將 ${file.path} 連結至 ${item.binaryName}？`,
      okLabel: '確認連結',
    });
    if (!ok) return;
    await linkPluginFile(item.binaryName, file.path, { fromPicker: true });
  }

  function renderPickerBreadcrumb(dirRel) {
    const crumb = $('pluginFilePickerCrumb');
    crumb.replaceChildren();
    const rootLabel = '允許的目錄';
    const addPart = (label, targetDir, isCurrent) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isCurrent ? 'crumb-btn current' : 'crumb-btn';
      btn.textContent = label;
      btn.title = targetDir || rootLabel;
      if (isCurrent) {
        btn.setAttribute('aria-current', 'location');
      } else {
        btn.addEventListener('click', () => {
          state.pickerDir = targetDir;
          clearPickerPreview();
          loadPickerList();
        });
      }
      crumb.appendChild(btn);
    };

    const parts = dirRel ? dirRel.split('/').filter(Boolean) : [];
    addPart(rootLabel, '', parts.length === 0);
    let acc = '';
    for (let i = 0; i < parts.length; i += 1) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      sep.setAttribute('aria-hidden', 'true');
      crumb.appendChild(sep);
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      addPart(parts[i], acc, i === parts.length - 1);
    }
  }

  async function loadPickerList() {
    const errEl = $('pluginFilePickerError');
    const truncEl = $('pluginFilePickerTruncated');
    const list = $('pluginFilePickerList');
    errEl.hidden = true;
    errEl.textContent = '';
    const selectedPath = state.pickerSelected ? state.pickerSelected.path : '';
    try {
      const data = await api(
        `/api/plugins/files/browse?path=${encodeURIComponent(state.pickerDir || '')}`,
      );
      renderPickerBreadcrumb(data.path || '');
      if (data.truncated) {
        truncEl.hidden = false;
        truncEl.textContent = data.truncatedNote || '此目錄項目過多，僅顯示部分項目。';
      } else {
        truncEl.hidden = true;
        truncEl.textContent = '';
      }
      list.replaceChildren();

      if (state.pickerDir) {
        const up = document.createElement('button');
        up.type = 'button';
        up.className = 'file-btn';
        const label = document.createElement('span');
        label.className = 'file-btn-name';
        label.textContent = '← 回到上一層';
        up.appendChild(label);
        up.addEventListener('click', () => {
          const parts = state.pickerDir.split('/').filter(Boolean);
          state.pickerDir = parts.slice(0, -1).join('/');
          clearPickerPreview();
          loadPickerList();
        });
        list.appendChild(up);
      }

      for (const dir of data.dirs || []) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'file-btn file-dir';
        button.title = dir.path || dir.name;
        const nameEl = document.createElement('span');
        nameEl.className = 'file-btn-name';
        const missing = dir.exists === false;
        nameEl.textContent = missing ? `${dir.name}/（資料夾不存在）` : `${dir.name}/`;
        button.appendChild(nameEl);
        if (missing) {
          button.disabled = true;
        } else {
          button.addEventListener('click', () => {
            state.pickerDir = dir.path;
            clearPickerPreview();
            loadPickerList();
          });
        }
        list.appendChild(button);
      }

      const linkedSet = new Set(
        ((state.pluginFiles && state.pluginFiles.files) || []).map((entry) => entry.gameRel.toLowerCase()),
      );
      state.pickerCurrentFiles = data.files || [];
      for (const file of state.pickerCurrentFiles) {
        const row = document.createElement('div');
        row.className = 'file-picker-row';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'file-picker-check';
        checkbox.checked = state.pickerChecked.has(file.path);
        checkbox.setAttribute('aria-label', `選擇 ${file.name}`);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) state.pickerChecked.set(file.path, file);
          else state.pickerChecked.delete(file.path);
          updatePickerBatchBar();
        });

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'file-btn';
        button.title = file.path;
        if (selectedPath && file.path === selectedPath) button.classList.add('selected');
        const nameEl = document.createElement('span');
        nameEl.className = 'file-btn-name';
        nameEl.textContent = file.name;
        const metaEl = document.createElement('span');
        metaEl.className = 'file-btn-meta';
        const isLinked = linkedSet.has(file.path.toLowerCase());
        metaEl.textContent = isLinked ? `${formatBytes(file.size)} · 已連結` : formatBytes(file.size);
        button.append(nameEl, metaEl);
        button.addEventListener('click', () => selectPickerFile(file, button));

        row.append(checkbox, button);
        list.appendChild(row);
      }
      updatePickerBatchBar();

      if ((data.dirs || []).length === 0 && (data.files || []).length === 0) {
        const empty = document.createElement('p');
        empty.className = 'muted small';
        empty.textContent = data.virtualRoot ? '找不到允許的目錄。' : '此目錄沒有可顯示的項目。';
        list.appendChild(empty);
      }
    } catch (err) {
      errEl.hidden = false;
      errEl.textContent = err.message;
    }
  }

  async function openPluginFilePicker() {
    const item = findSelectedPluginItem();
    if (!item) return;
    const dialog = $('pluginFilePickerDialog');
    state.pickerDir = '';
    state.pickerChecked.clear();
    state.pickerCurrentFiles = [];
    clearPickerPreview();
    if (dialog && !dialog.open) dialog.showModal();
    await loadPickerList();
  }

  const TRANSLATION_PAGE_SIZE = 300;

  function transDraftKey(lang, key) {
    return `${lang}\0${key}`;
  }

  function extractBracedPlaceholders(text) {
    const matches = String(text || '').match(/\{\d+(?::[^}]+)?\}/g) || [];
    const nums = new Set();
    for (const m of matches) {
      const numMatch = m.match(/^\{(\d+)/);
      if (numMatch) nums.add(`{${numMatch[1]}}`);
    }
    return [...nums].sort();
  }

  function extractPrintfPlaceholders(text) {
    const out = [];
    const s = String(text || '');
    const re = /%(?:%|[-+#0 ]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[hlL]?[diuoxXfFeEgGcspNtT])/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m[0] === '%%') continue;
      out.push(m[0]);
    }
    return out;
  }

  function hasPlaceholderMismatch(refText, transText) {
    if (!refText || !transText) return false;
    const refBraced = extractBracedPlaceholders(refText);
    const transBraced = extractBracedPlaceholders(transText);
    if (refBraced.length !== transBraced.length) return true;
    for (let i = 0; i < refBraced.length; i += 1) {
      if (refBraced[i] !== transBraced[i]) return true;
    }
    const refPrintf = extractPrintfPlaceholders(refText);
    const transPrintf = extractPrintfPlaceholders(transText);
    if (refPrintf.length !== transPrintf.length) return true;
    for (let i = 0; i < refPrintf.length; i += 1) {
      if (refPrintf[i] !== transPrintf[i]) return true;
    }
    return false;
  }

  function autoResizeTransTextarea(el) {
    const val = String(el.value || '');
    const explicitLines = val.split(/\\n|\r?\n/).length;
    const approxWrap = Math.ceil(val.length / 36);
    const rows = Math.max(1, Math.min(3, Math.max(explicitLines, approxWrap)));
    el.rows = rows;
  }

  function resetPluginTranslationsState() {
    releaseSoftLock('plugin-trans');
    state.pluginTransList = null;
    state.pluginTransFile = null;
    state.pluginTransSelectedFile = null;
    state.pluginTransLang = '';
    state.pluginTransAddedLangs = [];
    state.pluginTransDrafts = {};
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;
    state.pluginTransNeedsReload = false;
    state.pluginTransSaving = false;

    if ($('pluginTransLoading')) $('pluginTransLoading').hidden = true;
    if ($('pluginTransError')) {
      $('pluginTransError').hidden = true;
      $('pluginTransError').textContent = '';
    }
    if ($('pluginTransEmpty')) $('pluginTransEmpty').hidden = true;
    if ($('pluginTransEmptyMsg')) $('pluginTransEmptyMsg').textContent = '';
    if ($('pluginTransBody')) $('pluginTransBody').hidden = true;
    if ($('pluginTransCoreOnlyNote')) $('pluginTransCoreOnlyNote').hidden = true;
    if ($('pluginTransMissingBanner')) {
      $('pluginTransMissingBanner').hidden = true;
      $('pluginTransMissingBanner').textContent = '';
    }
    if ($('pluginTransFileLoading')) $('pluginTransFileLoading').hidden = true;
    if ($('pluginTransEditor')) $('pluginTransEditor').hidden = true;
    if ($('pluginTransReadOnlyBanner')) {
      $('pluginTransReadOnlyBanner').hidden = true;
      $('pluginTransReadOnlyBanner').textContent = '';
    }
    if ($('pluginTransWarnings')) {
      $('pluginTransWarnings').hidden = true;
      $('pluginTransWarnings').replaceChildren();
    }
    if ($('pluginTransNotes')) {
      $('pluginTransNotes').hidden = true;
      $('pluginTransNotes').replaceChildren();
    }
    if ($('pluginTransReloadBar')) $('pluginTransReloadBar').hidden = true;
    if ($('pluginTransReloadStatus')) {
      $('pluginTransReloadStatus').hidden = true;
      $('pluginTransReloadStatus').textContent = '';
    }
    if ($('pluginTransReloadErr')) {
      $('pluginTransReloadErr').hidden = true;
      $('pluginTransReloadErr').textContent = '';
    }
    if ($('pluginTransReloadOut')) {
      $('pluginTransReloadOut').hidden = true;
      $('pluginTransReloadOut').textContent = '';
    }
    if ($('pluginTransSearch')) $('pluginTransSearch').value = '';
    if ($('pluginTransUntranslatedOnly')) $('pluginTransUntranslatedOnly').checked = false;
    if ($('pluginTransRows')) $('pluginTransRows').replaceChildren();
    if ($('pluginTransMoreWrap')) $('pluginTransMoreWrap').hidden = true;
    if ($('pluginTransFilterEmpty')) $('pluginTransFilterEmpty').hidden = true;
    if ($('pluginTransDirtyCount')) $('pluginTransDirtyCount').hidden = true;
    if ($('pluginTransSaveBtn')) $('pluginTransSaveBtn').disabled = true;
    if ($('pluginTransDiscardBtn')) $('pluginTransDiscardBtn').disabled = true;
  }

  function getOriginalTransText(fileData, lang, key) {
    if (!fileData || !lang || !key) return '';
    const map = fileData._phraseMap;
    const phrase = map ? map.get(key) : (fileData.phrases || []).find((p) => p.key === key);
    if (!phrase || !phrase.translations || !phrase.translations[lang]) return '';
    return phrase.translations[lang].text || '';
  }

  function getEffectiveTransText(fileData, lang, key) {
    const dKey = transDraftKey(lang, key);
    if (Object.prototype.hasOwnProperty.call(state.pluginTransDrafts, dKey)) {
      return state.pluginTransDrafts[dKey];
    }
    return getOriginalTransText(fileData, lang, key);
  }

  function getDirtyTransChanges() {
    const fileData = state.pluginTransFile;
    if (!fileData) return [];
    const changes = [];
    for (const [dKey, text] of Object.entries(state.pluginTransDrafts)) {
      const sep = dKey.indexOf('\0');
      if (sep <= 0) continue;
      const lang = dKey.slice(0, sep);
      const key = dKey.slice(sep + 1);
      const orig = getOriginalTransText(fileData, lang, key);
      if (text !== orig) {
        changes.push({ key, lang, text });
      }
    }
    return changes;
  }

  function updateTransActionBar() {
    const fileData = state.pluginTransFile;
    const dirty = getDirtyTransChanges().length;
    const canEdit = Boolean(fileData && !fileData.readOnly && canEditFiles());

    const badge = $('pluginTransDirtyCount');
    if (badge) {
      badge.hidden = dirty === 0;
      badge.textContent = `${dirty} 項未儲存`;
    }
    const saveBtn = $('pluginTransSaveBtn');
    if (saveBtn) {
      saveBtn.hidden = !canEditFiles();
      saveBtn.disabled = !canEdit || dirty === 0 || state.pluginTransSaving;
    }
    const discardBtn = $('pluginTransDiscardBtn');
    if (discardBtn) {
      discardBtn.hidden = !canEdit;
      discardBtn.disabled = dirty === 0 || state.pluginTransSaving;
    }
  }

  function renderTransFileBar(listData) {
    const files = Array.isArray(listData.files) ? listData.files : [];
    const select = $('pluginTransFileSelect');
    const single = $('pluginTransFileSingle');
    const badges = $('pluginTransFileBadges');
    const detectNote = $('pluginTransDetectNote');
    const coreOnlyNote = $('pluginTransCoreOnlyNote');

    const allCore = files.length > 0 && files.every((f) => f.core);
    coreOnlyNote.hidden = !allCore;

    if (files.length > 1) {
      select.hidden = false;
      single.hidden = true;
      select.replaceChildren();
      for (const f of files) {
        const opt = document.createElement('option');
        opt.value = f.name;
        const tags = [];
        if (f.core) tags.push('SourceMod 內建');
        if (!f.exists) tags.push('找不到檔案');
        else if (f.invalidUtf8) tags.push('非 UTF-8');
        opt.textContent = tags.length > 0 ? `${f.name}（${tags.join('、')}）` : f.name;
        select.appendChild(opt);
      }
      select.value = state.pluginTransSelectedFile || files[0].name;
    } else if (files.length === 1) {
      select.hidden = true;
      single.hidden = false;
      single.textContent = files[0].name;
      single.title = files[0].rel || files[0].name;
    }

    const activeSummary = files.find((f) => f.name === state.pluginTransSelectedFile) || files[0] || null;
    badges.replaceChildren();
    if (activeSummary) {
      const addBadge = (text, cls) => {
        const b = document.createElement('span');
        b.className = `badge ${cls}`;
        b.textContent = text;
        badges.appendChild(b);
      };
      if (activeSummary.core) addBadge('SourceMod 內建（唯讀）', 'warn');
      if (!activeSummary.exists) addBadge('找不到檔案', 'bad');
      else if (activeSummary.invalidUtf8) addBadge('非 UTF-8（唯讀）', 'warn');
      else if (activeSummary.binary) addBadge('二進位（唯讀）', 'warn');
      else if (activeSummary.parseError) addBadge('格式錯誤（唯讀）', 'bad');
    }

    const notes = [];
    if (listData.detected === 'name') {
      notes.push('此插件無原始碼，以下翻譯檔為依插件名稱在 translations 目錄比對而得。');
    }
    if (listData.unresolvedCount > 0) {
      notes.push(`原始碼中另有 ${listData.unresolvedCount} 處 LoadTranslations 無法靜態解析，已略過。`);
    }
    if (notes.length > 0) {
      detectNote.hidden = false;
      detectNote.textContent = notes.join(' ');
    } else {
      detectNote.hidden = true;
      detectNote.textContent = '';
    }
  }

  function renderTransLanguageControls(fileData) {
    const langSelect = $('pluginTransLangSelect');
    const addWrap = $('pluginTransAddLangWrap');
    const addSelect = $('pluginTransAddLangSelect');

    const allLangs = Array.isArray(fileData.languages) ? fileData.languages : [];
    const total = fileData.phraseCount || 0;
    const addedSet = new Set(state.pluginTransAddedLangs);

    const activeLangs = allLangs.filter((l) => l.code !== 'en' && (l.translatedCount > 0 || addedSet.has(l.code)));
    const availableToAdd = allLangs.filter((l) => l.code !== 'en' && l.translatedCount === 0 && !addedSet.has(l.code));

    langSelect.replaceChildren();
    if (activeLangs.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '尚未有其他語言（請在右側新增語言）';
      langSelect.appendChild(opt);
      state.pluginTransLang = '';
    } else {
      for (const l of activeLangs) {
        const opt = document.createElement('option');
        opt.value = l.code;
        opt.textContent = `${l.label} — 已翻譯 ${l.translatedCount}/${total}`;
        langSelect.appendChild(opt);
      }
      if (!activeLangs.some((l) => l.code === state.pluginTransLang)) {
        const zho = activeLangs.find((l) => l.code === 'zho');
        state.pluginTransLang = zho ? zho.code : activeLangs[0].code;
      }
      langSelect.value = state.pluginTransLang;
    }

    const canAdd = Boolean(!fileData.readOnly && canEditFiles() && availableToAdd.length > 0);
    addWrap.hidden = !canAdd;
    addSelect.replaceChildren();
    if (canAdd) {
      for (const l of availableToAdd) {
        const opt = document.createElement('option');
        opt.value = l.code;
        opt.textContent = l.label;
        addSelect.appendChild(opt);
      }
    }
  }

  function renderTransReloadBar() {
    const bar = $('pluginTransReloadBar');
    const btn = $('pluginTransReloadBtn');
    if (!bar) return;
    bar.hidden = !state.pluginTransNeedsReload;
    if (btn) btn.hidden = !canEditFiles();
  }

  function renderTransTable() {
    const fileData = state.pluginTransFile;
    const tbody = $('pluginTransRows');
    const tableWrap = $('pluginTransTableWrap');
    const filterEmpty = $('pluginTransFilterEmpty');
    const moreWrap = $('pluginTransMoreWrap');
    const moreInfo = $('pluginTransMoreInfo');
    tbody.replaceChildren();

    if (!fileData) {
      tableWrap.hidden = true;
      filterEmpty.hidden = true;
      moreWrap.hidden = true;
      return;
    }

    const phrases = Array.isArray(fileData.phrases) ? fileData.phrases : [];
    const lang = state.pluginTransLang;
    const q = ($('pluginTransSearch')?.value || '').trim().toLowerCase();
    const untranslatedOnly = Boolean($('pluginTransUntranslatedOnly')?.checked);
    const editable = Boolean(!fileData.readOnly && canEditFiles() && lang);

    const filtered = [];
    for (const phrase of phrases) {
      const effective = lang ? getEffectiveTransText(fileData, lang, phrase.key) : '';
      if (untranslatedOnly && lang && effective.trim() !== '') continue;
      if (q) {
        const hayKey = String(phrase.key || '').toLowerCase();
        const hayRef = String(phrase.en != null ? phrase.en : (phrase.base || '')).toLowerCase();
        const hayTrans = String(effective || '').toLowerCase();
        if (!hayKey.includes(q) && !hayRef.includes(q) && !hayTrans.includes(q)) continue;
      }
      filtered.push(phrase);
    }

    if (filtered.length === 0) {
      tableWrap.hidden = true;
      filterEmpty.hidden = false;
      moreWrap.hidden = true;
      updateTransActionBar();
      return;
    }

    tableWrap.hidden = false;
    filterEmpty.hidden = true;

    const visibleCount = Math.min(filtered.length, state.pluginTransLimit);
    const frag = document.createDocumentFragment();

    for (let i = 0; i < visibleCount; i += 1) {
      const phrase = filtered[i];
      const origText = lang ? getOriginalTransText(fileData, lang, phrase.key) : '';
      const currentText = lang ? getEffectiveTransText(fileData, lang, phrase.key) : '';
      const refText = phrase.en != null ? phrase.en : (phrase.base || '');
      const isDirty = Boolean(lang && currentText !== origText);

      const tr = document.createElement('tr');
      if (isDirty) tr.className = 'translation-dirty';

      const tdKey = document.createElement('td');
      tdKey.className = 'trans-key';
      const keySpan = document.createElement('span');
      keySpan.className = 'trans-key-text';
      keySpan.textContent = phrase.key;
      keySpan.title = phrase.key;
      tdKey.appendChild(keySpan);

      const tdFmt = document.createElement('td');
      tdFmt.className = 'trans-fmt';
      if (phrase.format) {
        const chip = document.createElement('code');
        chip.className = 'trans-fmt-chip';
        chip.textContent = phrase.format;
        chip.title = `格式定義：${phrase.format}`;
        tdFmt.appendChild(chip);
      } else {
        const dash = document.createElement('span');
        dash.className = 'muted small';
        dash.textContent = '—';
        tdFmt.appendChild(dash);
      }

      const tdRef = document.createElement('td');
      tdRef.className = 'trans-ref';
      tdRef.textContent = refText;

      const tdEdit = document.createElement('td');
      tdEdit.className = 'trans-edit';

      if (!lang) {
        const hint = document.createElement('span');
        hint.className = 'muted small';
        hint.textContent = fileData.readOnly
          ? '此檔案尚未包含其他語言翻譯。'
          : '請先於上方「新增語言」加入目標語言（例如繁體中文 zho）。';
        tdEdit.appendChild(hint);
      } else {
        const textarea = document.createElement('textarea');
        textarea.className = 'translation-input';
        textarea.value = currentText;
        textarea.readOnly = !editable;
        textarea.spellcheck = false;
        textarea.placeholder = editable ? '輸入翻譯（留空可清除）' : '';
        textarea.dataset.phraseKey = phrase.key;
        autoResizeTransTextarea(textarea);

        const warnEl = document.createElement('div');
        warnEl.className = 'trans-placeholder-warn';
        const mismatch = hasPlaceholderMismatch(refText, currentText);
        warnEl.hidden = !mismatch;
        warnEl.textContent = '⚠ 佔位符與英文不一致';

        textarea.addEventListener('input', () => {
          const val = textarea.value;
          const dKey = transDraftKey(lang, phrase.key);
          if (val === origText) {
            delete state.pluginTransDrafts[dKey];
            tr.classList.remove('translation-dirty');
          } else {
            state.pluginTransDrafts[dKey] = val;
            tr.classList.add('translation-dirty');
          }
          autoResizeTransTextarea(textarea);
          warnEl.hidden = !hasPlaceholderMismatch(refText, val);
          updateTransActionBar();
        });

        tdEdit.append(textarea, warnEl);

        const transMeta = phrase.translations && phrase.translations[lang];
        if (transMeta && transMeta.origin === 'both') {
          const metaEl = document.createElement('div');
          metaEl.className = 'trans-storage-meta';
          metaEl.textContent = '主檔與語系資料夾皆有定義（目前以語系資料夾為準）';
          tdEdit.appendChild(metaEl);
        }
      }

      tr.append(tdKey, tdFmt, tdRef, tdEdit);
      frag.appendChild(tr);
    }

    tbody.appendChild(frag);

    if (filtered.length > visibleCount) {
      moreWrap.hidden = false;
      moreInfo.textContent = `目前顯示 ${visibleCount} / ${filtered.length} 筆短語`;
    } else {
      moreWrap.hidden = true;
    }

    updateTransActionBar();
  }

  function renderPluginTranslationFile(fileData) {
    const editor = $('pluginTransEditor');
    const roBanner = $('pluginTransReadOnlyBanner');
    const warnWrap = $('pluginTransWarnings');
    const noteWrap = $('pluginTransNotes');
    const truncNote = $('pluginTransTruncatedNote');

    fileData._phraseMap = new Map((fileData.phrases || []).map((p) => [p.key, p]));
    state.pluginTransFile = fileData;
    editor.hidden = false;
    const transName = fileData.file || state.pluginTransSelectedFile;
    if (transName) {
      acquireSoftLock('plugin-trans', `addons/sourcemod/translations/${transName}`, $('pluginTransLockBanner'), {
        readonly: Boolean(fileData.readOnlyReason) || !canEditFiles(),
      });
    }

    if (fileData.readOnlyReason) {
      roBanner.hidden = false;
      roBanner.textContent = fileData.readOnlyReason;
    } else {
      roBanner.hidden = true;
      roBanner.textContent = '';
    }

    warnWrap.replaceChildren();
    const warnings = Array.isArray(fileData.warnings) ? fileData.warnings : [];
    warnWrap.hidden = warnings.length === 0;
    for (const w of warnings) {
      const p = document.createElement('p');
      p.className = 'banner warn';
      p.textContent = w;
      warnWrap.appendChild(p);
    }

    noteWrap.replaceChildren();
    const notes = Array.isArray(fileData.notes) ? fileData.notes : [];
    noteWrap.hidden = notes.length === 0;
    for (const n of notes) {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.textContent = n;
      noteWrap.appendChild(p);
    }

    if (fileData.truncated) {
      truncNote.hidden = false;
      truncNote.textContent = `此翻譯檔共有 ${fileData.phraseCount} 筆短語，介面僅顯示前 ${(fileData.phrases || []).length} 筆。`;
    } else {
      truncNote.hidden = true;
      truncNote.textContent = '';
    }

    renderTransReloadBar();
    renderTransLanguageControls(fileData);
    renderTransTable();
  }

  async function loadPluginTranslationFile(pluginName, fileName) {
    const listData = state.pluginTransList;
    if (!listData || listData.plugin !== pluginName) return;

    state.pluginTransSelectedFile = fileName;
    state.pluginTransFile = null;
    state.pluginTransDrafts = {};
    state.pluginTransAddedLangs = [];
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;

    renderTransFileBar(listData);

    const missingBanner = $('pluginTransMissingBanner');
    const fileLoading = $('pluginTransFileLoading');
    const editor = $('pluginTransEditor');
    const errEl = $('pluginTransError');
    errEl.hidden = true;
    errEl.textContent = '';
    missingBanner.hidden = true;
    missingBanner.textContent = '';
    editor.hidden = true;

    const summary = (listData.files || []).find((f) => f.name === fileName);
    if (summary && !summary.exists) {
      fileLoading.hidden = true;
      missingBanner.hidden = false;
      missingBanner.textContent = summary.symlink
        ? `翻譯檔 ${summary.name} 為符號連結，面板基於安全限制拒絕讀取。`
        : `找不到檔案：${summary.rel}（不支援由面板建立主翻譯檔）。`;
      return;
    }

    fileLoading.hidden = false;
    try {
      const data = await api(
        `/api/plugins/translations/file?plugin=${encodeURIComponent(pluginName)}&file=${encodeURIComponent(fileName)}`,
      );
      if (state.selectedPlugin !== pluginName || state.pluginTransSelectedFile !== fileName) return;
      fileLoading.hidden = true;
      renderPluginTranslationFile(data);
    } catch (err) {
      if (state.selectedPlugin !== pluginName || state.pluginTransSelectedFile !== fileName) return;
      fileLoading.hidden = true;
      errEl.hidden = false;
      errEl.textContent = err.message;
    }
  }

  async function loadPluginTranslations(item) {
    const pluginName = item.binaryName;
    resetPluginTranslationsState();
    $('pluginTransLoading').hidden = false;
    try {
      const data = await api(`/api/plugins/translations?plugin=${encodeURIComponent(pluginName)}`);
      if (state.selectedPlugin !== pluginName) return;
      $('pluginTransLoading').hidden = true;
      state.pluginTransList = data;

      if (data.reason === 'NO_TRANSLATIONS' || !Array.isArray(data.files) || data.files.length === 0) {
        $('pluginTransEmpty').hidden = false;
        $('pluginTransEmptyMsg').textContent = data.message || '此插件沒有使用翻譯檔。';
        $('pluginTransBody').hidden = true;
        return;
      }

      $('pluginTransEmpty').hidden = true;
      $('pluginTransBody').hidden = false;

      const preferred = data.files.find((f) => f.exists && !f.core)
        || data.files.find((f) => f.exists)
        || data.files[0];
      await loadPluginTranslationFile(pluginName, preferred.name);
    } catch (err) {
      if (state.selectedPlugin !== pluginName) return;
      $('pluginTransLoading').hidden = true;
      $('pluginTransError').hidden = false;
      $('pluginTransError').textContent = err.message;
    }
  }

  function addPluginTranslationLanguage() {
    const fileData = state.pluginTransFile;
    const addSelect = $('pluginTransAddLangSelect');
    if (!fileData || fileData.readOnly || !canEditFiles() || !addSelect) return;
    const code = addSelect.value;
    if (!code) return;
    if (!state.pluginTransAddedLangs.includes(code)) {
      state.pluginTransAddedLangs.push(code);
    }
    state.pluginTransLang = code;
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;
    renderTransLanguageControls(fileData);
    renderTransTable();
  }

  async function discardPluginTranslationChanges() {
    const dirty = getDirtyTransChanges().length;
    if (dirty === 0) return;
    const ok = await confirmAction({
      title: '放棄翻譯變更',
      body: `確定要放棄這 ${dirty} 項尚未儲存的翻譯修改？`,
      danger: true,
      okLabel: '放棄變更',
    });
    if (!ok) return;
    state.pluginTransDrafts = {};
    renderTransTable();
    toast('已放棄未儲存的翻譯變更。', 'ok');
  }

  async function savePluginTranslations() {
    const item = findSelectedPluginItem();
    const fileData = state.pluginTransFile;
    if (!item || !fileData || fileData.readOnly || !canEditFiles() || state.pluginTransSaving) return;

    const changes = getDirtyTransChanges();
    if (changes.length === 0) {
      toast('沒有任何變更。', 'ok');
      return;
    }

    state.pluginTransSaving = true;
    updateTransActionBar();
    const pluginName = item.binaryName;
    const fileName = fileData.name;
    try {
      const saved = await api('/api/plugins/translations/save', {
        method: 'POST',
        body: {
          plugin: pluginName,
          file: fileName,
          version: fileData.version,
          changes,
          confirm: true,
        },
      });
      if (state.selectedPlugin !== pluginName || state.pluginTransSelectedFile !== fileName) return;
      state.pluginTransDrafts = {};
      if (!saved.unchanged) {
        state.pluginTransNeedsReload = true;
        if ($('pluginTransReloadErr')) {
          $('pluginTransReloadErr').hidden = true;
          $('pluginTransReloadErr').textContent = '';
        }
        if ($('pluginTransReloadStatus')) {
          $('pluginTransReloadStatus').hidden = true;
          $('pluginTransReloadStatus').textContent = '';
        }
        const uniqueRels = [...new Set((saved.written || []).map((w) => w.rel))];
        const relText = uniqueRels.length > 0 ? uniqueRels.join('、') : fileName;
        toast(`已儲存 ${saved.changedCount} 項翻譯，寫入 ${relText}。`, 'ok');

        // Keep cached summary counts in sync
        if (state.pluginTransList && Array.isArray(state.pluginTransList.files)) {
          const summary = state.pluginTransList.files.find((f) => f.name === fileName);
          if (summary) {
            summary.phraseCount = saved.phraseCount;
            summary.languages = (saved.languages || []).filter((l) => l.translatedCount > 0).map((l) => l.code);
          }
        }
      } else {
        toast('沒有任何變更。', 'ok');
      }

      // Preserve currently selected language if still empty/added
      if (state.pluginTransLang && !state.pluginTransAddedLangs.includes(state.pluginTransLang)) {
        const langObj = (saved.languages || []).find((l) => l.code === state.pluginTransLang);
        if (!langObj || langObj.translatedCount === 0) {
          state.pluginTransAddedLangs.push(state.pluginTransLang);
        }
      }

      renderPluginTranslationFile(saved);
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      state.pluginTransSaving = false;
      updateTransActionBar();
    }
  }

  async function reloadPluginTranslations() {
    if (!canEditFiles()) return;
    const btn = $('pluginTransReloadBtn');
    const outEl = $('pluginTransReloadOut');
    const errEl = $('pluginTransReloadErr');
    const statusEl = $('pluginTransReloadStatus');
    if (btn) btn.disabled = true;
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    try {
      const res = await api('/api/plugins/translations/reload', {
        method: 'POST',
        body: { confirm: true },
      });
      if (outEl) {
        outEl.hidden = false;
        outEl.textContent = `$ ${res.command}\n${(res.output || '').trim() || '（伺服器未回傳輸出）'}`;
      }
      if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent = '已送出重新載入指令。';
      }
      toast('已送出 sm_reload_translations 重新載入翻譯。', 'ok');
    } catch (err) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = err.message;
      }
      toast(err.message, 'bad');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderOrphanSources() {
    const details = $('orphanSourcesDetails');
    const summary = $('orphanSourcesSummary');
    const list = $('orphanSourcesList');
    const orphans = Array.isArray(state.unmatchedSources) ? state.unmatchedSources : [];
    if (orphans.length === 0) {
      details.hidden = true;
      list.replaceChildren();
      return;
    }
    details.hidden = false;
    summary.textContent = `其他原始碼（未對應插件，${orphans.length} 個）`;
    list.replaceChildren();
    for (const src of orphans) {
      const row = document.createElement('div');
      row.className = 'orphan-row';
      const relEl = document.createElement('span');
      relEl.className = 'orphan-path';
      relEl.textContent = src.sourceRel;
      relEl.title = src.sourceRel;
      const timeEl = document.createElement('span');
      timeEl.className = 'muted small orphan-time';
      timeEl.textContent = formatTime(src.sourceMtime);
      row.append(relEl, timeEl);
      list.appendChild(row);
    }
  }

  function pluginCmdName(rel) {
    return String(rel || '').replace(/\.smx$/i, '');
  }

  function showPluginActionOutput(lines) {
    const out = $('pluginActionOut');
    if (!out) return;
    if (!lines || lines.length === 0) {
      out.hidden = true;
      out.textContent = '';
      return;
    }
    out.hidden = false;
    out.textContent = lines.join('\n');
  }

  function formatRconActionLines(entry, { isReload = false } = {}) {
    const lines = [`> ${entry.command}`];
    if (entry.ok) {
      const trimmed = String(entry.output || '').trim();
      lines.push(trimmed || '（沒有輸出）');
    } else if (isReload) {
      lines.push(entry.error || 'RCON 無法連線，無法重載（伺服器可能未啟動）。');
    } else {
      lines.push('RCON 無法連線（伺服器可能未啟動），已只移動檔案，不會影響下次啟動。');
    }
    return lines;
  }

  const pluginSortState = { key: '', dir: 'asc' };

  function getPluginLastCheckInfo(binaryName) {
    const srcRec = state.pluginSources && state.pluginSources[binaryName];
    const srcLc = srcRec && srcRec.lastCheck ? srcRec.lastCheck : null;
    const catRec = state.pluginCatalogMatches && state.pluginCatalogMatches[binaryName];
    const srcTs = srcLc && srcLc.checkedAt ? Number(srcLc.checkedAt) : 0;
    const catTs = catRec && catRec.checkedAt ? Number(catRec.checkedAt) : 0;
    if (catTs > srcTs && (!srcLc || srcLc.status === 'error' || catTs > srcTs)) {
      return {
        checkedAt: catTs,
        status: catRec.status || '',
        label: catRec.remoteLabel || '',
        error: null,
      };
    }
    if (srcTs > 0) {
      return {
        checkedAt: srcTs,
        status: srcLc.status || '',
        label: srcLc.remoteLabel || '',
        error: srcLc.error || null,
      };
    }
    return { checkedAt: 0, status: '', label: '', error: null };
  }

  function updatePluginSortHeaders() {
    document.querySelectorAll('[data-plugin-sort]').forEach((btn) => {
      const key = btn.getAttribute('data-plugin-sort');
      const th = btn.closest('th');
      const ind = btn.querySelector('.sort-ind');
      const active = pluginSortState.key === key;
      btn.classList.toggle('is-sorted', active);
      if (th) th.setAttribute('aria-sort', active ? (pluginSortState.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      if (ind) ind.textContent = active ? (pluginSortState.dir === 'asc' ? '▲' : '▼') : '⇅';
    });
  }

  function sortPluginItems(items) {
    if (!pluginSortState.key) return items;
    const dir = pluginSortState.dir === 'desc' ? -1 : 1;
    const list = items.slice();
    list.sort((a, b) => {
      if (pluginSortState.key === 'name') {
        const av = String(a.binaryName || '').toLowerCase();
        const bv = String(b.binaryName || '').toLowerCase();
        return av.localeCompare(bv, undefined, { numeric: true }) * dir;
      }
      if (pluginSortState.key === 'author') {
        const av = String((a.info && a.info.author) || '').trim();
        const bv = String((b.info && b.info.author) || '').trim();
        if (!av && !bv) return String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
        if (!av) return 1;
        if (!bv) return -1;
        return av.toLowerCase().localeCompare(bv.toLowerCase(), undefined, { numeric: true }) * dir
          || String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
      }
      if (pluginSortState.key === 'sourceMtime') {
        const am = a.hasSource && a.sourceMtime ? Number(a.sourceMtime) : 0;
        const bm = b.hasSource && b.sourceMtime ? Number(b.sourceMtime) : 0;
        if (!am && !bm) return String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
        if (!am) return 1;
        if (!bm) return -1;
        return (am - bm) * dir || String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
      }
      if (pluginSortState.key === 'checkedAt' && canEditFiles()) {
        const ac = getPluginLastCheckInfo(a.binaryName).checkedAt;
        const bc = getPluginLastCheckInfo(b.binaryName).checkedAt;
        if (!ac && !bc) return String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
        if (!ac) return 1;
        if (!bc) return -1;
        return (ac - bc) * dir || String(a.binaryName || '').localeCompare(String(b.binaryName || ''));
      }
      return 0;
    });
    return list;
  }

  function renderPlugins() {
    updatePluginSortHeaders();
    const q = $('pluginFilter').value.trim().toLowerCase();
    const onlyUnsynced = Boolean($('pluginSyncFilter') && $('pluginSyncFilter').checked);
    const onlyUpdates = canEditFiles() && Boolean($('pluginUpdateFilter') && $('pluginUpdateFilter').checked);
    const body = $('pluginRows');
    body.replaceChildren();
    let shown = 0;
    const ordered = sortPluginItems(state.plugins || []);
    for (const item of ordered) {
      if (onlyUnsynced && (!item.cfgSync || item.cfgSync.status !== 'out_of_sync')) continue;
      if (onlyUpdates) {
        const rec = state.pluginSources && state.pluginSources[item.binaryName];
        const cat = state.pluginCatalogMatches && state.pluginCatalogMatches[item.binaryName];
        const hasUpd = Boolean((rec && rec.lastCheck && rec.lastCheck.status === 'update_available')
          || (cat && cat.status === 'update_available'));
        if (!hasUpd) continue;
      }
      const infoName = (item.info && item.info.name) || '';
      const infoAuthor = (item.info && item.info.author) || '';
      const infoVersion = (item.info && item.info.version) || '';
      const blob = `${item.sourceRel || ''} ${item.binaryName || ''} ${infoName} ${infoAuthor} ${infoVersion}`.toLowerCase();
      if (q && !blob.includes(q)) continue;
      shown += 1;
      const tr = document.createElement('tr');
      if (state.selectedPlugin === item.binaryName) tr.className = 'active';
      tr.addEventListener('click', () => selectPlugin(item));

      const binary = document.createElement('td');
      binary.className = 'col-plugin';
      const binaryNameEl = document.createElement('div');
      binaryNameEl.className = 'cell-ellipsis';
      binaryNameEl.textContent = item.binaryName;
      binaryNameEl.title = item.binaryName;
      const binaryTimeEl = document.createElement('div');
      binaryTimeEl.className = 'muted small';
      binaryTimeEl.textContent = formatTime(item.binaryMtime);
      binary.append(binaryNameEl, binaryTimeEl);

      const authorTd = document.createElement('td');
      authorTd.className = 'col-author';
      const authorEl = document.createElement('div');
      authorEl.className = 'cell-ellipsis';
      if (infoAuthor) {
        authorEl.textContent = infoAuthor;
        if (item.infoResolved && item.infoResolved.author === false) {
          authorEl.classList.add('muted');
          authorEl.title = `無法從源碼解析，顯示原始運算式：${infoAuthor}`;
        } else {
          authorEl.title = infoAuthor;
        }
      } else {
        authorEl.textContent = '—';
        authorEl.classList.add('muted');
      }
      authorTd.appendChild(authorEl);

      const versionTd = document.createElement('td');
      versionTd.className = 'col-version';
      const versionEl = document.createElement('div');
      versionEl.className = 'cell-ellipsis';
      if (infoVersion) {
        versionEl.textContent = infoVersion;
        if (item.infoResolved && item.infoResolved.version === false) {
          versionEl.classList.add('muted');
          versionEl.title = `無法從源碼解析，顯示原始運算式：${infoVersion}`;
        } else {
          versionEl.title = infoVersion;
        }
      } else {
        versionEl.textContent = '—';
        versionEl.classList.add('muted');
      }
      versionTd.appendChild(versionEl);

      const source = document.createElement('td');
      source.className = 'col-source';
      const sourceEl = document.createElement('div');
      sourceEl.className = 'cell-ellipsis';
      const sourceText = item.hasSource && item.sourceRel ? item.sourceRel : '—';
      sourceEl.textContent = sourceText;
      if (item.hasSource && item.sourceRel) sourceEl.title = item.sourceRel;
      source.appendChild(sourceEl);
      if (item.hasSource && item.sourceMtime) {
        const sourceTimeEl = document.createElement('div');
        sourceTimeEl.className = 'muted small';
        sourceTimeEl.textContent = formatTime(item.sourceMtime);
        source.appendChild(sourceTimeEl);
      }

      const status = document.createElement('td');
      status.className = 'col-status';
      for (const [label, kind, title] of pluginBadges(item)) {
        const badge = document.createElement('span');
        badge.className = kind ? `badge ${kind}` : 'badge';
        badge.textContent = label;
        if (title) badge.title = title;
        status.appendChild(badge);
      }

      const actions = document.createElement('td');
      actions.className = 'col-actions';
      if (item.where === 'enabled' || item.where === 'disabled') {
        const wrap = document.createElement('div');
        wrap.className = 'plugin-row-actions';
        if (item.where === 'enabled') {
          const reloadBtn = document.createElement('button');
          reloadBtn.className = 'ghost';
          reloadBtn.type = 'button';
          reloadBtn.textContent = '重載';
          reloadBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            reloadPlugin(item.binaryName);
          });
          wrap.appendChild(reloadBtn);
        }
        const toggle = document.createElement('button');
        toggle.className = 'ghost';
        toggle.type = 'button';
        toggle.textContent = item.where === 'enabled' ? '停用' : '啟用';
        toggle.addEventListener('click', (event) => {
          event.stopPropagation();
          togglePlugin(item.binaryName, item.where !== 'enabled');
        });
        wrap.appendChild(toggle);
        actions.appendChild(wrap);
      }

      if (canEditFiles()) {
        const checkedTd = document.createElement('td');
        checkedTd.className = 'col-checked';
        const chk = getPluginLastCheckInfo(item.binaryName);
        const chkEl = document.createElement('div');
        chkEl.className = 'muted small';
        if (chk.checkedAt > 0) {
          chkEl.textContent = formatTime(chk.checkedAt);
          if (chk.status === 'update_available') {
            chkEl.title = `有可用更新${chk.label ? `（${chk.label}）` : ''}`;
          } else if (chk.status === 'error') {
            chkEl.title = `檢查失敗：${chk.error || '未知錯誤'}`;
          } else {
            chkEl.title = `已是最新${chk.label ? `（${chk.label}）` : ''}`;
          }
        } else {
          chkEl.textContent = '—';
        }
        checkedTd.appendChild(chkEl);
        tr.append(binary, authorTd, versionTd, source, checkedTd, status, actions);
      } else {
        tr.append(binary, authorTd, versionTd, source, status, actions);
      }
      body.appendChild(tr);
    }
    $('pluginsEmpty').hidden = shown !== 0;
  }

  async function loadPlugins() {
    try {
      const [data, srcData] = await Promise.all([
        api('/api/plugins'),
        canEditFiles()
          ? api('/api/plugins/sources').catch(() => ({ sources: {}, catalogMatches: {}, suggestions: [], sourceRepos: [] }))
          : Promise.resolve({ sources: {}, catalogMatches: {}, suggestions: [], sourceRepos: [] }),
      ]);
      state.plugins = data.items || [];
      state.unmatchedSources = data.unmatchedSources || [];
      state.pluginSources = (srcData && srcData.sources) || {};
      state.pluginCatalogMatches = (srcData && srcData.catalogMatches) || {};
      state.pluginSourceSuggestions = (srcData && srcData.suggestions) || [];
      state.pluginSourceRepos = (srcData && srcData.sourceRepos) || [];
      const box = $('pluginWarnings');
      box.replaceChildren();
      for (const warning of data.warnings || []) {
        const p = document.createElement('p');
        p.className = 'banner warn';
        p.textContent = warning;
        box.appendChild(p);
      }
      renderPlugins();
      renderOrphanSources();
      if (state.selectedPlugin) {
        const current = findSelectedPluginItem();
        if (current) {
          renderPluginDetailHeader(current);
          if (state.pluginInfo && state.pluginInfo.plugin === current.binaryName) {
            renderPluginInfo(state.pluginInfo);
          }
        } else {
          closePluginDetail();
        }
      }
    } catch (err) {
      if (err.status !== 401) banner(err.message);
    }
  }

  async function reloadPlugin(name) {
    const cmdName = pluginCmdName(name);
    const ok = await confirmAction({
      title: '重載插件',
      body: `對 ${name} 執行 sm plugins reload ${cmdName}？`,
    });
    if (!ok) return;
    try {
      const data = await api('/api/plugins/reload', {
        method: 'POST',
        body: { name, confirm: true },
      });
      showPluginActionOutput(formatRconActionLines({
        command: data.command || `sm plugins reload ${cmdName}`,
        ok: true,
        output: data.output || '',
      }, { isReload: true }));
      toast(`已重載 ${name}。`, 'ok');
    } catch (err) {
      showPluginActionOutput(formatRconActionLines({
        command: `sm plugins reload ${cmdName}`,
        ok: false,
        error: err.message,
      }, { isReload: true }));
      toast(err.message, 'bad');
    }
  }

  async function togglePlugin(name, enabled) {
    const cmdName = pluginCmdName(name);
    const ok = await confirmAction({
      title: enabled ? '啟用插件' : '停用插件',
      body: enabled
        ? `先移回 plugins，再送出 sm plugins load ${cmdName}。移動前會備份。`
        : `先送出 sm plugins unload ${cmdName}，再移到 disabled。移動前會備份。`,
    });
    if (!ok) return;
    try {
      const data = await api('/api/plugins/enabled', { method: 'POST', body: { name, enabled, confirm: true, rcon: true } });
      const lines = [];
      if (data.rconBefore) lines.push(...formatRconActionLines(data.rconBefore));
      if (data.rconAfter) lines.push(...formatRconActionLines(data.rconAfter));
      showPluginActionOutput(lines);
      toast(enabled ? '已啟用。' : '已停用。', 'ok');
      state.pluginInfo = null;
      await loadPlugins();
      if (state.selectedPlugin === name && state.pluginTab === 'info') {
        const cur = findSelectedPluginItem();
        if (cur) await loadPluginInfo(cur);
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function loadGit() {
    try {
      const data = await api('/api/git/status');
      const ahead = data.ahead ? `，超前 ${data.ahead}` : '';
      const behind = data.behind ? `，落後 ${data.behind}` : '';
      $('gitSummary').textContent = `${data.branch || '未知分支'}${data.upstream ? ` → ${data.upstream}` : ''}${ahead}${behind}，未提交 ${data.dirty} 項`;
      const lines = (data.entries || []).map((entry) => `${entry.code} ${entry.path}`);
      $('gitOut').hidden = lines.length === 0;
      $('gitOut').textContent = lines.join('\n');
    } catch (err) {
      $('gitSummary').textContent = err.message;
    }
  }

  async function gitPull() {
    const ok = await confirmAction({
      title: '快轉拉取',
      body: '只會執行 git pull --ff-only。若追蹤中的檔案有本機修改，拉取會失敗而不會自動暫存。',
    });
    if (!ok) return;
    try {
      const data = await api('/api/git/pull', { method: 'POST', body: { confirm: true } });
      $('gitOut').hidden = false;
      $('gitOut').textContent = [data.stdout, data.stderr].filter(Boolean).join('\n');
      toast('拉取完成。', 'ok');
      await loadGit();
      await loadPlugins();
    } catch (err) {
      $('gitOut').hidden = false;
      $('gitOut').textContent = err.message;
      toast('拉取失敗。', 'bad');
    }
  }

  function renderBreadcrumb(dirRel) {
    const crumb = $('crumb');
    crumb.replaceChildren();
    const rootLabel = state.rootLabel || state.root || 'left4dead2';
    const full = dirRel ? `${rootLabel}/${dirRel}` : rootLabel;
    crumb.title = full;

    const addPart = (label, targetDir, isCurrent) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isCurrent ? 'crumb-btn current' : 'crumb-btn';
      btn.textContent = label;
      btn.title = targetDir ? `${rootLabel}/${targetDir}` : rootLabel;
      if (isCurrent) {
        btn.setAttribute('aria-current', 'location');
      } else {
        btn.addEventListener('click', () => {
          state.dir = targetDir;
          loadFileList().catch((err) => banner(err.message));
        });
      }
      crumb.appendChild(btn);
    };

    const parts = dirRel ? dirRel.split('/').filter(Boolean) : [];
    addPart(rootLabel, '', parts.length === 0);
    let acc = '';
    for (let i = 0; i < parts.length; i += 1) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      sep.setAttribute('aria-hidden', 'true');
      crumb.appendChild(sep);
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      addPart(parts[i], acc, i === parts.length - 1);
    }
  }

  function updateActiveFileRow() {
    const activePath = state.file ? state.file.path : '';
    document.querySelectorAll('#fileList .file-btn[data-file-path]').forEach((btn) => {
      btn.classList.toggle('active', Boolean(activePath) && btn.dataset.filePath === activePath);
    });
  }

  async function loadFileRoots() {
    try {
      const data = await api('/api/files/roots');
      const roots = Array.isArray(data.roots) ? data.roots : [];
      const tabs = $('rootTabs');
      tabs.replaceChildren();
      if (!state.root || !roots.some((r) => r.id === state.root)) {
        state.root = roots[0] ? roots[0].id : 'game';
        state.dir = '';
      }
      const current = roots.find((r) => r.id === state.root);
      state.rootLabel = current ? current.label : state.root;
      tabs.hidden = roots.length <= 1;
      if (roots.length > 1) {
        for (const root of roots) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = root.id === state.root ? 'primary' : 'ghost';
          button.textContent = root.label;
          button.addEventListener('click', () => {
            state.root = root.id;
            state.rootLabel = root.label;
            state.dir = '';
            loadFileRoots();
          });
          tabs.appendChild(button);
        }
      }
      await loadFileList();
    } catch (err) {
      if (err.status !== 401) banner(err.message);
    }
  }

  async function loadFileList() {
    const data = await api(`/api/files/list?root=${encodeURIComponent(state.root)}&path=${encodeURIComponent(state.dir)}`);
    renderBreadcrumb(data.path || '');
    const truncEl = $('fileTruncatedNote');
    if (data.truncated) {
      truncEl.hidden = false;
      truncEl.textContent = data.truncatedNote || '此目錄項目過多，僅顯示部分項目。';
    } else {
      truncEl.hidden = true;
      truncEl.textContent = '';
    }
    const list = $('fileList');
    list.replaceChildren();
    if (state.dir) {
      const up = document.createElement('button');
      up.type = 'button';
      up.className = 'file-btn';
      const label = document.createElement('span');
      label.className = 'file-btn-name';
      label.textContent = '← 回到上一層';
      up.appendChild(label);
      up.addEventListener('click', () => {
        state.dir = state.dir.split('/').slice(0, -1).join('/');
        loadFileList().catch((err) => banner(err.message));
      });
      list.appendChild(up);
    }
    for (const dir of data.dirs || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'file-btn file-dir';
      button.title = dir.name;
      const nameEl = document.createElement('span');
      nameEl.className = 'file-btn-name';
      nameEl.textContent = `${dir.name}/`;
      button.appendChild(nameEl);
      button.addEventListener('click', () => {
        state.dir = dir.path;
        loadFileList().catch((err) => banner(err.message));
      });
      list.appendChild(button);
    }
    for (const file of data.files || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'file-btn';
      button.dataset.filePath = file.path;
      button.title = file.name;
      const nameEl = document.createElement('span');
      nameEl.className = 'file-btn-name';
      nameEl.textContent = file.name;
      const metaEl = document.createElement('span');
      metaEl.className = 'file-btn-meta';
      metaEl.textContent = formatBytes(file.size);
      button.append(nameEl, metaEl);
      button.addEventListener('click', () => openFile(file.path));
      list.appendChild(button);
    }
    if ((data.dirs || []).length === 0 && (data.files || []).length === 0) {
      const empty = document.createElement('p');
      empty.className = 'muted small';
      empty.textContent = '此目錄沒有可顯示的項目。';
      list.appendChild(empty);
    }
    updateActiveFileRow();
  }

  function renderFileInfoBox(data) {
    const box = $('fileInfoBox');
    box.replaceChildren();
    const msg = document.createElement('p');
    msg.className = 'banner warn';
    msg.textContent = data.reason === 'TOO_LARGE'
      ? '檔案過大，無法在面板開啟。'
      : '這是二進位或不支援的檔案，僅供檢視資訊，無法在面板開啟。';
    const dl = document.createElement('dl');
    dl.className = 'file-info-grid';
    const rows = [
      ['路徑', data.gameRel || data.path || '—'],
      ['大小', formatBytes(data.size)],
      ['修改時間', formatTime(data.mtime)],
    ];
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dd.title = value;
      dl.append(dt, dd);
    }
    box.append(msg, dl);
    box.hidden = false;
  }

  async function openFile(rel) {
    try {
      const data = await api(`/api/files/read?root=${encodeURIComponent(state.root)}&path=${encodeURIComponent(rel)}`);
      state.file = data;
      $('editorTitle').textContent = data.path;
      $('editorTitle').title = data.path;
      if (data.readable === false) {
        $('editor').hidden = true;
        $('editor').disabled = true;
        $('editor').value = '';
        $('fileEncodingNote').hidden = true;
        $('fileEncodingNote').textContent = '';
        renderFileInfoBox(data);
      } else {
        $('fileInfoBox').hidden = true;
        $('fileInfoBox').replaceChildren();
        $('editor').hidden = false;
        $('editor').value = data.text;
        $('editor').disabled = false;
        if (data.invalidUtf8) {
          $('fileEncodingNote').hidden = false;
          $('fileEncodingNote').textContent = '此檔案不是有效的 UTF-8 編碼，僅供檢視，無法在面板儲存。';
        } else {
          $('fileEncodingNote').hidden = true;
          $('fileEncodingNote').textContent = '';
        }
      }
      applyFilePermissions();
      updateActiveFileRow();
      banner('');
      acquireSoftLock('files', data.gameRel || data.path, $('fileLockBanner'), {
        readonly: !canEditFiles() || Boolean(data.invalidUtf8) || data.readable === false,
      });
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function renderDiff(diff) {
    const box = $('diffBody');
    box.replaceChildren();
    if (!diff.changed) {
      const line = document.createElement('div');
      line.textContent = '內容沒有變更。';
      box.appendChild(line);
      return;
    }
    if (diff.newlineOnly) {
      const line = document.createElement('div');
      line.textContent = '只有換行符號會改變。';
      box.appendChild(line);
    }
    if (diff.tooLarge) {
      const line = document.createElement('div');
      line.textContent = '檔案較大，略過逐行差異。仍會先備份再寫入。';
      box.appendChild(line);
      return;
    }
    for (const line of diff.lines) {
      const row = document.createElement('div');
      row.className = line.type;
      const mark = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : line.type === 'ctx' ? '  ' : '';
      row.textContent = `${mark}${line.text}`;
      box.appendChild(row);
    }
    if (diff.truncated) {
      const row = document.createElement('div');
      row.className = 'skip';
      row.textContent = '差異過長，以下省略。';
      box.appendChild(row);
    }
  }

  function askDiff(diff) {
    renderDiff(diff);
    $('commitBox').checked = false;
    $('commitMsg').value = '';
    const dialog = $('diffDialog');
    const form = $('diffForm');
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        form.removeEventListener('submit', onSubmit);
        $('diffCancel').removeEventListener('click', onCancel);
        dialog.removeEventListener('close', onClose);
        if (dialog.open) dialog.close();
        resolve(value);
      };
      const onSubmit = (event) => {
        event.preventDefault();
        finish({ commit: $('commitBox').checked, message: $('commitMsg').value.trim() });
      };
      const onCancel = (event) => {
        event.preventDefault();
        finish(null);
      };
      const onClose = () => finish(null);
      form.addEventListener('submit', onSubmit);
      $('diffCancel').addEventListener('click', onCancel);
      dialog.addEventListener('close', onClose);
      dialog.showModal();
    });
  }

  async function saveCurrent() {
    if (!canEditFiles() || !state.file || state.file.readable === false || state.file.invalidUtf8) return;
    const payload = {
      root: state.file.root,
      path: state.file.path,
      text: $('editor').value,
      newline: state.file.newline,
      bom: state.file.bom,
      baseMtime: state.file.mtime,
    };
    try {
      const diff = await api('/api/files/diff', { method: 'POST', body: payload });
      const choice = await askDiff(diff);
      if (!choice) return;
      if (choice.commit && !choice.message) {
        toast('請填寫提交訊息。', 'bad');
        return;
      }
      const saved = await api('/api/files/save', {
        method: 'POST',
        body: { ...payload, commit: choice.commit, message: choice.message },
      });
      if (saved.unchanged && !choice.commit) {
        toast('內容沒有變更。', 'ok');
        return;
      }
      state.file.mtime = saved.mtime;
      state.file.text = payload.text;
      if (saved.commit && saved.commit.ok === false) toast(`已儲存，但提交失敗：${saved.commit.error}`, 'bad');
      else toast(choice.commit ? '已儲存並提交。推送需另外按按鈕。' : '已儲存並備份。', 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function pushGit() {
    if (!canEditFiles()) return;
    const ok = await confirmAction({
      title: '推送到遠端',
      body: '這會執行 git push origin HEAD，且不會詢問認證。請確認這台機器已經有 Git 認證。',
      danger: true,
    });
    if (!ok) return;
    try {
      const data = await api('/api/git/push', { method: 'POST', body: { confirm: true } });
      toast('已推送。', 'ok');
      banner([data.stdout, data.stderr].filter(Boolean).join('\n'));
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function renderLogTabs() {
    const labels = {
      server: `伺服器 (${state.logGroups.server.length})`,
      sourcemod: `SourceMod (${state.logGroups.sourcemod.length})`,
    };
    document.querySelectorAll('#logTabs [data-log-group]').forEach((button) => {
      const group = button.dataset.logGroup;
      const active = group === state.logGroup;
      button.textContent = labels[group] || group;
      button.className = active ? 'primary' : 'ghost';
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function renderLogList() {
    const list = $('logList');
    list.replaceChildren();
    const files = state.logGroups[state.logGroup] || [];
    $('logsEmpty').hidden = files.length > 0;
    for (const file of files) {
      const button = document.createElement('button');
      button.type = 'button';
      const active = state.logSelected
        && state.logSelected.root === file.root
        && state.logSelected.name === file.name;
      button.className = active ? 'file-btn log-item active' : 'file-btn log-item';
      button.title = file.name;
      const nameEl = document.createElement('span');
      nameEl.className = 'log-item-name';
      nameEl.textContent = file.name;
      nameEl.title = file.name;
      const metaEl = document.createElement('span');
      metaEl.className = 'log-item-meta';
      const timeEl = document.createElement('span');
      timeEl.textContent = formatTime(file.mtime);
      const sizeEl = document.createElement('span');
      sizeEl.textContent = formatBytes(file.size);
      metaEl.append(timeEl, sizeEl);
      button.append(nameEl, metaEl);
      button.addEventListener('click', () => selectLog(file));
      list.appendChild(button);
    }
  }

  function clearLogViewer() {
    state.logSelected = null;
    $('logTitle').textContent = '尚未選擇日誌';
    $('logTitle').title = '';
    $('logMeta').textContent = '';
    $('logOut').textContent = '';
  }

  async function selectLog(file) {
    state.logSelected = { root: file.root, name: file.name, size: file.size, mtime: file.mtime };
    $('logTitle').textContent = file.name;
    $('logTitle').title = file.name;
    $('logMeta').textContent = `${formatTime(file.mtime)} · ${formatBytes(file.size)}`;
    renderLogList();
    await tailLog();
  }

  async function switchLogGroup(group) {
    state.logGroup = group;
    state.logGroupTouched = true;
    renderLogTabs();
    const files = state.logGroups[group] || [];
    const kept = state.logSelected
      && files.find((item) => item.root === state.logSelected.root && item.name === state.logSelected.name);
    if (kept) {
      await selectLog(kept);
    } else if (files.length > 0) {
      await selectLog(files[0]);
    } else {
      clearLogViewer();
      renderLogList();
    }
  }

  async function loadLogList() {
    try {
      const data = await api('/api/logs');
      const fallbackFiles = Array.isArray(data.files) ? data.files : [];
      const sortNewest = (items) => [...items].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
      const groups = data.groups
        ? {
          server: sortNewest(data.groups.server || []),
          sourcemod: sortNewest(data.groups.sourcemod || []),
        }
        : {
          server: sortNewest(fallbackFiles.filter((file) => file.root === 'server' || file.root === 'console')),
          sourcemod: sortNewest(fallbackFiles.filter((file) => file.root === 'sourcemod')),
        };
      state.logGroups = groups;
      const retention = data.retentionDays;
      if (retention === 0) {
        $('logRetentionNote').textContent = '未啟用自動清除日誌。';
      } else if (Number.isInteger(retention) && retention > 0) {
        $('logRetentionNote').textContent = `自動清除 ${retention} 天前的日誌（僅限伺服器與 SourceMod 日誌目錄的 .log / .txt）。`;
      } else {
        $('logRetentionNote').textContent = '';
      }
      if (!state.logGroupTouched && groups.server.length === 0 && groups.sourcemod.length > 0) {
        state.logGroup = 'sourcemod';
      }
      renderLogTabs();
      const activeFiles = state.logGroups[state.logGroup] || [];
      const kept = state.logSelected
        && activeFiles.find((item) => item.root === state.logSelected.root && item.name === state.logSelected.name);
      if (kept) {
        await selectLog(kept);
      } else if (activeFiles.length > 0) {
        await selectLog(activeFiles[0]);
      } else {
        clearLogViewer();
        renderLogList();
      }
    } catch (err) {
      if (err.status !== 401) banner(err.message);
    }
  }

  async function tailLog() {
    const selected = state.logSelected;
    if (!selected) return;
    const { root, name } = selected;
    try {
      const data = await api(`/api/logs/tail?root=${encodeURIComponent(root)}&name=${encodeURIComponent(name)}&lines=200`);
      if (!state.logSelected || state.logSelected.root !== root || state.logSelected.name !== name) return;
      $('logTitle').textContent = data.name || name;
      $('logTitle').title = data.name || name;
      $('logMeta').textContent = `${formatTime(data.mtime)} · ${formatBytes(data.size)}`;
      const el = $('logOut');
      const stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
      el.textContent = data.text || '';
      if (stick) el.scrollTop = el.scrollHeight;
    } catch (err) {
      if (err.status !== 401) $('logOut').textContent = err.message;
    }
  }

  function stopLogs() {
    clearInterval(state.logTimer);
    state.logTimer = null;
  }

  function followLogs() {
    stopLogs();
    if ($('logFollow').checked && state.view === 'logs') {
      state.logTimer = setInterval(() => {
        if (!document.hidden) tailLog();
      }, 2000);
    }
  }

  function renderTls(data) {
    state.tls = data;
    const settings = data.settings || {};
    const cert = data.cert || {};
    const duck = data.duckdns || null;
    const acme = data.acme || {};

    $('tlsPackageWarn').hidden = acme.packageAvailable !== false;
    if (acme.lastError) {
      $('tlsAcmeError').hidden = false;
      $('tlsAcmeError').textContent = `上次 ACME 錯誤：${acme.lastError}`;
    } else {
      $('tlsAcmeError').hidden = true;
      $('tlsAcmeError').textContent = '';
    }

    $('tlsSource').textContent = cert.sourceLabel || '—';
    $('tlsIssuer').textContent = cert.issuer || '—';
    $('tlsDomains').textContent = Array.isArray(cert.domains) && cert.domains.length ? cert.domains.join('、') : '—';
    if (cert.notAfter) {
      const rem = cert.expired ? '已過期' : `剩餘 ${cert.daysRemaining} 天`;
      $('tlsExpiry').textContent = `${formatTime(cert.notAfter)}（${rem}）`;
    } else {
      $('tlsExpiry').textContent = '—';
    }

    if (duck) {
      const statusText = duck.ok ? '成功' : '失敗';
      $('tlsDuckStatus').textContent = `DuckDNS 更新：${statusText}（${formatTime(duck.at)}）${duck.message ? `— ${duck.message}` : ''}`;
    } else {
      $('tlsDuckStatus').textContent = 'DuckDNS 更新：尚未執行（設定子網域與 token 後每 15 分鐘更新一次）。';
    }

    if (acme.issuing) {
      $('tlsAcmeStatus').textContent = 'ACME 狀態：正在申請／更新憑證（等待 DNS TXT 生效最多約 2 分鐘）…';
    } else if (acme.lastSuccessAt) {
      $('tlsAcmeStatus').textContent = `ACME 狀態：待命，上次簽發於 ${formatTime(acme.lastSuccessAt)}（低於 30 天自動續期，每 12 小時檢查一次）。`;
    } else {
      $('tlsAcmeStatus').textContent = 'ACME 狀態：待命（低於 30 天自動續期，每 12 小時檢查一次；DuckDNS IP 每 15 分鐘更新一次）。';
    }

    const tokenPill = $('tlsTokenPill');
    tokenPill.textContent = settings.hasToken ? 'Token 已設定' : 'Token 未設定';
    tokenPill.className = settings.hasToken ? 'pill ok' : 'pill';

    $('tlsSubdomain').value = settings.subdomain || '';
    $('tlsEmail').value = settings.email || '';
    $('tlsStaging').checked = settings.staging === true;
    $('tlsToken').value = '';
    $('tlsClearToken').checked = false;

    const portPart = location.port ? `:${location.port}` : '';
    if (settings.domain) {
      $('tlsDomainHint').textContent = `取得憑證後，可改用 https://${settings.domain}${portPart} 開啟面板。`;
    } else {
      $('tlsDomainHint').textContent = `設定並取得憑證後，可改用 https://<子網域>.duckdns.org${portPart || ':27025'} 開啟面板。`;
    }
    $('tlsIssueBtn').disabled = Boolean(acme.issuing);
  }

  async function loadTls() {
    if (!(state.me && state.me.canManageTls)) return;
    try {
      const data = await api('/api/tls');
      renderTls(data);
    } catch (err) {
      if (err.status !== 401) banner(err.message);
    }
  }

  function tlsSettingsPayload() {
    return {
      subdomain: $('tlsSubdomain').value,
      email: $('tlsEmail').value,
      staging: $('tlsStaging').checked,
      token: $('tlsToken').value,
      clearToken: $('tlsClearToken').checked,
    };
  }

  function openTlsAuth({ title, body, confirmLabel, danger, onSubmit }) {
    state.tlsAuthAction = onSubmit;
    $('tlsAuthTitle').textContent = title;
    $('tlsAuthBody').textContent = body;
    $('tlsAuthConfirm').textContent = confirmLabel || '確定';
    $('tlsAuthConfirm').className = danger ? 'danger' : 'primary';
    $('tlsAuthPassword').value = '';
    $('tlsAuthError').hidden = true;
    $('tlsAuthError').textContent = '';
    $('tlsAuthDialog').showModal();
  }

  async function submitTlsSettings(payload, password) {
    const body = password !== undefined ? { ...payload, password } : payload;
    const data = await api('/api/tls/settings', {
      method: 'POST',
      allow401: password !== undefined,
      body,
    });
    renderTls(data);
    toast('已儲存 HTTPS 憑證設定。', 'ok');
  }

  async function handleTlsSave(event) {
    event.preventDefault();
    const payload = tlsSettingsPayload();
    const touchesToken = payload.clearToken || Boolean(payload.token.trim());
    if (payload.clearToken && payload.token.trim()) {
      toast('請勿同時填入新 token 與勾選清除 token。', 'bad');
      return;
    }
    if (!touchesToken) {
      $('tlsSaveBtn').disabled = true;
      try {
        await submitTlsSettings(payload);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        $('tlsSaveBtn').disabled = false;
      }
      return;
    }
    openTlsAuth({
      title: payload.clearToken ? '清除 DuckDNS Token' : '儲存 DuckDNS Token',
      body: payload.clearToken
        ? '清除已儲存的 DuckDNS token 需要重新輸入面板密碼。'
        : '新增或更換 DuckDNS token 需要重新輸入面板密碼。',
      confirmLabel: '確認儲存',
      onSubmit: async (password) => {
        await submitTlsSettings(payload, password);
      },
    });
  }

  function handleTlsIssue() {
    openTlsAuth({
      title: '申請／更新憑證',
      body: '將透過 DuckDNS DNS-01 向 Let\'s Encrypt 申請憑證並熱切換，不需重啟面板。等待 DNS 生效可能需要最多 2 分鐘。請再輸入面板密碼。',
      confirmLabel: '開始申請',
      onSubmit: async (password) => {
        $('tlsIssueBtn').disabled = true;
        $('tlsAcmeStatus').textContent = 'ACME 狀態：正在申請／更新憑證（等待 DNS TXT 生效最多約 2 分鐘）…';
        try {
          const data = await api('/api/tls/issue', {
            method: 'POST',
            allow401: true,
            body: { password },
          });
          renderTls(data);
          toast('憑證已簽發並套用完成。', 'ok');
        } catch (err) {
          if (err.code === 'BAD_PASSWORD' || err.code === 'LOCKED') {
            throw err;
          }
          await loadTls().catch(() => {});
          toast(err.message, 'bad');
          return;
        } finally {
          $('tlsIssueBtn').disabled = false;
        }
      },
    });
  }

  function renderAccounts() {
    const body = $('accountsRows');
    body.replaceChildren();
    const list = Array.isArray(state.accounts) ? state.accounts : [];
    $('accountsEmpty').hidden = list.length > 0;
    for (const acc of list) {
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td');
      nameTd.textContent = acc.username;

      const roleTd = document.createElement('td');
      const roleBadge = document.createElement('span');
      roleBadge.className = acc.role === 'owner' ? 'badge ok' : 'badge';
      roleBadge.textContent = roleLabel(acc.role);
      roleTd.appendChild(roleBadge);

      const createdTd = document.createElement('td');
      createdTd.textContent = formatTime(acc.createdAt);

      const lastLoginTd = document.createElement('td');
      lastLoginTd.textContent = formatTime(acc.lastLoginAt);

      const mustTd = document.createElement('td');
      if (acc.mustChangePassword) {
        const badge = document.createElement('span');
        badge.className = 'badge warn';
        badge.textContent = '是';
        mustTd.appendChild(badge);
      } else {
        mustTd.textContent = '否';
      }

      const actionsTd = document.createElement('td');
      if (acc.role === 'operator') {
        const wrap = document.createElement('div');
        wrap.className = 'account-actions';
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'ghost';
        resetBtn.textContent = '重設密碼';
        resetBtn.addEventListener('click', () => handleAccountReset(acc.username));
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger';
        delBtn.textContent = '刪除';
        delBtn.addEventListener('click', () => handleAccountDelete(acc.username));
        wrap.append(resetBtn, delBtn);
        actionsTd.appendChild(wrap);
      }

      tr.append(nameTd, roleTd, createdTd, lastLoginTd, mustTd, actionsTd);
      body.appendChild(tr);
    }
  }

  async function loadAccounts() {
    if (!(state.me && state.me.canManageAccounts)) return;
    try {
      const data = await api('/api/accounts');
      state.accounts = data.accounts || [];
      renderAccounts();
    } catch (err) {
      if (err.status !== 401 && err.code !== 'PASSWORD_CHANGE_REQUIRED') banner(err.message);
    }
  }

  const RESERVED_USERNAMES = ['system', 'unknown'];
  const RESERVED_USERNAME_SET = new Set(RESERVED_USERNAMES);

  function isReservedUsername(username) {
    return typeof username === 'string' && RESERVED_USERNAME_SET.has(username.trim().toLowerCase());
  }

  function handleAccountCreate(event) {
    event.preventDefault();
    const username = $('newAccountUsername').value.trim();
    if (!username) {
      toast('請輸入新帳號名稱。', 'bad');
      return;
    }
    if (isReservedUsername(username)) {
      toast(`帳號名稱不可使用系統保留名稱（${RESERVED_USERNAMES.join('、')}）。`, 'bad');
      return;
    }
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(username)) {
      toast('帳號只可使用英數、點、底線與減號，長度 1 到 32。', 'bad');
      return;
    }
    openTlsAuth({
      title: '建立操作員帳號',
      body: `即將建立操作員帳號「${username}」，系統會自動產生一次性密碼，該帳號首次登入時必須變更密碼。請再輸入您的面板密碼。`,
      confirmLabel: '確認建立',
      onSubmit: async (password) => {
        const data = await api('/api/accounts', {
          method: 'POST',
          allow401: true,
          body: { username, password },
        });
        $('newAccountUsername').value = '';
        await loadAccounts();
        toast(`已建立操作員帳號 ${data.account.username}。`, 'ok');
        return () => openGeneratedPasswordModal({
          title: '操作員帳號已建立',
          username: data.account.username,
          password: data.generatedPassword,
        });
      },
    });
  }

  function handleAccountReset(username) {
    openTlsAuth({
      title: '重設操作員密碼',
      body: `即將為帳號「${username}」產生新的一次性密碼，並立即登出該帳號所有工作階段。下次登入時必須變更密碼。請再輸入您的面板密碼。`,
      confirmLabel: '確認重設',
      onSubmit: async (password) => {
        const data = await api(`/api/accounts/${encodeURIComponent(username)}/reset-password`, {
          method: 'POST',
          allow401: true,
          body: { password },
        });
        await loadAccounts();
        toast(`已重設 ${username} 的密碼。`, 'ok');
        return () => openGeneratedPasswordModal({
          title: '已重設一次性密碼',
          username: data.username || username,
          password: data.generatedPassword,
        });
      },
    });
  }

  function handleAccountDelete(username) {
    openTlsAuth({
      title: '刪除操作員帳號',
      body: `確定要刪除操作員帳號「${username}」？該帳號的所有工作階段會立即失效且無法復原。請再輸入您的面板密碼。`,
      confirmLabel: '確認刪除',
      danger: true,
      onSubmit: async (password) => {
        await api(`/api/accounts/${encodeURIComponent(username)}`, {
          method: 'DELETE',
          allow401: true,
          body: { password },
        });
        await loadAccounts();
        toast(`已刪除帳號 ${username}。`, 'ok');
      },
    });
  }

  function formatAuditDetail(entry) {
    const detail = entry.detail || {};
    if (
      typeof entry.action === 'string'
      && (entry.action.startsWith('account.') || entry.action === 'tls.denied' || entry.action === 'file.denied')
    ) {
      const parts = [];
      if (detail.target) parts.push(`目標：${detail.target}`);
      if (detail.role) parts.push(`角色：${roleLabel(detail.role)}`);
      if (detail.code) parts.push(`代碼：${detail.code}`);
      if (detail.method && detail.path) parts.push(`${detail.method} ${detail.path}`);
      if (parts.length > 0) return parts.join('，');
      return '—';
    }
    if (entry.action === 'player.kick' || entry.action === 'player.ban') {
      const parts = [];
      if (detail.target) parts.push(`目標：${detail.target}`);
      if (detail.userid != null) parts.push(`UID：${detail.userid}`);
      if (detail.uniqueid) parts.push(`Steam：${detail.uniqueid}`);
      if (entry.action === 'player.ban' && detail.minutes != null) parts.push(`時間：${banDurationLabel(detail.minutes)}`);
      if (detail.reason) parts.push(`原因：${detail.reason}`);
      if (detail.code) parts.push(`代碼：${detail.code}`);
      if (parts.length > 0) return parts.join('，');
      return '—';
    }
    return JSON.stringify(detail);
  }

  function renderAuditTabs() {
    const scope = state.auditScope === 'system' ? 'system' : 'user';
    document.querySelectorAll('#auditTabs [data-audit-scope]').forEach((btn) => {
      const active = btn.dataset.auditScope === scope;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const filter = $('auditUserFilter');
    if (filter) filter.hidden = scope !== 'user';
  }

  function updateAuditTabCounts(counts) {
    const userBadge = $('auditUserCount');
    const systemBadge = $('auditSystemCount');
    if (userBadge) {
      const n = counts && Number.isFinite(counts.user) ? counts.user : 0;
      userBadge.textContent = String(n);
      userBadge.hidden = n <= 0;
    }
    if (systemBadge) {
      const n = counts && Number.isFinite(counts.system) ? counts.system : 0;
      systemBadge.textContent = String(n);
      systemBadge.hidden = n <= 0;
    }
  }

  function switchAuditScope(scope) {
    const next = scope === 'system' ? 'system' : 'user';
    if (state.auditScope === next) return;
    state.auditScope = next;
    renderAuditTabs();
    loadAudit();
  }

  function updateAuditUserFilter(users) {
    const select = $('auditUserFilter');
    if (!select) return;
    if (state.auditUser && state.auditUser.trim().toLowerCase() === 'system') {
      state.auditUser = '';
    }
    const current = state.auditUser;
    const list = (Array.isArray(users) ? users : []).filter(
      (u) => typeof u === 'string' && u.trim() && u.trim().toLowerCase() !== 'system',
    );
    if (current && !list.some((u) => u.toLowerCase() === current.toLowerCase())) {
      list.push(current);
    }
    select.replaceChildren();
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = '全部使用者';
    select.appendChild(allOpt);
    for (const u of list) {
      const opt = document.createElement('option');
      opt.value = u;
      opt.textContent = u;
      select.appendChild(opt);
    }
    select.value = current;
  }

  async function loadAudit() {
    const scope = state.auditScope === 'system' ? 'system' : 'user';
    const reqSeq = ++state.auditReqSeq;
    renderAuditTabs();
    try {
      const params = new URLSearchParams({ limit: '200', scope });
      if (scope === 'user' && state.auditUser) {
        params.set('user', state.auditUser);
      }
      const data = await api(`/api/audit?${params.toString()}`);
      if (reqSeq !== state.auditReqSeq) return;
      updateAuditTabCounts(data.counts || null);
      if (scope === 'user') {
        updateAuditUserFilter(data.users || []);
      }
      const body = $('auditRows');
      body.replaceChildren();
      const emptyEl = $('auditEmpty');
      emptyEl.textContent = scope === 'system'
        ? '尚無系統紀錄。'
        : (state.auditUser ? '此使用者尚無面板日誌。' : '尚無使用者面板日誌。');
      emptyEl.hidden = data.entries.length > 0;
      for (const entry of data.entries) {
        const tr = document.createElement('tr');
        const detail = document.createElement('td');
        detail.textContent = formatAuditDetail(entry);
        const cells = [formatTime(entry.ts), entry.user || '—', entry.ip || '', ACTIONS[entry.action] || entry.action, entry.ok ? '成功' : '失敗'];
        for (const value of cells) {
          const td = document.createElement('td');
          td.textContent = value;
          tr.appendChild(td);
        }
        tr.appendChild(detail);
        body.appendChild(tr);
      }
    } catch (err) {
      if (reqSeq !== state.auditReqSeq) return;
      if (err.status !== 401 && err.code !== 'PASSWORD_CHANGE_REQUIRED') banner(err.message);
    }
  }

  async function loadBackups() {
    const name = $('backupName').value.trim();
    if (!name) return;
    try {
      const data = await api(`/api/backups?name=${encodeURIComponent(name)}`);
      const list = $('backupList');
      list.replaceChildren();
      if (!data.backups.length) {
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = '沒有備份。';
        list.appendChild(p);
        return;
      }
      for (const backup of data.backups) {
        const row = document.createElement('div');
        row.className = 'backup-item';
        const label = document.createElement('span');
        label.textContent = `${formatTime(backup.at)} ${backup.kind} ${backup.user || ''}`;
        row.append(label);
        if (state.user && state.user.role === 'owner') {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'ghost';
          button.textContent = '還原';
          button.addEventListener('click', () => rollback(backup.id));
          row.append(button);
        }
        list.appendChild(row);
      }
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function rollback(id) {
    const ok = await confirmAction({
      title: '還原備份',
      body: '會先把目前的檔案再備份一次，然後用選擇的備份覆蓋。',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/plugins/rollback', { method: 'POST', body: { id, confirm: true } });
      toast('已還原。', 'ok');
      await loadPlugins();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function loadHistory() {
    try {
      const saved = JSON.parse(localStorage.getItem('l4d2-rcon-history') || '[]');
      state.history = Array.isArray(saved) ? saved.slice(-50) : [];
    } catch {
      state.history = [];
    }
    state.histIndex = state.history.length;
  }

  function remember(command) {
    state.history = state.history.filter((item) => item !== command);
    state.history.push(command);
    state.history = state.history.slice(-50);
    state.histIndex = state.history.length;
    localStorage.setItem('l4d2-rcon-history', JSON.stringify(state.history));
  }

  function launchPayload() {
    return {
      commandLine: $('launchCommandLine').value,
    };
  }

  function fillAuto(auto) {
    const prefs = auto || {};
    $('autoStartEnabled').checked = prefs.enabled !== false;
    $('autoStartDelay').value = prefs.delaySec ?? 20;
    const crashEl = $('crashRestartEnabled');
    if (crashEl) crashEl.checked = prefs.crashRestartEnabled !== false;
    const last = prefs.lastResult;
    $('autoStartResult').textContent = last
      ? `上次自動啟動：${formatTime(last.at)} ${last.message || ''}`
      : '上次自動啟動：這個開機時段還沒有執行過。';
  }

  async function saveAutoStart() {
    if (!canManageLaunch()) return;
    try {
      const data = await api('/api/server/autostart', {
        method: 'POST',
        body: {
          enabled: $('autoStartEnabled').checked,
          delaySec: Number($('autoStartDelay').value),
          crashRestartEnabled: $('crashRestartEnabled') ? $('crashRestartEnabled').checked : true,
        },
      });
      fillAuto(data.autostart);
      toast('已儲存開機自動啟動設定。', 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function fillLaunch(commandLine) {
    $('launchCommandLine').value = commandLine || '';
    state.launchCmdDirty = false;
  }

  function watchdogStatusLabel(watchdog) {
    const status = watchdog && watchdog.status;
    if (status === 'disabled') return '已關閉';
    if (status === 'paused') return '已暫停';
    if (status === 'watching') return '監控中';
    if (status === 'waiting-autostart' || status === 'waiting') return '等待重啟';
    if (status === 'suppressed') return '已抑制（由面板停止）';
    return '待命';
  }

  function syncLaunchButton(running, jobRunning) {
    const btn = $('launchStart');
    if (!btn) return;
    btn.textContent = running ? '重啟伺服器' : '啟動伺服器';
    const busy = Boolean(jobRunning);
    btn.disabled = busy;
    const stopBtn = $('launchStop');
    const killBtn = $('launchKill');
    if (stopBtn) stopBtn.disabled = busy;
    if (killBtn) killBtn.disabled = busy;
    if ($('launchSave') && canManageLaunch()) $('launchSave').disabled = busy;
    syncQuickLaunchButtons(running, busy);
  }

  function renderLaunchProgress(job) {
    const el = $('launchProgress');
    if (!el) return;
    if (job && (job.state === 'running' || job.step)) {
      const label = job.step || '處理中';
      el.hidden = false;
      el.textContent = job.state === 'failed'
        ? `重啟失敗：${job.error || label}`
        : (job.state === 'done' ? label : `進度：${label}`);
    } else {
      el.hidden = true;
      el.textContent = '';
    }
  }

  function renderWatchdog(watchdog) {
    const statusEl = $('watchdogStatus');
    const banner = $('launchWatchdogBanner');
    if (statusEl) {
      if (!watchdog) {
        statusEl.textContent = '異常停止監控：讀取中。';
      } else {
        const last = watchdog.lastCrashAt
          ? `上次異常停止：${formatTime(watchdog.lastCrashAt)}。`
          : '尚未偵測到異常停止。';
        const extra = watchdog.lastCrashMessage ? ` ${watchdog.lastCrashMessage}` : '';
        statusEl.textContent = `異常停止監控：${watchdogStatusLabel(watchdog)}。${last}${extra}`;
      }
    }
    if (banner) {
      const show = Boolean(watchdog && watchdog.paused);
      banner.hidden = !show;
      banner.textContent = show
        ? (watchdog.lastCrashMessage || '因短時間內多次異常停止，已暫停自動重啟。')
        : '';
    }
  }

  function applyLaunchRuntime(data, { fillCommand = true } = {}) {
    if (!data) return;
    if (fillCommand && !state.launchCmdDirty && data.commandLine != null) {
      fillLaunch(data.commandLine);
    }
    if (data.srcds) $('launchExe').textContent = `執行檔：${data.srcds}`;
    if (data.autostart) fillAuto(data.autostart);
    applyLaunchPermissions();
    state.launchRunning = Boolean(data.running);
    const pill = $('launchState');
    if (pill) {
      if (data.running) {
        pill.textContent = data.processSeen ? 'srcds 執行中' : '連接埠使用中';
        pill.className = 'pill ok';
      } else {
        pill.textContent = '未偵測到 srcds';
        pill.className = 'pill';
      }
    }
    const job = data.restart || data.job || null;
    const jobRunning = Boolean(job && job.state === 'running');
    renderLaunchProgress(job);
    if (data.watchdog) renderWatchdog(data.watchdog);
    syncLaunchButton(state.launchRunning, jobRunning);
    if (jobRunning) startLaunchJobPoll();
    else stopLaunchJobPoll();
  }

  function stopLaunchJobPoll() {
    if (state.launchRestartTimer) {
      clearInterval(state.launchRestartTimer);
      state.launchRestartTimer = null;
    }
  }

  function startLaunchJobPoll() {
    if (state.launchRestartTimer) return;
    state.launchRestartTimer = setInterval(() => {
      refreshLaunchState().catch(() => {});
    }, 1000);
  }

  async function refreshLaunchState() {
    const data = await api('/api/server/launch');
    applyLaunchRuntime(data, { fillCommand: false });
    return data;
  }

  async function loadLaunch() {
    try {
      const data = await api('/api/server/launch');
      applyLaunchRuntime(data, { fillCommand: true });
    } catch (err) {
      if (err.status !== 401) $('launchState').textContent = err.message;
    }
  }

  async function saveLaunch() {
    if (!canManageLaunch()) return;
    const payload = launchPayload();
    $('launchSave').disabled = true;
    try {
      const data = await api('/api/server/launch', {
        method: 'POST',
        body: payload,
      });
      if (data.commandLine) fillLaunch(data.commandLine);
      toast('已儲存啟動參數。', 'ok');
      await loadLaunch();
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('launchSave').disabled = !canManageLaunch();
    }
  }

  async function restartServer() {
    const running = Boolean(state.launchRunning);
    const ok = await confirmAction({
      title: running ? '重啟伺服器' : '啟動伺服器',
      body: running
        ? '這會先透過 RCON 正常停止伺服器。若在限定時間內沒有關閉，會改用強制結束（只結束這台伺服器的程序），再用已儲存的啟動參數啟動。'
        : '這會用已儲存的啟動參數，開啟新的主控台視窗啟動 srcds.exe。面板關掉後伺服器仍會繼續跑。啟動後會再確認幾秒；若行程立刻結束，這裡會顯示失敗。',
      danger: running,
    });
    if (!ok) return;
    syncLaunchButton(running, true);
    try {
      const data = await api('/api/server/restart', {
        method: 'POST',
        body: { confirm: true },
      });
      applyLaunchRuntime({
        running: state.launchRunning,
        restart: data.job,
      }, { fillCommand: false });
      startLaunchJobPoll();
      const finished = await waitForLaunchJob();
      if (finished && finished.state === 'done') {
        if (finished.skippedStart) toast('伺服器已在執行，已略過重複啟動。', 'ok');
        else if (finished.startedOnly) toast(finished.step || '已啟動伺服器。', 'ok');
        else toast(finished.forceUsed ? '已強制結束並重新啟動伺服器。' : '已重新啟動伺服器。', 'ok');
      } else if (finished && finished.state === 'failed') {
        toast(finished.error || '重啟失敗。', 'bad');
      }
      await loadLaunch();
    } catch (err) {
      toast(err.message, 'bad');
      await loadLaunch();
    }
  }

  async function waitForLaunchJob() {
    for (let i = 0; i < 120; i += 1) {
      const data = await refreshLaunchState();
      const job = data && (data.restart || data.job);
      if (!job || job.state !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return null;
  }

  async function stopServer() {
    const ok = await confirmAction({
      title: '停止伺服器',
      body: '這會先透過 RCON 送出 quit 正常關閉伺服器；若 10 秒後仍未關閉，會自動強制結束此伺服器的 srcds.exe 程序。',
      danger: true,
    });
    if (!ok) return;
    syncLaunchButton(Boolean(state.launchRunning), true);
    toast('正在停止伺服器（若 10 秒未關閉將自動強制結束）…', 'info');
    try {
      const data = await api('/api/server/stop', { method: 'POST', body: { confirm: true } });
      appendConsole('quit', data.output || (data.forceUsed ? 'quit 逾時，已強制結束程序。' : '已送出 quit。'), true);
      if (data.forceUsed) {
        const pidText = Array.isArray(data.pids) && data.pids.length ? `（PID ${data.pids.join('、')}）` : '';
        toast(`伺服器 10 秒內未關閉，已自動強制結束${pidText}。`, 'ok');
      } else {
        toast('已正常停止伺服器。', 'ok');
      }
      await loadLaunch();
      if (typeof loadStatus === 'function') loadStatus().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
      await loadLaunch();
    }
  }

  $('publicAdminBtn').addEventListener('click', () => {
    if (state.user) {
      history.pushState(null, '', '/#/dashboard');
      showApp();
      return;
    }
    openLoginModal();
  });

  $('publicHomeBtn').addEventListener('click', () => {
    if (location.hash) history.pushState(null, '', '/');
    showPublic();
  });

  $('publicRefreshBtn').addEventListener('click', () => {
    refreshPublicStatus();
  });

  $('loginCancel').addEventListener('click', () => {
    $('password').value = '';
    closeLoginModal();
  });

  $('loginForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('loginError').hidden = true;
    try {
      const data = await api('/api/login', {
        method: 'POST',
        csrf: readCookie('l4d2_csrf'),
        allow401: true,
        body: { username: $('username').value.trim(), password: $('password').value },
      });
      state.user = data.user.username;
      state.csrf = data.csrfToken;
      $('password').value = '';
      const me = await api('/api/me');
      applyMe(me);
      if (!hashView()) history.pushState(null, '', '/#/dashboard');
      showApp();
    } catch (err) {
      $('loginError').hidden = false;
      $('loginError').textContent = err.message;
    }
  });

  async function performLogout() {
    try {
      await api('/api/logout', { method: 'POST', body: {} });
    } catch {
      // The session is cleared locally either way.
    }
    clearSessionState();
    if (location.hash) history.replaceState(null, '', '/');
    showPublic();
  }

  $('logoutBtn').addEventListener('click', performLogout);
  $('changePassLogout').addEventListener('click', performLogout);
  $('changePasswordBtn').addEventListener('click', () => {
    openChangePasswordModal({ forced: state.mustChangePassword });
  });
  $('changePassCancel').addEventListener('click', () => {
    if (state.changePassForced) return;
    closeChangePasswordModal();
  });
  $('changePasswordDialog').addEventListener('cancel', (event) => {
    if (state.changePassForced) event.preventDefault();
  });
  $('changePasswordDialog').addEventListener('close', () => {
    clearChangePasswordInputs();
  });
  $('changePasswordForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const currentPassword = $('changeCurrentPass').value;
    const newPassword = $('changeNewPass').value;
    const confirmPassword = $('changeConfirmPass').value;
    const errEl = $('changePassError');
    errEl.hidden = true;
    errEl.textContent = '';
    if (newPassword.length < 10) {
      errEl.hidden = false;
      errEl.textContent = '新密碼長度至少需要 10 個字元。';
      return;
    }
    if (newPassword !== confirmPassword) {
      errEl.hidden = false;
      errEl.textContent = '兩次輸入的新密碼不相同。';
      return;
    }
    const wasForced = state.changePassForced || state.mustChangePassword;
    $('changePassSubmit').disabled = true;
    try {
      await api('/api/account/password', {
        method: 'POST',
        allow401: true,
        body: { currentPassword, newPassword },
      });
      state.mustChangePassword = false;
      state.changePassForced = false;
      closeChangePasswordModal();
      toast('密碼已更新。', 'ok');
      if (wasForced) {
        const me = await api('/api/me');
        applyMe(me);
        if (!hashView()) history.pushState(null, '', '/#/dashboard');
        showApp();
      }
    } catch (err) {
      if (err.status === 401 && err.code === 'AUTH_REQUIRED') {
        closeChangePasswordModal();
        handleAuthExpired();
        return;
      }
      errEl.hidden = false;
      errEl.textContent = err.message;
    } finally {
      $('changePassSubmit').disabled = false;
    }
  });

  $('accountsRefresh').addEventListener('click', loadAccounts);
  $('accountCreateForm').addEventListener('submit', handleAccountCreate);
  $('genPassCloseBtn').addEventListener('click', closeGeneratedPasswordModal);
  $('generatedPasswordDialog').addEventListener('close', clearGeneratedPasswordModal);
  $('genPassCopyBtn').addEventListener('click', async () => {
    const input = $('genPassInput');
    const value = input.value;
    if (!value) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
      } else {
        input.focus();
        input.select();
        document.execCommand('copy');
      }
      toast('已複製一次性密碼。', 'ok');
    } catch {
      try {
        input.focus();
        input.select();
        document.execCommand('copy');
        toast('已複製一次性密碼。', 'ok');
      } catch {
        toast('無法自動複製，請手動選取複製。', 'bad');
      }
    }
  });

  document.querySelectorAll('[data-nav]').forEach((button) => {
    button.addEventListener('click', () => {
      if (state.mustChangePassword) return;
      location.hash = `#/${button.dataset.nav}`;
    });
  });
  window.addEventListener('hashchange', syncNavigation);
  window.addEventListener('popstate', syncNavigation);
  document.addEventListener('visibilitychange', () => {
    publicStatusScheduler.handleVisibilityChange();
    adminStatusScheduler.handleVisibilityChange();
  });
  $('refreshStatus').addEventListener('click', () => {
    refreshStatus({ force: true });
    loadLaunch();
  });
  $('launchSave').addEventListener('click', () => saveLaunch());
  $('autoStartSave').addEventListener('click', saveAutoStart);
  if ($('launchKill')) $('launchKill').addEventListener('click', () => {
    $('killPassword').value = '';
    $('killError').hidden = true;
    $('killDialog').showModal();
  });
  $('killCancel').addEventListener('click', () => {
    $('killPassword').value = '';
    $('killDialog').close();
  });
  $('killForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = $('killPassword').value;
    $('killConfirm').disabled = true;
    $('killError').hidden = true;
    try {
      const data = await api('/api/server/kill', { method: 'POST', body: { confirm: true, password } });
      $('killPassword').value = '';
      $('killDialog').close();
      toast(`已強制結束 srcds（PID ${data.pids.join('、')}）。`, 'ok');
      loadLaunch();
    } catch (err) {
      $('killError').hidden = false;
      $('killError').textContent = err.message;
    } finally {
      $('killPassword').value = '';
      $('killConfirm').disabled = false;
    }
  });
  $('confirmCancel').addEventListener('click', () => $('confirmDialog').close('cancel'));
  $('launchStart').addEventListener('click', () => restartServer());
  if ($('launchCommandLine')) {
    $('launchCommandLine').addEventListener('input', () => { state.launchCmdDirty = true; });
  }
  $('launchStop').addEventListener('click', stopServer);
  $('mapRefreshBtn').addEventListener('click', () => {
    loadMaps({ refresh: true }).catch((err) => toast(err.message, 'bad'));
  });
  $('mapFilter').addEventListener('input', renderMaps);
  $('mapForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.selectedMap) return;
    const { name, label, groupTitle } = state.selectedMap;
    const method = (state.mapsData && state.mapsData.changelevel && state.mapsData.changelevel.method) || 'sm_changelevel';
    const body = label
      ? `確定更換地圖為「${groupTitle ? `${groupTitle} - ` : ''}${label}」（${name}）？\n將對伺服器送出 ${method} ${name}`
      : `對伺服器送出 ${method} ${name}？`;
    const ok = await confirmAction({ title: '更換地圖', body });
    if (!ok) return;
    try {
      const data = await api('/api/actions/changelevel', { method: 'POST', body: { map: name, confirm: true } });
      appendConsole(`${method} ${name}`, data.output || '已送出。', true);
      if (state.mapsData) {
        state.mapsData.changelevel = {
          ...(state.mapsData.changelevel || {}),
          method: data.method || (state.mapsData.changelevel && state.mapsData.changelevel.method) || 'sm_changelevel',
          warning: data.warning || null,
          notes: Array.isArray(data.notes) ? data.notes : (state.mapsData.changelevel && state.mapsData.changelevel.notes) || [],
          fixAvailable: data.fixAvailable != null
            ? data.fixAvailable
            : (state.mapsData.changelevel && state.mapsData.changelevel.fixAvailable),
        };
        renderChangelevelStatus(state.mapsData.changelevel);
      }
      if (data.warning) toast(data.warning, 'warn');
      else toast('已送出換圖。', 'ok');
      refreshStatus({ force: true });
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
  renderConsolePresets();
  $('consoleForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const command = $('consoleIn').value.trim();
    if (!command) return;
    remember(command);
    $('consoleIn').value = '';
    try {
      const output = await sendRcon(command);
      appendConsole(command, output, true);
    } catch (err) {
      appendConsole(command, err.message, false);
    }
  });
  $('consoleIn').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (state.histIndex > 0) {
        state.histIndex -= 1;
        $('consoleIn').value = state.history[state.histIndex];
      }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (state.histIndex < state.history.length - 1) {
        state.histIndex += 1;
        $('consoleIn').value = state.history[state.histIndex];
      } else {
        state.histIndex = state.history.length;
        $('consoleIn').value = '';
      }
    }
  });
  $('refreshPlugins').addEventListener('click', () => { loadPlugins(); loadGit(); });
  $('pluginFilter').addEventListener('input', renderPlugins);
  $('pluginSyncFilter').addEventListener('change', renderPlugins);
  $('pluginDetailClose').addEventListener('click', closePluginDetail);
  $('pluginDetailBackdrop').addEventListener('click', closePluginDetail);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const card = $('pluginDetailCard');
    if (!card || card.hidden) return;
    if (document.querySelector('dialog[open]')) return;
    closePluginDetail();
  });
  document.querySelectorAll('#pluginDetailTabs [data-plugin-tab]').forEach((button) => {
    button.addEventListener('click', () => switchPluginTab(button.dataset.pluginTab));
  });
  $('pluginSourceEditor').addEventListener('input', () => {
    updateSourceGutter();
    updateSourceDirtyState();
  });
  $('pluginSourceEditor').addEventListener('scroll', () => {
    $('pluginSourceGutter').scrollTop = $('pluginSourceEditor').scrollTop;
  });
  $('pluginSourceEditor').addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const el = event.target;
      const start = el.selectionStart;
      el.value = `${el.value.slice(0, start)}\t${el.value.slice(el.selectionEnd)}`;
      el.selectionStart = el.selectionEnd = start + 1;
      updateSourceGutter();
      updateSourceDirtyState();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      savePluginSource();
    }
  });
  $('pluginSourceSaveBtn').addEventListener('click', savePluginSource);
  $('pluginCompileBtn').addEventListener('click', compilePluginSource);
  $('pluginDeployBtn').addEventListener('click', openPluginDeployDialog);
  $('pluginDeployCancel').addEventListener('click', () => $('pluginDeployDialog').close());
  $('pluginDeployForm').addEventListener('submit', submitPluginDeploy);
  $('pluginPushBtn').addEventListener('click', openPluginPushDialog);
  $('pluginPushCancel').addEventListener('click', () => {
    $('pluginPushPassword').value = '';
    $('pluginPushDialog').close();
  });
  $('pluginPushDialog').addEventListener('close', () => {
    $('pluginPushPassword').value = '';
  });
  $('pluginPushForm').addEventListener('submit', submitPluginPush);
  $('pluginDetailReloadBtn').addEventListener('click', () => {
    const item = findSelectedPluginItem();
    if (item && item.where === 'enabled') reloadPlugin(item.binaryName);
  });
  $('pluginCfgSaveBtn').addEventListener('click', savePluginCfg);
  $('pluginCfgSyncMissingToggle').addEventListener('click', () => toggleCfgSyncGroup('pluginCfgSyncMissingList'));
  $('pluginCfgSyncObsoleteToggle').addEventListener('click', () => toggleCfgSyncGroup('pluginCfgSyncObsoleteList'));
  $('pluginCfgSyncApplyBtn').addEventListener('click', () => applyPluginCfgSync(false));
  $('pluginCfgSyncCreateBtn').addEventListener('click', () => applyPluginCfgSync(true));
  $('pluginFilesBrowseBtn').addEventListener('click', openPluginFilePicker);
  $('pluginFilesEditorClose').addEventListener('click', closePluginFileEditor);
  $('pluginFilesSaveBtn').addEventListener('click', savePluginExtraFile);
  $('pluginFilesTextEditor').addEventListener('keydown', (event) => {
    const open = state.pluginFileOpen;
    if (event.target.readOnly || !canEditFiles() || !open || open.readable === false || open.invalidUtf8) {
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const el = event.target;
      const start = el.selectionStart;
      el.value = `${el.value.slice(0, start)}\t${el.value.slice(el.selectionEnd)}`;
      el.selectionStart = el.selectionEnd = start + 1;
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      savePluginExtraFile();
    }
  });
  $('pluginFilePickerClose').addEventListener('click', closePluginFilePicker);
  $('pluginFilePickerLinkBtn').addEventListener('click', confirmPickerLink);
  $('pluginFilePickerSelectAllBtn').addEventListener('click', () => {
    for (const file of state.pickerCurrentFiles) {
      state.pickerChecked.set(file.path, file);
    }
    document.querySelectorAll('#pluginFilePickerList .file-picker-check').forEach((el) => {
      el.checked = true;
    });
    updatePickerBatchBar();
  });
  $('pluginFilePickerClearBtn').addEventListener('click', () => {
    state.pickerChecked.clear();
    document.querySelectorAll('#pluginFilePickerList .file-picker-check').forEach((el) => {
      el.checked = false;
    });
    updatePickerBatchBar();
  });
  $('pluginFilePickerDialog').addEventListener('click', (event) => {
    if (event.target === $('pluginFilePickerDialog')) closePluginFilePicker();
  });
  $('pluginFilePickerDialog').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') event.stopPropagation();
  });
  $('pluginTransFileSelect').addEventListener('change', async () => {
    const nextFile = $('pluginTransFileSelect').value;
    const prevFile = state.pluginTransSelectedFile;
    if (!nextFile || nextFile === prevFile) return;
    const dirty = getDirtyTransChanges().length;
    if (dirty > 0) {
      const ok = await confirmAction({
        title: '切換翻譯檔',
        body: `目前有 ${dirty} 項尚未儲存的翻譯修改，切換翻譯檔將會遺失這些修改，確定要繼續？`,
        danger: true,
        okLabel: '放棄並切換',
      });
      if (!ok) {
        $('pluginTransFileSelect').value = prevFile;
        return;
      }
    }
    const item = findSelectedPluginItem();
    if (item) await loadPluginTranslationFile(item.binaryName, nextFile);
  });
  $('pluginTransLangSelect').addEventListener('change', () => {
    state.pluginTransLang = $('pluginTransLangSelect').value;
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;
    renderTransTable();
  });
  $('pluginTransAddLangBtn').addEventListener('click', addPluginTranslationLanguage);
  $('pluginTransSearch').addEventListener('input', () => {
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;
    renderTransTable();
  });
  $('pluginTransUntranslatedOnly').addEventListener('change', () => {
    state.pluginTransLimit = TRANSLATION_PAGE_SIZE;
    renderTransTable();
  });
  $('pluginTransSaveBtn').addEventListener('click', savePluginTranslations);
  $('pluginTransDiscardBtn').addEventListener('click', discardPluginTranslationChanges);
  $('pluginTransReloadBtn').addEventListener('click', reloadPluginTranslations);
  $('pluginTransMoreBtn').addEventListener('click', () => {
    state.pluginTransLimit += TRANSLATION_PAGE_SIZE;
    renderTransTable();
  });
  $('pluginTransRows').addEventListener('keydown', (event) => {
    if (!event.target || !event.target.classList || !event.target.classList.contains('translation-input')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!event.target.readOnly && canEditFiles() && getDirtyTransChanges().length > 0) {
        savePluginTranslations();
      }
    }
  });
  function stopWorkshopJobPoll() {
    if (state.workshopJobTimer) {
      clearInterval(state.workshopJobTimer);
      state.workshopJobTimer = null;
    }
  }

  function isWorkshopJobRunning() {
    return Boolean(state.workshopJob && (state.workshopJob.state === 'queued' || state.workshopJob.state === 'running'));
  }

  function workshopJobStateMeta(jobState) {
    if (jobState === 'queued') return { label: '排隊中', cls: 'badge muted' };
    if (jobState === 'running') return { label: '執行中', cls: 'badge warn' };
    if (jobState === 'done') return { label: '已完成', cls: 'badge ok' };
    if (jobState === 'failed') return { label: '失敗', cls: 'badge bad' };
    return { label: '—', cls: 'badge muted' };
  }

  function renderWorkshopJob(job) {
    state.workshopJob = job || null;
    const card = $('workshopJobCard');
    if (!card) return;
    if (!job || !job.state) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const kindLabel = job.kind === 'download' ? '下載' : '更新';
    const titleSuffix = job.title ? `：${job.title}` : '';
    $('workshopJobTitle').textContent = `${kindLabel}任務${titleSuffix}`;
    const meta = workshopJobStateMeta(job.state);
    const badge = $('workshopJobState');
    badge.textContent = meta.label;
    badge.className = meta.cls;
    const metaParts = [];
    if (job.publishedfileid) metaParts.push(`ID ${job.publishedfileid}`);
    if (job.result && job.result.method) metaParts.push(`方式：${job.result.method}`);
    if (job.finishedAt) metaParts.push(`結束：${formatTime(job.finishedAt)}`);
    else if (job.startedAt) metaParts.push(`開始：${formatTime(job.startedAt)}`);
    $('workshopJobMeta').textContent = metaParts.join(' · ');
    $('workshopJobStep').textContent = job.step || '';

    const errEl = $('workshopJobError');
    if (job.error) {
      errEl.hidden = false;
      errEl.textContent = job.error;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    const logEl = $('workshopJobLog');
    const logText = Array.isArray(job.log) ? job.log.join('\n') : (job.log || '');
    logEl.textContent = logText || '（尚無輸出）';
    logEl.scrollTop = logEl.scrollHeight;
  }

  function startWorkshopJobPoll() {
    stopWorkshopJobPoll();
    if (!isWorkshopJobRunning()) return;
    state.workshopJobTimer = setInterval(() => {
      if (state.view !== 'workshop') {
        stopWorkshopJobPoll();
        return;
      }
      pollWorkshopJob();
    }, 1500);
  }

  async function pollWorkshopJob() {
    try {
      const prevRunning = isWorkshopJobRunning();
      const data = await api('/api/workshop/job');
      renderWorkshopJob(data.job);
      if (!isWorkshopJobRunning()) {
        stopWorkshopJobPoll();
        if (prevRunning && data.job) {
          if (data.job.state === 'done') {
            toast(data.job.step || '工作坊任務已完成。', 'ok');
          } else if (data.job.state === 'failed') {
            toast(data.job.error || '工作坊任務失敗。', 'bad');
          }
          await loadWorkshop();
        }
      }
    } catch {
      // Ignore transient poll errors; next tick will retry.
    }
  }

  function makeBadge(text, cls) {
    const span = document.createElement('span');
    span.className = cls ? `badge ${cls}` : 'badge';
    span.textContent = text;
    return span;
  }

  function renderWorkshopList() {
    const container = $('workshopList');
    const emptyEl = $('workshopEmpty');
    if (!container || !emptyEl) return;
    container.replaceChildren();
    const data = state.workshopData;
    const allItems = (data && Array.isArray(data.items)) ? data.items : [];
    const canManage = canManageWorkshop();
    const canDelete = canDeleteWorkshop();
    const serverRunning = Boolean(data && data.serverRunning);
    const jobRunning = isWorkshopJobRunning();
    const lockReason = jobRunning
      ? '目前有下載／更新任務進行中，請稍候。'
      : (serverRunning ? '伺服器執行中會鎖住載入中的 VPK，請先停止伺服器再操作。' : '');

    const query = ($('workshopFilter') ? $('workshopFilter').value : '').trim().toLowerCase();
    const onlyUpdates = Boolean($('workshopOnlyUpdates') && $('workshopOnlyUpdates').checked);

    const filtered = allItems.filter((item) => {
      if (onlyUpdates && !(item.update && item.update.available)) return false;
      if (!query) return true;
      const hay = [
        item.title || '',
        item.addonTitle || '',
        item.file || '',
        item.publishedfileid || '',
      ].join(' ').toLowerCase();
      return hay.includes(query);
    });

    if (filtered.length === 0) {
      emptyEl.hidden = false;
      emptyEl.textContent = allItems.length === 0
        ? '目前 addons 目錄中沒有 VPK 檔案。'
        : '沒有符合篩選條件的 VPK 檔案。';
      return;
    }
    emptyEl.hidden = true;

    for (const item of filtered) {
      const card = document.createElement('article');
      card.className = 'workshop-item';

      const head = document.createElement('div');
      head.className = 'workshop-item-head';

      const main = document.createElement('div');
      main.className = 'workshop-item-main';

      const titleEl = document.createElement('div');
      titleEl.className = 'workshop-item-title';
      titleEl.textContent = item.title || item.file;
      main.appendChild(titleEl);

      const fileEl = document.createElement('div');
      fileEl.className = 'workshop-item-file';
      fileEl.textContent = item.file;
      main.appendChild(fileEl);

      const badges = document.createElement('div');
      badges.className = 'workshop-item-badges';
      badges.appendChild(makeBadge(item.enabled ? '啟用中' : '已停用', item.enabled ? 'ok' : 'muted'));

      if (item.publishedfileid) {
        if (item.pendingRestart) {
          badges.appendChild(makeBadge('待重啟載入', 'warn'));
        }
        if (item.update && item.update.available) {
          badges.appendChild(makeBadge('有更新', 'warn'));
        } else if (item.update && item.update.removed) {
          badges.appendChild(makeBadge('工作坊已移除', 'bad'));
        } else if (item.update) {
          badges.appendChild(makeBadge('已是最新', 'ok'));
        } else {
          badges.appendChild(makeBadge('未檢查', 'muted'));
        }
      } else {
        badges.appendChild(makeBadge('未連結', 'muted'));
      }

      head.appendChild(main);
      head.appendChild(badges);
      card.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'workshop-item-meta';

      const sizeSpan = document.createElement('span');
      sizeSpan.textContent = `大小：${formatBytes(item.size)}`;
      meta.appendChild(sizeSpan);

      const mtimeSpan = document.createElement('span');
      mtimeSpan.textContent = `修改：${formatTime(item.mtime)}`;
      meta.appendChild(mtimeSpan);

      if (item.publishedfileid) {
        const idSpan = document.createElement('span');
        idSpan.textContent = `工作坊 ID：${item.publishedfileid}`;
        meta.appendChild(idSpan);

        const link = document.createElement('a');
        link.className = 'workshop-link';
        link.href = `https://steamcommunity.com/sharedfiles/filedetails/?id=${encodeURIComponent(item.publishedfileid)}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = '工作坊頁面';
        meta.appendChild(link);
      }

      if (item.update && item.update.remoteTimeUpdated) {
        const remoteSpan = document.createElement('span');
        remoteSpan.textContent = `工作坊更新：${formatTime(item.update.remoteTimeUpdated * 1000)}`;
        meta.appendChild(remoteSpan);
      }

      card.appendChild(meta);

      if (canManage) {
        const actions = document.createElement('div');
        actions.className = 'workshop-item-actions';

        if (item.update && item.update.available) {
          const updateBtn = document.createElement('button');
          updateBtn.type = 'button';
          updateBtn.className = 'primary';
          updateBtn.textContent = '更新';
          updateBtn.disabled = serverRunning || jobRunning;
          if (lockReason) updateBtn.title = lockReason;
          updateBtn.addEventListener('click', () => updateWorkshopItem(item));
          actions.appendChild(updateBtn);
        }

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'ghost';
        toggleBtn.textContent = item.enabled ? '停用' : '啟用';
        toggleBtn.disabled = serverRunning || jobRunning;
        if (lockReason) toggleBtn.title = lockReason;
        toggleBtn.addEventListener('click', () => toggleWorkshopEnabled(item, !item.enabled));
        actions.appendChild(toggleBtn);

        const hasFilenameId = item.hasFilenameId !== undefined ? Boolean(item.hasFilenameId) : Boolean(item.inferred);
        if (!hasFilenameId) {
          if (item.publishedfileid) {
            const unlinkBtn = document.createElement('button');
            unlinkBtn.type = 'button';
            unlinkBtn.className = 'ghost';
            unlinkBtn.textContent = '取消連結';
            unlinkBtn.addEventListener('click', () => unlinkWorkshopItem(item));
            actions.appendChild(unlinkBtn);
          } else {
            const linkBtn = document.createElement('button');
            linkBtn.type = 'button';
            linkBtn.className = 'ghost';
            linkBtn.textContent = '連結工作坊';
            linkBtn.addEventListener('click', () => openWorkshopLinkDialog(item));
            actions.appendChild(linkBtn);
          }
        }

        if (canDelete) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'danger';
          delBtn.textContent = '刪除';
          const deleteBlockedByServer = Boolean(item.enabled && serverRunning);
          delBtn.disabled = deleteBlockedByServer || jobRunning;
          const delLockReason = jobRunning
            ? '目前有工作坊任務正在執行'
            : (deleteBlockedByServer ? '請先停止伺服器再刪除已啟用的 VPK' : '');
          if (delLockReason) delBtn.title = delLockReason;
          delBtn.addEventListener('click', () => deleteWorkshopItem(item));
          actions.appendChild(delBtn);
        }

        card.appendChild(actions);
      }

      container.appendChild(card);
    }
  }

  function renderWorkshop(data) {
    state.workshopData = data;
    applyWorkshopPermissions();

    const srvBanner = $('workshopServerBanner');
    if (srvBanner) {
      srvBanner.hidden = false;
      if (data.serverRunning) {
        srvBanner.className = 'banner warn';
        srvBanner.textContent = '伺服器執行中：僅允許下載新的工作坊地圖（需重新啟動伺服器才會載入）；更新、啟用、停用、刪除 VPK 需先停止伺服器。';
      } else {
        srvBanner.className = 'banner ok';
        srvBanner.textContent = '伺服器已停止：可進行下載、更新、啟用、停用與刪除 VPK 操作。';
      }
    }

    const canSettings = canManageWorkshopSettings();
    const steamcmd = data.steamcmd || { exists: false };
    const pathEl = $('workshopSteamcmdPath');
    if (canSettings && pathEl && !state.workshopSteamcmdDirty) {
      pathEl.value = steamcmd.path || '';
    }
    const scBadge = $('workshopSteamcmdBadge');
    if (canSettings && scBadge) {
      scBadge.textContent = steamcmd.exists ? '已找到' : '找不到檔案';
      scBadge.className = steamcmd.exists ? 'badge ok' : 'badge bad';
    }

    renderWorkshopJob(data.job);
    if (isWorkshopJobRunning()) startWorkshopJobPoll();
    else stopWorkshopJobPoll();

    const dlBtn = $('workshopDownloadBtn');
    if (dlBtn) {
      dlBtn.disabled = isWorkshopJobRunning();
      dlBtn.title = isWorkshopJobRunning() ? '目前有下載／更新任務進行中，請稍候。' : '';
    }

    const lastCheckEl = $('workshopLastCheck');
    if (lastCheckEl) {
      lastCheckEl.textContent = data.lastCheck
        ? `上次檢查：${formatTime(data.lastCheck)}`
        : '尚未檢查更新';
    }

    const updateAllBtn = $('workshopUpdateAllBtn');
    if (updateAllBtn) {
      const canManage = canManageWorkshop();
      const availCount = (data.items || []).filter((it) => it.update && it.update.available).length;
      updateAllBtn.hidden = !canManage || availCount === 0;
      updateAllBtn.textContent = availCount > 0 ? `全部更新（${availCount}）` : '全部更新';
      const blocked = Boolean(data.serverRunning) || isWorkshopJobRunning();
      updateAllBtn.disabled = blocked;
      updateAllBtn.title = isWorkshopJobRunning()
        ? '目前有下載／更新任務進行中，請稍候。'
        : (data.serverRunning ? '伺服器執行中會鎖住載入中的 VPK，請先停止伺服器再操作。' : '');
    }

    const countEl = $('workshopInstalledCount');
    if (countEl) {
      const cnt = Array.isArray(data.items) ? data.items.length : 0;
      countEl.textContent = String(cnt);
      countEl.hidden = cnt === 0;
    }
    const warnEl = $('workshopSteamcmdTabWarn');
    if (warnEl) {
      warnEl.hidden = !canSettings || Boolean(steamcmd.exists);
    }
    renderWorkshopList();
  }

  async function loadWorkshop() {
    try {
      const data = await api('/api/workshop');
      renderWorkshop(data);
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function checkWorkshopUpdates() {
    const btn = $('workshopCheckBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/workshop/check', { method: 'POST', body: {} });
      await loadWorkshop();
      if (res.count === 0) {
        toast('目前沒有對應工作坊 ID 的 VPK（檔名為純數字或已手動連結的才會檢查）。', 'warn');
      } else if (res.updatesAvailable > 0) {
        toast(`檢查完成：發現 ${res.updatesAvailable} 個可更新項目。`, 'ok');
      } else {
        toast(`檢查完成（共 ${res.count} 項），皆為最新版本。`, 'ok');
      }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function saveWorkshopSteamcmd(event) {
    event.preventDefault();
    if (!canManageWorkshopSettings()) return;
    const btn = $('workshopSteamcmdSaveBtn');
    if (btn) btn.disabled = true;
    try {
      const steamcmdPath = $('workshopSteamcmdPath').value.trim();
      await api('/api/workshop/settings', { method: 'POST', body: { steamcmdPath } });
      state.workshopSteamcmdDirty = false;
      toast('已儲存 steamcmd 路徑。', 'ok');
      await loadWorkshop();
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      if (btn) btn.disabled = !canManageWorkshopSettings();
    }
  }

  async function submitWorkshopDownload(event) {
    event.preventDefault();
    if (!canManageWorkshop()) return;
    const inputEl = $('workshopDownloadInput');
    const input = (inputEl ? inputEl.value : '').trim();
    if (!input) {
      toast('請輸入 Steam 工作坊網址或 ID。', 'warn');
      return;
    }
    const btn = $('workshopDownloadBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/workshop/download', {
        method: 'POST',
        body: { input, confirm: true },
      });
      if (inputEl) inputEl.value = '';
      toast(res.kind === 'update' ? `已開始更新 ${res.title || res.file}。` : `已開始下載 ${res.title || res.file}。`, 'ok');
      await loadWorkshop();
      startWorkshopJobPoll();
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      if (btn) btn.disabled = isWorkshopJobRunning();
    }
  }

  async function updateWorkshopItem(item) {
    if (!canManageWorkshop()) return;
    const ok = await confirmAction({
      title: '更新工作坊 VPK',
      body: `確定要更新「${item.title || item.file}」（${item.file}）？將會覆蓋現有檔案。`,
      okLabel: '開始更新',
    });
    if (!ok) return;
    try {
      await api('/api/workshop/update', {
        method: 'POST',
        body: { file: item.file, confirm: true },
      });
      toast(`已開始更新 ${item.title || item.file}。`, 'ok');
      await loadWorkshop();
      startWorkshopJobPoll();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function updateAllWorkshopItems() {
    if (!canManageWorkshop()) return;
    const availCount = ((state.workshopData && state.workshopData.items) || [])
      .filter((it) => it.update && it.update.available).length;
    if (availCount === 0) return;
    const ok = await confirmAction({
      title: '全部更新工作坊 VPK',
      body: `確定要依序更新所有 ${availCount} 個有更新的項目？`,
      okLabel: '開始全部更新',
    });
    if (!ok) return;
    try {
      await api('/api/workshop/update-all', {
        method: 'POST',
        body: { confirm: true },
      });
      toast(`已開始批次更新（共 ${availCount} 項）。`, 'ok');
      await loadWorkshop();
      startWorkshopJobPoll();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function toggleWorkshopEnabled(item, enable) {
    if (!canManageWorkshop()) return;
    const ok = await confirmAction({
      title: enable ? '啟用 VPK' : '停用 VPK',
      body: enable
        ? `確定要將 ${item.file} 從 addons/disabled 移回 addons？`
        : `確定要將 ${item.file} 從 addons 移至 addons/disabled？`,
      okLabel: enable ? '啟用' : '停用',
    });
    if (!ok) return;
    try {
      await api(enable ? '/api/workshop/enable' : '/api/workshop/disable', {
        method: 'POST',
        body: { file: item.file, confirm: true },
      });
      toast(enable ? `已啟用 ${item.file}。` : `已停用 ${item.file}。`, 'ok');
      await loadWorkshop();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function deleteWorkshopItem(item) {
    if (!canDeleteWorkshop()) return;
    const ok = await confirmAction({
      title: '刪除 VPK 檔案',
      body: `確定要永久刪除「${item.file}」？此動作無法復原，並會一併移除對應的工作坊連結記錄。`,
      danger: true,
      okLabel: '永久刪除',
    });
    if (!ok) return;
    try {
      await api('/api/workshop/delete', {
        method: 'POST',
        body: { file: item.file, enabled: item.enabled, confirm: true },
      });
      toast(`已刪除 ${item.file}。`, 'ok');
      await loadWorkshop();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  function openWorkshopLinkDialog(item) {
    if (!canManageWorkshop()) return;
    state.workshopLinkFile = item.file;
    $('workshopLinkFile').textContent = item.file;
    $('workshopLinkInput').value = item.publishedfileid || '';
    $('workshopLinkError').hidden = true;
    $('workshopLinkError').textContent = '';
    $('workshopLinkDialog').showModal();
    $('workshopLinkInput').focus();
  }

  async function submitWorkshopLink(event) {
    event.preventDefault();
    if (!canManageWorkshop() || !state.workshopLinkFile) return;
    const btn = $('workshopLinkSubmit');
    const errEl = $('workshopLinkError');
    if (btn) btn.disabled = true;
    errEl.hidden = true;
    try {
      const input = $('workshopLinkInput').value.trim();
      const res = await api('/api/workshop/link', {
        method: 'POST',
        body: { file: state.workshopLinkFile, input },
      });
      $('workshopLinkDialog').close();
      state.workshopLinkFile = null;
      toast(`已連結工作坊項目：${res.title || res.publishedfileid}。`, 'ok');
      await loadWorkshop();
    } catch (err) {
      errEl.hidden = false;
      errEl.textContent = err.message;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function unlinkWorkshopItem(item) {
    if (!canManageWorkshop()) return;
    const ok = await confirmAction({
      title: '取消連結工作坊',
      body: `確定要取消 ${item.file} 與工作坊項目 ${item.publishedfileid} 的連結？（不會刪除本機 VPK 檔案）`,
      okLabel: '取消連結',
    });
    if (!ok) return;
    try {
      await api('/api/workshop/unlink', {
        method: 'POST',
        body: { file: item.file },
      });
      toast(`已取消 ${item.file} 的工作坊連結。`, 'ok');
      await loadWorkshop();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  $('workshopRefreshBtn').addEventListener('click', loadWorkshop);
  $('workshopCheckBtn').addEventListener('click', checkWorkshopUpdates);
  $('workshopUpdateAllBtn').addEventListener('click', updateAllWorkshopItems);
  $('workshopSteamcmdForm').addEventListener('submit', saveWorkshopSteamcmd);
  $('workshopSteamcmdPath').addEventListener('input', () => {
    state.workshopSteamcmdDirty = true;
  });
  $('workshopDownloadForm').addEventListener('submit', submitWorkshopDownload);
  $('workshopFilter').addEventListener('input', renderWorkshopList);
  $('workshopOnlyUpdates').addEventListener('change', renderWorkshopList);
  $('workshopLinkForm').addEventListener('submit', submitWorkshopLink);
  $('workshopLinkCancel').addEventListener('click', () => {
    state.workshopLinkFile = null;
    $('workshopLinkDialog').close();
  });
  $('workshopLinkDialog').addEventListener('close', () => {
    state.workshopLinkFile = null;
    $('workshopLinkError').hidden = true;
  });

  $('gitStatusBtn').addEventListener('click', loadGit);
  $('gitPullBtn').addEventListener('click', gitPull);
  $('loadBackups').addEventListener('click', loadBackups);
  $('fileRefresh').addEventListener('click', loadFileRoots);
  $('diffBtn').addEventListener('click', saveCurrent);
  $('pushBtn').addEventListener('click', pushGit);
  $('editor').addEventListener('keydown', (event) => {
    if (event.target.readOnly || !canEditFiles() || !state.file || state.file.readable === false || state.file.invalidUtf8) {
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const el = event.target;
      const start = el.selectionStart;
      el.value = `${el.value.slice(0, start)}\t${el.value.slice(el.selectionEnd)}`;
      el.selectionStart = el.selectionEnd = start + 1;
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      saveCurrent();
    }
  });
  $('logRefresh').addEventListener('click', loadLogList);
  document.querySelectorAll('#logTabs [data-log-group]').forEach((button) => {
    button.addEventListener('click', () => switchLogGroup(button.dataset.logGroup));
  });
  $('logFollow').addEventListener('change', followLogs);
  $('auditRefresh').addEventListener('click', loadAudit);
  document.querySelectorAll('#auditTabs [data-audit-scope]').forEach((button) => {
    button.addEventListener('click', () => switchAuditScope(button.dataset.auditScope));
  });
  renderAuditTabs();
  $('auditUserFilter').addEventListener('change', () => {
    state.auditUser = $('auditUserFilter').value;
    loadAudit();
  });
  $('tlsRefresh').addEventListener('click', loadTls);
  $('tlsForm').addEventListener('submit', handleTlsSave);
  $('tlsIssueBtn').addEventListener('click', handleTlsIssue);
  $('tlsAuthCancel').addEventListener('click', () => {
    $('tlsAuthPassword').value = '';
    state.tlsAuthAction = null;
    $('tlsAuthDialog').close();
  });
  $('tlsAuthDialog').addEventListener('close', () => {
    $('tlsAuthPassword').value = '';
    state.tlsAuthAction = null;
  });
  $('tlsAuthForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const action = state.tlsAuthAction;
    if (!action) return;
    const password = $('tlsAuthPassword').value;
    const prevLabel = $('tlsAuthConfirm').textContent;
    $('tlsAuthConfirm').disabled = true;
    $('tlsAuthConfirm').textContent = '處理中…';
    $('tlsAuthError').hidden = true;
    try {
      const afterClose = await action(password);
      $('tlsAuthPassword').value = '';
      state.tlsAuthAction = null;
      $('tlsAuthDialog').close();
      if (typeof afterClose === 'function') afterClose();
    } catch (err) {
      if (err.status === 401 && err.code === 'AUTH_REQUIRED') {
        $('tlsAuthDialog').close();
        handleAuthExpired();
        return;
      }
      $('tlsAuthError').hidden = false;
      $('tlsAuthError').textContent = err.message;
    } finally {
      $('tlsAuthPassword').value = '';
      $('tlsAuthConfirm').disabled = false;
      $('tlsAuthConfirm').textContent = prevLabel;
    }
  });
  $('updateCheckBtn').addEventListener('click', async () => {
    if (!canManageUpdates()) return;
    $('updateCheckBtn').disabled = true;
    try {
      const data = await api('/api/update/check', { method: 'POST', body: {} });
      state.update = data;
      renderUpdate(data);
      if (data.updateAvailable) toast(`有新版本 ${data.latestVersion}。`, 'ok');
      else if (data.error) toast(data.error, 'bad');
      else toast(`已是最新版本 ${data.currentVersion}。`, 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      $('updateCheckBtn').disabled = false;
    }
  });
  function openUpdateDialog(mode) {
    if (!canManageUpdates()) return;
    const data = state.update || {};
    const isRollback = mode === 'rollback';
    state.updateDialogMode = isRollback ? 'rollback' : 'apply';
    $('updateDialogTitle').textContent = isRollback ? '退回上一個版本' : '更新面板';
    $('updateSummary').textContent = isRollback
      ? `將從 ${data.currentVersion} 退回至備份版本 ${data.rollbackVersion}。`
      : `將從 ${data.currentVersion} 更新到 ${data.latestVersion}。`;
    $('updateHint').textContent = isRollback
      ? '這只會重開面板本身，不會停止 srcds。系統會從本機備份還原程式碼；若退回的版本沒有正常啟動，會自動回復目前版本。請再輸入面板密碼。'
      : '這只會重開面板本身，不會停止 srcds。下載的更新包會先核對 SHA-256。若新版本沒有正常啟動，會自動回復備份。請再輸入面板密碼。';
    $('updateConfirm').textContent = isRollback ? '確認退回' : '立即更新';
    $('updateConfirm').disabled = false;
    $('updateCancel').disabled = false;
    $('updatePassword').disabled = false;
    $('updatePassword').value = '';
    $('updateProgress').hidden = true;
    $('updateProgress').textContent = '';
    $('updateError').hidden = true;
    $('updateDialog').showModal();
  }
  $('updateNowBtn').addEventListener('click', () => openUpdateDialog('apply'));
  $('updateRollbackBtn').addEventListener('click', () => openUpdateDialog('rollback'));
  $('updateCancel').addEventListener('click', () => {
    $('updatePassword').value = '';
    $('updateDialog').close();
  });
  $('updateForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = $('updatePassword').value;
    const isRollback = state.updateDialogMode === 'rollback';
    const target = isRollback
      ? (state.update && state.update.rollbackVersion)
      : (state.update && state.update.latestVersion);
    const endpoint = isRollback ? '/api/update/rollback' : '/api/update/apply';
    $('updateConfirm').disabled = true;
    $('updateCancel').disabled = true;
    $('updatePassword').disabled = true;
    $('updateConfirm').textContent = isRollback ? '準備還原中…' : '下載與驗證中…';
    $('updateProgress').hidden = false;
    $('updateProgress').textContent = isRollback
      ? '正在準備本機備份並啟動還原程序，請稍候…'
      : '正在下載更新包並核對 SHA-256，請稍候…';
    $('updateError').hidden = true;
    try {
      await api(endpoint, { method: 'POST', body: { confirm: true, password } });
      $('updatePassword').value = '';
      $('updateDialog').close();
      $('updateBanner').hidden = false;
      $('updateBanner').className = 'banner info update-banner';
      $('updateText').textContent = isRollback
        ? '正在退回上一個版本並重啟面板，請稍候（srcds 會繼續跑，完成後將自動重新整理）…'
        : '正在更新並重啟面板，請稍候（srcds 會繼續跑，完成後將自動重新整理）…';
      $('updateNowBtn').hidden = true;
      if ($('updateRollbackBtn')) $('updateRollbackBtn').disabled = true;
      if ($('updateCheckBtn')) $('updateCheckBtn').disabled = true;
      toast(isRollback ? '正在退回上一個版本並重啟面板。srcds 會繼續跑。' : '正在更新並重啟面板。srcds 會繼續跑。', 'ok');
      const outcome = await waitForRestart(target);
      if (outcome === 'updated') {
        location.reload();
        return;
      }
      if (outcome === 'rolledback') {
        toast(isRollback ? '退回的版本沒有啟動，已回復原本的面板。' : '新版本沒有啟動，已回復原本的面板。', 'bad');
      } else {
        toast('面板尚未恢復連線。請稍後重新整理。', 'bad');
      }
      refreshUpdate().catch(() => {});
    } catch (err) {
      $('updateError').hidden = false;
      $('updateError').textContent = err.message;
    } finally {
      $('updatePassword').value = '';
      $('updateConfirm').disabled = false;
      $('updateCancel').disabled = false;
      $('updatePassword').disabled = false;
      $('updateConfirm').textContent = isRollback ? '確認退回' : '立即更新';
      $('updateProgress').hidden = true;
      $('updateProgress').textContent = '';
      if ($('updateCheckBtn') && canManageUpdates()) $('updateCheckBtn').disabled = false;
    }
  });

  function renderUpdateNotes(container, notes, fallbackNotice) {
    if (!container) return;
    container.replaceChildren();
    if (notes) {
      if (window.MdLite && typeof window.MdLite.render === 'function') {
        container.appendChild(window.MdLite.render(notes, document));
      } else {
        const p = document.createElement('p');
        p.className = 'mdlite-p';
        p.textContent = notes;
        container.appendChild(p);
      }
      return;
    }
    if (fallbackNotice) {
      const p = document.createElement('p');
      p.className = 'mdlite-p muted small';
      p.textContent = fallbackNotice;
      container.appendChild(p);
    }
  }

  function renderUpdate(data) {
    state.update = data;
    if (data && data.currentVersion) $('versionPill').textContent = `版本 ${data.currentVersion}`;
    if (!canManageUpdates()) {
      applyUpdatePermissions();
      return;
    }
    const rollbackBtn = $('updateRollbackBtn');
    if (rollbackBtn) {
      const canRollback = Boolean(data && data.rollbackAvailable && data.rollbackVersion);
      rollbackBtn.hidden = !canRollback;
      rollbackBtn.disabled = Boolean(data && data.inProgress);
      rollbackBtn.textContent = canRollback ? `退回 v${data.rollbackVersion}` : '退回上一版';
      rollbackBtn.title = canRollback && data.rollbackBackupAt
        ? `退回至備份版本 ${data.rollbackVersion}（備份於 ${formatTime(data.rollbackBackupAt)}）`
        : '';
    }
    const banner = $('updateBanner');
    const notes = (data.notes || '').trim();
    const ghLink = $('updateGithubLink');
    const safeUrl = typeof data.htmlUrl === 'string' && data.htmlUrl.startsWith('https://github.com/')
      ? data.htmlUrl
      : '';
    if (ghLink) {
      if (data.updateAvailable && safeUrl) {
        ghLink.href = safeUrl;
        ghLink.hidden = false;
      } else {
        ghLink.removeAttribute('href');
        ghLink.hidden = true;
      }
    }
    if (data.updateAvailable) {
      banner.hidden = false;
      banner.className = 'banner warn update-banner';
      $('updateText').textContent = `有新版本 ${data.latestVersion}。目前是 ${data.currentVersion}。更新只會重開面板，不會停止 srcds。`;
      $('updateNowBtn').hidden = false;
      $('updateDetails').hidden = !notes && !data.notice;
      renderUpdateNotes($('updateNotes'), notes, data.notice || '');
    } else if (data.lastResult && data.lastResult.rolledBack) {
      banner.hidden = false;
      banner.className = 'banner warn update-banner';
      const prefix = data.lastResult.mode === 'rollback'
        ? `退回上一個版本沒有成功，仍維持在 ${data.currentVersion}。`
        : `上次更新沒有成功，已回復到 ${data.currentVersion}。`;
      $('updateText').textContent = `${prefix}${data.lastResult.error || ''}`;
      $('updateNowBtn').hidden = true;
      $('updateDetails').hidden = true;
      renderUpdateNotes($('updateNotes'), '', '');
    } else if (data.stalePending) {
      banner.hidden = false;
      banner.className = 'banner warn update-banner';
      $('updateText').textContent = '發現未完成的更新標記，沒有自動套用。';
      $('updateNowBtn').hidden = true;
      $('updateDetails').hidden = true;
      renderUpdateNotes($('updateNotes'), '', '');
    } else if (data.error) {
      banner.hidden = false;
      banner.className = 'banner update-banner';
      $('updateText').textContent = data.error;
      $('updateNowBtn').hidden = true;
      $('updateDetails').hidden = true;
      renderUpdateNotes($('updateNotes'), '', '');
    } else if (data.notice) {
      banner.hidden = false;
      banner.className = 'banner warn update-banner';
      $('updateText').textContent = data.notice;
      $('updateNowBtn').hidden = true;
      $('updateDetails').hidden = true;
      renderUpdateNotes($('updateNotes'), '', '');
    } else {
      banner.hidden = true;
      renderUpdateNotes($('updateNotes'), '', '');
    }
  }

  async function refreshUpdate() {
    const data = await api('/api/update');
    renderUpdate(data);
  }

  function startUpdatePoll() {
    stopUpdatePoll();
    state.updateTimer = setInterval(() => {
      refreshUpdate().catch(() => {});
    }, 30 * 1000);
  }

  async function waitForRestart(target) {
    const start = Date.now();
    let sawDown = false;
    while (Date.now() - start < 90000) {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        const data = await res.json();
        if (data && data.ok && data.version === target) return 'updated';
        if (sawDown && data && data.ok && data.version && data.version !== target) return 'rolledback';
      } catch {
        sawDown = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return 'timeout';
  }

  async function prepareLogin() {
    try {
      const status = await api('/api/setup-status', { allow401: true });
      $('setupHint').hidden = !status.needsPasswordSetup;
      $('loginVersion').textContent = status.version || '—';
    } catch (err) {
      $('loginError').hidden = false;
      $('loginError').textContent = err.message;
    }
  }

  async function boot() {
    loadHistory();
    const target = hashView();
    if (!target) {
      showPublic();
      try {
        const me = await api('/api/me', { allow401: true });
        if (me && me.user) applyMe(me);
      } catch {
        // Not logged in; stay on the public homepage.
      }
      return;
    }
    try {
      const me = await api('/api/me', { allow401: true });
      if (me && me.user) {
        applyMe(me);
        showApp();
        return;
      }
    } catch {
      // Not logged in.
    }
    showPublic();
    openLoginModal();
  }


  // --- Plugin Installer / Updater Wizard (Phase 1) ---
  const installState = {
    session: null,
    busy: false,
    pendingResumeUrl: '',
    guidedSourceUrl: '',
    diffItemId: '',
  };

  function setInstallAmGuide(url) {
    const clean = typeof url === 'string' && /^https:\/\/forums\.alliedmods\.net\//i.test(url.trim())
      ? url.trim()
      : '';
    installState.guidedSourceUrl = clean;
    const box = $('pluginInstallAmGuide');
    const link = $('pluginInstallAmOpenLink');
    const txt = $('pluginInstallAmUrlText');
    if (box) box.hidden = !clean;
    if (link) link.href = clean || '#';
    if (txt) txt.textContent = clean;
  }

  function installShowError(msg, githubLinks) {
    const errEl = $('pluginInstallError');
    const hintsEl = $('pluginInstallGhHints');
    if (errEl) {
      errEl.textContent = msg || '';
      errEl.hidden = !msg;
    }
    if (hintsEl) {
      hintsEl.replaceChildren();
      const links = Array.isArray(githubLinks) ? githubLinks : [];
      hintsEl.hidden = links.length === 0;
      for (const link of links) {
        const row = document.createElement('div');
        row.className = 'row wrap';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost small-btn';
        btn.textContent = `改用此 GitHub 連結：${link}`;
        btn.addEventListener('click', () => {
          $('pluginInstallUrl').value = link;
          runInstallStageUrl(link);
        });
        row.appendChild(btn);
        hintsEl.appendChild(row);
      }
    }
  }

  function updateInstallResumeBar() {
    const bar = $('pluginInstallResumeBar');
    const text = $('pluginInstallResumeText');
    const doneBtn = $('pluginInstallDoneResumeBtn');
    const hasPending = Boolean(installState.pendingResumeUrl);
    if (bar) bar.hidden = !hasPending;
    if (text) text.textContent = hasPending ? `原待安裝來源：${installState.pendingResumeUrl}` : '';
    if (doneBtn) doneBtn.hidden = !hasPending;
  }

  function setInstallStep(step) {
    $('pluginInstallStep1').hidden = step !== 1;
    $('pluginInstallStep2').hidden = step !== 2;
    $('pluginInstallStep3').hidden = step !== 3;
  }

  function discardInstallSessionSilent() {
    const sid = installState.session && installState.session.sessionId;
    installState.session = null;
    if (sid) {
      api('/api/plugins/install/discard', { method: 'POST', body: { sessionId: sid } }).catch(() => {});
    }
  }

  function openPluginInstallDialog(prefillUrl = '') {
    if (!canEditFiles()) return;
    discardInstallSessionSilent();
    setInstallAmGuide('');
    installShowError('');
    $('pluginInstallDiffBox').hidden = true;
    if (prefillUrl) $('pluginInstallUrl').value = prefillUrl;
    updateInstallResumeBar();
    setInstallStep(1);
    const dlg = $('pluginInstallDialog');
    if (dlg && !dlg.open) dlg.showModal();
  }

  function statusBadgeInfo(status) {
    switch (status) {
      case 'new': return ['新增', 'ok'];
      case 'overwrite': return ['覆寫', 'warn'];
      case 'identical': return ['相同', 'muted'];
      case 'needs_target': return ['待指定', 'bad'];
      default: return ['略過', 'muted'];
    }
  }

  function renderInstallSession(sess) {
    installState.session = sess;
    $('pluginInstallSourceTitle').textContent = sess.sourceTitle || '插件來源';
    const metaParts = [];
    if (sess.sourceMeta && sess.sourceMeta.url) metaParts.push(sess.sourceMeta.url);
    $('pluginInstallSourceMeta').textContent = metaParts.join(' · ');
    const step2AmLink = $('pluginInstallStep2AmLink');
    if (step2AmLink) {
      const amUrl = sess.sourceMeta && sess.sourceMeta.kind === 'alliedmodders' && typeof sess.sourceMeta.url === 'string' && /^https:\/\/forums\.alliedmods\.net\//i.test(sess.sourceMeta.url)
        ? sess.sourceMeta.url
        : '';
      step2AmLink.hidden = !amUrl;
      step2AmLink.href = amUrl || '#';
    }

    // 1. Two-layer Dependencies
    const depsBox = $('pluginInstallDepsBox');
    depsBox.replaceChildren();
    const depItems = (sess.dependencies && sess.dependencies.items) || [];
    const problemDeps = depItems.filter((d) => d.status === 'missing_inc' || d.status === 'missing_runtime_plugin');
    if (depItems.length > 0) {
      depsBox.hidden = false;
      for (const dep of problemDeps) {
        const row = document.createElement('div');
        row.className = `install-dep-row ${dep.status === 'missing_inc' ? 'bad' : 'warn'}`;
        const msgSpan = document.createElement('span');
        msgSpan.textContent = dep.message;
        row.appendChild(msgSpan);
        if (sess.sourceMeta && sess.sourceMeta.url) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ghost small-btn';
          btn.textContent = '暫存目前網址，先安裝依賴';
          btn.addEventListener('click', () => {
            installState.pendingResumeUrl = sess.sourceMeta.url;
            discardInstallSessionSilent();
            $('pluginInstallUrl').value = '';
            installShowError('');
            updateInstallResumeBar();
            setInstallStep(1);
            $('pluginInstallUrl').focus();
          });
          row.appendChild(btn);
        }
        depsBox.appendChild(row);
      }
      const okDeps = depItems.filter((d) => d.status === 'ok' || d.status === 'optional_missing' || d.status === 'optional_missing_runtime');
      if (okDeps.length > 0) {
        const badgeRow = document.createElement('div');
        badgeRow.className = 'row wrap';
        const label = document.createElement('span');
        label.className = 'muted small';
        label.textContent = '偵測到的依賴：';
        badgeRow.appendChild(label);
        const optionalMissingNames = [];
        for (const d of okDeps) {
          const b = document.createElement('span');
          const isOpt = d.required === false || Boolean(d.optionalReason);
          if (d.status === 'ok') {
            b.className = 'badge ok';
            const srcTxt = d.source === 'staged' ? '本次附帶' : '已安裝';
            b.textContent = isOpt ? `${d.name}（可選・${srcTxt}）` : `${d.name}（${srcTxt}）`;
          } else {
            b.className = 'badge muted';
            b.textContent = `${d.name}（可選・非必要）`;
            optionalMissingNames.push(d.name);
          }
          if (d.message) b.title = d.message;
          badgeRow.appendChild(b);
        }
        depsBox.appendChild(badgeRow);
        if (optionalMissingNames.length > 0) {
          const optNote = document.createElement('p');
          optNote.className = 'muted small';
          optNote.textContent = `可選依賴（非必要）：${optionalMissingNames.join('、')} — 原始碼標記為 #undef REQUIRE_PLUGIN 或 #tryinclude，未安裝不影響使用。`;
          depsBox.appendChild(optNote);
        }
      }
    } else {
      depsBox.hidden = true;
    }

    // 2. .inc Impact Warning
    const impactBox = $('pluginInstallImpactBox');
    impactBox.replaceChildren();
    const affected = (sess.incImpact && sess.incImpact.affectedPlugins) || [];
    if (affected.length > 0) {
      impactBox.hidden = false;
      const p = document.createElement('p');
      const incList = (sess.incImpact.changedIncs || []).map((c) => c.baseName).join('、');
      p.textContent = `本次更新會修改標頭檔（${incList}），目前共有 ${affected.length} 個既有插件引用此依賴，部署完成後建議一併重新編譯：`;
      impactBox.appendChild(p);
      const listLine = document.createElement('div');
      listLine.className = 'row wrap';
      for (const ap of affected) {
        const b = document.createElement('span');
        b.className = 'badge warn';
        b.textContent = ap.pluginRel;
        b.title = (ap.reasons || []).join('；');
        listLine.appendChild(b);
      }
      impactBox.appendChild(listLine);
    } else {
      impactBox.hidden = true;
    }

    // 3. Files table
    const localModBox = $('pluginInstallLocalModBox');
    if (localModBox) {
      const modFiles = Array.isArray(sess.locallyModifiedFiles) ? sess.locallyModifiedFiles : [];
      if (modFiles.length > 0) {
        localModBox.hidden = false;
        localModBox.textContent = `偵測到本機原始碼曾手動修改（${modFiles.join('、')}）。覆寫前建議先點「檢視 Diff」確認自改內容（部署前系統仍會自動備份舊檔）。`;
      } else {
        localModBox.hidden = true;
        localModBox.textContent = '';
      }
    }

    const tbody = $('pluginInstallFilesBody');
    tbody.replaceChildren();
    const dirOptions = sess.targetDirOptions || [];
    for (const item of sess.items || []) {
      const tr = document.createElement('tr');

      const tdCheck = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(item.selected);
      cb.disabled = item.category === 'ignored' || installState.busy;
      cb.addEventListener('change', () => {
        updateInstallPlan([{ id: item.id, selected: cb.checked }]);
      });
      tdCheck.appendChild(cb);
      tr.appendChild(tdCheck);

      const tdSrc = document.createElement('td');
      const srcName = document.createElement('div');
      srcName.className = 'mono';
      srcName.textContent = item.sourceRel;
      tdSrc.appendChild(srcName);
      if (item.reason) {
        const r = document.createElement('div');
        r.className = 'muted small';
        r.textContent = item.reason;
        tdSrc.appendChild(r);
      }
      tr.appendChild(tdSrc);

      const tdTarget = document.createElement('td');
      if (item.category === 'ignored') {
        const dash = document.createElement('span');
        dash.className = 'muted small';
        dash.textContent = '—';
        tdTarget.appendChild(dash);
      } else if (item.status === 'needs_target' || item.category === 'companion') {
        const currentDir = item.targetRel ? item.targetRel.slice(0, item.targetRel.lastIndexOf('/')) : '';
        const sel = document.createElement('select');
        sel.disabled = installState.busy;
        if (!currentDir) {
          const opt0 = document.createElement('option');
          opt0.value = '';
          opt0.textContent = '請選擇目標目錄…';
          sel.appendChild(opt0);
        }
        const knownDirs = new Set(dirOptions.map((o) => o.value));
        if (currentDir && !knownDirs.has(currentDir)) {
          const customOpt = document.createElement('option');
          customOpt.value = currentDir;
          customOpt.textContent = currentDir;
          sel.appendChild(customOpt);
        }
        for (const o of dirOptions) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          sel.appendChild(opt);
        }
        sel.value = currentDir;
        sel.addEventListener('change', () => {
          if (!sel.value) return;
          updateInstallPlan([{ id: item.id, targetDir: sel.value, selected: true }]);
        });
        tdTarget.appendChild(sel);
        if (item.targetRel) {
          const sub = document.createElement('div');
          sub.className = 'muted small mono';
          sub.textContent = item.targetRel;
          tdTarget.appendChild(sub);
        }
      } else {
        const tgt = document.createElement('span');
        tgt.className = 'mono small';
        tgt.textContent = item.targetRel || '—';
        tdTarget.appendChild(tgt);
      }
      tr.appendChild(tdTarget);

      const tdStatus = document.createElement('td');
      const [label, kind] = statusBadgeInfo(item.status);
      const badge = document.createElement('span');
      badge.className = `badge ${kind}`;
      badge.textContent = label;
      tdStatus.appendChild(badge);
      if (item.locallyModified) {
        const modBadge = document.createElement('span');
        modBadge.className = 'badge warn';
        modBadge.textContent = '本機已自改';
        modBadge.title = '此檔案與上次透過面板部署的原版內容不同';
        tdStatus.appendChild(modBadge);
      }
      tr.appendChild(tdStatus);

      const tdDiff = document.createElement('td');
      if (item.hasDiff) {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'ghost small-btn';
        diffBtn.textContent = '檢視 Diff';
        diffBtn.addEventListener('click', () => loadInstallItemDiff(item.id));
        tdDiff.appendChild(diffBtn);
      } else {
        const dash = document.createElement('span');
        dash.className = 'muted small';
        dash.textContent = '—';
        tdDiff.appendChild(dash);
      }
      tr.appendChild(tdDiff);

      tbody.appendChild(tr);
    }

    // 4. Dry-run compile results
    const compBox = $('pluginInstallCompileBox');
    const compList = $('pluginInstallCompileList');
    compList.replaceChildren();
    const compiles = sess.compileResults || [];
    compBox.hidden = compiles.length === 0;
    for (const c of compiles) {
      const card = document.createElement('div');
      card.className = 'install-compile-item';
      const head = document.createElement('div');
      head.className = 'row wrap';
      const b = document.createElement('span');
      b.className = c.ok ? 'badge ok' : 'badge bad';
      b.textContent = c.ok ? '編譯成功' : '編譯失敗';
      const name = document.createElement('strong');
      name.className = 'mono small';
      name.textContent = `${c.sourceRel} → ${c.smxName}`;
      head.append(b, name);
      card.appendChild(head);
      if (c.output) {
        const pre = document.createElement('pre');
        pre.className = 'terminal';
        pre.textContent = c.output;
        card.appendChild(pre);
      }
      compList.appendChild(card);
    }

    // 5. Block reasons & Apply button
    const items = sess.items || [];
    const activeItems = items.filter((it) => it.category !== 'ignored');
    const allIdentical = activeItems.length > 0 && activeItems.every((it) => it.status === 'identical');
    const hasSp = items.some((it) => it.category === 'sp');

    const blockBanner = $('pluginInstallBlockBanner');
    const reasons = sess.deployBlockReasons || [];
    if (allIdentical && hasSp) {
      blockBanner.hidden = false;
      blockBanner.className = 'banner ok';
      blockBanner.textContent = '所有檔案內容皆與本機完全相同，無需重新部署。點擊「檢查完成」即可更新上次檢查時間。';
    } else if (reasons.length > 0) {
      blockBanner.hidden = false;
      blockBanner.className = 'banner';
      blockBanner.textContent = reasons.join('；');
    } else {
      blockBanner.hidden = true;
      blockBanner.className = 'banner';
      blockBanner.textContent = '';
    }
    const applyBtn = $('pluginInstallApplyBtn');
    applyBtn.hidden = Boolean(allIdentical && hasSp);
    applyBtn.disabled = !sess.canDeploy || installState.busy;
    const ackBtn = $('pluginInstallAckBtn');
    if (ackBtn) {
      ackBtn.hidden = !hasSp;
      ackBtn.disabled = !hasSp || installState.busy;
      ackBtn.className = allIdentical ? 'primary' : 'ghost';
      ackBtn.textContent = allIdentical ? '檢查完成（無需部署）' : '略過此版更新';
      ackBtn.title = allIdentical
        ? '檔案皆與本機相同，不需部署，直接記錄本次檢查時間'
        : '已比對過源碼並保留本機修改，在原作者推出更新版本前不再提示有更新';
    }
  }

  async function runInstallStageUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) {
      installShowError('請輸入 GitHub 或 AlliedModders 網址。');
      return;
    }
    installState.busy = true;
    setInstallAmGuide('');
    installShowError('');
    const btn = $('pluginInstallFetchBtn');
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '擷取與試編譯中…';
    try {
      const data = await api('/api/plugins/install/stage-url', { method: 'POST', body: { url } });
      installState.busy = false;
      renderInstallSession(data);
      setInstallStep(2);
    } catch (err) {
      if (err && err.code === 'CLOUDFLARE_BLOCKED') {
        const targetUrl = (err.details && err.details.sourceUrl) || url;
        setInstallAmGuide(targetUrl);
        installShowError('');
      } else {
        installShowError(err.message, err.details && err.details.githubLinks);
      }
    } finally {
      installState.busy = false;
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const str = String(reader.result || '');
        const idx = str.indexOf(',');
        resolve(idx >= 0 ? str.slice(idx + 1) : str);
      };
      reader.onerror = () => reject(new Error(`無法讀取檔案 ${file.name}`));
      reader.readAsDataURL(file);
    });
  }

  async function runInstallStageUpload(overrideFiles) {
    const input = $('pluginInstallUploadInput');
    const fileList = Array.isArray(overrideFiles)
      ? overrideFiles
      : (input && input.files ? Array.from(input.files) : []);
    if (fileList.length === 0) {
      installShowError('請先選擇要上傳的檔案或 .zip。');
      return;
    }
    if (installState.busy) return;
    installState.busy = true;
    installShowError('');
    const btn = $('pluginInstallUploadBtn');
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '上傳與試編譯中…';
    try {
      const files = [];
      for (const f of fileList) {
        const base64 = await readFileAsBase64(f);
        files.push({ name: f.name, base64 });
      }
      const body = { files };
      if (installState.guidedSourceUrl) body.sourceUrl = installState.guidedSourceUrl;
      const data = await api('/api/plugins/install/stage-upload', { method: 'POST', body });
      installState.busy = false;
      setInstallAmGuide('');
      if (input) input.value = '';
      renderInstallSession(data);
      setInstallStep(2);
    } catch (err) {
      installShowError(err.message);
    } finally {
      installState.busy = false;
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  async function addFilesToInstallSession(fileList) {
    if (!installState.session || installState.busy) return;
    const list = Array.isArray(fileList) ? fileList : [];
    if (list.length === 0) return;
    installState.busy = true;
    const btn = $('pluginInstallAddFilesBtn');
    const txt = $('pluginInstallAddDropText');
    const prevBtnText = btn ? btn.textContent : '';
    const prevHintText = txt ? txt.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '合併與試編譯中…';
    }
    if (txt) txt.textContent = `正在加入 ${list.length} 個檔案並重新試編譯…`;
    $('pluginInstallApplyBtn').disabled = true;
    try {
      const files = [];
      for (const f of list) {
        const base64 = await readFileAsBase64(f);
        files.push({ name: f.name, base64 });
      }
      const data = await api('/api/plugins/install/add-files', {
        method: 'POST',
        body: { sessionId: installState.session.sessionId, files },
      });
      installState.busy = false;
      renderInstallSession(data);
      toast(`已加入 ${list.length} 個檔案並重新試編譯。`, 'ok');
    } catch (err) {
      toast(err.message || '加入檔案失敗', 'bad');
    } finally {
      installState.busy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevBtnText;
      }
      if (txt) txt.textContent = prevHintText;
      const addInput = $('pluginInstallAddFilesInput');
      if (addInput) addInput.value = '';
      if (installState.session) renderInstallSession(installState.session);
    }
  }

  async function updateInstallPlan(updates) {
    if (!installState.session || installState.busy) return;
    installState.busy = true;
    $('pluginInstallApplyBtn').disabled = true;
    try {
      const data = await api('/api/plugins/install/update-plan', {
        method: 'POST',
        body: { sessionId: installState.session.sessionId, updates },
      });
      renderInstallSession(data);
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      installState.busy = false;
      if (installState.session) renderInstallSession(installState.session);
    }
  }

  function getSelectedDiffAlgo() {
    const sel = $('pluginInstallDiffAlgo');
    if (sel && sel.value) return sel.value;
    try {
      const saved = localStorage.getItem('l4d2_diff_algo');
      if (saved === 'myers' || saved === 'patience' || saved === 'lcs') return saved;
    } catch {
      // ignore storage errors
    }
    return 'myers';
  }

  async function loadInstallItemDiff(itemId) {
    if (!installState.session) return;
    installState.diffItemId = itemId;
    const algo = getSelectedDiffAlgo();
    const sel = $('pluginInstallDiffAlgo');
    if (sel && sel.value !== algo) sel.value = algo;
    try {
      const data = await api('/api/plugins/install/diff', {
        method: 'POST',
        body: { sessionId: installState.session.sessionId, itemId, algorithm: algo },
      });
      $('pluginInstallDiffTitle').textContent = `檔案差異：${data.targetRel || ''}`;
      const body = $('pluginInstallDiffBody');
      body.replaceChildren();
      const diff = data.diff || {};
      if (diff.tooLarge) {
        const div = document.createElement('div');
        div.className = 'skip';
        div.textContent = '檔案過大，無法顯示行級差異。';
        body.appendChild(div);
      } else if (!diff.changed || !Array.isArray(diff.lines) || diff.lines.length === 0) {
        const div = document.createElement('div');
        div.className = 'skip';
        div.textContent = diff.lineEndingOnly ? '檔案內容完全相同（僅換行格式 CRLF／LF 不同）。' : '檔案內容沒有差異。';
        body.appendChild(div);
      } else {
        for (const line of diff.lines) {
          const div = document.createElement('div');
          div.className = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : line.type === 'skip' ? 'skip' : '';
          const prefix = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : line.type === 'ctx' ? '  ' : '';
          div.textContent = `${prefix}${line.text}`;
          body.appendChild(div);
        }
      }
      $('pluginInstallDiffBox').hidden = false;
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function acknowledgeInstallSession() {
    if (!installState.session || installState.busy) return;
    installState.busy = true;
    const btn = $('pluginInstallAckBtn');
    const prevText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '記錄中…';
    }
    $('pluginInstallApplyBtn').disabled = true;
    try {
      await api('/api/plugins/install/acknowledge', {
        method: 'POST',
        body: { sessionId: installState.session.sessionId },
      });
      installState.session = null;
      const dlg = $('pluginInstallDialog');
      if (dlg && dlg.open) dlg.close();
      const wasIdentical = btn && btn.classList.contains('primary');
      toast(wasIdentical ? '已完成檢查並更新上次檢查時間（無需部署）。' : '已略過此版更新並保留本機修改，原作者推出更新版本時將再次提示。', 'ok');
      loadPlugins().catch(() => {});
    } catch (err) {
      toast(err.message || '記錄略過狀態失敗', 'bad');
    } finally {
      installState.busy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevText;
      }
      if (installState.session) renderInstallSession(installState.session);
    }
  }

  async function applyInstallSession() {
    if (!installState.session || installState.busy) return;
    installState.busy = true;
    const btn = $('pluginInstallApplyBtn');
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '備份與部署中…';
    try {
      const result = await api('/api/plugins/install/apply', {
        method: 'POST',
        body: { sessionId: installState.session.sessionId },
      });
      installState.session = null;
      renderInstallDone(result);
      setInstallStep(3);
      toast('插件已部署完成。', 'ok');
      loadPlugins().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      installState.busy = false;
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  function renderInstallDone(result) {
    const deployed = result.deployedPlugins || [];
    const written = result.filesWritten || [];
    const backupsCount = (result.backupsCreated || []).length;
    $('pluginInstallDoneBanner').textContent = deployed.length > 0
      ? `已成功編譯並部署 ${deployed.join('、')}（共寫入 ${written.length} 個檔案，建立 ${backupsCount} 份備份）。`
      : `已成功寫入 ${written.length} 個檔案（建立 ${backupsCount} 份備份）。`;

    const details = $('pluginInstallDoneDetails');
    details.replaceChildren();
    if ((result.gamedataUpdated || []).length > 0) {
      const p = document.createElement('p');
      p.className = 'banner warn';
      p.textContent = `本次更新包含 gamedata（${result.gamedataUpdated.join('、')}），部分插件可能需要換圖或重啟伺服器才會完全套用新簽章。`;
      details.appendChild(p);
    }
    for (const r of result.reloadResults || []) {
      const p = document.createElement('p');
      p.className = 'muted small';
      p.textContent = r.ok
        ? `RCON ${r.action} ${r.plugin}：成功`
        : `RCON ${r.action} ${r.plugin}：略過（${r.error}）`;
      details.appendChild(p);
    }

    const recompBox = $('pluginInstallRecompileBox');
    const recompList = $('pluginInstallRecompileList');
    const recompRes = $('pluginInstallRecompileResults');
    recompList.replaceChildren();
    recompRes.replaceChildren();
    recompRes.hidden = true;
    const affected = result.affectedPlugins || [];
    recompBox.hidden = affected.length === 0;
    for (const ap of affected) {
      const row = document.createElement('label');
      row.className = 'install-recompile-row';
      const left = document.createElement('span');
      left.className = 'row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.dataset.recompilePlugin = ap.pluginRel;
      const name = document.createElement('span');
      name.className = 'mono small';
      name.textContent = ap.pluginRel;
      left.append(cb, name);
      const reason = document.createElement('span');
      reason.className = 'muted small';
      reason.textContent = (ap.reasons || []).join('；');
      row.append(left, reason);
      recompList.appendChild(row);
    }
    updateInstallResumeBar();
  }

  async function runRecompileAffected() {
    const boxes = Array.from(document.querySelectorAll('#pluginInstallRecompileList input[type="checkbox"]:checked'));
    const targets = boxes.map((b) => b.dataset.recompilePlugin).filter(Boolean);
    if (targets.length === 0) {
      toast('請至少勾選一個要重新編譯的插件。', 'warn');
      return;
    }
    const btn = $('pluginInstallRecompileBtn');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '重新編譯中…';
    try {
      const data = await api('/api/plugins/recompile-batch', { method: 'POST', body: { plugins: targets } });
      const out = $('pluginInstallRecompileResults');
      out.replaceChildren();
      out.hidden = false;
      for (const r of data.results || []) {
        const item = document.createElement('div');
        item.className = 'install-compile-item';
        const head = document.createElement('div');
        head.className = 'row wrap';
        const badge = document.createElement('span');
        badge.className = r.ok ? 'badge ok' : 'badge bad';
        badge.textContent = r.ok ? '已重編並部署' : '編譯失敗（保留原檔）';
        const title = document.createElement('strong');
        title.className = 'mono small';
        title.textContent = r.plugin;
        head.append(badge, title);
        item.appendChild(head);
        if (r.error || r.output) {
          const pre = document.createElement('pre');
          pre.className = 'terminal';
          pre.textContent = [r.error, r.output].filter(Boolean).join('\n');
          item.appendChild(pre);
        }
        out.appendChild(item);
      }
      loadPlugins().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  function resumeOriginalInstall() {
    const url = installState.pendingResumeUrl;
    if (!url) return;
    installState.pendingResumeUrl = '';
    updateInstallResumeBar();
    $('pluginInstallUrl').value = url;
    setInstallStep(1);
    runInstallStageUrl(url);
  }

  if ($('pluginInstallOpenBtn')) {
    $('pluginInstallOpenBtn').addEventListener('click', () => openPluginInstallDialog(''));
  }
  let pluginSourceLinkTarget = '';

  function openPluginSourceLinkDialog(pluginRel, prefillUrl = '') {
    pluginSourceLinkTarget = pluginRel;
    $('pluginSourceLinkFile').textContent = pluginRel;
    $('pluginSourceLinkInput').value = prefillUrl || '';
    $('pluginSourceLinkError').hidden = true;
    $('pluginSourceLinkError').textContent = '';
    const dlg = $('pluginSourceLinkDialog');
    if (dlg && !dlg.open) dlg.showModal();
  }

  async function linkPluginSourceDirect(pluginRel, url) {
    try {
      const res = await api('/api/plugins/sources/link', { method: 'POST', body: { plugin: pluginRel, url } });
      state.pluginSources = state.pluginSources || {};
      state.pluginSources[pluginRel] = res.entry;
      renderPlugins();
      if (state.pluginInfo && state.pluginInfo.plugin === pluginRel) renderPluginInfo(state.pluginInfo);
      toast('已連結插件更新來源。', 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function unlinkPluginSource(pluginRel) {
    try {
      await api('/api/plugins/sources/unlink', { method: 'POST', body: { plugin: pluginRel } });
      if (state.pluginSources) delete state.pluginSources[pluginRel];
      renderPlugins();
      if (state.pluginInfo && state.pluginInfo.plugin === pluginRel) renderPluginInfo(state.pluginInfo);
      toast('已解除插件更新來源連結。', 'ok');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  async function checkAllPluginUpdates() {
    if (!canEditFiles()) return;
    const btn = $('pluginCheckUpdatesBtn');
    if (!btn || btn.disabled) return;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '檢查更新中…';
    try {
      const res = await api('/api/plugins/sources/check', { method: 'POST', body: {} });
      state.pluginSources = res.sources || {};
      state.pluginCatalogMatches = res.catalogMatches || {};
      if (Array.isArray(res.sourceRepos)) state.pluginSourceRepos = res.sourceRepos;
      renderPlugins();
      if (state.pluginInfo) renderPluginInfo(state.pluginInfo);
      if (res.checked === 0) {
        toast('目前尚未連結任何插件更新來源或啟用更新來源庫，請先於「更新來源庫」或插件「基本資訊」設定。', 'warn');
      } else if (res.updatesAvailable > 0) {
        toast(`已檢查 ${res.checked} 個插件，發現 ${res.updatesAvailable} 個可用更新。`, 'warn');
      } else if (res.errors > 0) {
        toast(`已檢查 ${res.checked} 個插件，其中 ${res.errors} 個檢查失敗。`, 'warn');
      } else {
        toast(`已檢查 ${res.checked} 個插件，目前皆為最新版本。`, 'ok');
      }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  if ($('pluginCheckUpdatesBtn')) {
    $('pluginCheckUpdatesBtn').addEventListener('click', checkAllPluginUpdates);
  }

  document.querySelectorAll('[data-plugin-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-plugin-sort');
      if (!key) return;
      if (pluginSortState.key === key) {
        pluginSortState.dir = pluginSortState.dir === 'asc' ? 'desc' : 'asc';
      } else {
        pluginSortState.key = key;
        pluginSortState.dir = (key === 'sourceMtime' || key === 'checkedAt') ? 'desc' : 'asc';
      }
      renderPlugins();
    });
  });

  function renderSourceReposList() {
    const listEl = $('pluginSourceReposList');
    const emptyEl = $('pluginSourceReposEmpty');
    if (!listEl || !emptyEl) return;
    listEl.replaceChildren();
    const repos = Array.isArray(state.pluginSourceRepos) ? state.pluginSourceRepos : [];
    emptyEl.hidden = repos.length > 0;
    for (const r of repos) {
      const row = document.createElement('div');
      row.className = 'source-repo-row';

      const meta = document.createElement('div');
      meta.className = 'source-repo-meta';
      const titleLine = document.createElement('div');
      titleLine.className = 'row wrap';
      const link = document.createElement('a');
      link.href = r.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const isAuthor = r.kind === 'github_author';
      link.textContent = isAuthor ? r.owner : `${r.owner}/${r.repo}${r.subpath ? `/${r.subpath}` : ''}`;
      const typeBadge = document.createElement('span');
      typeBadge.className = 'badge';
      typeBadge.textContent = isAuthor ? '作者帳號' : '專案';
      const badge = document.createElement('span');
      badge.className = r.enabled ? 'badge ok' : 'badge';
      badge.textContent = r.enabled ? '已啟用' : '已停用';
      titleLine.append(link, typeBadge, badge);
      if (r.note) {
        const noteSpan = document.createElement('span');
        noteSpan.className = 'muted small';
        noteSpan.textContent = r.note;
        titleLine.appendChild(noteSpan);
      }
      const subLine = document.createElement('div');
      subLine.className = 'muted small';
      const parts = [];
      if (r.ref) parts.push(`分支：${r.ref}`);
      if (isAuthor && typeof r.repoCount === 'number') parts.push(`共 ${r.repoCount} 個公開專案`);
      if (typeof r.pluginCount === 'number') parts.push(`已索引 ${r.pluginCount} 個 .sp`);
      if (r.lastIndexedAt) parts.push(`上次索引：${formatTime(r.lastIndexedAt)}`);
      if (r.lastError) parts.push(`錯誤：${r.lastError}`);
      subLine.textContent = parts.length > 0 ? parts.join(' · ') : '尚未索引（請點「檢查插件更新」）';
      meta.append(titleLine, subLine);

      const actions = document.createElement('div');
      actions.className = 'row wrap';
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'ghost small-btn';
      toggleBtn.textContent = r.enabled ? '停用' : '啟用';
      toggleBtn.addEventListener('click', async () => {
        try {
          await api(`/api/plugins/source-repos/${encodeURIComponent(r.id)}`, {
            method: 'PATCH',
            body: { enabled: !r.enabled },
          });
          await refreshSourceRepos();
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ghost small-btn';
      delBtn.textContent = '刪除';
      delBtn.addEventListener('click', async () => {
        try {
          await api(`/api/plugins/source-repos/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
          await refreshSourceRepos();
          toast('已移除更新來源庫。', 'ok');
        } catch (err) {
          toast(err.message, 'bad');
        }
      });
      actions.append(toggleBtn, delBtn);
      row.append(meta, actions);
      listEl.appendChild(row);
    }
  }

  async function refreshSourceRepos() {
    if (!canEditFiles()) return;
    const data = await api('/api/plugins/source-repos');
    state.pluginSourceRepos = data.repos || [];
    renderSourceReposList();
  }

  async function openSourceReposDialog() {
    if (!canEditFiles()) return;
    $('pluginSourceRepoError').hidden = true;
    $('pluginSourceRepoUrl').value = '';
    $('pluginSourceRepoNote').value = '';
    const dlg = $('pluginSourceReposDialog');
    if (dlg && !dlg.open) dlg.showModal();
    try {
      await refreshSourceRepos();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  if ($('pluginSourceReposBtn')) {
    $('pluginSourceReposBtn').addEventListener('click', openSourceReposDialog);
  }
  if ($('pluginSourceReposClose')) {
    $('pluginSourceReposClose').addEventListener('click', () => $('pluginSourceReposDialog').close());
  }
  if ($('pluginSourceRepoAddForm')) {
    $('pluginSourceRepoAddForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles()) return;
      const errEl = $('pluginSourceRepoError');
      errEl.hidden = true;
      const url = $('pluginSourceRepoUrl').value.trim();
      const note = $('pluginSourceRepoNote').value.trim();
      const btn = $('pluginSourceRepoAddBtn');
      btn.disabled = true;
      try {
        await api('/api/plugins/source-repos', { method: 'POST', body: { url, note } });
        $('pluginSourceRepoUrl').value = '';
        $('pluginSourceRepoNote').value = '';
        await refreshSourceRepos();
        toast('已加入更新來源庫。', 'ok');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
  }

  if ($('pluginUpdateFilter')) {
    $('pluginUpdateFilter').addEventListener('change', renderPlugins);
  }
  if ($('pluginSourceLinkCancel')) {
    $('pluginSourceLinkCancel').addEventListener('click', () => $('pluginSourceLinkDialog').close());
  }
  if ($('pluginSourceLinkForm')) {
    $('pluginSourceLinkForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('pluginSourceLinkError');
      errEl.hidden = true;
      const submitBtn = $('pluginSourceLinkSubmit');
      submitBtn.disabled = true;
      try {
        const url = $('pluginSourceLinkInput').value.trim();
        const res = await api('/api/plugins/sources/link', {
          method: 'POST',
          body: { plugin: pluginSourceLinkTarget, url },
        });
        state.pluginSources = state.pluginSources || {};
        state.pluginSources[pluginSourceLinkTarget] = res.entry;
        $('pluginSourceLinkDialog').close();
        renderPlugins();
        if (state.pluginInfo && state.pluginInfo.plugin === pluginSourceLinkTarget) {
          renderPluginInfo(state.pluginInfo);
        }
        toast('已連結插件更新來源。', 'ok');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    });
  }

  if ($('pluginUpdateFromSourceBtn')) {
    $('pluginUpdateFromSourceBtn').addEventListener('click', () => {
      if (!canEditFiles()) return;
      const linked = state.pluginSources && state.pluginSources[state.selectedPlugin];
      if (linked && linked.url) {
        openPluginInstallDialog(linked.url);
        runInstallStageUrl(linked.url);
        return;
      }
      const catMatch = state.pluginCatalogMatches && state.pluginCatalogMatches[state.selectedPlugin];
      if (catMatch && catMatch.installUrl) {
        openPluginInstallDialog(catMatch.installUrl);
        runInstallStageUrl(catMatch.installUrl);
        return;
      }
      const item = (state.plugins || []).find((p) => p.binaryName === state.selectedPlugin);
      const candidateUrl = (item && item.info && item.info.url)
        || (state.pluginInfo && state.pluginInfo.info && state.pluginInfo.info.url)
        || '';
      const url = typeof candidateUrl === 'string' && /^https?:\/\/(github\.com|forums\.alliedmods\.net)\//i.test(candidateUrl)
        ? candidateUrl.replace(/^http:\/\//i, 'https://')
        : '';
      openPluginInstallDialog(url);
    });
  }
  if ($('pluginInstallUrlForm')) {
    $('pluginInstallUrlForm').addEventListener('submit', (e) => {
      e.preventDefault();
      runInstallStageUrl($('pluginInstallUrl').value);
    });
  }
  if ($('pluginInstallUploadBtn')) {
    $('pluginInstallUploadBtn').addEventListener('click', () => runInstallStageUpload());
  }
  if ($('pluginInstallAmDismissBtn')) {
    $('pluginInstallAmDismissBtn').addEventListener('click', () => setInstallAmGuide(''));
  }
  if ($('pluginInstallUploadInput')) {
    $('pluginInstallUploadInput').addEventListener('change', () => {
      const input = $('pluginInstallUploadInput');
      if (installState.guidedSourceUrl && input && input.files && input.files.length > 0) {
        runInstallStageUpload(Array.from(input.files));
      }
    });
  }
  if ($('pluginInstallDropZone')) {
    const dz = $('pluginInstallDropZone');
    let dragDepth = 0;
    dz.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth += 1;
      dz.classList.add('is-dragover');
    });
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    dz.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dz.classList.remove('is-dragover');
    });
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      dz.classList.remove('is-dragover');
      const dropped = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (dropped.length > 0) runInstallStageUpload(dropped);
    });
  }
  if ($('pluginInstallAddFilesBtn') && $('pluginInstallAddFilesInput')) {
    $('pluginInstallAddFilesBtn').addEventListener('click', () => {
      $('pluginInstallAddFilesInput').click();
    });
    $('pluginInstallAddFilesInput').addEventListener('change', () => {
      const input = $('pluginInstallAddFilesInput');
      if (input && input.files && input.files.length > 0) {
        addFilesToInstallSession(Array.from(input.files));
      }
    });
  }
  if ($('pluginInstallStep2DropZone')) {
    const dz2 = $('pluginInstallStep2DropZone');
    let dragDepth2 = 0;
    dz2.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth2 += 1;
      dz2.classList.add('is-dragover');
    });
    dz2.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    dz2.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragDepth2 = Math.max(0, dragDepth2 - 1);
      if (dragDepth2 === 0) dz2.classList.remove('is-dragover');
    });
    dz2.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth2 = 0;
      dz2.classList.remove('is-dragover');
      const dropped = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
      if (dropped.length > 0) addFilesToInstallSession(dropped);
    });
  }
  if ($('pluginInstallBackBtn')) {
    $('pluginInstallBackBtn').addEventListener('click', () => {
      discardInstallSessionSilent();
      $('pluginInstallDiffBox').hidden = true;
      setInstallStep(1);
    });
  }
  if ($('pluginInstallDiffAlgo')) {
    try {
      const saved = localStorage.getItem('l4d2_diff_algo');
      if (saved === 'myers' || saved === 'patience' || saved === 'lcs') {
        $('pluginInstallDiffAlgo').value = saved;
      }
    } catch {
      // ignore storage errors
    }
    $('pluginInstallDiffAlgo').addEventListener('change', () => {
      const val = $('pluginInstallDiffAlgo').value;
      try { localStorage.setItem('l4d2_diff_algo', val); } catch {}
      if (installState.session && installState.diffItemId && !$('pluginInstallDiffBox').hidden) {
        loadInstallItemDiff(installState.diffItemId);
      }
    });
  }
  if ($('pluginInstallDiffCloseBtn')) {
    $('pluginInstallDiffCloseBtn').addEventListener('click', () => {
      installState.diffItemId = '';
      $('pluginInstallDiffBox').hidden = true;
    });
  }
  if ($('pluginInstallApplyBtn')) {
    $('pluginInstallApplyBtn').addEventListener('click', applyInstallSession);
  }
  if ($('pluginInstallAckBtn')) {
    $('pluginInstallAckBtn').addEventListener('click', acknowledgeInstallSession);
  }
  if ($('pluginInstallRecompileBtn')) {
    $('pluginInstallRecompileBtn').addEventListener('click', runRecompileAffected);
  }
  if ($('pluginInstallResumeBtn')) {
    $('pluginInstallResumeBtn').addEventListener('click', resumeOriginalInstall);
  }
  if ($('pluginInstallDoneResumeBtn')) {
    $('pluginInstallDoneResumeBtn').addEventListener('click', resumeOriginalInstall);
  }
  if ($('pluginInstallResumeClearBtn')) {
    $('pluginInstallResumeClearBtn').addEventListener('click', () => {
      installState.pendingResumeUrl = '';
      updateInstallResumeBar();
    });
  }
  for (const closeId of ['pluginInstallCloseBtn', 'pluginInstallCancelBtn', 'pluginInstallDoneCloseBtn']) {
    if ($(closeId)) {
      $(closeId).addEventListener('click', () => {
        discardInstallSessionSilent();
        $('pluginInstallDialog').close();
      });
    }
  }


  // --- Server Portable Snapshot Backup & Restore (Phase 1) ---
  const serverBackupState = {
    pendingTarget: null,
    missingWorkshop: [],
    downloadingWorkshop: false,
  };

  function formatBytesCompact(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function renderMissingWorkshopCard(items) {
    const card = $('serverBackupWorkshopCard');
    const summary = $('serverBackupWorkshopSummary');
    const list = $('serverBackupWorkshopList');
    const prog = $('serverBackupWorkshopProgress');
    if (!card || !summary || !list) return;
    serverBackupState.missingWorkshop = Array.isArray(items) ? items : [];
    if (serverBackupState.missingWorkshop.length === 0) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    summary.textContent = `伺服器檔案已還原完成！此備份記錄了 ${serverBackupState.missingWorkshop.length} 張本機尚未下載的 Steam 工作坊地圖，點擊下方按鈕即可透過本機 steamcmd 依序補下載。`;
    if (prog) prog.textContent = '';
    list.replaceChildren();
    for (const w of serverBackupState.missingWorkshop) {
      const row = document.createElement('div');
      row.className = 'muted small';
      row.textContent = `• ${w.title || w.file}（ID: ${w.publishedfileid}，原狀態：${w.enabled === false ? '停用' : '啟用'}）`;
      list.appendChild(row);
    }
  }

  function openServerBackupRestoreDialog(preview) {
    serverBackupState.pendingTarget = {
      id: preview.id || '',
      importId: preview.importId || '',
    };
    const mf = preview.manifest || {};
    const parts = [
      `來源：${preview.id || preview.fileName || '匯入檔'}（${formatBytesCompact(preview.size)}）`,
      `建立時間：${formatTime(mf.createdAt)}`,
      `內含 ${mf.gameFileCount || 0} 個遊戲客製檔`,
      `${(mf.workshopItems || []).length} 張工作坊清單（本機缺少 ${(preview.missingWorkshopItems || []).length} 張）`,
    ];
    if (mf.note) parts.push(`備註：${mf.note}`);
    $('serverBackupRestoreSummary').textContent = parts.join(' · ');

    const warn = $('serverBackupRestoreWarn');
    const warns = [];
    if (preview.serverRunning) warns.push('伺服器目前正在運行中，請先回到「總覽」停止伺服器後再還原。');
    if (!preview.gameDirExists) warns.push('目前尚未偵測到 left4dead2 目錄，建議先用 SteamCMD 安裝 L4D2 伺服器本體再還原覆蓋。');
    if (warns.length > 0) {
      warn.hidden = false;
      warn.textContent = warns.join(' ');
    } else {
      warn.hidden = true;
      warn.textContent = '';
    }
    $('serverBackupRestoreLaunch').checked = Boolean(mf.includesLaunch);
    $('serverBackupRestoreLaunch').disabled = !mf.includesLaunch;
    $('serverBackupRestorePwd').value = '';
    $('serverBackupRestoreError').hidden = true;
    $('serverBackupRestoreSubmit').disabled = Boolean(preview.serverRunning);
    const dlg = $('serverBackupRestoreDialog');
    if (dlg && !dlg.open) dlg.showModal();
  }

  async function loadServerBackups() {
    if (!canEditFiles()) return;
    try {
      const data = await api('/api/server-backups');
      const est = data.estimate || {};
      const estEl = $('serverBackupEstimate');
      if (estEl) {
        const wsTxt = est.workshopCount > 0
          ? `已偵測 ${est.workshopCount} 張工作坊 VPK（共 ${formatBytesCompact(est.workshopVpkBytes)}，將自動略過不打包以節省空間）`
          : '目前無工作坊 VPK';
        const custTxt = est.customVpkCount > 0
          ? `；另有 ${est.customVpkCount} 張非工作坊本地 VPK（共 ${formatBytesCompact(est.customVpkBytes)}，可選配納入）`
          : '';
        estEl.textContent = `${wsTxt}${custTxt}。`;
      }
      const rows = $('serverBackupsRows');
      const empty = $('serverBackupsEmpty');
      rows.replaceChildren();
      const items = data.items || [];
      empty.hidden = items.length > 0;
      for (const item of items) {
        const tr = document.createElement('tr');
        const tdTime = document.createElement('td');
        tdTime.textContent = formatTime(item.createdAt);

        const tdNote = document.createElement('td');
        const noteTop = document.createElement('div');
        noteTop.textContent = item.note || '（無備註）';
        const noteSub = document.createElement('div');
        noteSub.className = 'muted small';
        noteSub.textContent = item.id;
        tdNote.append(noteTop, noteSub);

        const tdFiles = document.createElement('td');
        tdFiles.textContent = `${item.gameFileCount || 0} 檔`;

        const tdWs = document.createElement('td');
        tdWs.textContent = `${item.workshopCount || 0} 張`;

        const tdSize = document.createElement('td');
        tdSize.textContent = formatBytesCompact(item.size);

        const tdAct = document.createElement('td');
        const wrap = document.createElement('div');
        wrap.className = 'plugin-row-actions';
        const dlLink = document.createElement('a');
        dlLink.className = 'btn-link ghost small-btn';
        dlLink.href = `/api/server-backups/${encodeURIComponent(item.id)}/download`;
        dlLink.textContent = '下載 .zip';
        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'ghost small-btn';
        restoreBtn.textContent = '還原';
        restoreBtn.addEventListener('click', async () => {
          try {
            const preview = await api('/api/server-backups/inspect', { method: 'POST', body: { id: item.id } });
            openServerBackupRestoreDialog(preview);
          } catch (err) {
            toast(err.message, 'bad');
          }
        });
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ghost small-btn';
        delBtn.textContent = '刪除';
        delBtn.addEventListener('click', async () => {
          try {
            await api(`/api/server-backups/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
            toast('已刪除伺服器備份檔。', 'ok');
            loadServerBackups();
          } catch (err) {
            toast(err.message, 'bad');
          }
        });
        wrap.append(dlLink, restoreBtn, delBtn);
        tdAct.appendChild(wrap);
        tr.append(tdTime, tdNote, tdFiles, tdWs, tdSize, tdAct);
        rows.appendChild(tr);
      }
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'bad');
    }
  }

  if ($('refreshServerBackups')) {
    $('refreshServerBackups').addEventListener('click', loadServerBackups);
  }
  if ($('serverBackupCreateForm')) {
    $('serverBackupCreateForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles()) return;
      const errEl = $('serverBackupError');
      errEl.hidden = true;
      const btn = $('serverBackupCreateBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '打包備份中…';
      try {
        const res = await api('/api/server-backups', {
          method: 'POST',
          body: {
            note: $('serverBackupNote').value.trim(),
            includeLaunch: Boolean($('serverBackupIncludeLaunch').checked),
            includeCustomVpks: Boolean($('serverBackupIncludeCustomVpks').checked),
          },
        });
        $('serverBackupNote').value = '';
        toast(`已建立伺服器遷移備份（${formatBytesCompact(res.backup.size)}）。`, 'ok');
        await loadServerBackups();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }
  if ($('serverBackupImportBtn') && $('serverBackupUploadInput')) {
    $('serverBackupImportBtn').addEventListener('click', () => {
      if (!canEditFiles()) return;
      $('serverBackupUploadInput').click();
    });
    $('serverBackupUploadInput').addEventListener('change', async () => {
      const input = $('serverBackupUploadInput');
      const file = input && input.files && input.files[0];
      if (!file) return;
      const btn = $('serverBackupImportBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '解析備份中…';
      try {
        const res = await fetch('/api/server-backups/upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-CSRF-Token': state.csrf || '',
            'X-Backup-Filename': encodeURIComponent(file.name),
          },
          credentials: 'same-origin',
          body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '匯入備份檔失敗');
        openServerBackupRestoreDialog(data);
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        input.value = '';
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }
  if ($('serverBackupRestoreCancel')) {
    $('serverBackupRestoreCancel').addEventListener('click', () => $('serverBackupRestoreDialog').close());
  }
  if ($('serverBackupRestoreForm')) {
    $('serverBackupRestoreForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles() || !serverBackupState.pendingTarget) return;
      const errEl = $('serverBackupRestoreError');
      errEl.hidden = true;
      const btn = $('serverBackupRestoreSubmit');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '還原中…';
      try {
        const res = await api('/api/server-backups/restore', {
          method: 'POST',
          body: {
            id: serverBackupState.pendingTarget.id || undefined,
            importId: serverBackupState.pendingTarget.importId || undefined,
            restoreLaunch: Boolean($('serverBackupRestoreLaunch').checked),
            password: $('serverBackupRestorePwd').value,
          },
        });
        $('serverBackupRestoreDialog').close();
        toast(`已還原 ${res.gameFilesRestored} 個遊戲檔案與 ${(res.panelFilesRestored || []).length} 個面板資料檔。`, 'ok');
        renderMissingWorkshopCard(res.missingWorkshopItems || []);
        loadServerBackups();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }
  if ($('serverBackupWorkshopDismiss')) {
    $('serverBackupWorkshopDismiss').addEventListener('click', () => renderMissingWorkshopCard([]));
  }
  if ($('serverBackupWorkshopRunBtn')) {
    $('serverBackupWorkshopRunBtn').addEventListener('click', async () => {
      if (!canEditFiles() || serverBackupState.downloadingWorkshop) return;
      const queue = serverBackupState.missingWorkshop.slice();
      if (queue.length === 0) return;
      serverBackupState.downloadingWorkshop = true;
      const btn = $('serverBackupWorkshopRunBtn');
      const prog = $('serverBackupWorkshopProgress');
      btn.disabled = true;
      let okCount = 0;
      let failCount = 0;
      try {
        for (let i = 0; i < queue.length; i += 1) {
          const item = queue[i];
          if (prog) prog.textContent = `正在補下載（${i + 1} / ${queue.length}）：${item.title || item.publishedfileid}…`;
          try {
            await api('/api/workshop/download', {
              method: 'POST',
              body: { input: String(item.publishedfileid), confirm: true },
            });
            for (let poll = 0; poll < 360; poll += 1) {
              await new Promise((r) => setTimeout(r, 1500));
              const st = await api('/api/workshop/job');
              const job = st && st.job;
              if (!job || job.state === 'done') {
                okCount += 1;
                const dlFile = job && job.result && job.result.file;
                if (item.enabled === false && dlFile) {
                  await api('/api/workshop/disable', { method: 'POST', body: { file: dlFile, confirm: true } }).catch(() => {});
                }
                break;
              }
              if (job.state === 'failed') {
                failCount += 1;
                break;
              }
            }
          } catch {
            failCount += 1;
          }
        }
        toast(`工作坊補下載完成：成功 ${okCount} 張${failCount ? `，失敗 ${failCount} 張` : ''}。`, failCount ? 'warn' : 'ok');
        if (failCount === 0) renderMissingWorkshopCard([]);
        loadServerBackups();
      } finally {
        serverBackupState.downloadingWorkshop = false;
        btn.disabled = false;
      }
    });
  }


  // --- SourceMod / Metamod / Extensions Platform Manager (Phase 2) ---
  const platformState = {
    status: null,
    pendingUpgrade: null,
  };

  function renderPlatformStatus(data) {
    platformState.status = data;
    const sm = data.sourcemod || {};
    const mms = data.metamod || {};
    const lc = data.lastCheck || {};
    const lcSm = lc.sourcemod || null;
    const lcMms = lc.metamod || null;

    if ($('platformSmBranch') && sm.branch) $('platformSmBranch').value = sm.branch;
    if ($('platformMmsBranch') && mms.branch) $('platformMmsBranch').value = mms.branch;

    const smBadge = $('platformSmBadge');
    if (smBadge) {
      if (!sm.installed) { smBadge.className = 'badge warn'; smBadge.textContent = '未安裝'; }
      else if (lcSm && lcSm.updateAvailable) { smBadge.className = 'badge warn'; smBadge.textContent = '有新版'; }
      else { smBadge.className = 'badge ok'; smBadge.textContent = '已安裝'; }
    }
    const mmsBadge = $('platformMmsBadge');
    if (mmsBadge) {
      if (!mms.installed) { mmsBadge.className = 'badge warn'; mmsBadge.textContent = '未安裝'; }
      else if (lcMms && lcMms.updateAvailable) { mmsBadge.className = 'badge warn'; mmsBadge.textContent = '有新版'; }
      else { mmsBadge.className = 'badge ok'; mmsBadge.textContent = '已安裝'; }
    }

    if ($('platformSmCurrent')) {
      $('platformSmCurrent').textContent = `本機版本：${sm.version || (sm.installed ? '已安裝（停服狀態未知 Build）' : '尚未安裝')}`;
    }
    if ($('platformSmLatest')) {
      $('platformSmLatest').textContent = lcSm && lcSm.latest
        ? `官方最新：${lcSm.latest.version}（${formatTime(lc.checkedAt)}）`
        : (lcSm && lcSm.error ? `檢查失敗：${lcSm.error}` : '官方最新：尚未檢查');
    }
    if ($('platformMmsCurrent')) {
      $('platformMmsCurrent').textContent = `本機版本：${mms.version || (mms.installed ? '已安裝（停服狀態未知 Build）' : '尚未安裝')}`;
    }
    if ($('platformMmsLatest')) {
      $('platformMmsLatest').textContent = lcMms && lcMms.latest
        ? `官方最新：${lcMms.latest.version}（${formatTime(lc.checkedAt)}）`
        : (lcMms && lcMms.error ? `檢查失敗：${lcMms.error}` : '官方最新：尚未檢查');
    }

    const exts = Array.isArray(data.extensions) ? data.extensions : [];
    const failedCount = exts.filter((e) => e.runtimeStatus === 'failed').length;
    if ($('platformExtsSummary')) {
      $('platformExtsSummary').textContent = `Extensions 已載入清單（${exts.length}${failedCount ? `，${failedCount} 個載入失敗` : ''}）`;
    }
    const extNote = $('platformExtsNote');
    if (extNote) {
      if (exts.length === 0 && !data.rconAvailable) {
        extNote.hidden = false;
        extNote.textContent = '伺服器目前未啟動或 RCON 無法連線，請啟動伺服器後重新整理以讀取 sm exts list。';
      } else if (data.extsFromCache && data.lastExtsAt) {
        extNote.hidden = false;
        extNote.textContent = `伺服器目前未啟動，以下顯示上次 RCON（sm exts list）記錄（${formatTime(data.lastExtsAt)}）。`;
      } else {
        extNote.hidden = true;
        extNote.textContent = '';
      }
    }
    const rows = $('platformExtsRows');
    if (rows) {
      rows.replaceChildren();
      for (const ext of exts) {
        const tr = document.createElement('tr');
        const tdName = document.createElement('td');
        const nTop = document.createElement('div');
        nTop.textContent = ext.name || ext.file || ext.key;
        tdName.appendChild(nTop);
        if (ext.file && ext.file !== ext.name) {
          const nSub = document.createElement('div');
          nSub.className = 'muted small';
          nSub.textContent = ext.file;
          tdName.appendChild(nSub);
        }

        const tdSt = document.createElement('td');
        const stB = document.createElement('span');
        if (ext.runtimeStatus === 'loaded') { stB.className = 'badge ok'; stB.textContent = '已載入'; }
        else if (ext.runtimeStatus === 'failed') { stB.className = 'badge bad'; stB.textContent = '載入失敗'; }
        else if (ext.runtimeStatus === 'unloaded') { stB.className = 'badge'; stB.textContent = '未載入'; }
        else { stB.className = 'badge'; stB.textContent = '停服／未偵測'; }
        tdSt.appendChild(stB);

        const tdDet = document.createElement('td');
        tdDet.className = 'muted small';
        tdDet.textContent = [ext.runtimeVersion, ext.runtimeDetail].filter(Boolean).join(' · ') || '—';

        const tdSrc = document.createElement('td');
        const srcWrap = document.createElement('div');
        srcWrap.className = 'row wrap';
        if (ext.source && ext.source.url) {
          const a = document.createElement('a');
          a.href = ext.source.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          const fallbackLabel = ext.source.kind === 'limetech'
            ? `Limetech (${ext.source.project})`
            : (ext.source.owner && ext.source.repo ? `${ext.source.owner}/${ext.source.repo}` : '來源頁面');
          a.textContent = ext.source.latestTag ? `最新 ${ext.source.latestTag}` : fallbackLabel;
          srcWrap.appendChild(a);
          if (ext.source.downloadUrl) {
            const dlA = document.createElement('a');
            dlA.className = 'btn-link ghost small-btn';
            dlA.href = ext.source.downloadUrl;
            dlA.target = '_blank';
            dlA.rel = 'noopener noreferrer';
            dlA.textContent = '下載';
            srcWrap.appendChild(dlA);
          }
          const unBtn = document.createElement('button');
          unBtn.type = 'button';
          unBtn.className = 'ghost small-btn';
          unBtn.textContent = '解除';
          unBtn.addEventListener('click', async () => {
            try {
              await api('/api/platform/extensions/unlink', { method: 'POST', body: { key: ext.key } });
              loadPlatformStatus();
            } catch (err) {
              toast(err.message, 'bad');
            }
          });
          srcWrap.appendChild(unBtn);
        } else if (ext.isBundled) {
          const b = document.createElement('span');
          b.className = 'muted small';
          b.textContent = 'SourceMod 內建';
          b.title = '隨 SourceMod 核心一併更新，無需單獨綁定 GitHub';
          srcWrap.appendChild(b);
        } else {
          const linkBtn = document.createElement('button');
          linkBtn.type = 'button';
          linkBtn.className = 'ghost small-btn';
          linkBtn.textContent = '綁定來源';
          linkBtn.addEventListener('click', async () => {
            const url = window.prompt(`請輸入 ${ext.name || ext.file} 的來源網址（支援 GitHub、builds.limetech.io/?p=... 或 AlliedModders 主題）：`, '');
            if (!url || !url.trim()) return;
            try {
              await api('/api/platform/extensions/link', { method: 'POST', body: { key: ext.key, url: url.trim() } });
              toast('已綁定擴充套件 GitHub 來源。', 'ok');
              loadPlatformStatus();
            } catch (err) {
              toast(err.message, 'bad');
            }
          });
          srcWrap.appendChild(linkBtn);
        }
        tdSrc.appendChild(srcWrap);
        tr.append(tdName, tdSt, tdDet, tdSrc);
        rows.appendChild(tr);
      }
    }
  }

  async function loadPlatformStatus() {
    if (!canEditFiles()) return;
    try {
      const data = await api('/api/platform/status');
      renderPlatformStatus(data);
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'bad');
    }
  }

  function openPlatformUpgradeDialog(target) {
    if (!canEditFiles()) return;
    const branch = target === 'sourcemod'
      ? ($('platformSmBranch') ? $('platformSmBranch').value : '1.12')
      : ($('platformMmsBranch') ? $('platformMmsBranch').value : '1.12');
    const label = target === 'sourcemod' ? 'SourceMod' : 'Metamod:Source';
    platformState.pendingUpgrade = { target, branch };
    $('platformUpgradeTitle').textContent = `安全升級 ${label}（分支 ${branch}）`;
    $('platformUpgradeDesc').textContent = `將從官方下載最新 ${label} ${branch} Windows 版本並覆寫核心檔案，既有的 configs/ 與 cfg/sourcemod/ 設定檔將保留不覆蓋。`;
    const running = Boolean(platformState.status && platformState.status.serverRunning);
    const warn = $('platformUpgradeWarn');
    if (running) {
      warn.hidden = false;
      warn.textContent = '伺服器目前正在運行中，請先回到「總覽」停止伺服器後再執行升級。';
    } else {
      warn.hidden = true;
      warn.textContent = '';
    }
    $('platformUpgradeBackupFirst').checked = true;
    $('platformUpgradePwd').value = '';
    $('platformUpgradeError').hidden = true;
    $('platformUpgradeSubmit').disabled = running;
    const dlg = $('platformUpgradeDialog');
    if (dlg && !dlg.open) dlg.showModal();
  }

  if ($('platformCheckBtn')) {
    $('platformCheckBtn').addEventListener('click', async () => {
      if (!canEditFiles()) return;
      const btn = $('platformCheckBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '檢查中…';
      try {
        const data = await api('/api/platform/check', {
          method: 'POST',
          body: {
            smBranch: $('platformSmBranch') ? $('platformSmBranch').value : '1.12',
            mmsBranch: $('platformMmsBranch') ? $('platformMmsBranch').value : '1.12',
          },
        });
        renderPlatformStatus(data);
        toast('已完成 SourceMod／Metamod 與擴充套件版本檢查。', 'ok');
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }
  if ($('platformSmUpgradeBtn')) {
    $('platformSmUpgradeBtn').addEventListener('click', () => openPlatformUpgradeDialog('sourcemod'));
  }
  if ($('platformMmsUpgradeBtn')) {
    $('platformMmsUpgradeBtn').addEventListener('click', () => openPlatformUpgradeDialog('metamod'));
  }
  if ($('platformUpgradeCancel')) {
    $('platformUpgradeCancel').addEventListener('click', () => $('platformUpgradeDialog').close());
  }
  if ($('platformUpgradeForm')) {
    $('platformUpgradeForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles() || !platformState.pendingUpgrade) return;
      const errEl = $('platformUpgradeError');
      errEl.hidden = true;
      const btn = $('platformUpgradeSubmit');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '備份與升級中…';
      try {
        const res = await api('/api/platform/upgrade', {
          method: 'POST',
          body: {
            target: platformState.pendingUpgrade.target,
            branch: platformState.pendingUpgrade.branch,
            backupFirst: Boolean($('platformUpgradeBackupFirst').checked),
            password: $('platformUpgradePwd').value,
          },
        });
        $('platformUpgradeDialog').close();
        toast(`已升級至 ${res.version}（更新 ${res.filesUpdated} 檔，保留 ${(res.filesPreserved || []).length} 個既有設定檔）。`, 'ok');
        loadPlatformStatus();
        loadServerBackups();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }


  // --- L4D2 Server Core Install / Update via SteamCMD (Phase 3) ---
  const serverInstallState = {
    status: null,
    pollTimer: null,
  };

  function renderServerInstallJob(job) {
    const logEl = $('serverInstallLog');
    const btn = $('serverInstallOpenBtn');
    if (!logEl) return;
    if (!job) {
      if (btn) btn.disabled = false;
      return;
    }
    logEl.hidden = false;
    logEl.textContent = (job.logs || []).join('\n') || '等待 SteamCMD 輸出…';
    logEl.scrollTop = logEl.scrollHeight;
    if (btn) btn.disabled = job.status === 'running';
  }

  function startServerInstallPoll(jobId) {
    if (serverInstallState.pollTimer) clearInterval(serverInstallState.pollTimer);
    serverInstallState.pollTimer = setInterval(async () => {
      try {
        const res = await api(`/api/server-install/jobs/${encodeURIComponent(jobId)}`);
        const job = res && res.job;
        renderServerInstallJob(job);
        if (!job || job.status !== 'running') {
          clearInterval(serverInstallState.pollTimer);
          serverInstallState.pollTimer = null;
          if (job && job.status === 'done') {
            toast('L4D2 伺服器本體安裝／更新完成。', 'ok');
            loadServerInstallStatus();
            loadServerBackups();
          } else if (job && job.status === 'failed') {
            toast(job.error || '伺服器本體更新失敗', 'bad');
          }
        }
      } catch {
        clearInterval(serverInstallState.pollTimer);
        serverInstallState.pollTimer = null;
      }
    }, 1500);
  }

  async function loadServerInstallStatus() {
    if (!canEditFiles()) return;
    try {
      const data = await api('/api/server-install/status');
      serverInstallState.status = data;
      const badge = $('serverInstallBadge');
      if (badge) {
        if (data.activeJob && data.activeJob.status === 'running') {
          badge.className = 'badge warn';
          badge.textContent = '執行中';
        } else if (data.srcdsInstalled) {
          badge.className = 'badge ok';
          badge.textContent = '已安裝 srcds';
        } else {
          badge.className = 'badge warn';
          badge.textContent = '尚未安裝本體';
        }
      }
      if ($('serverInstallSummary')) {
        const scTxt = data.steamcmd && data.steamcmd.exists
          ? `steamcmd 就緒（${data.steamcmd.path}）`
          : '尚未設定有效的 steamcmd.exe（請先至「工作坊地圖」設定）';
        $('serverInstallSummary').textContent = `目標目錄：${data.serverRoot || '—'} · ${scTxt}`;
      }
      if ($('serverInstallValidate') && !data.srcdsInstalled) {
        $('serverInstallValidate').checked = true;
      }
      if (data.activeJob) {
        renderServerInstallJob(data.activeJob);
        if (data.activeJob.status === 'running') startServerInstallPoll(data.activeJob.id);
      }
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'bad');
    }
  }

  if ($('serverInstallOpenBtn')) {
    $('serverInstallOpenBtn').addEventListener('click', () => {
      if (!canEditFiles()) return;
      const st = serverInstallState.status || {};
      const val = Boolean($('serverInstallValidate') && $('serverInstallValidate').checked);
      const bk = Boolean($('serverInstallBackupFirst') && $('serverInstallBackupFirst').checked);
      $('serverInstallDlgDesc').textContent = `即將執行 steamcmd app_update 222860${val ? ' validate' : ''}${bk ? '（更新前自動建立完整備份）' : ''}。`;
      const warn = $('serverInstallDlgWarn');
      const warns = [];
      if (st.serverRunning) warns.push('伺服器正在運行中，請先停服。');
      if (!st.steamcmd || !st.steamcmd.exists) warns.push('尚未設定有效的 steamcmd.exe 路徑，請先至「工作坊地圖」設定。');
      if (warns.length > 0) {
        warn.hidden = false;
        warn.textContent = warns.join(' ');
      } else {
        warn.hidden = true;
        warn.textContent = '';
      }
      $('serverInstallPwd').value = '';
      $('serverInstallDlgError').hidden = true;
      $('serverInstallSubmit').disabled = warns.length > 0;
      const dlg = $('serverInstallDialog');
      if (dlg && !dlg.open) dlg.showModal();
    });
  }
  if ($('serverInstallCancel')) {
    $('serverInstallCancel').addEventListener('click', () => $('serverInstallDialog').close());
  }
  if ($('serverInstallForm')) {
    $('serverInstallForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles()) return;
      const errEl = $('serverInstallDlgError');
      errEl.hidden = true;
      const btn = $('serverInstallSubmit');
      btn.disabled = true;
      try {
        const res = await api('/api/server-install/start', {
          method: 'POST',
          body: {
            validate: Boolean($('serverInstallValidate') && $('serverInstallValidate').checked),
            backupFirst: Boolean($('serverInstallBackupFirst') && $('serverInstallBackupFirst').checked),
            password: $('serverInstallPwd').value,
          },
        });
        $('serverInstallDialog').close();
        renderServerInstallJob(res.job);
        startServerInstallPoll(res.job.id);
        toast('已開始安裝／更新 L4D2 伺服器本體。', 'ok');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
  }


  // --- Workshop Collection Batch Download (Phase 4) ---
  let workshopCollectionItems = [];

  function renderWorkshopCollection(data) {
    workshopCollectionItems = Array.isArray(data && data.items) ? data.items : [];
    const preview = $('workshopCollectionPreview');
    const titleEl = $('workshopCollectionTitle');
    const listEl = $('workshopCollectionList');
    if (!preview || !titleEl || !listEl) return;
    if (workshopCollectionItems.length === 0) {
      preview.hidden = true;
      return;
    }
    preview.hidden = false;
    const installedCount = workshopCollectionItems.filter((i) => i.installed).length;
    titleEl.textContent = `${data.title || '工作坊合集'}（共 ${workshopCollectionItems.length} 項，已安裝 ${installedCount} 項）`;
    listEl.replaceChildren();
    for (const item of workshopCollectionItems) {
      const label = document.createElement('label');
      label.className = 'check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'ws-coll-cb';
      cb.value = item.publishedfileid;
      cb.checked = !item.installed;
      const text = document.createElement('span');
      const sz = item.fileSize ? ` · ${formatBytesCompact(item.fileSize)}` : '';
      text.textContent = `${item.title} (${item.publishedfileid}${sz})`;
      label.append(cb, text);
      if (item.installed) {
        const b = document.createElement('span');
        b.className = 'badge ok';
        b.textContent = '已安裝';
        label.appendChild(b);
      }
      listEl.appendChild(label);
    }
  }

  if ($('workshopCollectionForm')) {
    $('workshopCollectionForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('workshopCollectionInput').value.trim();
      const errEl = $('workshopCollectionError');
      errEl.hidden = true;
      if (!input) return;
      const btn = $('workshopCollectionInspectBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '解析中…';
      try {
        const data = await api('/api/workshop/collection/inspect', { method: 'POST', body: { input } });
        renderWorkshopCollection(data);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }
  if ($('workshopCollectionSelectUninstalled')) {
    $('workshopCollectionSelectUninstalled').addEventListener('click', () => {
      const byId = new Map(workshopCollectionItems.map((i) => [i.publishedfileid, i]));
      document.querySelectorAll('.ws-coll-cb').forEach((cb) => {
        const it = byId.get(cb.value);
        cb.checked = Boolean(it && !it.installed);
      });
    });
  }
  if ($('workshopCollectionDownloadBtn')) {
    $('workshopCollectionDownloadBtn').addEventListener('click', async () => {
      const ids = Array.from(document.querySelectorAll('.ws-coll-cb:checked')).map((cb) => cb.value);
      if (ids.length === 0) {
        toast('請先勾選至少一個工作坊項目。', 'warn');
        return;
      }
      const btn = $('workshopCollectionDownloadBtn');
      btn.disabled = true;
      try {
        const data = await api('/api/workshop/collection/download', {
          method: 'POST',
          body: { ids, confirm: true },
        });
        if (data && data.job && typeof renderWorkshopJob === 'function') {
          renderWorkshopJob(data.job);
          if (typeof startWorkshopJobPoll === 'function') startWorkshopJobPoll();
        }
        toast(`已排入批次下載（共 ${ids.length} 項）。`, 'ok');
      } catch (err) {
        toast(err.message, 'bad');
      } finally {
        btn.disabled = false;
      }
    });
  }


  // --- Visual server.cfg Editor (Phase 5) ---
  let serverCfgFieldsMeta = [];

  function renderServerCfgForm(data) {
    const box = $('serverCfgFields');
    if (!box) return;
    serverCfgFieldsMeta = Array.isArray(data && data.fields) ? data.fields : [];
    const values = (data && data.values) || {};
    box.replaceChildren();
    for (const f of serverCfgFieldsMeta) {
      const wrap = document.createElement('div');
      wrap.className = 'stack';
      const label = document.createElement('label');
      const inputId = `srvCfg_${f.key}`;
      label.setAttribute('for', inputId);
      label.textContent = `${f.label} (${f.key})`;
      wrap.appendChild(label);

      if (f.type === 'bool') {
        const sel = document.createElement('select');
        sel.id = inputId;
        sel.dataset.cfgKey = f.key;
        const opts = [
          ['', '（維持未設定）'],
          ['0', '0（關閉）'],
          ['1', '1（開啟）'],
        ];
        for (const [val, txt] of opts) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = txt;
          sel.appendChild(opt);
        }
        sel.value = values[f.key] === '0' || values[f.key] === '1' ? values[f.key] : '';
        wrap.appendChild(sel);
      } else {
        const inp = document.createElement('input');
        inp.id = inputId;
        inp.dataset.cfgKey = f.key;
        inp.type = f.type === 'password' ? 'password' : 'text';
        inp.autocomplete = 'off';
        inp.spellcheck = false;
        inp.value = values[f.key] || '';
        if (f.key === 'rcon_password' && data.hasRconPassword) {
          inp.placeholder = '已設定（留空表示不變更）';
        }
        wrap.appendChild(inp);
      }
      box.appendChild(wrap);
    }
  }

  async function loadServerCfg() {
    if (!canEditFiles()) return;
    try {
      const data = await api('/api/server-cfg');
      renderServerCfgForm(data);
    } catch (err) {
      if (err.status !== 401) toast(err.message, 'bad');
    }
  }

  if ($('serverCfgReloadBtn')) {
    $('serverCfgReloadBtn').addEventListener('click', loadServerCfg);
  }
  if ($('serverCfgForm')) {
    $('serverCfgForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canEditFiles()) return;
      const errEl = $('serverCfgError');
      errEl.hidden = true;
      const values = {};
      document.querySelectorAll('#serverCfgFields [data-cfg-key]').forEach((el) => {
        const key = el.dataset.cfgKey;
        if (key) values[key] = el.value;
      });
      const btn = $('serverCfgSaveBtn');
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = '儲存中…';
      try {
        const data = await api('/api/server-cfg', { method: 'POST', body: { values } });
        renderServerCfgForm(data);
        toast('已備份並儲存 cfg/server.cfg。', 'ok');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    });
  }


  // ===== Modern UI: Themes, Inline SVG Icons & Sticky Quick Server Bar =====
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATHS = {
    dashboard: [['rect', { x: 3, y: 3, width: 7, height: 9, rx: 1.5 }], ['rect', { x: 14, y: 3, width: 7, height: 5, rx: 1.5 }], ['rect', { x: 14, y: 12, width: 7, height: 9, rx: 1.5 }], ['rect', { x: 3, y: 16, width: 7, height: 5, rx: 1.5 }]],
    plugins: [['path', { d: 'M12 2v5' }], ['path', { d: 'M7 7h10l-1 6a4 4 0 0 1-8 0L7 7Z' }], ['path', { d: 'M12 17v5' }]],
    workshop: [['path', { d: 'M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20V6.5Z' }], ['path', { d: 'M9 4v13.5' }], ['path', { d: 'M15 6.5V20' }]],
    files: [['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z' }]],
    logs: [['path', { d: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z' }], ['path', { d: 'M8 9h8' }], ['path', { d: 'M8 13h8' }], ['path', { d: 'M8 17h5' }]],
    maintenance: [['path', { d: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.5-2.5 2.3-2.3Z' }]],
    tls: [['rect', { x: 5, y: 11, width: 14, height: 9, rx: 2 }], ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]],
    accounts: [['circle', { cx: 9, cy: 8, r: 3.5 }], ['path', { d: 'M3 19a6 6 0 0 1 12 0' }], ['circle', { cx: 17, cy: 9, r: 2.5 }], ['path', { d: 'M16 14.5a4.5 4.5 0 0 1 5 4.5' }]],
    audit: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
    sun: [['circle', { cx: 12, cy: 12, r: 4 }], ['path', { d: 'M12 2v2' }], ['path', { d: 'M12 20v2' }], ['path', { d: 'm4.93 4.93 1.41 1.41' }], ['path', { d: 'm17.66 17.66 1.41 1.41' }], ['path', { d: 'M2 12h2' }], ['path', { d: 'M20 12h2' }], ['path', { d: 'm6.34 17.66-1.41 1.41' }], ['path', { d: 'm19.07 4.93-1.41 1.41' }]],
    moon: [['path', { d: 'M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11Z' }]],
    play: [['polygon', { points: '6 4 20 12 6 20 6 4' }]],
    stop: [['rect', { x: 5, y: 5, width: 14, height: 14, rx: 2 }]],
    refresh: [['path', { d: 'M20 11a8 8 0 1 0 2 5.3' }], ['path', { d: 'M20 4v7h-7' }]],
    terminal: [['polyline', { points: '5 8 10 12 5 16' }], ['line', { x1: 12, y1: 16, x2: 19, y2: 16 }]],
    logout: [['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }], ['polyline', { points: '16 17 21 12 16 7' }], ['line', { x1: 21, y1: 12, x2: 9, y2: 12 }]],
    user: [['circle', { cx: 12, cy: 8, r: 4 }], ['path', { d: 'M4 20a8 8 0 0 1 16 0' }]],
    chevronDown: [['polyline', { points: '6 9 12 15 18 9' }]],
    key: [['circle', { cx: 8, cy: 15, r: 4 }], ['path', { d: 'm11 12 8-8' }], ['path', { d: 'm16 7 3 3' }], ['path', { d: 'm18 5 2 2' }]],
    globe: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M3 12h18' }], ['path', { d: 'M12 3a13 13 0 0 1 0 18' }], ['path', { d: 'M12 3a13 13 0 0 0 0 18' }]],
    download: [['path', { d: 'M12 3v12' }], ['polyline', { points: '7 10 12 15 17 10' }], ['path', { d: 'M5 20h14' }]],
  };

  function createUiIcon(name) {
    const spec = ICON_PATHS[name];
    if (!spec) return null;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'ui-icon');
    for (const [tag, attrs] of spec) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.appendChild(node);
    }
    return svg;
  }

  function setButtonIconAndLabel(btn, iconName, label) {
    if (!btn) return;
    btn.classList.add('btn-with-icon');
    btn.replaceChildren();
    const ic = createUiIcon(iconName);
    if (ic) btn.appendChild(ic);
    if (label) {
      const span = document.createElement('span');
      span.textContent = label;
      btn.appendChild(span);
    }
  }

  const THEME_STORAGE_KEY = 'l4d2_ui_theme';
  const MODE_STORAGE_KEY = 'l4d2_ui_mode';
  const VALID_THEMES = new Set(['modern', 'emerald', 'classic']);
  const VALID_MODES = new Set(['light', 'dark']);

  function getSavedTheme() {
    try {
      const v = localStorage.getItem(THEME_STORAGE_KEY);
      if (VALID_THEMES.has(v)) return v;
    } catch {}
    return 'modern';
  }

  function getSavedMode() {
    try {
      const v = localStorage.getItem(MODE_STORAGE_KEY);
      if (VALID_MODES.has(v)) return v;
    } catch {}
    return 'light';
  }

  function applyTheme(theme, mode) {
    const t = VALID_THEMES.has(theme) ? theme : 'modern';
    const m = VALID_MODES.has(mode) ? mode : 'light';
    document.documentElement.dataset.theme = t;
    document.documentElement.dataset.mode = m;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, t);
      localStorage.setItem(MODE_STORAGE_KEY, m);
    } catch {}
    for (const id of ['themeSelect', 'publicThemeSelect']) {
      const sel = $(id);
      if (sel && sel.value !== t) sel.value = t;
    }
    for (const id of ['modeToggle', 'publicModeToggle']) {
      const btn = $(id);
      if (!btn) continue;
      btn.replaceChildren();
      const ic = createUiIcon(m === 'dark' ? 'sun' : 'moon');
      if (ic) btn.appendChild(ic);
      btn.title = m === 'dark' ? '切換為淺色模式' : '切換為深色模式';
      btn.setAttribute('aria-label', btn.title);
    }
  }

  function initThemeAndIcons() {
    applyTheme(getSavedTheme(), getSavedMode());

    for (const id of ['themeSelect', 'publicThemeSelect']) {
      const sel = $(id);
      if (!sel) continue;
      sel.addEventListener('change', () => {
        applyTheme(sel.value, document.documentElement.dataset.mode || 'light');
      });
    }
    for (const id of ['modeToggle', 'publicModeToggle']) {
      const btn = $(id);
      if (!btn) continue;
      btn.addEventListener('click', () => {
        const cur = document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light';
        applyTheme(document.documentElement.dataset.theme || 'modern', cur === 'dark' ? 'light' : 'dark');
      });
    }

    document.querySelectorAll('.nav button[data-nav]').forEach((btn) => {
      const navKey = btn.dataset.nav;
      const text = btn.textContent.trim();
      setButtonIconAndLabel(btn, navKey, text);
    });
    setButtonIconAndLabel($('quickStartBtn'), 'play', '啟動伺服器');
    setButtonIconAndLabel($('quickStopBtn'), 'stop', '停止伺服器');
    setButtonIconAndLabel($('updateCheckBtn'), 'download', '檢查更新');
    setButtonIconAndLabel($('publicHomeBtn'), 'globe', '切換至前台公開頁');
    setButtonIconAndLabel($('changePasswordBtn'), 'key', '變更密碼');
    setButtonIconAndLabel($('logoutBtn'), 'logout', '登出');

    const trigIcon = $('accountTriggerIcon');
    if (trigIcon) { trigIcon.replaceChildren(); trigIcon.appendChild(createUiIcon('user')); }
    const trigCaret = $('accountTriggerCaret');
    if (trigCaret) { trigCaret.replaceChildren(); trigCaret.appendChild(createUiIcon('chevronDown')); }

    const menuWrap = $('accountMenuWrap');
    const menuBtn = $('accountMenuBtn');
    const dropdown = $('accountDropdown');
    function setAccountMenuOpen(open) {
      if (!menuBtn || !dropdown) return;
      dropdown.hidden = !open;
      menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (menuBtn && dropdown) {
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setAccountMenuOpen(dropdown.hidden);
      });
      dropdown.addEventListener('click', (e) => {
        if (e.target.closest('button.menu-item')) setAccountMenuOpen(false);
      });
      document.addEventListener('click', (e) => {
        if (menuWrap && !menuWrap.contains(e.target)) setAccountMenuOpen(false);
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !dropdown.hidden) {
          setAccountMenuOpen(false);
          menuBtn.focus();
        }
      });
    }
  }

  function renderServerStatusBadges(running) {
    const isUp = Boolean(running);
    const label = isUp ? '運作中' : '已離線';
    const cardBadge = $('serverStatusBadge');
    if (cardBadge) {
      cardBadge.textContent = label;
      cardBadge.className = `stat-status-pill compact status-dot ${isUp ? 'ok' : 'bad'}`;
    }
    const quickBadge = $('quickServerBadge');
    if (quickBadge) {
      quickBadge.textContent = label;
      quickBadge.className = `badge status-dot ${isUp ? 'ok' : 'bad'}`;
    }
  }

  function updateQuickBarFromStatus(data) {
    const nameEl = $('quickServerName');
    const metaEl = $('quickServerMeta');
    state.statusOnline = Boolean(data && data.online === true);
    renderServerStatusBadges(state.statusOnline || Boolean(state.launchRunning));
    if (!nameEl || !metaEl) return;
    if (data && data.online === true) {
      nameEl.textContent = data.hostname || 'L4D2 專用伺服器';
      const humans = data.humans == null ? '?' : data.humans;
      const max = data.maxPlayers == null ? '?' : data.maxPlayers;
      const mapTitle = formatMapTitle(data);
      metaEl.textContent = `${humans} / ${max} 人 · ${mapTitle}`;
    } else {
      metaEl.textContent = '';
    }
  }

  function syncQuickLaunchButtons(running, busy) {
    renderServerStatusBadges(Boolean(running) || Boolean(state.statusOnline));
    const startBtn = $('quickStartBtn');
    const stopBtn = $('quickStopBtn');
    if (startBtn) {
      startBtn.hidden = false;
      startBtn.disabled = Boolean(busy);
      setButtonIconAndLabel(startBtn, running ? 'refresh' : 'play', running ? '重啟伺服器' : '啟動伺服器');
    }
    if (stopBtn) {
      stopBtn.hidden = false;
      stopBtn.disabled = Boolean(busy);
    }
  }

  if ($('quickStartBtn')) {
    $('quickStartBtn').addEventListener('click', () => restartServer());
  }
  if ($('quickStopBtn')) {
    $('quickStopBtn').addEventListener('click', stopServer);
  }

  function setWorkshopSubtab(tab) {
    const key = tab === 'download' || tab === 'settings' ? tab : 'installed';
    state.workshopSubtab = key;
    document.querySelectorAll('[data-workshop-tab]').forEach((btn) => {
      const active = btn.dataset.workshopTab === key;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-workshop-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.workshopPanel !== key;
    });
  }
  document.querySelectorAll('[data-workshop-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setWorkshopSubtab(btn.dataset.workshopTab));
  });
  setWorkshopSubtab('installed');

  initThemeAndIcons();
  boot();
})();
