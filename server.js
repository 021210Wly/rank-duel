'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Game } = require('./lib/game');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const TURN_MS = 25000;
const OFFLINE_TURN_MS = 2500;
const LOBBY_OFFLINE_REMOVE_MS = 120000;
const HOST_TRANSFER_MS = 30000;
const EMPTY_ROOM_DELETE_MS = 30 * 60 * 1000;
const SETTLE_NEXT_MS = 6500;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function makeRandomCode() {
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  }
  return code;
}

function cleanText(raw, maxLen, fallback = '') {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > maxLen) s = chars.slice(0, maxLen).join('');
  return s || fallback;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function send(ws, msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch (_) {
    /* ignore */
  }
}

function sendError(ws, message, fatal = false) {
  send(ws, { type: 'error', message, fatal });
}

function createApp(options = {}) {
  const speed = Math.max(
    0.01,
    Math.min(10, Number(options.speed || process.env.SPEED || 1))
  );
  const quiet = Boolean(options.quiet);
  const log = quiet ? () => {} : (...args) => console.log(...args);
  const rooms = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });

  const pace = (baseMs) => Math.max(8, Math.round(baseMs * speed));

  function roomLog(room, text, kind = 'info') {
    room.lobbyLog.push({
      id: ++room.lobbySeq,
      text,
      kind,
      ts: Date.now(),
    });
    if (room.lobbyLog.length > 120) {
      room.lobbyLog.splice(0, room.lobbyLog.length - 120);
    }
  }

  function gameLog(room, text, kind = 'sys') {
    if (room.game) room.game.addLog(text, kind);
    else roomLog(room, text, kind);
  }

  function allTimers(room) {
    return Array.from(room.timers);
  }

  function schedule(room, fn, ms) {
    const t = setTimeout(() => {
      room.timers.delete(t);
      if (room.disposed) return;
      fn();
    }, Math.max(1, ms));
    if (typeof t.unref === 'function') t.unref();
    room.timers.add(t);
    return t;
  }

  function clearTimer(room, key) {
    const t = room[key];
    if (t) {
      clearTimeout(t);
      room.timers.delete(t);
      room[key] = null;
    }
  }

  function clearAllTimers(room) {
    for (const t of allTimers(room)) clearTimeout(t);
    room.timers.clear();
    room.turnTimer = null;
    room.nextTimer = null;
    room.hostTimer = null;
    room.deleteTimer = null;
    for (const seat of room.seats) {
      if (seat.removeTimer) {
        clearTimeout(seat.removeTimer);
        seat.removeTimer = null;
      }
    }
  }

  function makeSeat(name, seatIndex) {
    return {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name,
      seat: seatIndex,
      connected: false,
      ws: null,
      joinedAt: Date.now(),
      removeTimer: null,
      lastChatAt: 0,
    };
  }

  function createRoom(hostSeat, config) {
    let code = makeRandomCode();
    let guard = 0;
    while (rooms.has(code) && guard++ < 50) code = makeRandomCode();
    const room = {
      code,
      config,
      hostId: hostSeat.id,
      seats: [hostSeat],
      game: null,
      chat: [],
      chatSeq: 0,
      lobbyLog: [],
      lobbySeq: 0,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      disposed: false,
      timers: new Set(),
      turnTimer: null,
      nextTimer: null,
      hostTimer: null,
      deleteTimer: null,
      drawRunning: false,
      settleScheduled: false,
      autoNextAt: null,
    };
    rooms.set(code, room);
    return room;
  }

  function findSeatByToken(room, token) {
    if (!token) return null;
    return room.seats.find((s) => s.token === token) || null;
  }

  function findSeat(room, id) {
    return room.seats.find((s) => s.id === id) || null;
  }

  function pickHost(room, excludeId = null) {
    const candidates = room.seats
      .filter((s) => s.connected && s.id !== excludeId)
      .sort((a, b) => a.seat - b.seat);
    return candidates[0] || null;
  }

  function transferHost(room, excludeId = null) {
    const next = pickHost(room, excludeId);
    if (!next) return false;
    if (room.hostTimer) {
      clearTimeout(room.hostTimer);
      room.timers.delete(room.hostTimer);
      room.hostTimer = null;
    }
    room.hostId = next.id;
    roomLog(room, `${next.name} 成为新房主`, 'sys');
    broadcast(room);
    return true;
  }

  function deleteRoom(room, silent = false) {
    if (!room || room.disposed) return;
    room.disposed = true;
    clearAllTimers(room);
    for (const seat of room.seats) {
      if (seat.ws) {
        if (!silent) {
          send(seat.ws, { type: 'room_closed', message: '房间已关闭' });
        }
        if (seat.ws.seat === seat) seat.ws.seat = null;
        if (seat.ws.room === room) seat.ws.room = null;
        seat.ws = null;
      }
      seat.connected = false;
    }
    rooms.delete(room.code);
    log(`[room] ${room.code} closed`);
  }

  function ensureDeleteTimer(room) {
    if (room.deleteTimer) return;
    room.deleteTimer = schedule(room, () => {
      room.deleteTimer = null;
      if (room.seats.every((s) => !s.connected)) deleteRoom(room);
    }, EMPTY_ROOM_DELETE_MS);
  }

  function clearDeleteTimer(room) {
    if (room.deleteTimer) clearTimer(room, 'deleteTimer');
  }

  function maybeRemoveLobbyOffline(room, seat) {
    if (!seat || seat.connected || room.game) return;
    if (seat.removeTimer) clearTimeout(seat.removeTimer);
    seat.removeTimer = schedule(room, () => {
      seat.removeTimer = null;
      if (room.disposed || room.game || seat.connected) return;
      const seat2 = room.seats.find((s) => s.id === seat.id);
      if (!seat2) return;
      room.seats = room.seats.filter((s) => s.id !== seat.id);
      roomLog(room, `${seat.name} 超时未重连，已离开房间`, 'warn');
      if (room.hostId === seat.id) {
        if (!transferHost(room, seat.id)) deleteRoom(room);
      }
      broadcast(room);
      if (room.seats.length === 0) deleteRoom(room);
    }, LOBBY_OFFLINE_REMOVE_MS);
  }

  function scheduleHostTransfer(room, seat) {
    if (room.hostId !== seat.id) return;
    if (room.hostTimer) return;
    room.hostTimer = schedule(room, () => {
      room.hostTimer = null;
      if (room.disposed) return;
      if (room.hostId !== seat.id) return;
      if (seat.connected) return;
      transferHost(room, seat.id);
    }, HOST_TRANSFER_MS);
  }

  function clearHostTransferIfNeeded(room) {
    if (!room.hostTimer) return;
    const hostSeat = findSeat(room, room.hostId);
    if (hostSeat && hostSeat.connected) clearTimer(room, 'hostTimer');
  }

  function attach(ws, room, seat) {
    if (seat.ws && seat.ws !== ws) {
      send(seat.ws, {
        type: 'replaced',
        message: '该座位已在另一个页面打开',
      });
      try {
        seat.ws.close(4001, 'replaced');
      } catch (_) {
        /* ignore */
      }
    }
    seat.ws = ws;
    seat.connected = true;
    ws.seat = seat;
    ws.room = room;
    ws.isAlive = true;
    room.lastActivity = Date.now();
    clearDeleteTimer(room);
    if (seat.removeTimer) {
      clearTimeout(seat.removeTimer);
      room.timers.delete(seat.removeTimer);
      seat.removeTimer = null;
    }
    clearHostTransferIfNeeded(room);
    seat.lastChatAt = 0;

    send(ws, {
      type: 'joined',
      code: room.code,
      token: seat.token,
      playerId: seat.id,
    });

    if (room.game) {
      room.game.addLog(`${seat.name} 已连接`, 'sys');
    } else {
      roomLog(room, `${seat.name} 已连接`, 'sys');
    }
    broadcast(room);

    if (
      room.game &&
      room.game.phase === 'betting' &&
      room.game.turn &&
      room.game.turn.playerId === seat.id
    ) {
      startTurnTimer(room, room.game);
    }
  }

  function publicPlayer(gp, room) {
    const seat = findSeat(room, gp.id);
    const game = room.game;
    const isTurn = Boolean(game && game.turn && game.turn.playerId === gp.id);
    let status = 'waiting';
    if (gp.out) status = 'out';
    else if (gp.folded) status = 'folded';
    else if (game && game.phase === 'betting') status = isTurn ? 'turn' : 'waiting';
    else if (game && game.phase === 'drawing') status = 'drawing';
    else if (game && (game.phase === 'settle' || game.phase === 'ended')) {
      status = 'settled';
    }
    return {
      id: gp.id,
      name: gp.name,
      seat: gp.seat,
      points: gp.points,
      card: gp.card || null,
      contribution: gp.contribution || 0,
      folded: Boolean(gp.folded),
      out: Boolean(gp.out),
      bustOrder: gp.bustOrder || 0,
      status,
      isTurn,
      isHost: room.hostId === gp.id,
      connected: seat ? seat.connected : false,
      wonHands: gp.wonHands || 0,
    };
  }

  function buildState(room, viewerId) {
    const game = room.game;
    const me = findSeat(room, viewerId);
    const gme = game ? game.byId(viewerId) : null;
    const canAct = Boolean(
      game &&
        game.phase === 'betting' &&
        game.turn &&
        game.turn.playerId === viewerId
    );

    let players;
    if (game) {
      players = game.players.map((p) => publicPlayer(p, room));
    } else {
      players = room.seats
        .slice()
        .sort((a, b) => a.seat - b.seat)
        .map((s) => ({
          id: s.id,
          name: s.name,
          seat: s.seat,
          points: null,
          card: null,
          contribution: 0,
          folded: false,
          out: false,
          bustOrder: 0,
          status: 'waiting',
          isTurn: false,
          isHost: room.hostId === s.id,
          connected: s.connected,
          wonHands: 0,
        }));
    }

    return {
      type: 'state',
      code: room.code,
      phase: game ? game.phase : 'lobby',
      gameId: game ? game.id : null,
      config: room.config,
      hostId: room.hostId,
      handNo: game ? game.handNo : 0,
      betLevel: game ? game.betLevel : 1,
      pot: game ? game.pot : 0,
      deckCount: game ? game.deck.length : 0,
      discardCount: game ? game.discard.length : 0,
      discard: game ? game.discard.slice() : [],
      check: game ? game.checkCard : null,
      burns: game ? game.burns : [],
      cycle: game ? game.cycle : 0,
      betRound: game ? game.betRound : 0,
      roundHasBet: Boolean(game && game.roundHasBet),
      turn: game && game.turn
        ? {
            playerId: game.turn.playerId,
            endsAt: game.turn.endsAt || null,
            duration: game.turn.duration || TURN_MS,
          }
        : null,
      autoNextAt: room.autoNextAt || null,
      lastSettle: game ? game.lastSettle : null,
      match: game ? game.matchResult : null,
      log: game ? game.logEntries.slice(-100) : room.lobbyLog.slice(-100),
      chat: room.chat.slice(-60),
      players,
      you: {
        id: viewerId,
        name: me ? me.name : '',
        isHost: room.hostId === viewerId,
        points: gme ? gme.points : null,
        canAct,
        canRaise: canAct && Boolean(gme && gme.points > 0),
        canPass: Boolean(canAct && game && !game.roundHasBet),
        canFold: Boolean(
          game &&
            (game.phase === 'betting' || game.phase === 'drawing') &&
            gme &&
            !gme.out &&
            !gme.folded &&
            gme.points > 0
        ),
        out: Boolean(gme && gme.out),
        folded: Boolean(gme && gme.folded),
        connected: Boolean(me && me.connected),
      },
      serverNow: Date.now(),
    };
  }

  function broadcast(room) {
    if (!room || room.disposed) return;
    for (const seat of room.seats) {
      if (seat.ws) {
        send(seat.ws, { type: 'state', state: buildState(room, seat.id) });
      }
    }
  }

  function startTurnTimer(room, game) {
    clearTimer(room, 'turnTimer');
    if (room.disposed || room.game !== game) return;
    if (game.phase !== 'betting' || !game.turn || !game.turn.playerId) return;

    const pid = game.turn.playerId;
    const seat = findSeat(room, pid);
    const wait = seat && seat.connected ? TURN_MS : OFFLINE_TURN_MS;
    game.turn.endsAt = Date.now() + wait;
    game.turn.duration = wait;
    broadcast(room);

    room.turnTimer = schedule(room, () => {
      room.turnTimer = null;
      if (room.disposed || room.game !== game) return;
      if (game.phase !== 'betting' || !game.turn || game.turn.playerId !== pid) {
        return;
      }
      try {
        const timeoutAction = game.roundHasBet ? 'fold' : 'pass';
        game.act(pid, timeoutAction);
        const p = game.byId(pid);
        if (p) {
          game.addLog(
            `${p.name} 超时，自动${timeoutAction === 'fold' ? '弃牌' : '不下注'}`,
            'warn'
          );
        }
      } catch (_) {
        /* 玩家刚好在超时前行动，忽略 */
      }
      broadcast(room);
      drive(room, game);
    }, wait);
  }

  function afterSettle(room, game) {
    if (!room || room.disposed || room.game !== game) return;
    if (game.phase !== 'settle' && game.phase !== 'ended') return;
    if (room.settleScheduled) return;

    room.settleScheduled = true;
    clearTimer(room, 'turnTimer');
    clearTimer(room, 'nextTimer');
    room.autoNextAt = null;

    if (game.phase === 'settle' && !game.matchResult) {
      const delay = Math.max(1200, pace(SETTLE_NEXT_MS));
      room.autoNextAt = Date.now() + delay;
    }
    broadcast(room);

    if (game.phase === 'settle' && !game.matchResult) {
      const delay = Math.max(200, room.autoNextAt - Date.now());
      room.nextTimer = schedule(room, () => {
        room.nextTimer = null;
        if (room.disposed || room.game !== game) return;
        if (game.phase !== 'settle' || game.matchResult) return;
        room.settleScheduled = false;
        room.autoNextAt = null;
        game.nextHand();
        broadcast(room);
        drive(room, game);
      }, delay);
    }
  }

  function drive(room, game) {
    if (!room || room.disposed || room.game !== game) return;
    if (game.phase === 'betting') startTurnTimer(room, game);
    else if (game.phase === 'drawing') runDrawLoop(room, game);
    else if (game.phase === 'settle' || game.phase === 'ended') {
      afterSettle(room, game);
    }
  }

  async function sleep(room, ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return !room.disposed;
  }

  async function runDrawLoop(room, game) {
    if (room.drawRunning) return;
    room.drawRunning = true;
    let handOff = false;
    try {
      while (!room.disposed && room.game === game && game.phase === 'drawing') {
        if (game.eligible().length === 0) {
          game.cancelHand('no-players');
          broadcast(room);
          afterSettle(room, game);
          return;
        }

        if (!game.beginCheck()) {
          broadcast(room);
          afterSettle(room, game);
          return;
        }
        broadcast(room);
        if (!(await sleep(room, pace(1300)))) return;
        if (room.game !== game || game.phase !== 'drawing') return;

        game.resolveCheck();
        broadcast(room);
        if (room.game !== game || game.phase !== 'drawing') {
          afterSettle(room, game);
          return;
        }

        if (!(await sleep(room, pace(450)))) return;
        for (let i = 0; i < 3; i++) {
          if (room.game !== game || game.phase !== 'drawing') return;
          game.drawBurn();
          broadcast(room);
          if (room.game !== game || game.phase !== 'drawing') {
            afterSettle(room, game);
            return;
          }
          if (!(await sleep(room, pace(620)))) return;
        }
        if (!(await sleep(room, pace(700)))) return;
        if (room.game !== game || game.phase !== 'drawing') {
          afterSettle(room, game);
          return;
        }

        game.openNextBetting();
        broadcast(room);
        handOff = true;
        break;
      }
    } finally {
      room.drawRunning = false;
    }
    if (handOff) drive(room, game);
  }

  function handleAction(room, seat, action) {
    const game = room.game;
    if (!game) {
      sendError(seat.ws, '对局尚未开始');
      return;
    }
    if (!['raise', 'pass', 'fold'].includes(action)) {
      sendError(seat.ws, '未知操作');
      return;
    }

    const beforeTurn = game.turn ? game.turn.playerId : null;
    const beforePhase = game.phase;
    try {
      if (action === 'fold') game.fold(seat.id);
      else game.act(seat.id, action);
    } catch (err) {
      sendError(seat.ws, err.message || '操作失败');
      return;
    }

    room.lastActivity = Date.now();
    broadcast(room);

    if (game.phase === 'drawing') {
      clearTimer(room, 'turnTimer');
      drive(room, game);
      return;
    }
    if (game.phase === 'settle' || game.phase === 'ended') {
      clearTimer(room, 'turnTimer');
      afterSettle(room, game);
      return;
    }
    if (game.phase === 'betting') {
      const afterTurn = game.turn ? game.turn.playerId : null;
      if (afterTurn !== beforeTurn || beforePhase !== 'betting') {
        drive(room, game);
      } else {
        // 其他玩家中途弃牌，不重置当前玩家的思考时间
        broadcast(room);
      }
    }
  }

  function startGame(room) {
    if (room.game) return;
    if (room.seats.length < MIN_PLAYERS) {
      throw new Error(`至少需要 ${MIN_PLAYERS} 名玩家`);
    }
    const offline = room.seats.find((s) => !s.connected);
    if (offline) {
      throw new Error(`玩家 ${offline.name} 处于离线状态，请等待重连或移除`);
    }
    const game = new Game({
      players: room.seats.map((s) => ({
        id: s.id,
        name: s.name,
        seat: s.seat,
      })),
      startingPoints: room.config.startingPoints,
      eliminationMode: room.config.eliminationMode,
    });
    room.game = game;
    room.settleScheduled = false;
    room.autoNextAt = null;
    room.lobbyLog.length = 0;
    game.startHand();
    log(`[room] ${room.code} game started with ${room.seats.length} players`);
    broadcast(room);
    drive(room, game);
  }

  function hostNextHand(room) {
    const game = room.game;
    if (!game || game.phase !== 'settle' || game.matchResult) return;
    clearTimer(room, 'nextTimer');
    room.settleScheduled = false;
    room.autoNextAt = null;
    game.nextHand();
    broadcast(room);
    drive(room, game);
  }

  function hostEndMatch(room) {
    const game = room.game;
    if (!game || game.phase === 'ended') return;
    game.endMatch('host');
    clearTimer(room, 'nextTimer');
    clearTimer(room, 'turnTimer');
    room.autoNextAt = null;
    room.settleScheduled = true;
    broadcast(room);
  }

  function hostRestart(room) {
    const game = room.game;
    if (!game || game.phase !== 'ended') return;
    const removed = room.seats.filter((s) => !s.connected);
    for (const s of removed) {
      if (s.ws) {
        s.ws.seat = null;
        s.ws.room = null;
        s.ws = null;
      }
      s.connected = false;
    }
    room.seats = room.seats.filter((s) => s.connected);
    room.game = null;
    room.settleScheduled = false;
    room.autoNextAt = null;
    clearTimer(room, 'nextTimer');
    clearTimer(room, 'turnTimer');
    if (room.seats.length < MIN_PLAYERS) {
      roomLog(room, '在线玩家不足 2 人，已回到等待大厅', 'warn');
      broadcast(room);
      return;
    }
    if (removed.length) {
      roomLog(room, `已移除 ${removed.length} 名离线玩家`, 'sys');
    }
    try {
      startGame(room);
    } catch (err) {
      roomLog(room, err.message, 'warn');
      broadcast(room);
    }
  }

  function backToLobby(room) {
    const game = room.game;
    if (!game || game.phase !== 'ended') return;
    for (const s of room.seats.filter((x) => !x.connected)) {
      if (s.ws) {
        s.ws.seat = null;
        s.ws.room = null;
        s.ws = null;
      }
    }
    room.seats = room.seats.filter((s) => s.connected);
    room.game = null;
    room.settleScheduled = false;
    room.autoNextAt = null;
    clearTimer(room, 'nextTimer');
    clearTimer(room, 'turnTimer');
    roomLog(room, '房主将房间切回等待大厅', 'sys');
    broadcast(room);
  }

  function removeSeat(room, seat, reason) {
    const idx = room.seats.findIndex((s) => s.id === seat.id);
    if (idx === -1) return;
    room.seats.splice(idx, 1);
    if (seat.ws) {
      send(seat.ws, { type: 'left', message: reason || '已离开房间' });
      if (seat.ws.seat === seat) seat.ws.seat = null;
      if (seat.ws.room === room) seat.ws.room = null;
      seat.ws = null;
    }
    seat.connected = false;
    roomLog(room, `${seat.name} 离开了房间`, 'warn');
    if (room.hostId === seat.id) {
      if (!transferHost(room, seat.id)) {
        deleteRoom(room);
        return;
      }
    }
    broadcast(room);
    if (room.seats.length === 0) deleteRoom(room);
  }

  function handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      sendError(ws, '消息格式错误');
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendError(ws, '消息格式错误');
      return;
    }

    const now = Date.now();
    if (!ws.rateStart || now - ws.rateStart > 5000) {
      ws.rateStart = now;
      ws.rateCount = 0;
    }
    ws.rateCount += 1;
    if (ws.rateCount > 80) {
      sendError(ws, '操作太频繁，请稍后再试');
      return;
    }

    if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: now });
      return;
    }

    if (msg.type === 'create') {
      if (ws.seat) {
        sendError(ws, '你已经在房间中了');
        return;
      }
      const name = cleanText(msg.name, 12, '房主');
      const cfg = msg.config && typeof msg.config === 'object' ? msg.config : {};
      const config = {
        maxPlayers: clampInt(cfg.maxPlayers, MIN_PLAYERS, MAX_PLAYERS, 6),
        startingPoints: clampInt(cfg.startingPoints, 1, 999, 10),
        eliminationMode: cfg.eliminationMode === 'hand' ? 'hand' : 'match',
      };
      const seat = makeSeat(name, 0);
      const room = createRoom(seat, config);
      attach(ws, room, seat);
      roomLog(room, `${name} 创建了房间`, 'sys');
      broadcast(room);
      log(`[room] ${room.code} created by ${name}`);
      return;
    }

    if (msg.type === 'join') {
      if (ws.seat) {
        sendError(ws, '你已经在房间中了');
        return;
      }
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        sendError(ws, '房间不存在，请检查房间码', true);
        return;
      }
      if (room.game) {
        sendError(ws, '对局已经开始，无法加入', true);
        return;
      }
      if (room.seats.length >= room.config.maxPlayers) {
        sendError(ws, '房间已满', true);
        return;
      }
      const name = cleanText(msg.name, 12, `玩家${room.seats.length + 1}`);
      let seatIndex = 0;
      const used = new Set(room.seats.map((s) => s.seat));
      while (used.has(seatIndex)) seatIndex += 1;
      const seat = makeSeat(name, seatIndex);
      room.seats.push(seat);
      attach(ws, room, seat);
      roomLog(room, `${name} 加入了房间`, 'sys');
      broadcast(room);
      log(`[room] ${room.code} ${name} joined`);
      return;
    }

    if (msg.type === 'rejoin') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        sendError(ws, '房间不存在或已关闭', true);
        return;
      }
      const seat = findSeatByToken(room, msg.token);
      if (!seat) {
        sendError(ws, '身份已失效，请重新加入', true);
        return;
      }
      attach(ws, room, seat);
      return;
    }

    const room = ws.room;
    const seat = ws.seat;
    if (!room || !seat) {
      sendError(ws, '你还没有加入房间', true);
      return;
    }

    room.lastActivity = now;

    if (msg.type === 'start') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以开始游戏');
        return;
      }
      if (room.game) {
        sendError(ws, '对局已经开始');
        return;
      }
      try {
        startGame(room);
      } catch (err) {
        sendError(ws, err.message);
      }
      return;
    }

    if (msg.type === 'act') {
      handleAction(room, seat, msg.action);
      return;
    }

    if (msg.type === 'next') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以操作');
        return;
      }
      hostNextHand(room);
      return;
    }

    if (msg.type === 'endMatch') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以操作');
        return;
      }
      hostEndMatch(room);
      return;
    }

    if (msg.type === 'restart') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以操作');
        return;
      }
      hostRestart(room);
      return;
    }

    if (msg.type === 'toLobby') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以操作');
        return;
      }
      backToLobby(room);
      return;
    }

    if (msg.type === 'leave') {
      if (room.game && room.game.phase !== 'ended') {
        sendError(ws, '对局进行中不能离开房间，可以直接关闭页面');
        return;
      }
      removeSeat(room, seat, '已离开房间');
      return;
    }

    if (msg.type === 'kick') {
      if (room.hostId !== seat.id) {
        sendError(ws, '只有房主可以操作');
        return;
      }
      if (room.game) {
        sendError(ws, '对局进行中不能移除玩家');
        return;
      }
      const target = findSeat(room, msg.playerId);
      if (!target || target.id === seat.id) return;
      const targetWs = target.ws;
      room.seats = room.seats.filter((s) => s.id !== target.id);
      if (targetWs) {
        send(targetWs, { type: 'kicked', message: '你已被房主移出房间' });
        if (targetWs.seat === target) targetWs.seat = null;
        if (targetWs.room === room) targetWs.room = null;
        target.ws = null;
      }
      target.connected = false;
      roomLog(room, `${target.name} 被房主移出房间`, 'warn');
      broadcast(room);
      if (room.seats.length === 0) deleteRoom(room);
      return;
    }

    if (msg.type === 'chat') {
      const text = cleanText(msg.text, 120, '');
      if (!text) return;
      if (now - (seat.lastChatAt || 0) < 700) {
        sendError(ws, '慢一点，休息一下再发');
        return;
      }
      seat.lastChatAt = now;
      room.chat.push({
        id: ++room.chatSeq,
        playerId: seat.id,
        name: seat.name,
        text,
        ts: now,
      });
      if (room.chat.length > 100) {
        room.chat.splice(0, room.chat.length - 100);
      }
      broadcast(room);
      return;
    }

    sendError(ws, '未知操作');
  }

  function onSocketClose(ws) {
    const room = ws.room;
    const seat = ws.seat;
    ws.seat = null;
    ws.room = null;
    if (!room || !seat || room.disposed) return;
    if (seat.ws !== ws) return;

    seat.ws = null;
    seat.connected = false;

    if (room.game) {
      room.game.addLog(`${seat.name} 断开连接`, 'warn');
    } else {
      roomLog(room, `${seat.name} 断开连接`, 'warn');
    }
    broadcast(room);

    if (
      room.game &&
      room.game.phase === 'betting' &&
      room.game.turn &&
      room.game.turn.playerId === seat.id
    ) {
      clearTimer(room, 'turnTimer');
      room.turnTimer = schedule(room, () => {
        room.turnTimer = null;
        const game = room.game;
        if (!game || room.disposed) return;
        if (game.phase !== 'betting' || !game.turn || game.turn.playerId !== seat.id) {
          return;
        }
        try {
          const timeoutAction = game.roundHasBet ? 'fold' : 'pass';
          game.act(seat.id, timeoutAction);
          game.addLog(
            `${seat.name} 离线，自动${timeoutAction === 'fold' ? '弃牌' : '不下注'}`,
            'warn'
          );
        } catch (_) {
          /* ignore */
        }
        broadcast(room);
        drive(room, game);
      }, OFFLINE_TURN_MS);
    }

    maybeRemoveLobbyOffline(room, seat);
    scheduleHostTransfer(room, seat);
    if (room.seats.every((s) => !s.connected)) ensureDeleteTimer(room);
  }

  function handleUpgrade(req, socket, head) {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (_) {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }

  function serveStatic(req, res) {
    const baseHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (_) {
      res.writeHead(400, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/healthz') {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('ok');
      return;
    }

    if (pathname === '/') pathname = '/index.html';
    let filePath;
    try {
      filePath = path.resolve(PUBLIC_DIR, '.' + pathname);
    } catch (_) {
      filePath = '';
    }
    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, {
          ...baseHeaders,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': data.length,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    });
  }

  const server = http.createServer(serveStatic);
  server.on('upgrade', handleUpgrade);

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.rateStart = 0;
    ws.rateCount = 0;
    ws.seat = null;
    ws.room = null;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (data) => {
      if (data && data.length > 32 * 1024) {
        try {
          ws.close(1009, 'too large');
        } catch (_) {
          /* ignore */
        }
        return;
      }
      handleMessage(ws, data.toString('utf8'));
    });
    ws.on('close', () => onSocketClose(ws));
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try {
          ws.terminate();
        } catch (_) {
          /* ignore */
        }
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch (_) {
        /* ignore */
      }
    }
  }, 30000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  function listen(port = 3000, host = '0.0.0.0') {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve({ port: addr.port, host });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  async function close() {
    clearInterval(heartbeat);
    for (const room of Array.from(rooms.values())) deleteRoom(room, true);
    for (const ws of Array.from(wss.clients)) {
      try {
        ws.close(1001, 'server closing');
      } catch (_) {
        /* ignore */
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, wss, rooms, listen, close, buildState };
}

function lanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  app
    .listen(port, host)
    .then(({ port: actualPort }) => {
      console.log('');
      console.log('  ♦ 点数对决 · Rank Duel');
      console.log(`  本机访问: http://localhost:${actualPort}`);
      const lans = lanUrls(actualPort);
      if (lans.length) {
        console.log('  局域网访问:');
        for (const url of lans) console.log(`    ${url}`);
      }
      console.log('  公网联机: 使用 联机开服.bat（Cloudflare 临时隧道）或按 README 部署到服务器');
      console.log('');
    })
    .catch((err) => {
      console.error('启动失败:', err.message);
      process.exit(1);
    });
}

module.exports = { createApp };
