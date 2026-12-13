'use strict';

/* 点数对决 · 前端 */

const $id = (id) => document.getElementById(id);

const store = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (_) {
      /* ignore */
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch (_) {
      /* ignore */
    }
  },
};

const S = {
  ws: null,
  connected: false,
  state: null,
  you: null,
  code: null,
  token: null,
  rejoin: null,
  pending: [],
  reconnectTimer: null,
  reconnectDelay: 800,
  kicked: false,
  leaving: false,
  replaced: false,
  screen: null,
  gameId: null,
  handNo: null,
  logKey: null,
  logIds: new Set(),
  logFirstId: 0,
  chatKey: null,
  chatIds: new Set(),
  chatFirstId: 0,
  chatUnread: 0,
  side: 'log',
  actionTitle: '',
  actionSubBase: '',
  foldUntil: 0,
  foldTimer: null,
  sound: store.get('sd_sound') !== 'off',
  audio: null,
  lastFlip: 0,
  serverOffset: 0,
  lastCheckId: null,
  lastCycle: null,
  lastBurnCycle: null,
  lastBurnCount: 0,
  confettiFor: null,
};

const KIND_CLASSES = new Set([
  'info',
  'bet',
  'draw',
  'win',
  'out',
  'warn',
  'sys',
  'fold',
]);

const SEAT_HUES = [152, 196, 42, 212, 96, 286, 22, 330];

/* ---------- 基础工具 ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function initial(name) {
  return Array.from(String(name || '?'))[0] || '?';
}

function seatHue(seat) {
  return SEAT_HUES[Math.abs(Number(seat) || 0) % SEAT_HUES.length];
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch (_) {
    return '';
  }
}

function cardText(card) {
  return card ? `${card.rank}${card.suit}` : '';
}

function nameOf(st, id) {
  const p = st && st.players ? st.players.find((x) => x.id === id) : null;
  return p ? p.name : '某位玩家';
}

function cardNode(card, size) {
  const node = el(
    'div',
    `playing-card ${size || 'card-md'} ${card.red ? 'red' : 'black'}`
  );
  node.setAttribute('aria-label', `${card.rank}${card.suit}`);
  const corner = el('span', 'pc-corner');
  corner.append(el('span', null, card.rank), el('span', null, card.suit));
  const corner2 = corner.cloneNode(true);
  corner2.classList.add('br');
  const center = el('span', 'pc-center', card.suit);
  node.append(corner, corner2, center);
  return node;
}

function backNode(size) {
  return el('div', `playing-card back ${size || 'card-lg'}`);
}

function cleanName(raw) {
  let s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > 12) s = chars.slice(0, 12).join('');
  return s;
}

/* ---------- 提示 / 连接条 ---------- */

function toast(message, kind) {
  const box = $id('toasts');
  if (!box) return;
  const item = el('div', `toast ${kind || ''}`);
  item.textContent = message;
  box.append(item);
  while (box.children.length > 4) box.firstElementChild.remove();
  setTimeout(() => {
    item.classList.add('out');
    setTimeout(() => item.remove(), 260);
  }, 3400);
}

function showConn(text) {
  const banner = $id('connBanner');
  if (!banner) return;
  $id('connText').textContent = text || '正在连接…';
  banner.classList.remove('hidden');
}

function hideConn() {
  $id('connBanner').classList.add('hidden');
}

/* ---------- 音效 ---------- */

function initAudio() {
  if (S.audio) {
    if (S.audio.state === 'suspended') S.audio.resume().catch(() => {});
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    S.audio = new AC();
  } catch (_) {
    S.audio = null;
  }
}

function tone(freq, start, dur, type, vol) {
  if (!S.audio) return;
  try {
    const osc = S.audio.createOscillator();
    const gain = S.audio.createGain();
    const t0 = S.audio.currentTime + start;
    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(vol == null ? 0.035 : vol, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain).connect(S.audio.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  } catch (_) {
    /* ignore */
  }
}

function playSound(kind) {
  if (!S.sound) return;
  initAudio();
  if (!S.audio) return;
  if (kind === 'flip') {
    const now = Date.now();
    if (now - S.lastFlip < 90) return;
    S.lastFlip = now;
    tone(320, 0, 0.05, 'square', 0.012);
    return;
  }
  if (kind === 'turn') {
    tone(660, 0, 0.1, 'sine', 0.03);
    tone(880, 0.1, 0.16, 'sine', 0.025);
    return;
  }
  if (kind === 'win') {
    tone(523, 0, 0.16, 'triangle', 0.04);
    tone(659, 0.11, 0.16, 'triangle', 0.04);
    tone(784, 0.22, 0.2, 'triangle', 0.04);
    tone(1046, 0.35, 0.36, 'triangle', 0.035);
    return;
  }
  if (kind === 'settle') {
    tone(392, 0, 0.14, 'sine', 0.025);
    tone(523, 0.12, 0.2, 'sine', 0.025);
    return;
  }
  if (kind === 'out') {
    tone(180, 0, 0.3, 'sawtooth', 0.03);
    return;
  }
  if (kind === 'error') {
    tone(150, 0, 0.18, 'square', 0.03);
  }
}

function updateSoundBtn() {
  const btn = $id('soundBtn');
  if (!btn) return;
  btn.textContent = S.sound ? '🔊' : '🔇';
  btn.setAttribute('aria-label', S.sound ? '关闭音效' : '开启音效');
  btn.title = S.sound ? '关闭音效' : '开启音效';
}

/* ---------- 连接 ---------- */

function ensureSocket() {
  if (
    S.ws &&
    (S.ws.readyState === WebSocket.OPEN ||
      S.ws.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  let ws;
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
  } catch (err) {
    toast('无法连接服务器：' + err.message, 'error');
    return;
  }
  S.ws = ws;
  S.connected = false;
  showConn('正在连接服务器…');

  ws.onopen = () => {
    if (S.ws !== ws) return;
    S.connected = true;
    S.reconnectDelay = 800;
    hideConn();
    if (S.rejoin) {
      sendRaw({ type: 'rejoin', code: S.rejoin.code, token: S.rejoin.token });
    }
    while (S.pending.length) {
      sendRaw(S.pending.shift());
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    handleMessage(msg);
  };

  ws.onclose = (event) => {
    if (S.ws === ws) S.ws = null;
    S.connected = false;
    if (event.code === 4001) {
      if (S.replaced) return;
      S.replaced = true;
      S.rejoin = null;
      S.state = null;
      S.you = null;
      S.code = null;
      S.token = null;
      showHome();
      toast('该座位已在另一个页面打开', 'error');
      return;
    }
    if (S.replaced || S.kicked || S.leaving) return;
    if (S.rejoin || (S.code && S.token)) {
      S.rejoin = { code: S.code, token: S.token };
      showConn('连接断开，正在重连…');
      scheduleReconnect();
    } else if (S.pending.length) {
      showConn('正在连接服务器…');
      scheduleReconnect();
    }
  };

  ws.onerror = () => {};
}

function sendRaw(msg) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) {
    try {
      S.ws.send(JSON.stringify(msg));
    } catch (_) {
      /* ignore */
    }
  }
}

function send(msg) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) {
    sendRaw(msg);
    return;
  }
  if (msg.type === 'create' || msg.type === 'join' || msg.type === 'rejoin') {
    S.pending.push(msg);
    ensureSocket();
    return;
  }
  toast('连接已断开，正在重连…', 'error');
  ensureSocket();
}

