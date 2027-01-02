/* ==========================================================================
   2027 365-Day Savings Challenge — Frontend Application Logic
   Connects to Express + SQLite (savings.db) REST API for persistent storage,
   with UPI deep links, smart bulk deposit helper, streaks, milestones,
   monthly summary chart, and confetti animations.
   ========================================================================== */

(() => {
  'use strict';

  /* ------------------------------------------------------------------------
     1. Constants & Configuration
     ------------------------------------------------------------------------ */
  const TOTAL_TILES = 365;
  const TOTAL_GOAL = (TOTAL_TILES * (TOTAL_TILES + 1)) / 2; // ₹66,795
  const CHALLENGE_YEAR = 2027;
  const HIGH_VALUE_THRESHOLD = 300;
  const HIGH_VALUE_COUNT = TOTAL_TILES - HIGH_VALUE_THRESHOLD + 1; // 66 tiles (₹300–₹365)

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const MILESTONES = [
    {
      id: 'quarter',
      title: '25% Saved',
      subtitle: '₹16,699 milestone',
      icon: '🥉',
      target: 16699,
      unit: 'currency',
      check: (stats) => stats.totalSaved >= 16699,
      current: (stats) => stats.totalSaved
    },
    {
      id: 'half',
      title: '50% Saved',
      subtitle: '₹33,398 milestone',
      icon: '🥈',
      target: 33398,
      unit: 'currency',
      check: (stats) => stats.totalSaved >= 33398,
      current: (stats) => stats.totalSaved
    },
    {
      id: 'hundred_days',
      title: '100 Days Cleared',
      subtitle: '100 tiles completed',
      icon: '🔥',
      target: 100,
      unit: 'tiles',
      check: (stats) => stats.completedCount >= 100,
      current: (stats) => stats.completedCount
    },
    {
      id: 'high_value',
      title: 'All ₹300+ Cleared',
      subtitle: `${HIGH_VALUE_COUNT} big tiles done`,
      icon: '👑',
      target: HIGH_VALUE_COUNT,
      unit: 'tiles',
      check: (stats) => stats.highValueCompleted >= HIGH_VALUE_COUNT,
      current: (stats) => stats.highValueCompleted
    }
  ];

  const inrFormatter = new Intl.NumberFormat('en-IN');

  /* ------------------------------------------------------------------------
     2. Date & Formatting Helpers (Local Timezone Safe)
     ------------------------------------------------------------------------ */
  function formatINR(amount) {
    return `₹${inrFormatter.format(Math.round(amount))}`;
  }

  function toLocalISODate(dateObj = new Date()) {
    const year = dateObj.getFullYear();
    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
    const day = String(dateObj.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function parseLocalISODate(isoStr) {
    if (typeof isoStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoStr)) {
      return null;
    }
    const [y, m, d] = isoStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
      return null;
    }
    return dt;
  }

  function formatShortDate(isoStr) {
    const dt = parseLocalISODate(isoStr);
    if (!dt) return '';
    return `${MONTH_NAMES[dt.getMonth()]} ${dt.getDate()}`;
  }

  function formatLongDate(isoStr) {
    const dt = parseLocalISODate(isoStr);
    if (!dt) return isoStr;
    return dt.toLocaleDateString('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
  }

  function getDayOf2027(dateObj = new Date()) {
    const start = new Date(CHALLENGE_YEAR, 0, 1);
    const end = new Date(CHALLENGE_YEAR, 11, 31);
    const localToday = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());

    if (localToday < start) return 0;
    if (localToday > end) return TOTAL_TILES;

    const diffMs = localToday.getTime() - start.getTime();
    return Math.floor(diffMs / 86400000) + 1;
  }

  function shiftLocalISODate(isoStr, deltaDays) {
    const dt = parseLocalISODate(isoStr) || new Date();
    dt.setDate(dt.getDate() + deltaDays);
    return toLocalISODate(dt);
  }

  function isAndroidApp() {
    return Boolean(window.AndroidApp && typeof window.AndroidApp.openGooglePay === 'function');
  }

  function buildDirectGpayUrl(upiId) {
    const cleanId = (upiId || '').trim().replace(/\s+/g, '');
    const encodedId = cleanId.replace(/[^a-zA-Z0-9._@-]/g, encodeURIComponent);
    const ua = navigator.userAgent || '';
    const isAndroid = /Android/i.test(ua);
    const isIOS = /iPhone|iPad|iPod/i.test(ua);

    if (isAndroid) {
      // Opens Google Pay India directly (no Play Store fallback, no locked amount)
      return `intent://pay?pa=${encodedId}&cu=INR#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end;`;
    }
    if (isIOS) {
      return `upi://pay?pa=${encodedId}&cu=INR`;
    }
    return 'https://pay.google.com';
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fallback below
      }
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     3. REST API Client & State Management
     ------------------------------------------------------------------------ */
  const state = {
    user: null,
    theme: 'dark',
    upiId: '',
    // Map of day_number ("1".."365") -> { date: "YYYY-MM-DD", note: "" }
    completedTiles: {}
  };

  // Ephemeral UI state
  let activeFilter = 'all';
  let searchQuery = '';
  let suggestedTiles = [];
  let bulkAlternativeMode = 0;
  let lastBulkAmount = null;
  let activeTileModalNumber = null;
  let pulsedTileNumber = null;
  let pulseTimer = null;
  let unlockedMilestoneIds = new Set();

  function setTilesFromApi(tileRows) {
    const map = {};
    if (Array.isArray(tileRows)) {
      for (const row of tileRows) {
        if (!row || !row.is_completed) continue;
        const day = Number(row.day_number);
        if (!Number.isInteger(day) || day < 1 || day > TOTAL_TILES) continue;
        map[String(day)] = {
          date: parseLocalISODate(row.completed_date) ? row.completed_date : toLocalISODate(),
          note: typeof row.note === 'string' ? row.note : ''
        };
      }
    }
    state.completedTiles = map;
  }

  function applySingleTileFromApi(tileRow) {
    if (!tileRow) return;
    const key = String(tileRow.day_number);
    if (tileRow.is_completed) {
      state.completedTiles[key] = {
        date: parseLocalISODate(tileRow.completed_date) ? tileRow.completed_date : toLocalISODate(),
        note: typeof tileRow.note === 'string' ? tileRow.note : ''
      };
    } else {
      delete state.completedTiles[key];
    }
  }

  async function apiFetch(url, options = {}) {
    const fetchOptions = {
      ...options,
      credentials: 'same-origin',
      cache: options.cache || 'no-store',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    };

    const response = await fetch(url, fetchOptions);
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (response.status === 401 && !options.skipAuthRedirect) {
      handleSessionExpired();
      const err = new Error('Your session expired. Please sign in with Google again.');
      err.status = 401;
      throw err;
    }

    if (!response.ok) {
      const msg = (data && data.error) ? data.error : `Request failed (${response.status})`;
      const err = new Error(msg);
      err.status = response.status;
      throw err;
    }

    return data;
  }

  function isTileCompleted(tileNum) {
    return Object.prototype.hasOwnProperty.call(state.completedTiles, String(tileNum));
  }

  function getRemainingTiles() {
    const list = [];
    for (let i = 1; i <= TOTAL_TILES; i++) {
      if (!isTileCompleted(i)) list.push(i);
    }
    return list;
  }

  /* ------------------------------------------------------------------------
     4. Calculations (Totals, Pace, Streaks, Milestones, Monthly Summary)
     ------------------------------------------------------------------------ */
  function calculateStats() {
    let totalSaved = 0;
    let completedCount = 0;
    let highValueCompleted = 0;
    const monthlyTotals = new Array(12).fill(0);
    const activeDates = new Set();

    Object.entries(state.completedTiles).forEach(([key, entry]) => {
      const num = Number(key);
      totalSaved += num;
      completedCount += 1;
      if (num >= HIGH_VALUE_THRESHOLD) highValueCompleted += 1;
      if (entry.date) {
        activeDates.add(entry.date);
        const dt = parseLocalISODate(entry.date);
        if (dt && dt.getFullYear() === CHALLENGE_YEAR) {
          monthlyTotals[dt.getMonth()] += num;
        }
      }
    });

    const remainingAmount = TOTAL_GOAL - totalSaved;
    const remainingCount = TOTAL_TILES - completedCount;
    const percentSaved = (totalSaved / TOTAL_GOAL) * 100;

    // Linear pace: ₹66,795 / 365 = ₹183 exact per day
    const dayOfYear = getDayOf2027(new Date());
    const expectedSaved = Math.round((dayOfYear / TOTAL_TILES) * TOTAL_GOAL);
    const paceDiff = totalSaved - expectedSaved;

    // Streaks
    const { currentStreak, bestStreak, loggedToday } = calculateStreaks(activeDates);

    return {
      totalSaved,
      remainingAmount,
      completedCount,
      remainingCount,
      highValueCompleted,
      percentSaved,
      dayOfYear,
      expectedSaved,
      paceDiff,
      currentStreak,
      bestStreak,
      loggedToday,
      monthlyTotals
    };
  }

  function calculateStreaks(dateSet) {
    if (dateSet.size === 0) {
      return { currentStreak: 0, bestStreak: 0, loggedToday: false };
    }

    const todayISO = toLocalISODate();
    const yesterdayISO = shiftLocalISODate(todayISO, -1);
    const loggedToday = dateSet.has(todayISO);

    let currentStreak = 0;
    let cursor = loggedToday ? todayISO : (dateSet.has(yesterdayISO) ? yesterdayISO : null);
    while (cursor && dateSet.has(cursor)) {
      currentStreak += 1;
      cursor = shiftLocalISODate(cursor, -1);
    }

    const sortedDates = Array.from(dateSet).sort();
    let bestStreak = 1;
    let run = 1;
    for (let i = 1; i < sortedDates.length; i++) {
      if (shiftLocalISODate(sortedDates[i - 1], 1) === sortedDates[i]) {
        run += 1;
        if (run > bestStreak) bestStreak = run;
      } else {
        run = 1;
      }
    }

    return { currentStreak, bestStreak, loggedToday };
  }

  /* ------------------------------------------------------------------------
     5. Smart Bulk Deposit Algorithm
     ------------------------------------------------------------------------ */
  function findBulkSuggestion(targetAmount, strategyIndex = 0) {
    const remaining = getRemainingTiles();
    if (remaining.length === 0) {
      return { type: 'none', reason: 'All 365 tiles are already completed!' };
    }

    const remainingTotal = remaining.reduce((sum, n) => sum + n, 0);
    if (targetAmount > remainingTotal) {
      return {
        type: 'exceeds',
        reason: `Only ${formatINR(remainingTotal)} remains across ${remaining.length} open tiles.`,
        tiles: remaining
      };
    }

    // 1. Exact single tile match
    if (strategyIndex === 0 && targetAmount <= TOTAL_TILES && !isTileCompleted(targetAmount)) {
      return { type: 'exact_single', tiles: [targetAmount], sum: targetAmount };
    }

    const descending = [...remaining].sort((a, b) => b - a);
    const ascending = [...remaining].sort((a, b) => a - b);

    // 2. Exact 2-tile pair
    if (strategyIndex % 2 === 0) {
      const remSet = new Set(remaining);
      for (const big of descending) {
        const comp = targetAmount - big;
        if (comp > 0 && comp !== big && remSet.has(comp)) {
          return {
            type: 'exact_combo',
            tiles: [big, comp].sort((a, b) => b - a),
            sum: targetAmount
          };
        }
      }
    }

    // 3. Exact subset match using smart greedy + bounded subset DP
    const pool = strategyIndex % 2 === 1 ? ascending : descending;
    const exactSubset = findExactSubset(pool, targetAmount);
    if (exactSubset) {
      return {
        type: 'exact_combo',
        tiles: exactSubset.sort((a, b) => b - a),
        sum: targetAmount
      };
    }

    // 4. Closest match fallback (largest sum <= targetAmount)
    let closest = [];
    let runningSum = 0;
    for (const tile of descending) {
      if (runningSum + tile <= targetAmount) {
        closest.push(tile);
        runningSum += tile;
      }
    }
    if (closest.length === 0) {
      closest = [ascending[0]];
      runningSum = ascending[0];
    }

    return {
      type: 'closest',
      tiles: closest.sort((a, b) => b - a),
      sum: runningSum,
      diff: targetAmount - runningSum
    };
  }

  function findExactSubset(orderedPool, targetAmount) {
    const prefix = [];
    let rem = targetAmount;
    const pool = [...orderedPool];

    while (rem > 1500 && pool.length > 0) {
      const next = pool.shift();
      if (next <= rem) {
        prefix.push(next);
        rem -= next;
        if (rem === 0) return prefix;
      }
    }

    const reachable = new Map();
    reachable.set(0, []);

    for (let i = 0; i < pool.length; i++) {
      const val = pool[i];
      if (val > rem) continue;

      const additions = [];
      for (const [currentSum, combo] of reachable.entries()) {
        const nextSum = currentSum + val;
        if (nextSum <= rem && !reachable.has(nextSum)) {
          const nextCombo = [...combo, val];
          if (nextSum === rem) {
            return [...prefix, ...nextCombo];
          }
          additions.push([nextSum, nextCombo]);
        }
      }
      for (const [s, c] of additions) {
        reachable.set(s, c);
      }
    }

    return null;
  }

  /* ------------------------------------------------------------------------
     6. DOM References
     ------------------------------------------------------------------------ */
  const el = {
    html: document.documentElement,
    // Auth Gate
    authScreen: document.getElementById('authScreen'),
    authLoadingText: document.getElementById('authLoadingText'),
    googleBtnWrap: document.getElementById('googleBtnWrap'),
    googleSignInBtn: document.getElementById('googleSignInBtn'),
    googlePreviewBtn: document.getElementById('googlePreviewBtn'),
    authErrorBox: document.getElementById('authErrorBox'),
    authSetupNotice: document.getElementById('authSetupNotice'),
    appShell: document.getElementById('appShell'),
    userAvatar: document.getElementById('userAvatar'),
    userInitials: document.getElementById('userInitials'),
    userName: document.getElementById('userName'),
    greetingUserName: document.getElementById('greetingUserName'),
    logoutBtn: document.getElementById('logoutBtn'),

    themeToggleBtn: document.getElementById('themeToggleBtn'),
    settingsBtn: document.getElementById('settingsBtn'),
    apiErrorBanner: document.getElementById('apiErrorBanner'),
    apiErrorText: document.getElementById('apiErrorText'),
    apiRetryBtn: document.getElementById('apiRetryBtn'),

    // Dashboard
    totalSavedValue: document.getElementById('totalSavedValue'),
    totalSavedPercent: document.getElementById('totalSavedPercent'),
    remainingAmountValue: document.getElementById('remainingAmountValue'),
    remainingAvgValue: document.getElementById('remainingAvgValue'),
    tilesCompletedValue: document.getElementById('tilesCompletedValue'),
    tilesCompletedLabel: document.getElementById('tilesCompletedLabel'),
    paceStatusBadge: document.getElementById('paceStatusBadge'),
    paceAmountValue: document.getElementById('paceAmountValue'),
    paceSubtext: document.getElementById('paceSubtext'),
    streakCountValue: document.getElementById('streakCountValue'),
    streakSubtext: document.getElementById('streakSubtext'),
    progressPercentLabel: document.getElementById('progressPercentLabel'),
    progressBarTrack: document.getElementById('progressBarTrack'),
    progressBarFill: document.getElementById('progressBarFill'),

    // Milestones
    milestonesSummary: document.getElementById('milestonesSummary'),
    milestonesGrid: document.getElementById('milestonesGrid'),

    // Bulk Helper
    bulkForm: document.getElementById('bulkForm'),
    bulkAmountInput: document.getElementById('bulkAmountInput'),
    bulkFindBtn: document.getElementById('bulkFindBtn'),
    bulkClearBtn: document.getElementById('bulkClearBtn'),
    bulkResultArea: document.getElementById('bulkResultArea'),

    // Toolbar & Grid
    filterBtns: document.querySelectorAll('.filter-btn'),
    countAll: document.getElementById('countAll'),
    countRemaining: document.getElementById('countRemaining'),
    countCompleted: document.getElementById('countCompleted'),
    searchInput: document.getElementById('searchInput'),
    searchClearBtn: document.getElementById('searchClearBtn'),
    randomPickBtn: document.getElementById('randomPickBtn'),
    randomBanner: document.getElementById('randomBanner'),
    tilesGrid: document.getElementById('tilesGrid'),
    gridEmptyState: document.getElementById('gridEmptyState'),
    gridEmptyText: document.getElementById('gridEmptyText'),
    resetFiltersBtn: document.getElementById('resetFiltersBtn'),

    // Chart
    monthlyChart: document.getElementById('monthlyChart'),
    monthlyTotalLabel: document.getElementById('monthlyTotalLabel'),
    bestMonthLabel: document.getElementById('bestMonthLabel'),

    // Tile Action Modal
    tileModal: document.getElementById('tileModal'),
    tileModalClose: document.getElementById('tileModalClose'),
    tileModalTitle: document.getElementById('tileModalTitle'),
    tileModalBadge: document.getElementById('tileModalBadge'),
    tileModalSubtitle: document.getElementById('tileModalSubtitle'),
    tileUncompletedView: document.getElementById('tileUncompletedView'),
    gpayOpenBtn: document.getElementById('gpayOpenBtn'),
    gpayOpenBtnText: document.getElementById('gpayOpenBtnText'),
    copyAmountBtn: document.getElementById('copyAmountBtn'),
    copyAmountBtnText: document.getElementById('copyAmountBtnText'),
    upiHintText: document.getElementById('upiHintText'),
    copyUpiBtn: document.getElementById('copyUpiBtn'),
    tileNoteInput: document.getElementById('tileNoteInput'),
    tileDateInput: document.getElementById('tileDateInput'),
    tileCancelBtn: document.getElementById('tileCancelBtn'),
    markFinishedBtn: document.getElementById('markFinishedBtn'),
    tileCompletedView: document.getElementById('tileCompletedView'),
    completedDateText: document.getElementById('completedDateText'),
    completedNoteDisplay: document.getElementById('completedNoteDisplay'),
    editNoteInput: document.getElementById('editNoteInput'),
    saveNoteBtn: document.getElementById('saveNoteBtn'),
    markUnfinishedBtn: document.getElementById('markUnfinishedBtn'),
    tileDoneCloseBtn: document.getElementById('tileDoneCloseBtn'),

    // Bulk Confirm Modal
    bulkConfirmModal: document.getElementById('bulkConfirmModal'),
    bulkConfirmClose: document.getElementById('bulkConfirmClose'),
    bulkConfirmSummary: document.getElementById('bulkConfirmSummary'),
    bulkConfirmChips: document.getElementById('bulkConfirmChips'),
    bulkConfirmNote: document.getElementById('bulkConfirmNote'),
    bulkConfirmDate: document.getElementById('bulkConfirmDate'),
    bulkConfirmCancel: document.getElementById('bulkConfirmCancel'),
    bulkConfirmSubmit: document.getElementById('bulkConfirmSubmit'),

    // Settings Modal
    settingsModal: document.getElementById('settingsModal'),
    settingsModalClose: document.getElementById('settingsModalClose'),
    upiForm: document.getElementById('upiForm'),
    upiIdInput: document.getElementById('upiIdInput'),
    upiSavedStatus: document.getElementById('upiSavedStatus'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    exportCsvBtn: document.getElementById('exportCsvBtn'),
    importJsonBtn: document.getElementById('importJsonBtn'),
    importJsonInput: document.getElementById('importJsonInput'),
    resetProgressBtn: document.getElementById('resetProgressBtn'),
    resetConfirmGroup: document.getElementById('resetConfirmGroup'),
    resetConfirmYes: document.getElementById('resetConfirmYes'),
    resetConfirmNo: document.getElementById('resetConfirmNo'),

    // Toast & Confetti
    toastContainer: document.getElementById('toastContainer'),
    confettiCanvas: document.getElementById('confettiCanvas')
  };

  /* ------------------------------------------------------------------------
     7. Rendering Functions
     ------------------------------------------------------------------------ */
  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    el.html.setAttribute('data-theme', state.theme);
  }

  function renderAll() {
    const stats = calculateStats();
    renderDashboard(stats);
    renderMilestones(stats);
    renderGrid();
    renderMonthlyChart(stats);
  }

  function renderDashboard(stats) {
    el.totalSavedValue.textContent = formatINR(stats.totalSaved);
    el.totalSavedPercent.textContent = `${stats.percentSaved.toFixed(1)}% of ${formatINR(TOTAL_GOAL)} goal`;

    el.remainingAmountValue.textContent = formatINR(stats.remainingAmount);
    if (stats.remainingCount > 0) {
      const avgLeft = Math.ceil(stats.remainingAmount / stats.remainingCount);
      el.remainingAvgValue.textContent = `Avg ${formatINR(avgLeft)} / tile left`;
    } else {
      el.remainingAvgValue.textContent = 'Challenge complete!';
    }

    el.tilesCompletedValue.innerHTML = `${stats.completedCount} <span class="kpi-denom">/ ${TOTAL_TILES}</span>`;
    el.tilesCompletedLabel.textContent = stats.remainingCount === 0
      ? 'All 365 tiles cleared!'
      : `${stats.remainingCount} tile${stats.remainingCount === 1 ? '' : 's'} remaining`;

    // Target Pace Indicator
    el.paceAmountValue.textContent = formatINR(stats.expectedSaved);
    if (stats.dayOfYear === 0) {
      el.paceStatusBadge.textContent = 'Upcoming';
      el.paceStatusBadge.className = 'status-pill status-pill--neutral';
      el.paceSubtext.textContent = 'Starts Jan 1, 2027';
    } else if (stats.paceDiff > 0) {
      el.paceStatusBadge.textContent = 'Ahead';
      el.paceStatusBadge.className = 'status-pill status-pill--ahead';
      el.paceSubtext.textContent = `+${formatINR(stats.paceDiff)} vs Day ${stats.dayOfYear} pace`;
    } else if (stats.paceDiff < 0) {
      el.paceStatusBadge.textContent = 'Behind';
      el.paceStatusBadge.className = 'status-pill status-pill--behind';
      el.paceSubtext.textContent = `${formatINR(Math.abs(stats.paceDiff))} behind Day ${stats.dayOfYear} pace`;
    } else {
      el.paceStatusBadge.textContent = 'On Pace';
      el.paceStatusBadge.className = 'status-pill status-pill--ahead';
      el.paceSubtext.textContent = `Right on Day ${stats.dayOfYear} target`;
    }

    // Streak Counter
    el.streakCountValue.innerHTML = `${stats.currentStreak} <span class="kpi-denom">${stats.currentStreak === 1 ? 'day' : 'days'}</span>`;
    if (stats.currentStreak > 0 && !stats.loggedToday) {
      el.streakSubtext.textContent = `Save today to extend · Best: ${stats.bestStreak}`;
    } else {
      el.streakSubtext.textContent = `Best streak: ${stats.bestStreak} ${stats.bestStreak === 1 ? 'day' : 'days'}`;
    }

    // Progress Bar
    const pct = Math.min(100, Math.max(0, stats.percentSaved));
    el.progressBarFill.style.width = `${pct.toFixed(2)}%`;
    el.progressBarTrack.setAttribute('aria-valuenow', String(stats.totalSaved));
    el.progressPercentLabel.textContent = `${formatINR(stats.totalSaved)} / ${formatINR(TOTAL_GOAL)} (${pct.toFixed(1)}%)`;

    // Filter counts
    el.countAll.textContent = String(TOTAL_TILES);
    el.countRemaining.textContent = String(stats.remainingCount);
    el.countCompleted.textContent = String(stats.completedCount);
  }

  function renderMilestones(stats) {
    let unlockedCount = 0;
    const fragment = document.createDocumentFragment();

    MILESTONES.forEach((m) => {
      const unlocked = m.check(stats);
      if (unlocked) unlockedCount += 1;

      const currentVal = Math.min(m.target, m.current(stats));
      const pct = Math.min(100, Math.round((currentVal / m.target) * 100));

      const card = document.createElement('div');
      card.className = `milestone-card${unlocked ? ' is-unlocked' : ''}`;

      const statusText = unlocked
        ? 'Unlocked!'
        : m.unit === 'currency'
          ? `${formatINR(currentVal)} / ${formatINR(m.target)}`
          : `${currentVal} / ${m.target} tiles`;

      card.innerHTML = `
        <div class="milestone-top">
          <div class="milestone-icon" aria-hidden="true">${m.icon}</div>
          <div>
            <p class="milestone-title">${m.title}</p>
            <p class="milestone-target">${m.subtitle}</p>
          </div>
        </div>
        <div class="milestone-mini-bar">
          <div class="milestone-mini-fill" style="width: ${pct}%"></div>
        </div>
        <span class="milestone-status">${statusText}</span>
      `;
      fragment.appendChild(card);
    });

    el.milestonesSummary.textContent = `${unlockedCount} / ${MILESTONES.length} unlocked`;
    el.milestonesGrid.replaceChildren(fragment);
  }

  function renderGrid() {
    const cleanQuery = searchQuery.replace(/[^\d]/g, '');
    const suggestedSet = new Set(suggestedTiles);
    const fragment = document.createDocumentFragment();
    let visibleCount = 0;

    for (let i = 1; i <= TOTAL_TILES; i++) {
      const completed = isTileCompleted(i);

      if (activeFilter === 'remaining' && completed) continue;
      if (activeFilter === 'completed' && !completed) continue;
      if (cleanQuery && !String(i).includes(cleanQuery)) continue;

      visibleCount += 1;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'listitem');
      btn.dataset.tile = String(i);
      btn.className = 'tile-btn';

      if (i >= HIGH_VALUE_THRESHOLD) btn.classList.add('is-high-value');
      if (completed) btn.classList.add('is-completed');
      if (suggestedSet.has(i) && !completed) btn.classList.add('is-suggested');
      if (pulsedTileNumber === i) btn.classList.add('is-pulse');

      if (completed) {
        const entry = state.completedTiles[String(i)];
        const noteSuffix = entry.note ? ` · Note: ${entry.note}` : '';
        btn.setAttribute('aria-label', `₹${i} completed on ${formatLongDate(entry.date)}${noteSuffix}`);

        const check = document.createElement('span');
        check.className = 'tile-check';
        check.setAttribute('aria-hidden', 'true');
        check.textContent = '✓';
        btn.appendChild(check);

        if (entry.note) {
          const dot = document.createElement('span');
          dot.className = 'tile-note-dot';
          dot.title = entry.note;
          dot.setAttribute('aria-hidden', 'true');
          btn.appendChild(dot);
        }

        const amountSpan = document.createElement('span');
        amountSpan.className = 'tile-amount';
        amountSpan.textContent = formatINR(i);
        btn.appendChild(amountSpan);

        const dateSpan = document.createElement('span');
        dateSpan.className = 'tile-meta';
        dateSpan.textContent = formatShortDate(entry.date);
        btn.appendChild(dateSpan);
      } else {
        btn.setAttribute('aria-label', `₹${i} remaining${i >= HIGH_VALUE_THRESHOLD ? ', high-value tile' : ''}`);

        const amountSpan = document.createElement('span');
        amountSpan.className = 'tile-amount';
        amountSpan.textContent = formatINR(i);
        btn.appendChild(amountSpan);

        const metaSpan = document.createElement('span');
        metaSpan.className = 'tile-meta';
        metaSpan.textContent = i >= HIGH_VALUE_THRESHOLD ? '₹300+' : `#${i}`;
        btn.appendChild(metaSpan);
      }

      fragment.appendChild(btn);
    }

    el.tilesGrid.replaceChildren(fragment);

    const hasItems = visibleCount > 0;
    el.tilesGrid.hidden = !hasItems;
    el.gridEmptyState.hidden = hasItems;

    if (!hasItems) {
      if (cleanQuery) {
        el.gridEmptyText.textContent = `No tiles matching "₹${cleanQuery}" in this view.`;
      } else if (activeFilter === 'completed') {
        el.gridEmptyText.textContent = 'No completed tiles yet. Click any tile to log your first deposit!';
      } else {
        el.gridEmptyText.textContent = 'All tiles are completed! Incredible work!';
      }
    }
  }

  function renderMonthlyChart(stats) {
    const totals = stats.monthlyTotals;
    const total2027 = totals.reduce((sum, v) => sum + v, 0);
    const maxVal = Math.max(...totals, 1);
    const bestVal = Math.max(...totals);
    const bestMonthIdx = bestVal > 0 ? totals.indexOf(bestVal) : -1;

    const now = new Date();
    const currentMonthIdx = now.getFullYear() === CHALLENGE_YEAR ? now.getMonth() : -1;

    el.monthlyTotalLabel.textContent = formatINR(total2027);
    el.bestMonthLabel.textContent = bestMonthIdx >= 0
      ? `${MONTH_NAMES[bestMonthIdx]} (${formatINR(bestVal)})`
      : '—';

    const fragment = document.createDocumentFragment();
    totals.forEach((value, idx) => {
      const col = document.createElement('div');
      col.className = 'chart-col';
      if (value === 0) col.classList.add('is-empty');
      if (idx === bestMonthIdx) col.classList.add('is-best');
      if (idx === currentMonthIdx) col.classList.add('is-current');
      col.title = `${MONTH_NAMES[idx]} 2027: ${formatINR(value)}`;

      const heightPct = value > 0 ? Math.max(4, Math.round((value / maxVal) * 100)) : 0;

      const labelVal = value === 0
        ? ''
        : value >= 1000
          ? `₹${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`
          : `₹${value}`;

      col.innerHTML = `
        <span class="chart-value">${labelVal}</span>
        <div class="chart-bar-track">
          <div class="chart-bar-fill" style="height: ${heightPct}%"></div>
        </div>
        <span class="chart-month">${MONTH_NAMES[idx]}</span>
      `;
      fragment.appendChild(col);
    });

    el.monthlyChart.replaceChildren(fragment);
  }

  function renderBulkResult(result, enteredAmount) {
    el.bulkResultArea.hidden = false;
    el.bulkClearBtn.hidden = false;
    el.bulkResultArea.classList.remove('bulk-result--warn');

    if (result.type === 'none' || result.type === 'exceeds') {
      el.bulkResultArea.classList.add('bulk-result--warn');
      el.bulkResultArea.innerHTML = `<p class="bulk-result-text">${result.reason}</p>`;
      return;
    }

    const tiles = result.tiles;
    const isExactSingle = result.type === 'exact_single';
    const isExactCombo = result.type === 'exact_combo';
    const isClosest = result.type === 'closest';

    if (isClosest) {
      el.bulkResultArea.classList.add('bulk-result--warn');
    }

    let headingHtml = '';
    if (isExactSingle) {
      headingHtml = `Exact match found! Tile <strong>${formatINR(tiles[0])}</strong> is highlighted below.`;
    } else if (isExactCombo) {
      headingHtml = `Smart match for <strong>${formatINR(enteredAmount)}</strong>: ${tiles.length} remaining tiles highlighted below.`;
    } else {
      headingHtml = `No exact combo for ${formatINR(enteredAmount)}. Closest match: <strong>${formatINR(result.sum)}</strong> (${formatINR(result.diff)} short).`;
    }

    const chipsHtml = tiles.map((n) => `
      <button type="button" class="tile-chip${n >= HIGH_VALUE_THRESHOLD ? ' tile-chip--gold' : ''}" data-jump-tile="${n}">
        ${formatINR(n)}
      </button>
    `).join('');

    const altBtnHtml = !isExactSingle && tiles.length >= 1
      ? `<button type="button" class="btn btn-ghost btn-sm" id="bulkAltBtn">Try Another Combo</button>`
      : '';

    const selectBtnLabel = tiles.length === 1
      ? `Complete ${formatINR(tiles[0])}`
      : `Complete All ${tiles.length} (${formatINR(result.sum)})`;

    el.bulkResultArea.innerHTML = `
      <div class="bulk-result-top">
        <p class="bulk-result-text">${headingHtml}</p>
        <div class="bulk-result-actions">
          ${altBtnHtml}
          <button type="button" class="btn btn-primary btn-sm" id="bulkApplyBtn">${selectBtnLabel}</button>
        </div>
      </div>
      <div class="chip-list">${chipsHtml}</div>
    `;

    el.bulkResultArea.querySelectorAll('[data-jump-tile]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const tileNum = Number(chip.dataset.jumpTile);
        jumpAndPulseTile(tileNum);
      });
    });

    const altBtn = document.getElementById('bulkAltBtn');
    if (altBtn) {
      altBtn.addEventListener('click', () => {
        bulkAlternativeMode += 1;
        runBulkLookup(lastBulkAmount, bulkAlternativeMode);
      });
    }

    const applyBtn = document.getElementById('bulkApplyBtn');
    if (applyBtn) {
      applyBtn.addEventListener('click', () => {
        if (tiles.length === 1) {
          openTileModal(tiles[0]);
        } else {
          openBulkConfirmModal(tiles);
        }
      });
    }
  }

  function clearBulkSelection() {
    suggestedTiles = [];
    lastBulkAmount = null;
    bulkAlternativeMode = 0;
    el.bulkAmountInput.value = '';
    el.bulkResultArea.hidden = true;
    el.bulkClearBtn.hidden = true;
    el.bulkResultArea.innerHTML = '';
    renderGrid();
  }

  function runBulkLookup(amount, strategyIndex = 0) {
    if (!Number.isInteger(amount) || amount < 1) {
      el.bulkResultArea.hidden = false;
      el.bulkResultArea.classList.add('bulk-result--warn');
      el.bulkResultArea.innerHTML = `<p class="bulk-result-text">Please enter a whole rupee amount of ₹1 or more.</p>`;
      return;
    }

    lastBulkAmount = amount;
    const suggestion = findBulkSuggestion(amount, strategyIndex);

    if (suggestion.tiles && suggestion.tiles.length > 0 && suggestion.type !== 'exceeds') {
      suggestedTiles = suggestion.tiles;
      if (activeFilter === 'completed') {
        setFilter('remaining');
      }
      if (searchQuery) {
        searchQuery = '';
        el.searchInput.value = '';
        el.searchClearBtn.hidden = true;
      }
      renderGrid();
      renderBulkResult(suggestion, amount);

      const targetTile = document.querySelector(`.tile-btn[data-tile="${suggestion.tiles[0]}"]`);
      if (targetTile) {
        targetTile.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } else {
      suggestedTiles = [];
      renderGrid();
      renderBulkResult(suggestion, amount);
    }
  }

  /* ------------------------------------------------------------------------
     8. API-Backed Actions, Milestones & Confetti Triggers
     ------------------------------------------------------------------------ */
  function snapshotMilestones() {
    const stats = calculateStats();
    unlockedMilestoneIds = new Set(
      MILESTONES.filter((m) => m.check(stats)).map((m) => m.id)
    );
  }

  function celebrateAfterCompletion(tileNumbers, totalAdded) {
    const addedSet = new Set(tileNumbers);
    if (suggestedTiles.some((t) => addedSet.has(t))) {
      suggestedTiles = [];
      lastBulkAmount = null;
      bulkAlternativeMode = 0;
      el.bulkResultArea.hidden = true;
      el.bulkClearBtn.hidden = true;
      el.bulkResultArea.innerHTML = '';
    }

    if (pulsedTileNumber && addedSet.has(pulsedTileNumber)) {
      el.randomBanner.hidden = true;
      pulsedTileNumber = null;
    }

    const stats = calculateStats();
    const newlyUnlocked = MILESTONES.filter(
      (m) => m.check(stats) && !unlockedMilestoneIds.has(m.id)
    );
    unlockedMilestoneIds = new Set(MILESTONES.filter((m) => m.check(stats)).map((m) => m.id));

    renderAll();

    const includesHighValue = tileNumbers.some((n) => n >= HIGH_VALUE_THRESHOLD);
    if (newlyUnlocked.length > 0) {
      fireConfetti(170);
      newlyUnlocked.forEach((m) => {
        showToast(`${m.icon} Milestone unlocked: ${m.title}!`, 'milestone');
      });
    } else if (includesHighValue) {
      fireConfetti(110);
      showToast(
        tileNumbers.length === 1
          ? `Awesome! Saved ${formatINR(totalAdded)} (₹300+ tile cleared)!`
          : `Awesome! Completed ${tileNumbers.length} tiles totaling ${formatINR(totalAdded)}!`,
        'success'
      );
    } else {
      showToast(
        tileNumbers.length === 1
          ? `Saved ${formatINR(totalAdded)} to savings.db!`
          : `Completed ${tileNumbers.length} tiles totaling ${formatINR(totalAdded)}!`,
        'success'
      );
    }
  }

  async function completeSingleTile(tileNum, dateISO, note) {
    el.markFinishedBtn.disabled = true;
    try {
      const data = await apiFetch(`/api/tiles/${tileNum}/complete`, {
        method: 'POST',
        body: JSON.stringify({
          completed_date: dateISO || toLocalISODate(),
          note: (note || '').trim().slice(0, 160)
        })
      });
      applySingleTileFromApi(data.tile);
      closeModal(el.tileModal);
      celebrateAfterCompletion([tileNum], tileNum);
    } catch (err) {
      showToast(`Could not save tile: ${err.message}`, 'error');
    } finally {
      el.markFinishedBtn.disabled = false;
    }
  }

  async function bulkCompleteViaApi(tileNumbers, dateISO, note) {
    el.bulkConfirmSubmit.disabled = true;
    try {
      const data = await apiFetch('/api/tiles/bulk-complete', {
        method: 'POST',
        body: JSON.stringify({
          days: tileNumbers,
          completed_date: dateISO || toLocalISODate(),
          note: (note || '').trim().slice(0, 160)
        })
      });
      for (const row of data.tiles) {
        applySingleTileFromApi(row);
      }
      closeModal(el.bulkConfirmModal);
      celebrateAfterCompletion(tileNumbers, data.totalAmount);
    } catch (err) {
      showToast(`Bulk save failed: ${err.message}`, 'error');
    } finally {
      el.bulkConfirmSubmit.disabled = false;
    }
  }

  async function saveTileNoteViaApi(tileNum, note) {
    el.saveNoteBtn.disabled = true;
    try {
      const data = await apiFetch(`/api/tiles/${tileNum}/note`, {
        method: 'PATCH',
        body: JSON.stringify({ note })
      });
      applySingleTileFromApi(data.tile);

      if (data.tile.note) {
        el.completedNoteDisplay.textContent = data.tile.note;
        el.completedNoteDisplay.hidden = false;
      } else {
        el.completedNoteDisplay.hidden = true;
      }
      renderGrid();
      showToast('Note updated in database!', 'success');
    } catch (err) {
      showToast(`Could not update note: ${err.message}`, 'error');
    } finally {
      el.saveNoteBtn.disabled = false;
    }
  }

  async function undoTileViaApi(tileNum) {
    el.markUnfinishedBtn.disabled = true;
    try {
      const data = await apiFetch(`/api/tiles/${tileNum}/undo`, { method: 'POST' });
      applySingleTileFromApi(data.tile);
      closeModal(el.tileModal);
      snapshotMilestones();
      renderAll();
      showToast(`Marked ${formatINR(tileNum)} as unfinished.`, 'info');
    } catch (err) {
      showToast(`Could not undo tile: ${err.message}`, 'error');
    } finally {
      el.markUnfinishedBtn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------------
     8B. Google-Only Authentication Flow
     ------------------------------------------------------------------------ */
  let googleButtonInitialized = false;
  let cachedGoogleClientId = null;

  function renderUserProfile(user) {
    state.user = user;
    const displayName = user?.name || user?.email || 'Account';
    const firstName = displayName.split(/\s+/)[0];
    el.userName.textContent = firstName;
    if (el.greetingUserName) el.greetingUserName.textContent = firstName;
    el.userName.title = `${displayName}${user?.email ? ` (${user.email})` : ''}`;
    el.userInitials.textContent = displayName.charAt(0).toUpperCase() || 'S';

    if (user?.picture) {
      el.userAvatar.src = user.picture;
      el.userAvatar.hidden = false;
      el.userInitials.hidden = true;
      el.userAvatar.onerror = () => {
        el.userAvatar.hidden = true;
        el.userInitials.hidden = false;
      };
    } else {
      el.userAvatar.hidden = true;
      el.userInitials.hidden = false;
    }
  }

  function clearUserState() {
    state.user = null;
    state.upiId = '';
    state.completedTiles = {};
    suggestedTiles = [];
    lastBulkAmount = null;
    bulkAlternativeMode = 0;
    activeTileModalNumber = null;
    pulsedTileNumber = null;
    unlockedMilestoneIds = new Set();
    el.bulkResultArea.hidden = true;
    el.bulkClearBtn.hidden = true;
    el.randomBanner.hidden = true;
    closeModal(el.tileModal);
    closeModal(el.bulkConfirmModal);
    closeModal(el.settingsModal);
  }

  function showAuthScreen(errorMessage = '') {
    el.appShell.hidden = true;
    el.authScreen.hidden = false;
    el.authLoadingText.hidden = true;

    if (errorMessage) {
      el.authErrorBox.textContent = errorMessage;
      el.authErrorBox.hidden = false;
    } else {
      el.authErrorBox.hidden = true;
    }
  }

  function showAppScreen() {
    el.authScreen.hidden = true;
    el.appShell.hidden = false;
  }

  function handleSessionExpired() {
    clearUserState();
    showAuthScreen('Your session expired. Please sign in with Google again.');
    initGoogleButtonIfNeeded();
  }

  async function handleGoogleCredential(response) {
    if (!response || !response.credential) {
      showAuthScreen('Google sign-in did not return a valid token. Please try again.');
      return;
    }

    el.authErrorBox.hidden = true;
    el.authLoadingText.textContent = 'Signing you in with Google…';
    el.authLoadingText.hidden = false;

    try {
      const data = await apiFetch('/api/auth/google', {
        method: 'POST',
        skipAuthRedirect: true,
        body: JSON.stringify({ credential: response.credential })
      });

      renderUserProfile(data.user);
      showAppScreen();
      await loadInitialData();
      showToast(`Welcome, ${data.user.name.split(/\s+/)[0]}!`, 'success');
    } catch (err) {
      showAuthScreen(err.message || 'Could not sign in with Google. Please try again.');
    }
  }

  function waitForGoogleIdentity(timeoutMs = 7000) {
    return new Promise((resolve) => {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        return resolve(true);
      }
      const started = Date.now();
      const timer = setInterval(() => {
        if (window.google && window.google.accounts && window.google.accounts.id) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, 120);
    });
  }

  async function initGoogleButtonIfNeeded() {
    // Inside the Android app, Google blocks WebView sign-in; use native Chrome Custom Tab bridge
    if (isAndroidApp() && typeof window.AndroidApp.startGoogleSignIn === 'function') {
      el.googleBtnWrap.hidden = true;
      el.authSetupNotice.hidden = true;
      el.googlePreviewBtn.hidden = false;
      el.authLoadingText.hidden = true;
      return;
    }

    try {
      if (!cachedGoogleClientId) {
        const cfg = await apiFetch('/api/auth/config', { skipAuthRedirect: true });
        if (!cfg.configured || !cfg.clientId) {
          el.googleBtnWrap.hidden = true;
          el.googlePreviewBtn.hidden = false;
          el.authSetupNotice.hidden = true;
          el.authLoadingText.hidden = true;
          return;
        }
        cachedGoogleClientId = cfg.clientId;
      }

      el.googlePreviewBtn.hidden = true;
      el.authSetupNotice.hidden = true;
      el.googleBtnWrap.hidden = false;

      const loaded = await waitForGoogleIdentity();
      if (!loaded) {
        el.authLoadingText.hidden = true;
        el.authErrorBox.textContent = 'Could not load Google Sign-In script. Check your internet connection and reload.';
        el.authErrorBox.hidden = false;
        return;
      }

      if (!googleButtonInitialized) {
        window.google.accounts.id.initialize({
          client_id: cachedGoogleClientId,
          callback: handleGoogleCredential,
          auto_select: false,
          cancel_on_tap_outside: true
        });
        googleButtonInitialized = true;
      }

      el.googleSignInBtn.innerHTML = '';
      window.google.accounts.id.renderButton(el.googleSignInBtn, {
        type: 'standard',
        theme: 'filled_blue',
        size: 'large',
        text: 'signin_with',
        shape: 'rectangular',
        logo_alignment: 'left',
        width: 248
      });
      el.authLoadingText.hidden = true;
    } catch (err) {
      el.authLoadingText.hidden = true;
      el.authErrorBox.textContent = `Could not reach the server: ${err.message}`;
      el.authErrorBox.hidden = false;
    }
  }

  async function checkAuthAndBoot() {
    el.authLoadingText.textContent = 'Checking your session…';
    el.authLoadingText.hidden = false;
    el.authScreen.hidden = false;
    el.appShell.hidden = true;

    try {
      const me = await apiFetch('/api/auth/me', { skipAuthRedirect: true });
      if (me && me.authenticated && me.user) {
        renderUserProfile(me.user);
        showAppScreen();
        await loadInitialData();
        return;
      }
    } catch (err) {
      if (err.status !== 401) {
        showAuthScreen(`Could not connect to server (${err.message}). Make sure "npm start" is running.`);
        return;
      }
    }

    const params = new URLSearchParams(window.location.search);
    const expiredNotice = params.get('authError') === 'expired'
      ? 'Sign-in link expired. Please tap Sign in with Google again.'
      : '';
    if (expiredNotice && window.history && window.history.replaceState) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }

    showAuthScreen(expiredNotice);
    await initGoogleButtonIfNeeded();
  }

  async function logoutUser() {
    el.logoutBtn.disabled = true;
    try {
      await apiFetch('/api/auth/logout', { method: 'POST', skipAuthRedirect: true });
    } catch {
      // Clear local UI even if network hiccups
    } finally {
      el.logoutBtn.disabled = false;
    }

    if (window.google && window.google.accounts && window.google.accounts.id) {
      try {
        window.google.accounts.id.disableAutoSelect();
      } catch {
        // Ignore
      }
    }

    clearUserState();
    applyTheme('dark');
    showAuthScreen('');
    await initGoogleButtonIfNeeded();
  }

  async function loadInitialData() {
    el.apiErrorBanner.hidden = true;
    try {
      const [tilesData, settingsData] = await Promise.all([
        apiFetch('/api/tiles'),
        apiFetch('/api/settings')
      ]);

      setTilesFromApi(tilesData.tiles);
      const settings = settingsData.settings || {};
      state.upiId = typeof settings.upi_id === 'string' ? settings.upi_id : '';
      applyTheme(settings.theme === 'light' ? 'light' : 'dark');

      snapshotMilestones();
      renderAll();
    } catch (err) {
      el.apiErrorText.textContent = `Could not connect to backend API (${err.message}). Make sure "npm start" is running.`;
      el.apiErrorBanner.hidden = false;
      renderAll();
    }
  }

  function setFilter(filter) {
    activeFilter = filter;
    el.filterBtns.forEach((btn) => {
      const active = btn.dataset.filter === filter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    renderGrid();
  }

  function jumpAndPulseTile(tileNum) {
    if (activeFilter === 'completed' && !isTileCompleted(tileNum)) setFilter('all');
    if (activeFilter === 'remaining' && isTileCompleted(tileNum)) setFilter('all');
    if (searchQuery) {
      searchQuery = '';
      el.searchInput.value = '';
      el.searchClearBtn.hidden = true;
    }

    pulsedTileNumber = tileNum;
    renderGrid();

    const btn = el.tilesGrid.querySelector(`[data-tile="${tileNum}"]`);
    if (btn) {
      btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
      btn.focus({ preventScroll: true });
    }

    clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => {
      pulsedTileNumber = null;
      const currentBtn = el.tilesGrid.querySelector(`[data-tile="${tileNum}"]`);
      if (currentBtn) currentBtn.classList.remove('is-pulse');
    }, 2200);
  }

  function pickRandomRemainingTile() {
    const remaining = getRemainingTiles();
    if (remaining.length === 0) {
      showToast('Every single tile is already completed! Congratulations!', 'milestone');
      return;
    }

    const picked = remaining[Math.floor(Math.random() * remaining.length)];
    jumpAndPulseTile(picked);

    el.randomBanner.hidden = false;
    el.randomBanner.innerHTML = `
      <span>Random pick for today: <strong>${formatINR(picked)}</strong>${picked >= HIGH_VALUE_THRESHOLD ? ' (₹300+ tile!)' : ''}</span>
      <div class="random-banner-actions">
        <button type="button" class="btn btn-primary btn-sm" id="randomOpenBtn">Open ${formatINR(picked)}</button>
        <button type="button" class="btn btn-ghost btn-sm" id="randomDismissBtn">Dismiss</button>
      </div>
    `;

    document.getElementById('randomOpenBtn').addEventListener('click', () => openTileModal(picked));
    document.getElementById('randomDismissBtn').addEventListener('click', () => {
      el.randomBanner.hidden = true;
    });
  }

  /* ------------------------------------------------------------------------
     9. Modal Controllers
     ------------------------------------------------------------------------ */
  function openModal(modalEl) {
    modalEl.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(modalEl) {
    modalEl.hidden = true;
    const anyOpen = [!el.tileModal.hidden, !el.bulkConfirmModal.hidden, !el.settingsModal.hidden].some(Boolean);
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  function openTileModal(tileNum) {
    activeTileModalNumber = tileNum;
    const completed = isTileCompleted(tileNum);

    el.tileModalTitle.textContent = formatINR(tileNum);
    el.tileModalSubtitle.textContent = `Tile #${tileNum} of ${TOTAL_TILES}`;
    el.tileModalBadge.hidden = tileNum < HIGH_VALUE_THRESHOLD;

    if (completed) {
      const entry = state.completedTiles[String(tileNum)];
      el.tileUncompletedView.hidden = true;
      el.tileCompletedView.hidden = false;

      el.completedDateText.textContent = formatLongDate(entry.date);
      if (entry.note) {
        el.completedNoteDisplay.textContent = entry.note;
        el.completedNoteDisplay.hidden = false;
      } else {
        el.completedNoteDisplay.hidden = true;
      }
      el.editNoteInput.value = entry.note || '';
    } else {
      el.tileUncompletedView.hidden = false;
      el.tileCompletedView.hidden = true;

      el.gpayOpenBtnText.textContent = 'Open Google Pay';
      el.copyAmountBtnText.textContent = `Copy ${formatINR(tileNum)}`;
      el.tileNoteInput.value = '';
      el.tileDateInput.value = toLocalISODate();

      if (isAndroidApp()) {
        // Native Android bridge launches Google Pay's bare homepage directly
        el.gpayOpenBtn.href = '#';
        el.gpayOpenBtn.removeAttribute('target');
        el.gpayOpenBtn.removeAttribute('rel');
        el.gpayOpenBtn.classList.remove('is-disabled');
        el.copyUpiBtn.hidden = !state.upiId;
        el.upiHintText.textContent = `Opens Google Pay homepage directly — send ${formatINR(tileNum)} to anyone you choose, then tap Mark as Finished.`;
      } else {
        const isDesktop = !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
        if (state.upiId) {
          el.gpayOpenBtn.href = buildDirectGpayUrl(state.upiId);
          el.gpayOpenBtn.classList.remove('is-disabled');
          if (isDesktop) {
            el.gpayOpenBtn.setAttribute('target', '_blank');
            el.gpayOpenBtn.setAttribute('rel', 'noopener noreferrer');
          } else {
            el.gpayOpenBtn.removeAttribute('target');
            el.gpayOpenBtn.removeAttribute('rel');
          }
          el.copyUpiBtn.hidden = false;
          el.upiHintText.textContent = `Opens Google Pay app directly (${state.upiId}). No amount is locked—then tap Mark as Finished.`;
        } else {
          el.gpayOpenBtn.href = '#';
          el.gpayOpenBtn.removeAttribute('target');
          el.gpayOpenBtn.removeAttribute('rel');
          el.gpayOpenBtn.classList.add('is-disabled');
          el.copyUpiBtn.hidden = true;
          el.upiHintText.innerHTML = 'Set your UPI ID once to open Google Pay directly. <button type="button" id="openSettingsFromUpi">Set My UPI ID</button>';
          const quickLink = document.getElementById('openSettingsFromUpi');
          if (quickLink) {
            quickLink.addEventListener('click', () => {
              closeModal(el.tileModal);
              openSettingsModal(true);
            });
          }
        }
      }
    }

    openModal(el.tileModal);
  }

  function openBulkConfirmModal(tiles) {
    const sum = tiles.reduce((acc, n) => acc + n, 0);
    el.bulkConfirmSummary.textContent = `Mark ${tiles.length} tiles totaling ${formatINR(sum)} as finished in one transaction?`;
    el.bulkConfirmChips.innerHTML = tiles
      .map((n) => `<span class="tile-chip${n >= HIGH_VALUE_THRESHOLD ? ' tile-chip--gold' : ''}">${formatINR(n)}</span>`)
      .join('');
    el.bulkConfirmNote.value = '';
    el.bulkConfirmDate.value = toLocalISODate();
    el.bulkConfirmSubmit.dataset.tiles = JSON.stringify(tiles);
    openModal(el.bulkConfirmModal);
  }

  function openSettingsModal(focusUpi = false) {
    el.upiIdInput.value = state.upiId;
    el.upiSavedStatus.textContent = '';
    el.upiSavedStatus.classList.remove('is-error');
    el.resetConfirmGroup.hidden = true;
    openModal(el.settingsModal);
    if (focusUpi) {
      setTimeout(() => el.upiIdInput.focus(), 80);
    }
  }

  /* ------------------------------------------------------------------------
     10. Backup Export (JSON & CSV) & Import (JSON) via API
     ------------------------------------------------------------------------ */
  function triggerServerDownload(url, label) {
    const link = document.createElement('a');
    link.href = url;
    document.body.appendChild(link);
    link.click();
    link.remove();
    showToast(`Downloading ${label} backup...`, 'success');
  }

  function handleImportJSON(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const data = await apiFetch('/api/backup/import', {
          method: 'POST',
          body: JSON.stringify(parsed)
        });

        setTilesFromApi(data.tiles);
        if (data.settings) {
          state.upiId = data.settings.upi_id || '';
          el.upiIdInput.value = state.upiId;
          applyTheme(data.settings.theme === 'light' ? 'light' : 'dark');
        }

        snapshotMilestones();
        clearBulkSelection();
        renderAll();

        showToast(`Backup imported! Restored ${data.restoredCount} completed tile${data.restoredCount === 1 ? '' : 's'}.`, 'success');
        closeModal(el.settingsModal);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to import JSON backup.', 'error');
      } finally {
        el.importJsonInput.value = '';
      }
    };
    reader.onerror = () => {
      showToast('Could not read the selected file.', 'error');
      el.importJsonInput.value = '';
    };
    reader.readAsText(file);
  }

  /* ------------------------------------------------------------------------
     11. Toast Notifications & Lightweight Confetti Canvas
     ------------------------------------------------------------------------ */
  function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('is-leaving');
      setTimeout(() => toast.remove(), 260);
    }, 3400);
  }

  const confettiState = {
    particles: [],
    rafId: null
  };

  function fireConfetti(count = 100) {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    const canvas = el.confettiCanvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = ['#10b981', '#38bdf8', '#f59e0b', '#f43f5e', '#a78bfa', '#ffffff'];
    const originX = window.innerWidth * 0.5;
    const originY = window.innerHeight * 0.35;

    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 4 + Math.random() * 9;
      confettiState.particles.push({
        x: originX + (Math.random() - 0.5) * 140,
        y: originY + (Math.random() - 0.5) * 40,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 4.5,
        size: 5 + Math.random() * 6,
        color: colors[i % colors.length],
        rotation: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.25,
        life: 1,
        decay: 0.008 + Math.random() * 0.009,
        shape: Math.random() > 0.4 ? 'rect' : 'circle'
      });
    }

    if (!confettiState.rafId) {
      const step = () => {
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

        confettiState.particles = confettiState.particles.filter((p) => p.life > 0);

        for (const p of confettiState.particles) {
          p.vy += 0.22;
          p.vx *= 0.99;
          p.x += p.vx;
          p.y += p.vy;
          p.rotation += p.vr;
          p.life -= p.decay;

          ctx.save();
          ctx.globalAlpha = Math.max(0, p.life);
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rotation);
          ctx.fillStyle = p.color;

          if (p.shape === 'rect') {
            ctx.fillRect(-p.size / 2, -p.size / 3, p.size, p.size * 0.65);
          } else {
            ctx.beginPath();
            ctx.arc(0, 0, p.size * 0.45, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }

        if (confettiState.particles.length > 0) {
          confettiState.rafId = requestAnimationFrame(step);
        } else {
          ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
          confettiState.rafId = null;
        }
      };

      confettiState.rafId = requestAnimationFrame(step);
    }
  }

  /* ------------------------------------------------------------------------
     12. Event Listeners & Initialization
     ------------------------------------------------------------------------ */
  function bindEvents() {
    el.apiRetryBtn.addEventListener('click', loadInitialData);
    el.logoutBtn.addEventListener('click', logoutUser);
    el.googlePreviewBtn.addEventListener('click', () => {
      if (isAndroidApp() && typeof window.AndroidApp.startGoogleSignIn === 'function') {
        el.authErrorBox.hidden = true;
        window.AndroidApp.startGoogleSignIn();
        return;
      }
      el.authSetupNotice.hidden = false;
      el.authSetupNotice.classList.remove('is-highlight');
      void el.authSetupNotice.offsetWidth;
      el.authSetupNotice.classList.add('is-highlight');
    });

    // Theme toggle (optimistic UI + backend persistence)
    el.themeToggleBtn.addEventListener('click', async () => {
      const nextTheme = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme(nextTheme);
      try {
        await apiFetch('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ theme: nextTheme })
        });
      } catch (err) {
        showToast(`Could not save theme preference: ${err.message}`, 'error');
      }
    });

    // Settings open/close
    el.settingsBtn.addEventListener('click', () => openSettingsModal(false));
    el.settingsModalClose.addEventListener('click', () => closeModal(el.settingsModal));

    // Tile grid delegation
    el.tilesGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('.tile-btn');
      if (!btn) return;
      const tileNum = Number(btn.dataset.tile);
      if (tileNum >= 1 && tileNum <= TOTAL_TILES) {
        openTileModal(tileNum);
      }
    });

    // Filter buttons
    el.filterBtns.forEach((btn) => {
      btn.addEventListener('click', () => setFilter(btn.dataset.filter));
    });

    // Search
    el.searchInput.addEventListener('input', () => {
      searchQuery = el.searchInput.value.trim();
      el.searchClearBtn.hidden = !searchQuery;
      renderGrid();
    });

    el.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const cleanNum = Number(searchQuery.replace(/[^\d]/g, ''));
        if (Number.isInteger(cleanNum) && cleanNum >= 1 && cleanNum <= TOTAL_TILES) {
          event.preventDefault();
          jumpAndPulseTile(cleanNum);
        }
      }
    });

    el.searchClearBtn.addEventListener('click', () => {
      searchQuery = '';
      el.searchInput.value = '';
      el.searchClearBtn.hidden = true;
      renderGrid();
      el.searchInput.focus();
    });

    el.resetFiltersBtn.addEventListener('click', () => {
      searchQuery = '';
      el.searchInput.value = '';
      el.searchClearBtn.hidden = true;
      setFilter('all');
    });

    // Random Day Picker
    el.randomPickBtn.addEventListener('click', pickRandomRemainingTile);

    // Bulk Deposit Helper
    el.bulkForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const rawVal = Number(el.bulkAmountInput.value);
      bulkAlternativeMode = 0;
      runBulkLookup(Math.round(rawVal), 0);
    });

    el.bulkClearBtn.addEventListener('click', clearBulkSelection);

    // Tile Action Modal
    el.tileModalClose.addEventListener('click', () => closeModal(el.tileModal));
    el.tileCancelBtn.addEventListener('click', () => closeModal(el.tileModal));
    el.tileDoneCloseBtn.addEventListener('click', () => closeModal(el.tileModal));

    el.gpayOpenBtn.addEventListener('click', (event) => {
      if (isAndroidApp()) {
        event.preventDefault();
        const opened = window.AndroidApp.openGooglePay();
        if (!opened) {
          showToast('Google Pay app was not found on this phone.', 'error');
        }
        return;
      }
      if (!state.upiId) {
        event.preventDefault();
        showToast('Please save your UPI ID in Settings first so Google Pay opens directly.', 'info');
        closeModal(el.tileModal);
        openSettingsModal(true);
      }
    });

    el.copyAmountBtn.addEventListener('click', async () => {
      if (!activeTileModalNumber) return;
      const amountStr = String(activeTileModalNumber);
      const ok = await copyTextToClipboard(amountStr);
      if (ok) {
        el.copyAmountBtnText.textContent = `Copied ${formatINR(activeTileModalNumber)} ✓`;
        showToast(`Copied ${formatINR(activeTileModalNumber)}!`, 'success');
        setTimeout(() => {
          if (activeTileModalNumber) {
            el.copyAmountBtnText.textContent = `Copy ${formatINR(activeTileModalNumber)}`;
          }
        }, 1800);
      } else {
        showToast('Could not copy automatically — please copy it manually.', 'error');
      }
    });

    el.copyUpiBtn.addEventListener('click', async () => {
      if (!state.upiId) return;
      const ok = await copyTextToClipboard(state.upiId);
      if (ok) {
        showToast(`Copied UPI ID: ${state.upiId}`, 'success');
      } else {
        showToast('Could not copy automatically — please copy it manually.', 'error');
      }
    });

    el.markFinishedBtn.addEventListener('click', () => {
      if (!activeTileModalNumber) return;
      completeSingleTile(
        activeTileModalNumber,
        el.tileDateInput.value || toLocalISODate(),
        el.tileNoteInput.value
      );
    });

    el.saveNoteBtn.addEventListener('click', () => {
      if (!activeTileModalNumber || !isTileCompleted(activeTileModalNumber)) return;
      saveTileNoteViaApi(activeTileModalNumber, el.editNoteInput.value);
    });

    el.markUnfinishedBtn.addEventListener('click', () => {
      if (!activeTileModalNumber) return;
      undoTileViaApi(activeTileModalNumber);
    });

    // Bulk Confirm Modal
    el.bulkConfirmClose.addEventListener('click', () => closeModal(el.bulkConfirmModal));
    el.bulkConfirmCancel.addEventListener('click', () => closeModal(el.bulkConfirmModal));
    el.bulkConfirmSubmit.addEventListener('click', () => {
      let tiles = [];
      try {
        tiles = JSON.parse(el.bulkConfirmSubmit.dataset.tiles || '[]');
      } catch {
        tiles = [];
      }
      if (tiles.length === 0) return;
      bulkCompleteViaApi(
        tiles,
        el.bulkConfirmDate.value || toLocalISODate(),
        el.bulkConfirmNote.value
      );
    });

    // Settings: UPI ID
    el.upiForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const value = el.upiIdInput.value.trim();

      if (value && !/^[\w.-]+@[\w.-]+$/.test(value)) {
        el.upiSavedStatus.textContent = 'Please enter a valid UPI ID (e.g., yourname@okaxis).';
        el.upiSavedStatus.classList.add('is-error');
        return;
      }

      try {
        const data = await apiFetch('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ upi_id: value })
        });
        state.upiId = data.settings.upi_id || '';
        el.upiSavedStatus.classList.remove('is-error');
        el.upiSavedStatus.textContent = state.upiId
          ? `Saved UPI ID: ${state.upiId}`
          : 'UPI ID cleared.';
        showToast(state.upiId ? 'UPI ID saved to database!' : 'UPI ID cleared.', 'success');
      } catch (err) {
        el.upiSavedStatus.classList.add('is-error');
        el.upiSavedStatus.textContent = err.message;
      }
    });

    // Settings: Export & Import via Backend API
    el.exportJsonBtn.addEventListener('click', () => triggerServerDownload('/api/backup/export?format=json', 'JSON'));
    el.exportCsvBtn.addEventListener('click', () => triggerServerDownload('/api/backup/export?format=csv', 'CSV'));
    el.importJsonBtn.addEventListener('click', () => el.importJsonInput.click());
    el.importJsonInput.addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      handleImportJSON(file);
    });

    // Settings: Reset Progress
    el.resetProgressBtn.addEventListener('click', () => {
      el.resetConfirmGroup.hidden = false;
    });
    el.resetConfirmNo.addEventListener('click', () => {
      el.resetConfirmGroup.hidden = true;
    });
    el.resetConfirmYes.addEventListener('click', async () => {
      el.resetConfirmYes.disabled = true;
      try {
        const data = await apiFetch('/api/reset', { method: 'POST' });
        setTilesFromApi(data.tiles);
        snapshotMilestones();
        clearBulkSelection();
        el.randomBanner.hidden = true;
        el.resetConfirmGroup.hidden = true;
        renderAll();
        closeModal(el.settingsModal);
        showToast('All progress has been reset in savings.db.', 'info');
      } catch (err) {
        showToast(`Reset failed: ${err.message}`, 'error');
      } finally {
        el.resetConfirmYes.disabled = false;
      }
    });

    // Close modals on backdrop click
    [el.tileModal, el.bulkConfirmModal, el.settingsModal].forEach((modal) => {
      modal.addEventListener('click', (event) => {
        if (event.target === modal) closeModal(modal);
      });
    });

    // Close modals on Escape key
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!el.tileModal.hidden) closeModal(el.tileModal);
      else if (!el.bulkConfirmModal.hidden) closeModal(el.bulkConfirmModal);
      else if (!el.settingsModal.hidden) closeModal(el.settingsModal);
    });

    // Keep confetti canvas sized smoothly on resize
    window.addEventListener('resize', () => {
      if (!confettiState.rafId) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      el.confettiCanvas.width = window.innerWidth * dpr;
      el.confettiCanvas.height = window.innerHeight * dpr;
      const ctx = el.confettiCanvas.getContext('2d');
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
  }

  function init() {
    bindEvents();
    checkAuthAndBoot();
  }

  init();
})();
