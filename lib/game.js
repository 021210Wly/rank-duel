'use strict';

/**
 * 点数对决 · 游戏引擎
 *
 * 纯状态机：不依赖定时器 / 网络。服务器负责按节奏调用 beginCheck / resolveCheck /
 * drawBurn，并在下注阶段调用 act。这样引擎可以被单元测试完全确定性地驱动。
 *
 * 牌堆 40 张（A–10，无 J/Q/K），牌力 A < 2 < … < 10，点数相同比花色。
 */

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10'];

// 花色优先级：方块 > 梅花 > 红桃 > 黑桃
const SUITS = [
  { suit: '♠', name: '黑桃', priority: 1, red: false },
  { suit: '♥', name: '红桃', priority: 2, red: true },
  { suit: '♣', name: '梅花', priority: 3, red: false },
  { suit: '♦', name: '方块', priority: 4, red: true },
];

const SUIT_PRIORITY = { '♠': 1, '♥': 2, '♣': 3, '♦': 4 };

// 牌力：A(1) < 2 < 3 … < 10；点数相同比花色
const RANK_VALUE = RANKS.reduce((map, rank, i) => {
  map[rank] = i + 1;
  return map;
}, {});

function cardPower(c) {
  return (RANK_VALUE[c.rank] || 0) * 10 + (SUIT_PRIORITY[c.suit] || 0);
}

function makeDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const rank of RANKS) {
      deck.push({ id: rank + s.suit, rank, suit: s.suit, red: s.red });
    }
  }
  return deck;
}