function scheduleReconnect() {
  if (S.reconnectTimer) return;
  const delay = S.reconnectDelay;
  S.reconnectDelay = Math.min(8000, Math.round(S.reconnectDelay * 1.6));
  S.reconnectTimer = setTimeout(() => {
    S.reconnectTimer = null;
    if (!S.connected) ensureSocket();
  }, delay);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'joined') {
    S.code = msg.code;
    S.token = msg.token;
    S.rejoin = { code: msg.code, token: msg.token };
    S.kicked = false;
    S.leaving = false;
    S.replaced = false;
    store.set('sd_token_' + msg.code, msg.token);
    hideConn();
    try {
      history.replaceState(null, '', location.pathname + '?room=' + msg.code);
    } catch (_) {
      /* ignore */
    }
    return;
  }

  if (msg.type === 'state') {
    handleState(msg.state);
    return;
  }

  if (msg.type === 'error') {
    toast(msg.message || '操作失败', 'error');
    if (msg.fatal) handleFatal(msg.message || '加入房间失败');
    return;
  }

  if (msg.type === 'replaced') {
    S.replaced = true;
    S.rejoin = null;
    S.state = null;
    S.you = null;
    S.code = null;
    S.token = null;
    showHome();
    toast(msg.message || '该座位已在另一个页面打开', 'error');
    return;
  }

  if (msg.type === 'kicked') {
    const code = S.code;
    if (code) store.remove('sd_token_' + code);
    S.kicked = true;
    S.state = null;
    S.you = null;
    S.code = null;
    S.token = null;
    S.rejoin = null;
    showHome();
    toast(msg.message || '你已被移出房间', 'error');
    return;
  }

  if (msg.type === 'left') {
    const code = S.code;
    if (code) store.remove('sd_token_' + code);
    S.leaving = true;
    S.state = null;
    S.you = null;
    S.code = null;
    S.token = null;
    S.rejoin = null;
    showHome();
    toast(msg.message || '已离开房间');
    return;
  }

  if (msg.type === 'room_closed') {
    const code = S.code;
    if (code) store.remove('sd_token_' + code);
    S.state = null;
    S.you = null;
    S.code = null;
    S.token = null;
    S.rejoin = null;
    showHome();
    toast(msg.message || '房间已关闭', 'error');
    return;
  }
}

function handleFatal(message) {
  const code = S.code || (S.rejoin && S.rejoin.code);
  if (code) store.remove('sd_token_' + code);
  S.rejoin = null;
  S.state = null;
  S.you = null;
  S.code = null;
  S.token = null;
  showHome();
  if (code) {
    $id('roomCode').value = code;
    switchHomeTab('join');
  }
  toast(message, 'error');
}

/* ---------- 状态 / 渲染 ---------- */

function handleState(st) {
  if (!st || typeof st !== 'object') return;
  const prev = S.state;
  const prevGameId = S.gameId;
  S.state = st;
  S.you = st.you;
  S.serverOffset = (st.serverNow || Date.now()) - Date.now();

  if (st.code) {
    S.code = st.code;
    if (S.token) S.rejoin = { code: st.code, token: S.token };
  }

  if (st.gameId !== prevGameId) {
    S.gameId = st.gameId;
    S.logKey = null;
    S.logIds.clear();
    S.logFirstId = 0;
    S.handNo = null;
    S.lastCheckId = null;
    S.lastCycle = null;
    S.lastBurnCycle = null;
    S.lastBurnCount = 0;
    S.confettiFor = null;
    const pane = $id('logPane');
    if (pane) pane.replaceChildren();
  }

  render(prev);
  afterRenderSound(st, prev);
}

function render(prev) {
  const st = S.state;
  if (!st) return;

  if (st.phase === 'lobby') {
    switchScreen('lobby');
    renderLobby(st);
  } else {
    switchScreen('game');
    renderGame(st, prev);
  }
  renderLog(st);
  renderChat(st);
  renderOverlays(st);
}

