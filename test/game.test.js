'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Game, makeDeck, card, cardPower } = require('../lib/game');

function makeGame(opts = {}) {
  const n = opts.n || 2;
  const players = Array.from({ length: n }, (_, i) => ({
    id: 'p' + (i + 1),
    name: 'P' + (i + 1),
    seat: i,
  }));
  return new Game({
    players,
    startingPoints: opts.points == null ? 10 : opts.points,
    eliminationMode: opts.mode || 'match',
  });
}

function deck(...cards) {
  return cards;
}

test('牌堆：40 张，A-10，无 J/Q/K', () => {
  const d = makeDeck();
  assert.equal(d.length, 40);
  assert.equal(new Set(d.map((c) => c.id)).size, 40);
  assert.ok(!d.some((c) => ['J', 'Q', 'K', 'JOKER'].includes(c.rank)));
  assert.deepEqual(
    [...new Set(d.map((c) => c.rank))].sort(),
    ['10', '2', '3', '4', '5', '6', '7', '8', '9', 'A'].sort()
  );
});

test('牌力：A < 2 < … < 10，同点数比花色 ♦>♣>♥>♠', () => {
  assert.ok(cardPower(card('2', '♠')) > cardPower(card('A', '♦')));
  assert.ok(cardPower(card('9', '♣')) > cardPower(card('8', '♦')));
  assert.ok(cardPower(card('10', '♠')) > cardPower(card('9', '♦')));
  assert.ok(cardPower(card('7', '♦')) > cardPower(card('7', '♣')));
  assert.ok(cardPower(card('7', '♣')) > cardPower(card('7', '♥')));
  assert.ok(cardPower(card('7', '♥')) > cardPower(card('7', '♠')));
});

test('没有强制下注：开局直接进入下注阶段，没人自动扣点', () => {
  const g = makeGame();
  g.startHand(deck(card('7', '♦'), card('3', '♣')));
  assert.equal(g.phase, 'betting');
  assert.equal(g.betRound, 1);
  assert.deepEqual(g.players.map((p) => p.points), [10, 10]);
  assert.equal(g.pot, 0);
  assert.equal(g.turn.playerId, 'p1');
  assert.ok(!g.logEntries.some((e) => e.text.includes('强制')));
});

test('全员不下注：不产生底池，命中也不得分', () => {
  const g = makeGame();
  g.startHand(deck(card('7', '♦'), card('3', '♣'), card('3', '♥')));
  g.act('p1', 'pass');
  g.act('p2', 'pass');
  assert.equal(g.phase, 'drawing');
  assert.equal(g.pot, 0);

  g.beginCheck();
  const res = g.resolveCheck();
  assert.equal(res.winnerId, 'p2');
  assert.equal(g.phase, 'settle');
  assert.deepEqual(g.players.map((p) => p.points), [10, 10]);
  assert.equal(g.lastSettle.pot, 0);
});

test('有人下注后：后来者只能下注或弃牌，之前不下注的人要重新表态', () => {
  const g = makeGame({ n: 3 });
  g.startHand(
    deck(card('7', '♦'), card('3', '♣'), card('5', '♥'), card('A', '♠'))
  );
  g.act('p1', 'pass');
  assert.equal(g.turn.playerId, 'p2');

  g.act('p2', 'raise');
  assert.equal(g.pot, 1);
  assert.equal(g.turn.playerId, 'p3');
  assert.throws(() => g.act('p3', 'pass'), /只能选择下注或弃牌/);

  g.act('p3', 'raise');
  assert.equal(g.pot, 2);
  assert.equal(g.turn.playerId, 'p1'); // 之前不下注的人被重新问到
  assert.throws(() => g.act('p1', 'pass'), /只能选择下注或弃牌/);

  g.act('p1', 'raise');
  assert.equal(g.pot, 3);
  assert.equal(g.phase, 'drawing');
  assert.deepEqual(g.players.map((p) => p.points), [9, 9, 9]);
});

test('只剩一人未弃牌：直接赢走本手底池', () => {
  const g = makeGame({ n: 3 });
  g.startHand(
    deck(card('7', '♦'), card('3', '♣'), card('5', '♥'), card('A', '♠'))
  );
  g.act('p1', 'raise');
  g.act('p2', 'fold');
  g.act('p3', 'fold');

  assert.equal(g.phase, 'settle');
  assert.equal(g.lastSettle.reason, 'last-standing');
  assert.equal(g.lastSettle.winnerId, 'p1');
  assert.equal(g.pot, 0);
  assert.deepEqual(g.players.map((p) => p.points), [10, 10, 10]);
  assert.ok(g.logEntries.some((e) => e.text.includes('直接赢走底池')));
});