function shuffle(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function cardText(card) {
  return card ? `${card.rank}${card.suit}` : '—';
}

// 测试用：按点数/花色构造一张牌
function card(rank, suit) {
  const meta = SUITS.find((s) => s.suit === suit);
  if (!meta) throw new Error(`Unknown suit: ${suit}`);
  if (!RANKS.includes(rank)) throw new Error(`Unknown rank: ${rank}`);
  return { id: rank + suit, rank, suit, red: meta.red };
}

class Game {
  constructor(opts = {}) {
    this.id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    this.config = {
      startingPoints: Number.isInteger(opts.startingPoints) ? opts.startingPoints : 20,
      eliminationMode: opts.eliminationMode === 'hand' ? 'hand' : 'match',
    };
    this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;

    this.players = (opts.players || [])
      .map((p, i) => ({
        id: p.id,
        name: p.name || `玩家${i + 1}`,
        seat: Number.isInteger(p.seat) ? p.seat : i,
        points: this.config.startingPoints,
        card: null,
        folded: false,
        out: false,
        contribution: 0,
        decision: null,
        bustOrder: 0,
        outOrder: 0,
        bustedLogged: false,
        wonHands: 0,
      }))
      .sort((a, b) => a.seat - b.seat);

    this.phase = 'idle';
    this.handNo = 0;
    this.betLevel = 1;
    this.pot = 0;
    this.deck = [];
    this.discard = [];
    this.checkCard = null;
    this.burns = [];
    this.cycle = 0;
    this.betRound = 0;
    this.roundHasBet = false;
    this.turn = null;
    this.logEntries = [];
    this.logSeq = 0;
    this.lastSettle = null;
    this.matchResult = null;
    this.bustCounter = 0;
    this.outCounter = 0;
    this.settleSeq = 0;
  }

  byId(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  addLog(text, kind = 'info') {
    this.logEntries.push({ id: ++this.logSeq, text, kind, ts: Date.now() });
    if (this.logEntries.length > 300) {
      this.logEntries.splice(0, this.logEntries.length - 300);
    }
  }

  eligible() {
    return this.players.filter((p) => !p.out && !p.folded);
  }

  alive() {
    return this.players.filter((p) => !p.out);
  }

  startHand(deck) {
    if (this.phase === 'ended') return null;

    this.handNo += 1;
    this.betLevel =
      this.config.eliminationMode === 'hand'
        ? 1 + this.players.filter((p) => p.out).length
        : 1;

    this.phase = 'dealing';
    this.pot = 0;
    this.checkCard = null;
    this.burns = [];
    this.cycle = 0;
    this.betRound = 0;
    this.discard = [];
    this.turn = null;
    this.lastSettle = null;
    this.deck = Array.isArray(deck) ? deck.slice() : shuffle(makeDeck(), this.rng);

    for (const p of this.players) {
      p.card = null;
      p.folded = false;
      p.contribution = 0;
      p.decision = null;
    }
    this.roundHasBet = false;

    for (const p of this.players) {
      if (p.out) continue;
      if (!this.deck.length) this.deck = shuffle(makeDeck(), this.rng);
      p.card = this.deck.shift();
    }

    this.addLog(
      `第 ${this.handNo} 手开始 · 本手下注 ${this.betLevel} 点 · 每人一张明牌`,
      'sys'
    );

    this.startBetting();
    return { phase: this.phase };
  }

  startBetting() {
    this.phase = 'betting';
    this.betRound += 1;
    this.roundHasBet = false;
    for (const p of this.players) p.decision = null;

    const n = this.players.length;
    const start = n ? (this.handNo - 1 + this.betRound - 1) % n : 0;
    const order = [];
    for (let i = 0; i < n; i++) {
      const p = this.players[(start + i) % n];
      if (!p.out && !p.folded) order.push(p.id);
    }
    this.turn = { order, index: -1, playerId: null, endsAt: null };
    this.addLog(`第 ${this.betRound} 轮下注开始 · 每人 ${this.betLevel} 点`, 'bet');
    this.advanceTurn();
  }

  // 本轮是否还需要此人表态：没表态过，或之前不下注但之后有人下注
  needsAction(p) {
    if (!p || p.out || p.folded) return false;
    if (p.decision == null) return true;
    return p.decision === 'pass' && this.roundHasBet;
  }

  finishBetting() {
    this.turn = null;
    this.phase = 'drawing';
    this.turn = null;
    if (this.roundHasBet) {
      this.addLog(`第 ${this.betRound} 轮下注结束，底池 ${this.pot} 点`, 'bet');
    } else if (this.betRound <= 1) {
      this.addLog('本轮无人下注，本手暂无底池', 'info');
    } else {
      this.addLog(`第 ${this.betRound} 轮无人下注，底池保持 ${this.pot} 点`, 'info');
    }
  }

  advanceTurn() {
    if (this.phase !== 'betting' || !this.turn) return;
    this.turn.playerId = null;
    if (this.eligible().length === 0) {
      this.cancelHand('all-folded');
      return;
    }
    if (this.eligible().length === 1) {
      this.awardLastStanding();
      return;
    }

    const t = this.turn;
    const n = t.order.length;
    if (!n) {
      this.finishBetting();
      return;
    }

    for (let scanned = 0; scanned < n; scanned++) {
      t.index += 1;
      const p = this.byId(t.order[t.index % n]);
      if (!p || p.out || p.folded) continue;
      if (p.decision === 'bet' || p.decision === 'fold') continue;

      if (p.points <= 0) {
        if (this.roundHasBet) {
          p.folded = true;
          p.decision = 'fold';
          this.addLog(`${p.name} 点数为 0，无法下注，自动弃牌`, 'warn');
          if (this.eligible().length === 0) {
            this.cancelHand('all-folded');
            return;
          }
          if (this.eligible().length === 1) {
            this.awardLastStanding();
            return;
          }
        } else if (p.decision == null) {
          p.decision = 'pass';
          this.addLog(`${p.name} 点数为 0，自动不下注`, 'warn');
        }
        continue;
      }

      if (!this.needsAction(p)) continue;

      t.playerId = p.id;
      t.endsAt = null;
      return;
    }

    this.finishBetting();
  }

  act(playerId, action) {
    if (this.phase !== 'betting') throw new Error('现在不是下注阶段');
    if (!this.turn || this.turn.playerId !== playerId) {
      throw new Error('还没轮到你');
    }
    const p = this.byId(playerId);
    if (!p || p.out || p.folded) throw new Error('你已无法行动');

    if (action === 'pass') {
      if (this.roundHasBet) throw new Error('已经有人下注，只能选择下注或弃牌');
      p.decision = 'pass';
      this.addLog(`${p.name} 不下注`, 'info');
      this.advanceTurn();
      return { phase: this.phase };
    }
    if (action === 'raise' || action === 'bet') {
      if (p.points <= 0) throw new Error('点数不足，无法下注');
      const pay = Math.min(p.points, this.betLevel);
      p.points -= pay;
      p.contribution += pay;
      this.pot += pay;
      p.decision = 'bet';
      this.roundHasBet = true;
      this.addLog(
        pay < this.betLevel
          ? `${p.name} 全下 ${pay} 点（底池 ${this.pot} 点）`
          : `${p.name} 下注 ${pay} 点（底池 ${this.pot} 点）`,
        'bet'
      );
      this.advanceTurn();
      return { phase: this.phase };
    }
    if (action === 'fold') {
      this.fold(playerId);
      return { phase: this.phase };
    }
    throw new Error('未知操作');
  }

  fold(playerId) {
    if (this.phase !== 'betting' && this.phase !== 'drawing') {
      throw new Error('当前不能弃牌');
    }
    const p = this.byId(playerId);
    if (!p) throw new Error('玩家不存在');
    if (p.out) throw new Error('你已淘汰');
    if (p.folded) throw new Error('你已经弃牌了');

    const wasTurn =
      this.phase === 'betting' && this.turn && this.turn.playerId === p.id;
    p.folded = true;
    p.decision = 'fold';
    this.addLog(`${p.name} 弃牌`, 'fold');

    if (this.eligible().length === 0) {
      this.cancelHand('all-folded');
      return { phase: this.phase, cancelled: true };
    }

    if (this.eligible().length === 1) {
      this.awardLastStanding();
      return { phase: this.phase, cancelled: false, awarded: true };
    }

    if (wasTurn) this.advanceTurn();
    return { phase: this.phase, cancelled: false };
  }

  flushPending() {
    if (!this.checkCard) return;
    const flushed = [this.checkCard, ...this.burns];
    this.discard.push(...flushed);
    this.addLog(
      `弃牌堆新增（明牌）：${flushed.map(cardText).join('、')}`,
      'draw'
    );
    this.checkCard = null;
    this.burns = [];
  }

  openNextBetting() {
    if (this.phase !== 'drawing') return null;
    this.flushPending();
    if (this.eligible().length === 0) {
      this.cancelHand('no-players');
      return null;
    }
    if (this.eligible().length === 1) {
      this.awardLastStanding();
      return null;
    }
    if (this.deck.length === 0) {
      this.compareHands();
      return null;
    }
    this.startBetting();
    return { phase: this.phase, betRound: this.betRound };
  }

  beginCheck() {
    if (this.phase !== 'drawing') throw new Error('现在不能翻牌');
    if (this.eligible().length === 0) {
      this.cancelHand('no-players');
      return null;
    }
    if (this.eligible().length === 1) {
      this.awardLastStanding();
      return null;
    }

    this.flushPending();

    if (this.deck.length === 0) {
      this.compareHands();
      return null;
    }

    this.cycle += 1;
    this.checkCard = this.deck.shift();
    this.burns = [];
    this.addLog(`发牌员翻开 ${cardText(this.checkCard)}`, 'draw');
    return this.checkCard;
  }

  resolveCheck() {
    if (this.phase !== 'drawing' || !this.checkCard) return null;
    const check = this.checkCard;
    const matches = this.eligible().filter(
      (p) => p.card && p.card.rank === check.rank
    );

    if (matches.length === 0) return { matched: false, card: check };

    matches.sort(
      (a, b) =>
        SUIT_PRIORITY[b.card.suit] - SUIT_PRIORITY[a.card.suit] ||
        a.seat - b.seat
    );
    const winner = matches[0];
    const pot = this.pot;

    const deltas = this.players.map((p) => ({
      id: p.id,
      name: p.name,
      contribution: p.contribution,
      delta: (p.id === winner.id ? pot : 0) - p.contribution,
    }));

    if (matches.length > 1) {
      this.addLog(
        `多人命中 ${check.rank} 点：${matches
          .map((p) => `${p.name} ${cardText(p.card)}`)
          .join('、')}，按花色 ♦>♣>♥>♠ 判定`,
        'win'
      );
    }

    winner.points += pot;
    winner.wonHands += 1;

    this.lastSettle = {
      id: ++this.settleSeq,
      handNo: this.handNo,
      reason: 'match',
      winnerId: winner.id,
      winnerName: winner.name,
      winningCard: winner.card,
      checkCard: check,
      pot,
      matches: matches.map((p) => ({
        id: p.id,
        name: p.name,
        card: p.card,
      })),
      tieBreak: matches.length > 1,
      deltas,
      refunded: false,
      eliminated: [],
    };

    this.addLog(
      `${winner.name} 的 ${cardText(winner.card)} 命中 ${cardText(
        check
      )}，赢得底池 ${pot} 点`,
      'win'
    );

    this.pot = 0;
    this.phase = 'settle';
    this.turn = null;
    this.settleHand();
    return { matched: true, winnerId: winner.id, winnerName: winner.name, pot };
  }

  drawBurn() {
    if (this.phase !== 'drawing' || !this.checkCard) {
      throw new Error('现在不能抽弃牌');
    }
    if (this.burns.length >= 3) throw new Error('本轮已经抽了三张');
    if (this.deck.length === 0) {
      this.compareHands();
      return null;
    }
    const c = this.deck.shift();
    this.burns.push(c);
    return c;
  }

  // 只剩一人未弃牌：直接赢走本手所有下注
  awardLastStanding() {
    const winner = this.eligible()[0];
    if (!winner) {
      this.cancelHand('all-folded');
      return null;
    }
    const pot = this.pot;
    winner.points += pot;
    winner.wonHands += 1;

    this.lastSettle = {
      id: ++this.settleSeq,
      handNo: this.handNo,
      reason: 'last-standing',
      winnerId: winner.id,
      winnerName: winner.name,
      winningCard: winner.card,
      checkCard: this.checkCard,
      pot,
      matches: [{ id: winner.id, name: winner.name, card: winner.card }],
      tieBreak: false,
      deltas: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        contribution: p.contribution,
        delta: (p.id === winner.id ? pot : 0) - p.contribution,
      })),
      refunded: false,
      eliminated: [],
    };

    this.addLog(
      `只剩 ${winner.name} 一人，直接赢走底池 ${pot} 点`,
      'win'
    );
    this.pot = 0;
    this.phase = 'settle';
    this.turn = null;
    this.settleHand();
    return { winnerId: winner.id, winnerName: winner.name, pot };
  }

  // 牌库用完：所有未弃牌玩家按手牌大小决胜负
  compareHands() {
    const cands = this.eligible().filter((p) => p.card);
    if (!cands.length) {
      this.cancelHand('no-players');
      return null;
    }
    cands.sort((a, b) => cardPower(b.card) - cardPower(a.card) || a.seat - b.seat);
    const winner = cands[0];
    const pot = this.pot;
    winner.points += pot;
    winner.wonHands += 1;

    this.lastSettle = {
      id: ++this.settleSeq,
      handNo: this.handNo,
      reason: 'compare',
      winnerId: winner.id,
      winnerName: winner.name,
      winningCard: winner.card,
      checkCard: this.checkCard,
      pot,
      matches: cands.map((p) => ({ id: p.id, name: p.name, card: p.card })),
      tieBreak: false,
      deltas: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        contribution: p.contribution,
        delta: (p.id === winner.id ? pot : 0) - p.contribution,
      })),
      refunded: false,
      eliminated: [],
    };

    this.addLog(
      `牌库已空，按手牌大小决胜负：${cands
        .map((p) => `${p.name} ${cardText(p.card)}`)
        .join('、')} → ${winner.name} 赢走底池 ${pot} 点`,
      'win'
    );
    this.pot = 0;
    this.phase = 'settle';
    this.turn = null;
    this.settleHand();
    return { winnerId: winner.id, winnerName: winner.name, pot, reason: 'compare' };
  }

  cancelHand(reason) {
    if (this.phase === 'settle' || this.phase === 'ended') return;
    const refunded = [];
    for (const p of this.players) {
      if (p.contribution > 0) {
        const amt = p.contribution;
        p.points += amt;
        p.contribution = 0;
        refunded.push(`${p.name} ${amt}`);
      }
    }
    this.pot = 0;
    this.addLog(
      refunded.length
        ? `本手作废：${refunded.join('、')} 点已退还`
        : '本手作废',
      'sys'
    );

    this.lastSettle = {
      id: ++this.settleSeq,
      handNo: this.handNo,
      reason: reason || 'cancel',
      winnerId: null,
      winnerName: null,
      winningCard: null,
      checkCard: this.checkCard,
      pot: 0,
      matches: [],
      tieBreak: false,
      deltas: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        contribution: 0,
        delta: 0,
      })),
      refunded: true,
      eliminated: [],
    };

    this.phase = 'settle';
    this.turn = null;
    this.settleHand();
  }

  settleHand() {
    const eliminated = [];
    const newlyZero = [];

    for (const p of this.players) {
      if (p.out) continue;
      if (p.points <= 0) {
        if (!p.bustOrder) p.bustOrder = ++this.bustCounter;
        if (this.config.eliminationMode === 'hand') {
          p.out = true;
          p.outOrder = ++this.outCounter;
          eliminated.push(p.name);
          this.addLog(`${p.name} 点数归零，淘汰出局`, 'out');
        } else if (!p.bustedLogged) {
          p.bustedLogged = true;
          newlyZero.push(p.name);
        }
      }
    }

    if (newlyZero.length) {
      this.addLog(
        `整局结算模式：${newlyZero.join(
          '、'
        )} 点数归零，此后每手自动不下注、无法跟注`,
        'warn'
      );
    }

    if (this.lastSettle) this.lastSettle.eliminated = eliminated;

    if (this.config.eliminationMode === 'hand') {
      if (this.players.filter((p) => !p.out).length <= 1) {
        this.finishMatch('last-standing');
      }
    } else if (
      this.players.filter((p) => !p.out && p.points > 0).length <= 1
    ) {
      this.finishMatch('points');
    }
  }

  finishMatch(reason) {
    if (this.matchResult) return;

    for (const p of this.players) {
      if (!p.out && p.points <= 0) {
        p.out = true;
        if (!p.outOrder) p.outOrder = ++this.outCounter;
      }
    }

    const natural = reason !== 'host';
    const sorted = this.players.slice().sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points;
      if ((b.bustOrder || 0) !== (a.bustOrder || 0)) {
        return (b.bustOrder || 0) - (a.bustOrder || 0);
      }
      return a.seat - b.seat;
    });

    let lastPoints = null;
    let lastRank = 0;
    const ranking = sorted.map((p, i) => {
      if (natural || lastPoints === null || p.points !== lastPoints) {
        lastRank = i + 1;
      }
      lastPoints = p.points;
      return {
        rank: lastRank,
        id: p.id,
        name: p.name,
        points: p.points,
        out: p.out,
        seat: p.seat,
      };
    });

    const top = sorted[0];
    const second = sorted[1];
    const championId =
      top && top.points > 0 && (!second || second.points < top.points)
        ? top.id
        : null;

    this.matchResult = {
      reason,
      championId,
      championName: championId ? top.name : null,
      ranking,
      endedAt: Date.now(),
    };
    this.phase = 'ended';
    this.turn = null;

    if (championId) {
      this.addLog(`对局结束！冠军：${top.name}（${top.points} 点）`, 'win');
    } else {
      this.addLog('对局结束，最高分并列', 'win');
    }

    if (this.lastSettle) {
      this.lastSettle.eliminated = this.players
        .filter((p) => p.out && p.points <= 0)
        .map((p) => p.name);
    }
  }

  endMatch(reason = 'host') {
    if (this.phase === 'ended') return;
    if (this.phase === 'betting' || this.phase === 'drawing') {
      for (const p of this.players) {
        if (p.contribution > 0) {
          p.points += p.contribution;
          p.contribution = 0;
        }
      }
      this.pot = 0;
      this.addLog('房主结束了对局，本手投入已退还', 'sys');
    }
    this.finishMatch(reason);
  }

  nextHand(deck) {
    if (this.phase !== 'settle' || this.matchResult) return null;
    return this.startHand(deck);
  }
}

module.exports = {
  Game,
  makeDeck,
  shuffle,
  card,
  cardText,
  cardPower,
  RANKS,
  SUITS,
  SUIT_PRIORITY,
};