function switchScreen(name) {
  const screens = {
    home: 'screen-home',
    lobby: 'screen-lobby',
    game: 'screen-game',
  };
  for (const key of Object.keys(screens)) {
    const node = $id(screens[key]);
    if (node) node.classList.toggle('hidden', key !== name);
  }
  if (S.screen !== name) {
    S.screen = name;
    try {
      window.scrollTo(0, 0);
    } catch (_) {
      /* ignore */
    }
  }
}

function afterRenderSound(st, prev) {
  if (!S.you) return;
  const myTurn =
    st.phase === 'betting' && st.turn && st.turn.playerId === S.you.id;
  const prevMyTurn =
    prev &&
    prev.phase === 'betting' &&
    prev.turn &&
    prev.turn.playerId === S.you.id;
  if (myTurn && !prevMyTurn) {
    playSound('turn');
    toast('轮到你了', 'ok');
  }

  const newCheck =
    st.check &&
    (!prev ||
      !prev.check ||
      st.check.id !== prev.check.id ||
      st.cycle !== prev.cycle);
  if (newCheck) playSound('flip');
  if (st.burns.length > ((prev && prev.burns && prev.burns.length) || 0)) {
    playSound('flip');
  }
  if (st.phase === 'settle' && (!prev || prev.phase !== 'settle')) {
    playSound(
      st.lastSettle && st.lastSettle.winnerId === S.you.id ? 'win' : 'settle'
    );
  }
  if (st.match && (!prev || !prev.match)) playSound('win');
  if (
    st.lastSettle &&
    st.lastSettle.eliminated &&
    st.lastSettle.eliminated.length &&
    (!prev || !prev.lastSettle || prev.lastSettle.id !== st.lastSettle.id)
  ) {
    playSound('out');
  }
}

/* ---------- 大厅 ---------- */

function renderLobby(st) {
  const players = st.players.slice().sort((a, b) => a.seat - b.seat);
  $id('lobbyCode').textContent = st.code || '----';
  $id('lobbyCount').textContent = `${players.length} / ${st.config.maxPlayers}`;

  const list = $id('lobbyPlayers');
  list.replaceChildren();
  for (const p of players) {
    const row = el('li', 'lobby-row');
    const avatar = el('span', 'avatar', initial(p.name));
    avatar.style.setProperty('--h', seatHue(p.seat));

    const name = el('span', 'name', p.name);
    row.append(avatar, name);

    if (p.id === st.you.id) row.append(el('span', 'you-badge', '你'));
    if (p.isHost) row.append(el('span', 'badge-host', '房主'));

    row.append(el('span', 'online-dot' + (p.connected ? '' : ' off')));

    if (st.you.isHost && p.id !== st.you.id) {
      const kick = el('button', 'kick-btn', '移出');
      kick.type = 'button';
      kick.dataset.kick = p.id;
      row.append(kick);
    }
    list.append(row);
  }

  const isHost = Boolean(st.you.isHost);
  const offline = players.some((p) => !p.connected);
  const startBtn = $id('startBtn');
  startBtn.classList.toggle('hidden', !isHost);
  startBtn.disabled = players.length < 2 || offline;
  $id('startHint').textContent = !isHost
    ? '等待房主开始…'
    : players.length < 2
      ? '至少 2 人即可开始'
      : offline
        ? '有玩家离线，请等待重连或移出'
        : '人齐了，开始吧';

  const settings = $id('lobbySettings');
  settings.replaceChildren();
  const addRow = (label, value, gold) => {
    settings.append(el('dt', null, label));
    settings.append(el('dd', gold ? 'gold' : null, value));
  };
  addRow('人数上限', `${st.config.maxPlayers} 人`);
  addRow('初始点数', `${st.config.startingPoints} 点`, true);
  addRow(
    '淘汰结算',
    st.config.eliminationMode === 'hand' ? '每手结算' : '整局结算'
  );
  addRow('强制下注', '无');
  addRow(
    '下注额',
    st.config.eliminationMode === 'hand' ? '1 点起，淘汰 +1' : '恒为 1 点'
  );
}

/* ---------- 牌桌 ---------- */

function renderGame(st, prev) {
  $id('gameCode').textContent = st.code || '----';
  $id('handNo').textContent = st.handNo || 0;
  $id('betLevel').textContent = st.betLevel || 1;
  $id('potValue').textContent = st.pot || 0;
  $id('potValue2').textContent = st.pot || 0;
  $id('deckCount').textContent = st.deckCount || 0;
  $id('deckCount2').textContent = st.deckCount || 0;
  $id('discardCount').textContent = st.discardCount || 0;

  const endBtn = $id('endMatchBtn');
  endBtn.classList.toggle(
    'hidden',
    !st.you.isHost || st.phase === 'ended' || Boolean(st.match)
  );

  renderDealer(st);
  renderPlayers(st, prev);
  renderActions(st);
}