test('牌库弃完：所有未弃牌玩家比手牌大小决胜负', () => {
  const g = makeGame();
  g.startHand(
    deck(card('2', '♠'), card('10', '♣'), card('A', '♠'), card('A', '♥'), card('A', '♣'))
  );
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  assert.equal(g.pot, 2);

  assert.equal(g.beginCheck().id, 'A♠');
  assert.equal(g.resolveCheck().matched, false);
  assert.equal(g.drawBurn().id, 'A♥');
  assert.equal(g.drawBurn().id, 'A♣');
  assert.equal(g.drawBurn(), null); // 牌库空 → 立即比大小

  assert.equal(g.phase, 'settle');
  assert.equal(g.lastSettle.reason, 'compare');
  assert.equal(g.lastSettle.winnerId, 'p2'); // 10♣ > 2♠
  assert.deepEqual(g.players.map((p) => p.points), [9, 11]);
});

test('每次翻牌前重新下注：全员不下注则底池不变，检查牌与 3 张弃牌进弃牌堆', () => {
  const g = makeGame();
  g.startHand(
    deck(
      card('7', '♦'),
      card('3', '♣'),
      card('A', '♠'),
      card('A', '♥'),
      card('A', '♣'),
      card('A', '♦'),
      card('3', '♥')
    )
  );
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  assert.equal(g.pot, 2);

  g.beginCheck();
  assert.equal(g.resolveCheck().matched, false);
  g.drawBurn();
  g.drawBurn();
  g.drawBurn();
  assert.equal(g.checkCard.id, 'A♠');

  g.openNextBetting();
  assert.equal(g.phase, 'betting');
  assert.equal(g.betRound, 2);
  assert.deepEqual(
    g.discard.map((c) => c.id),
    ['A♠', 'A♥', 'A♣', 'A♦']
  );

  g.act(g.turn.playerId, 'pass');
  g.act(g.turn.playerId, 'pass');
  assert.equal(g.phase, 'drawing');
  assert.equal(g.pot, 2);

  assert.equal(g.beginCheck().id, '3♥');
  const res = g.resolveCheck();
  assert.equal(res.winnerId, 'p2');
  assert.deepEqual(g.players.map((p) => p.points), [9, 11]);
});

test('第二轮下注有人下注：底池继续累加', () => {
  const g = makeGame();
  g.startHand(
    deck(
      card('7', '♦'),
      card('3', '♣'),
      card('A', '♠'),
      card('A', '♥'),
      card('A', '♣'),
      card('A', '♦'),
      card('3', '♥')
    )
  );
  g.act('p1', 'raise');
  g.act('p2', 'raise');

  g.beginCheck();
  g.resolveCheck();
  g.drawBurn();
  g.drawBurn();
  g.drawBurn();

  g.openNextBetting();
  assert.equal(g.betRound, 2);
  g.act(g.turn.playerId, 'raise');
  g.act(g.turn.playerId, 'raise');
  assert.equal(g.phase, 'drawing');
  assert.equal(g.pot, 4);
  assert.deepEqual(g.players.map((p) => p.points), [8, 8]);

  g.beginCheck();
  g.resolveCheck();
  assert.equal(g.byId('p2').points, 12);
});

test('0 点玩家：无人下注时自动跳过，已有人下注时自动弃牌', () => {
  const quiet = makeGame();
  quiet.players[0].points = 0;
  quiet.startHand(deck(card('7', '♦'), card('3', '♣'), card('A', '♠')));
  assert.equal(quiet.turn.playerId, 'p2');
  assert.ok(quiet.logEntries.some((e) => e.text.includes('自动不下注')));

  const g = makeGame({ n: 3 });
  g.startHand(
    deck(card('7', '♦'), card('3', '♣'), card('5', '♥'), card('A', '♠'))
  );
  g.players[1].points = 0;
  g.act('p1', 'raise');
  assert.equal(g.players[1].folded, true);
  assert.equal(g.turn.playerId, 'p3');
  assert.ok(g.logEntries.some((e) => e.text.includes('自动弃牌')));
});