function renderDealer(st) {
  const turnName = st.turn ? nameOf(st, st.turn.playerId) : '—';
  let label = '等待开始';
  if (st.match) label = '对局结束';
  else if (st.phase === 'betting') {
    label =
      st.betRound > 1
        ? `第 ${st.betRound} 轮下注 · 等待 ${turnName} 决定`
        : `下注阶段 · 等待 ${turnName} 决定`;
  }
  else if (st.phase === 'drawing') label = '发牌员翻牌中…';
  else if (st.phase === 'settle') {
    label = st.lastSettle && st.lastSettle.winnerName
      ? `${st.lastSettle.winnerName} 赢得底池`
      : '本手结算';
  } else if (st.phase === 'ended') label = '对局结束';
  else if (st.phase === 'dealing') label = '正在发牌…';
  $id('dealerLabel').textContent = label;

  const slot = $id('checkSlot');
  slot.replaceChildren();
  slot.classList.remove('empty');
  const isNewCheck =
    st.check &&
    (S.lastCheckId !== st.check.id || S.lastCycle !== st.cycle);
  if (st.check) {
    const node = cardNode(st.check, 'card-lg');
    if (isNewCheck) node.classList.add('flip-in');
    slot.append(node);
  } else if (st.phase === 'betting') {
    slot.append(backNode('card-lg'));
  } else {
    slot.classList.add('empty');
  }
  S.lastCheckId = st.check ? st.check.id : null;
  S.lastCycle = st.cycle == null ? 0 : st.cycle;

  const burns = $id('burnsRow');
  burns.replaceChildren();
  const sameCycle = S.lastBurnCycle === st.cycle;
  const previousBurns = sameCycle ? S.lastBurnCount : 0;
  const burnsList = st.burns || [];
  for (let i = 0; i < 3; i++) {
    if (burnsList[i]) {
      const node = cardNode(burnsList[i], 'small-burn');
      if (i >= previousBurns) node.classList.add('flip-in');
      burns.append(node);
    } else {
      burns.append(el('div', 'burn-slot'));
    }
  }
  S.lastBurnCycle = st.cycle;
  S.lastBurnCount = burnsList.length;

  const discard = $id('discardRow');
  discard.replaceChildren();
  const all = st.discard || [];
  if (all.length) {
    for (const card of all) {
      const node = cardNode(card, 'card-xs');
      node.classList.add('mini-discard');
      discard.append(node);
    }
  } else {
    discard.append(el('span', 'discard-empty', '暂无弃牌'));
  }
}

function statusForPlayer(st, p) {
  if (p.out) return { text: '已淘汰', dot: 'out' };
  if (p.folded) return { text: '已弃牌', dot: 'folded' };
  if (p.isTurn && st.phase === 'betting') return { text: '思考中…', dot: 'turn' };
  if (p.points === 0 && st.config.eliminationMode === 'match') {
    return { text: '0 点 · 自动不下注', dot: 'out' };
  }
  if (st.phase === 'betting') return { text: '等待下注', dot: '' };
  if (st.phase === 'drawing') {
    return p.contribution > 0
      ? { text: '已下注', dot: 'active' }
      : { text: '未下注', dot: '' };
  }
  if (st.phase === 'settle') return { text: '本手结束', dot: '' };
  if (st.phase === 'ended') return { text: '对局结束', dot: '' };
  return { text: '等待中', dot: '' };
}

function renderPlayers(st, prev) {
  const grid = $id('playersGrid');
  grid.replaceChildren();
  const players = st.players.slice().sort((a, b) => a.seat - b.seat);
  const newHand = st.handNo !== S.handNo;

  players.forEach((p, index) => {
    const tile = el('div', 'player-tile');
    tile.classList.toggle('is-turn', Boolean(p.isTurn && st.phase === 'betting'));
    tile.classList.toggle('you', p.id === st.you.id);
    tile.classList.toggle('is-folded', Boolean(p.folded && !p.out));
    tile.classList.toggle('is-out', Boolean(p.out));
    tile.classList.toggle(
      'winner',
      (st.phase === 'settle' &&
        st.lastSettle &&
        st.lastSettle.winnerId === p.id) ||
        (st.match && st.match.championId === p.id)
    );

    const top = el('div', 'pt-top');
    const avatar = el('span', 'avatar sm', initial(p.name));
    avatar.style.setProperty('--h', seatHue(p.seat));
    top.append(avatar, el('span', 'pt-name', p.name));
    if (p.id === st.you.id) top.append(el('span', 'you-badge', '你'));
    if (p.isHost) top.append(el('span', 'host-tag', '房主'));
    tile.append(top);

    const main = el('div', 'pt-main');
    if (p.card) {
      const cardEl = cardNode(p.card, 'card-sm');
      if (newHand) {
        cardEl.classList.add('flip-in');
        cardEl.style.animationDelay = `${index * 0.055}s`;
      }
      main.append(cardEl);
    } else {
      main.classList.add('empty-hand');
      main.append(el('span', 'hint', '—'));
    }

    const stats = el('div', 'pt-stats');
    stats.append(
      el('b', null, p.points == null ? '—' : String(p.points)),
      el('small', null, '点')
    );
    if (p.contribution > 0) {
      stats.append(el('span', 'pt-contrib', `已投入 ${p.contribution}`));
    }
    main.append(stats);
    tile.append(main);

    const foot = el('div', 'pt-foot');
    const status = statusForPlayer(st, p);
    foot.append(el('span', `status-dot ${status.dot}`.trim()));
    foot.append(el('span', 'status-text', status.text));
    if (!p.connected) foot.append(el('span', 'offline-tag', '离线'));
    tile.append(foot);

    grid.append(tile);
  });

  S.handNo = st.handNo;
}

/* ---------- 操作栏 ---------- */

function setAction(title, sub) {
  S.actionTitle = title;
  S.actionSubBase = sub || '';
  $id('actionTitle').textContent = title;
  refreshActionSub();
}

function refreshActionSub() {
  const st = S.state;
  let sub = S.actionSubBase || '';
  if (
    st &&
    st.phase === 'betting' &&
    st.turn &&
    st.turn.endsAt &&
    !st.match
  ) {
    const rem = Math.max(
      0,
      Math.ceil((st.turn.endsAt - (Date.now() + S.serverOffset)) / 1000)
    );
    sub += ` · 剩余 ${rem} 秒`;
  }
  const node = $id('actionSub');
  if (node) node.textContent = sub;
}

function addActionBtn(container, label, action, cls, disabled) {
  const btn = el('button', cls || 'act-pass', label);
  btn.type = 'button';
  btn.dataset.action = action;
  if (disabled) btn.disabled = true;
  container.append(btn);
  return btn;
}

function renderActions(st) {
  const box = $id('actionButtons');
  box.replaceChildren();
  const myTurn = Boolean(
    st.phase === 'betting' && st.turn && st.turn.playerId === st.you.id
  );
  const turnName = st.turn ? nameOf(st, st.turn.playerId) : '—';

  if (st.match) {
    setAction('对局结束', '查看最终排名，房主可以再来一局');
    return;
  }

  if (st.phase === 'ended') {
    setAction('对局结束', '查看最终排名');
    return;
  }

  if (st.you.out) {
    setAction('你已淘汰，正在观战', '可以继续观看对局，对局结束后离开房间');
    return;
  }

  if (st.you.points === 0 && st.config.eliminationMode === 'match') {
    setAction(
      '你已 0 点，自动不下注',
      '本手无法下注；整局结算时仍为 0 点将淘汰'
    );
    return;
  }

  if (st.phase === 'settle') {
    const settle = st.lastSettle;
    if (settle && settle.refunded) {
      setAction('本手作废', '已投入的点数已退还');
    } else if (settle && settle.winnerName) {
      setAction(
        '本手结算',
        `${settle.winnerName} 赢得 ${settle.pot} 点底池`
      );
    } else {
      setAction('本手结算', '即将进入下一手');
    }
    if (st.you.isHost) {
      addActionBtn(box, '立即下一手', 'next', 'act-primary');
    }
    return;
  }

  if (st.phase === 'betting') {
    const hasBet = Boolean(st.roundHasBet);
    if (myTurn) {
      const hint = hasBet
        ? '前面已经有人下注，你只能选择下注或弃牌'
        : st.you.canRaise
        ? `下注 ${st.betLevel} 点后，后面的人只能跟注或弃牌；不下注则交给下一位`
        : '点数不足，只能不下注或弃牌';
      setAction(
        st.betRound > 1 ? `轮到你决定（第 ${st.betRound} 轮下注）` : '轮到你决定',
        hint
      );
      addActionBtn(
        box,
        `下注 ${st.betLevel} 点`,
        'raise',
        'act-primary',
        !st.you.canRaise
      );
      if (!hasBet) addActionBtn(box, '不下注', 'pass', 'act-pass');
      if (st.you.canFold) {
        const armed = S.foldUntil > Date.now();
        addActionBtn(
          box,
          armed ? '确认弃牌' : '弃牌',
          'fold',
          'act-fold' + (armed ? ' armed' : '')
        );
      }
      return;
    }
    setAction(
      `等待 ${turnName} 决定`,
      hasBet
        ? `已有人下注 ${st.betLevel} 点 · 这位玩家只能下注或弃牌`
        : `本轮下注 ${st.betLevel} 点 · 可选择下注 / 不下注 / 弃牌`
    );
    if (st.you.canFold) {
      const armed = S.foldUntil > Date.now();
      addActionBtn(
        box,
        armed ? '确认弃牌' : '弃牌',
        'fold',
        'act-fold' + (armed ? ' armed' : '')
      );
    }
    return;
  }

  if (st.phase === 'drawing') {
    setAction(
      '发牌员翻牌中…',
      '翻到你的手牌点数即可赢走底池；未命中会再翻 3 张放入弃牌堆'
    );
    if (st.you.canFold) {
      const armed = S.foldUntil > Date.now();
      addActionBtn(
        box,
        armed ? '确认弃牌' : '弃牌',
        'fold',
        'act-fold' + (armed ? ' armed' : '')
      );
    }
    return;
  }

  setAction('等待中', '');
}

function handleActionClick(action) {
  if (!action) return;
  if (action === 'next') {
    send({ type: 'next' });
    return;
  }
  if (action === 'raise') {
    S.foldUntil = 0;
    send({ type: 'act', action: 'raise' });
    return;
  }
  if (action === 'pass') {
    S.foldUntil = 0;
    send({ type: 'act', action: 'pass' });
    return;
  }
  if (action === 'fold') {
    const now = Date.now();
    if (S.foldUntil > now) {
      S.foldUntil = 0;
      send({ type: 'act', action: 'fold' });
      return;
    }
    S.foldUntil = now + 3200;
    toast('再点一次「确认弃牌」');
    renderActions(S.state);
    clearTimeout(S.foldTimer);
    S.foldTimer = setTimeout(() => {
      if (S.foldUntil && Date.now() >= S.foldUntil) {
        S.foldUntil = 0;
        if (S.state) renderActions(S.state);
      }
    }, 3300);
  }
}

/* ---------- 日志 / 聊天 ---------- */

function renderLog(st) {
  const pane = $id('logPane');
  if (!pane) return;
  const key = st.gameId || `lobby:${st.code}`;
  if (S.logKey !== key) {
    S.logKey = key;
    S.logIds.clear();
    S.logFirstId = 0;
    pane.replaceChildren();
  }

  const entries = st.log || [];
  if (entries.length && S.logFirstId && entries[0].id > S.logFirstId) {
    S.logIds.clear();
    pane.replaceChildren();
  }
  if (!entries.length) {
    if (!pane.querySelector('.log-empty')) {
      pane.append(el('div', 'log-empty', '对局开始后，这里会记录每一步。'));
    }
    return;
  }

  const empty = pane.querySelector('.log-empty');
  if (empty) empty.remove();
  const nearBottom =
    pane.scrollHeight - pane.scrollTop - pane.clientHeight < 70;

  for (const entry of entries) {
    if (S.logIds.has(entry.id)) continue;
    S.logIds.add(entry.id);
    const kind = KIND_CLASSES.has(entry.kind) ? entry.kind : 'info';
    const row = el('div', `log-entry ${kind}`);
    row.append(el('span', 'log-time', formatTime(entry.ts)));
    row.append(el('span', 'log-dot'));
    row.append(el('span', 'log-text', entry.text));
    pane.append(row);
  }
  if (entries[0]) S.logFirstId = entries[0].id;

  if (S.logIds.size > 180) {
    // 兜底：避免极端长局让 DOM 无限增长
    S.logIds.clear();
    pane.replaceChildren();
    S.logFirstId = 0;
    for (const entry of entries) {
      S.logIds.add(entry.id);
      const kind = KIND_CLASSES.has(entry.kind) ? entry.kind : 'info';
      const row = el('div', `log-entry ${kind}`);
      row.append(el('span', 'log-time', formatTime(entry.ts)));
      row.append(el('span', 'log-dot'));
      row.append(el('span', 'log-text', entry.text));
      pane.append(row);
    }
    if (entries[0]) S.logFirstId = entries[0].id;
  }

  if (nearBottom) pane.scrollTop = pane.scrollHeight;
}