test('点数不足以按下注额：无法下注，只能不下注或弃牌', () => {
  const g = makeGame({ points: 5 });
  g.betLevel = 3;
  g.startHand(deck(card('7', '♦'), card('3', '♣'), card('A', '♠')));
  g.players[0].points = 1;
  assert.equal(g.you, undefined);
  assert.equal(g.turn.playerId, 'p1');
  assert.equal(g.byId('p1').points, 1);
  g.act('p1', 'pass');
  assert.equal(g.turn.playerId, 'p2');
});

test('多人同点数：按花色 ♦>♣>♥>♠ 判定唯一赢家', () => {
  const g = makeGame();
  g.startHand(deck(card('7', '♦'), card('7', '♣'), card('7', '♠')));
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  const check = g.beginCheck();
  assert.equal(check.id, '7♠');
  const res = g.resolveCheck();
  assert.equal(res.winnerId, 'p1');
  assert.equal(g.lastSettle.tieBreak, true);
  assert.equal(g.lastSettle.matches.length, 2);
  assert.deepEqual(g.players.map((p) => p.points), [11, 9]);
});

test('弃牌后不能获胜：即使花色更大，底池归对手', () => {
  const g = makeGame();
  g.startHand(deck(card('7', '♦'), card('7', '♣'), card('7', '♠')));
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  g.fold('p1');
  assert.equal(g.phase, 'settle');
  assert.equal(g.lastSettle.reason, 'last-standing');
  assert.equal(g.byId('p1').points, 9);
  assert.equal(g.byId('p2').points, 11);
});

test('每手结算模式：淘汰后下一手下注额 +1', () => {
  const g = makeGame({ n: 3, mode: 'hand', points: 2 });
  g.startHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('7', '♠'))
  );
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  g.act('p3', 'raise');
  assert.equal(g.pot, 3);
  g.beginCheck();
  g.resolveCheck();
  assert.equal(g.phase, 'settle');
  assert.deepEqual(g.players.map((p) => p.points), [4, 1, 1]);
  assert.equal(g.matchResult, null);

  g.nextHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('7', '♠'))
  );
  assert.equal(g.betLevel, 1);
  assert.equal(g.turn.playerId, 'p2');
  g.act('p2', 'fold');
  g.act('p3', 'raise');
  g.act('p1', 'raise');
  assert.equal(g.pot, 2);
  g.beginCheck();
  g.resolveCheck();

  const p3 = g.byId('p3');
  assert.equal(p3.points, 0);
  assert.equal(p3.out, true);
  assert.equal(g.matchResult, null);

  g.nextHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('7', '♠'))
  );
  assert.equal(g.betLevel, 2);
});

test('整局结算模式：0 点不淘汰，之后自动不下注；只剩一人有分时结束', () => {
  const g = makeGame({ n: 3, mode: 'match', points: 2 });
  g.startHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('7', '♠'))
  );
  g.act('p1', 'raise');
  g.act('p2', 'raise');
  g.act('p3', 'raise');
  g.beginCheck();
  g.resolveCheck();
  assert.deepEqual(g.players.map((p) => p.points), [4, 1, 1]);

  g.nextHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('7', '♠'))
  );
  assert.equal(g.turn.playerId, 'p2');
  g.act('p2', 'fold');
  g.act('p3', 'raise');
  g.act('p1', 'raise');
  g.beginCheck();
  g.resolveCheck();
  assert.deepEqual(g.players.map((p) => p.points), [5, 1, 0]);
  assert.equal(g.byId('p3').out, false);
  assert.equal(g.matchResult, null);

  g.nextHand(
    deck(card('7', '♦'), card('3', '♣'), card('4', '♥'), card('A', '♠'))
  );
  assert.equal(g.turn.playerId, 'p1');
  assert.ok(g.logEntries.some((e) => e.text.includes('自动不下注')));
  g.act('p1', 'pass');
  g.act('p2', 'pass');
  assert.equal(g.phase, 'drawing');
  g.beginCheck();
  g.resolveCheck();
  assert.deepEqual(g.players.map((p) => p.points), [5, 1, 0]);
});

test('房主结束对局：退还未结算投入，按当前点数结算', () => {
  const g = makeGame();
  g.startHand(deck(card('7', '♦'), card('3', '♣'), card('A', '♠')));
  g.act('p1', 'raise');
  assert.equal(g.pot, 1);
  g.endMatch('host');
  assert.equal(g.phase, 'ended');
  assert.ok(g.matchResult);
  assert.equal(g.matchResult.reason, 'host');
  assert.deepEqual(g.players.map((p) => p.points), [10, 10]);
  assert.equal(g.matchResult.championId, null);
});