function renderChat(st) {
  const list = $id('chatList');
  if (!list) return;
  const key = st.code || 'room';
  if (S.chatKey !== key) {
    S.chatKey = key;
    S.chatIds.clear();
    S.chatFirstId = 0;
    list.replaceChildren();
    S.chatUnread = 0;
  }

  const chats = st.chat || [];
  if (chats.length && S.chatFirstId && chats[0].id > S.chatFirstId) {
    S.chatIds.clear();
    list.replaceChildren();
  }

  if (!chats.length) {
    if (!list.querySelector('.chat-empty')) {
      list.append(el('div', 'chat-empty', '还没有人发言，来打个招呼吧。'));
    }
    updateChatUnread();
    return;
  }

  const empty = list.querySelector('.chat-empty');
  if (empty) empty.remove();
  let added = 0;

  for (const chat of chats) {
    if (S.chatIds.has(chat.id)) continue;
    S.chatIds.add(chat.id);
    const mine = chat.playerId === st.you.id;
    const item = el('div', 'chat-item' + (mine ? ' mine' : ''));
    item.append(el('span', 'chat-name', mine ? '你' : chat.name));
    item.append(el('div', 'chat-text', chat.text));
    list.append(item);
    added += 1;
    if (!mine && S.side !== 'chat') S.chatUnread += 1;
  }
  if (chats[0]) S.chatFirstId = chats[0].id;

  if (S.chatIds.size > 140) {
    S.chatIds.clear();
    list.replaceChildren();
    S.chatFirstId = 0;
    for (const chat of chats) {
      S.chatIds.add(chat.id);
      const mine = chat.playerId === st.you.id;
      const item = el('div', 'chat-item' + (mine ? ' mine' : ''));
      item.append(el('span', 'chat-name', mine ? '你' : chat.name));
      item.append(el('div', 'chat-text', chat.text));
      list.append(item);
    }
    if (chats[0]) S.chatFirstId = chats[0].id;
  }

  if (added && S.side === 'chat') {
    list.scrollTop = list.scrollHeight;
  }
  updateChatUnread();
}

function updateChatUnread() {
  const badge = $id('chatUnread');
  if (!badge) return;
  if (S.chatUnread > 0 && S.side !== 'chat') {
    badge.textContent = S.chatUnread > 9 ? '9+' : String(S.chatUnread);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

/* ---------- 结算 / 终局浮层 ---------- */

function renderOverlays(st) {
  const settle = $id('settleOverlay');
  const match = $id('matchOverlay');

  const showMatch = Boolean(st.match);
  match.classList.toggle('hidden', !showMatch);
  if (showMatch) renderMatch(st);

  const showSettle =
    !showMatch && st.phase === 'settle' && Boolean(st.lastSettle);
  settle.classList.toggle('hidden', !showSettle);
  if (showSettle) renderSettle(st);
}

function renderSettle(st) {
  const data = st.lastSettle;
  $id('settleEyebrow').textContent = `第 ${data.handNo || st.handNo} 手结算`;

  const title = data.refunded
    ? '本手作废'
    : data.winnerName
      ? `${data.winnerName} 赢得底池`
      : '本手结束';
  $id('settleTitle').textContent = title;

  const cards = $id('settleCards');
  cards.replaceChildren();
  const showCheck = data.reason === 'match' && data.checkCard;
  if (showCheck) {
    cards.append(cardNode(data.checkCard, 'card-md'));
  }
  if (showCheck && data.winningCard) {
    cards.append(el('span', 'settle-arrow', '→'));
  }
  if (data.winningCard) {
    cards.append(cardNode(data.winningCard, 'card-md'));
  }

  let reason = '';
  if (data.refunded) {
    reason = '所有已投入的点数已退还。';
  } else if (data.winnerName) {
    if (data.reason === 'last-standing') {
      reason = `只剩一人 · 底池 ${data.pot} 点`;
    } else if (data.reason === 'compare') {
      reason = `牌库已空 · 手牌 ${cardText(
        data.winningCard
      )} 最大 · 底池 ${data.pot} 点`;
    } else {
      reason = `手牌 ${cardText(data.winningCard)} 命中 ${cardText(
        data.checkCard
      )} · 底池 ${data.pot} 点`;
      if (data.tieBreak) reason += ' · 多人同点数，按花色判定';
    }
    if (data.pot === 0) reason += ' · 本手无人下注';
  } else {
    reason = '本手没有产生赢家。';
  }
  if (data.eliminated && data.eliminated.length) {
    reason += ` · 淘汰：${data.eliminated.join('、')}`;
  }
  $id('settleReason').textContent = reason;

  const deltas = $id('settleDeltas');
  deltas.replaceChildren();
  if (!data.refunded && data.deltas) {
    const sorted = data.deltas.slice().sort((a, b) => b.delta - a.delta);
    for (const d of sorted) {
      const row = el('div', 'delta-row');
      row.append(el('span', 'delta-name', d.name));
      if (d.id === data.winnerId) row.append(el('span', 'delta-tag', '赢家'));
      if (data.eliminated && data.eliminated.includes(d.name)) {
        row.append(el('span', 'delta-tag', '淘汰'));
      }
      const value = el(
        'span',
        `delta-value ${
          d.delta > 0 ? 'pos' : d.delta < 0 ? 'neg' : 'zero'
        }`,
        d.delta > 0 ? `+${d.delta}` : String(d.delta)
      );
      row.append(value);
      deltas.append(row);
    }
  }

  $id('nextHandBtn').classList.toggle('hidden', !st.you.isHost);
  const countdown = $id('settleCountdown');
  if (!st.autoNextAt) countdown.textContent = '';
}

function renderMatch(st) {
  const m = st.match;
  $id('championName').textContent = m.championName
    ? `🏆 ${m.championName}`
    : '并列第一';

  let reason = '';
  if (m.reason === 'host') {
    reason = '房主结束了对局，按当前点数排名。';
  } else if (m.reason === 'last-standing') {
    reason = '其他玩家全部淘汰，最后一人获胜。';
  } else {
    reason = '其余玩家点数归零，整局结算完成。';
  }
  const eliminated = m.ranking.filter((r) => r.out).length;
  if (eliminated) reason += ` 共 ${eliminated} 人淘汰。`;
  $id('matchReason').textContent = reason;

  const list = $id('rankingList');
  list.replaceChildren();
  for (const r of m.ranking || []) {
    const row = el('li', 'rank-row' + (r.id === m.championId ? ' champion' : ''));
    row.append(el('span', 'rank-no', String(r.rank)));
    const name = el('span', 'rank-name', r.name);
    if (r.id === st.you.id) {
      name.append(' ');
      name.append(el('span', 'you-badge', '你'));
    }
    row.append(name);
    const points = el('span', 'rank-points', String(r.points));
    points.append(el('small', null, ' 点'));
    row.append(points);
    list.append(row);
  }

  $id('restartBtn').classList.toggle('hidden', !st.you.isHost);
  $id('backLobbyBtn').classList.toggle('hidden', !st.you.isHost);

  const key = `${st.gameId}:${m.endedAt}`;
  if (S.confettiFor !== key) {
    S.confettiFor = key;
    spawnConfetti();
  }
}

function spawnConfetti() {
  const layer = $id('confettiLayer');
  if (!layer) return;
  layer.replaceChildren();
  const colors = ['#d7b264', '#f4e0a4', '#72d6a4', '#e8a49c', '#7fb7c9', '#fff6da'];
  for (let i = 0; i < 64; i++) {
    const piece = el('i', 'confetti-piece');
    piece.style.left = `${Math.random() * 100}vw`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDuration = `${2.4 + Math.random() * 2.4}s`;
    piece.style.animationDelay = `${Math.random() * 0.7}s`;
    piece.style.width = `${4 + Math.random() * 5}px`;
    piece.style.height = `${8 + Math.random() * 8}px`;
    piece.style.setProperty('--dx', `${Math.random() * 180 - 90}px`);
    piece.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
    layer.append(piece);
  }
}

/* ---------- 定时刷新 ---------- */

function tick() {
  const st = S.state;
  const bar = $id('timerBar');
  if (!st) {
    if (bar) bar.style.transform = 'scaleX(0)';
    return;
  }
  const now = Date.now() + S.serverOffset;

  if (st.phase === 'betting' && st.turn && st.turn.endsAt) {
    const total = st.turn.duration || 25000;
    const rem = Math.max(0, st.turn.endsAt - now);
    if (bar) bar.style.transform = `scaleX(${Math.min(1, rem / total)})`;
  } else if (bar) {
    bar.style.transform = 'scaleX(0)';
  }

  refreshActionSub();

  if (st.phase === 'settle' && st.autoNextAt) {
    const rem = Math.max(0, Math.ceil((st.autoNextAt - now) / 1000));
    const node = $id('settleCountdown');
    if (node) {
      node.textContent =
        rem > 0 ? `${rem} 秒后自动进入下一手` : '正在进入下一手…';
    }
  }
}

/* ---------- 页面切换 / 会话 ---------- */

function showHome() {
  switchScreen('home');
  S.state = null;
  S.you = null;
  S.gameId = null;
  S.logKey = null;
  S.logIds.clear();
  S.chatKey = null;
  S.chatIds.clear();
  const logPane = $id('logPane');
  if (logPane) logPane.replaceChildren();
  const chatList = $id('chatList');
  if (chatList) chatList.replaceChildren();
  $id('settleOverlay').classList.add('hidden');
  $id('matchOverlay').classList.add('hidden');
  try {
    history.replaceState(null, '', location.pathname);
  } catch (_) {
    /* ignore */
  }
  S.pending = [];
  S.chatUnread = 0;
  updateChatUnread();
  S.screen = 'home';
}

function resetForNewRoom() {
  S.state = null;
  S.you = null;
  S.code = null;
  S.token = null;
  S.rejoin = null;
  S.gameId = null;
  S.logKey = null;
  S.logIds.clear();
  S.chatKey = null;
  S.chatIds.clear();
  S.pending = [];
  S.kicked = false;
  S.leaving = false;
  S.replaced = false;
  S.foldUntil = 0;
  S.confettiFor = null;
}

function switchHomeTab(tab) {
  for (const btn of document.querySelectorAll('#homeTabs .tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  $id('createForm').classList.toggle('active', tab === 'create');
  $id('joinForm').classList.toggle('active', tab === 'join');
  if (tab === 'join') {
    setTimeout(() => {
      const input = $id('joinName');
      if (input && !input.value) input.focus();
    }, 40);
  }
}

function switchSide(side) {
  S.side = side === 'chat' ? 'chat' : 'log';
  for (const btn of document.querySelectorAll('.side-tab')) {
    btn.classList.toggle('active', btn.dataset.side === S.side);
  }
  $id('logPane').classList.toggle('hidden', S.side !== 'log');
  $id('chatPane').classList.toggle('hidden', S.side !== 'chat');
  if (S.side === 'chat') {
    S.chatUnread = 0;
    updateChatUnread();
    const list = $id('chatList');
    list.scrollTop = list.scrollHeight;
  }
}

/* ---------- 复制邀请 ---------- */

async function copyInvite() {
  if (!S.code) return;
  const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(
    S.code
  )}`;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      throw new Error('no clipboard');
    }
    toast('邀请链接已复制', 'ok');
  } catch (_) {
    try {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('邀请链接已复制', 'ok');
    } catch (err) {
      toast(`复制失败，请手动复制：${url}`, 'error');
    }
  }
}

/* ---------- 事件绑定 ---------- */

function bindEvents() {
  $id('homeTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (btn) switchHomeTab(btn.dataset.tab);
  });

  $id('createForm').addEventListener('submit', (e) => {
    e.preventDefault();
    initAudio();
    const name = cleanName($id('createName').value) || '房主';
    store.set('sd_name', name);
    resetForNewRoom();
    send({
      type: 'create',
      name,
      config: {
        maxPlayers: Number($id('maxPlayers').value),
        startingPoints: Number($id('startingPoints').value),
        eliminationMode: $id('eliminationMode').value,
      },
    });
  });

  $id('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    initAudio();
    const name = cleanName($id('joinName').value) || '玩家';
    const code = String($id('roomCode').value || '')
      .trim()
      .toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      toast('请输入 4 位房间码', 'error');
      return;
    }
    store.set('sd_name', name);
    resetForNewRoom();
    $id('roomCode').value = code;
    send({ type: 'join', code, name });
  });

  $id('roomCode').addEventListener('input', () => {
    const input = $id('roomCode');
    input.value = input.value
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 4);
  });

  $id('startBtn').addEventListener('click', () => {
    initAudio();
    send({ type: 'start' });
  });

  $id('copyLinkBtn').addEventListener('click', copyInvite);
  $id('leaveLobbyBtn').addEventListener('click', () => send({ type: 'leave' }));
  $id('leaveEndBtn').addEventListener('click', () => send({ type: 'leave' }));

  $id('endMatchBtn').addEventListener('click', () => {
    if (
      !window.confirm(
        '确定结束本局？未结算的投入会退还，并按当前点数进行最终排名。'
      )
    ) {
      return;
    }
    send({ type: 'endMatch' });
  });

  $id('nextHandBtn').addEventListener('click', () => send({ type: 'next' }));

  $id('restartBtn').addEventListener('click', () => send({ type: 'restart' }));
  $id('backLobbyBtn').addEventListener('click', () =>
    send({ type: 'toLobby' })
  );

  $id('soundBtn').addEventListener('click', () => {
    S.sound = !S.sound;
    store.set('sd_sound', S.sound ? 'on' : 'off');
    updateSoundBtn();
    initAudio();
    if (S.sound) playSound('turn');
  });

  $id('rulesBtn').addEventListener('click', openRules);
  $id('rulesBtnLobby').addEventListener('click', openRules);
  $id('closeRulesBtn').addEventListener('click', () => $id('rulesDialog').close());
  $id('rulesDialog').addEventListener('click', (e) => {
    const dialog = $id('rulesDialog');
    const rect = dialog.getBoundingClientRect();
    if (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    ) {
      dialog.close();
    }
  });

  for (const btn of document.querySelectorAll('.side-tab')) {
    btn.addEventListener('click', () => switchSide(btn.dataset.side));
  }

  $id('actionButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    initAudio();
    handleActionClick(btn.dataset.action);
  });

  $id('lobbyPlayers').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-kick]');
    if (!btn) return;
    const target = S.state
      ? S.state.players.find((p) => p.id === btn.dataset.kick)
      : null;
    if (target && !window.confirm(`确定将「${target.name}」移出房间？`)) return;
    send({ type: 'kick', playerId: btn.dataset.kick });
  });

  $id('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $id('chatInput');
    const text = input.value.trim();
    if (!text) return;
    send({ type: 'chat', text });
    input.value = '';
  });

  document.addEventListener('pointerdown', initAudio, { once: true });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !S.connected && (S.rejoin || S.pending.length)) {
      ensureSocket();
    }
  });

  window.addEventListener('online', () => {
    if (!S.connected && (S.rejoin || S.pending.length)) ensureSocket();
  });
}

function openRules() {
  const dialog = $id('rulesDialog');
  if (!dialog.open) dialog.showModal();
}

/* ---------- 启动 ---------- */

function init() {
  const savedName = store.get('sd_name') || '';
  if (savedName) {
    $id('createName').value = savedName;
    $id('joinName').value = savedName;
  }

  bindEvents();
  updateSoundBtn();

  const params = new URLSearchParams(location.search);
  const room = String(params.get('room') || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 4);

  if (room) {
    $id('roomCode').value = room;
    switchHomeTab('join');
    const token = store.get('sd_token_' + room);
    if (token) {
      S.code = room;
      S.token = token;
      S.rejoin = { code: room, token };
      showConn('正在恢复房间…');
      ensureSocket();
    }
  } else {
    setTimeout(() => {
      if (!$id('createName').value) $id('createName').focus();
    }, 60);
  }

  setInterval(tick, 200);
  tick();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
