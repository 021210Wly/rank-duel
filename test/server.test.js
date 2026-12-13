'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createApp } = require('../server');

function makeClient(url) {
  const ws = new WebSocket(url);
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return;
    }
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [waiter] = waiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
    } else {
      queue.push(msg);
    }
  });
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    opened,
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    waitFor(pred, timeout = 10000) {
      const idx = queue.findIndex(pred);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { pred, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('等待消息超时'));
        }, timeout);
        waiters.push(waiter);
      });
    },
    close() {
      try {
        ws.close();
      } catch (_) {
        /* ignore */
      }
    },
  };
}

test('WebSocket 全流程：建房、加入、逐个下注、翻牌、下一手、重连、聊天', async () => {
  const app = createApp({ speed: 0.02, quiet: true });
  const { port } = await app.listen(0, '127.0.0.1');
  const url = `ws://127.0.0.1:${port}/ws`;
  const clients = [];
  let autoPlay = false;

  try {
    const alice = makeClient(url);
    clients.push(alice);
    await alice.opened;
    alice.send({
      type: 'create',
      name: 'Alice',
      config: { maxPlayers: 3, startingPoints: 10, eliminationMode: 'match' },
    });
    const aliceJoined = await alice.waitFor((m) => m.type === 'joined');
    assert.equal(aliceJoined.code.length, 4);
    const code = aliceJoined.code;
    const aliceId = aliceJoined.playerId;
    await alice.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'lobby' && m.state.players.length === 1
    );

    const bob = makeClient(url);
    clients.push(bob);
    await bob.opened;
    bob.send({ type: 'join', code, name: 'Bob' });
    const bobJoined = await bob.waitFor((m) => m.type === 'joined');
    const bobId = bobJoined.playerId;
    const bobToken = bobJoined.token;
    await bob.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'lobby' && m.state.players.length === 2
    );

    const byId = (id) => (id === aliceId ? alice : bob);

    // 自动对局：轮到自己时，无人下注就“不下注”，已有人下注就“下注”
    const hook = (client, id) => {
      const seen = new Set();
      client.ws.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch (_) {
          return;
        }
        const st = msg.state;
        if (!autoPlay || msg.type !== 'state' || !st) return;
        if (st.phase !== 'betting' || !st.turn || st.turn.playerId !== id) return;
        const key = `${st.handNo}:${st.betRound}`;
        if (seen.has(key)) return;
        seen.add(key);
        client.send({ type: 'act', action: st.roundHasBet ? 'raise' : 'pass' });
      });
    };
    hook(alice, aliceId);
    hook(bob, bobId);

    alice.send({ type: 'start' });
    const betting1 = await alice.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'betting' && m.state.handNo === 1
    );
    assert.equal(betting1.state.pot, 0); // 没有强制下注
    assert.equal(betting1.state.betRound, 1);

    const turn1 = betting1.state.turn.playerId;
    byId(turn1).send({ type: 'act', action: 'raise' });
    const betting1b = await alice.waitFor(
      (m) =>
        m.type === 'state' &&
        m.state.phase === 'betting' &&
        m.state.handNo === 1 &&
        m.state.roundHasBet === true &&
        m.state.turn &&
        m.state.turn.playerId !== turn1
    );
    byId(betting1b.state.turn.playerId).send({ type: 'act', action: 'raise' });

    const drawing1 = await alice.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'drawing' && m.state.handNo === 1
    );
    assert.equal(drawing1.state.pot, 2);
    assert.deepEqual(
      drawing1.state.players.map((p) => p.contribution),
      [1, 1]
    );

    autoPlay = true;
    const settle1 = await alice.waitFor(
      (m) =>
        m.type === 'state' &&
        m.state.phase === 'settle' &&
        m.state.lastSettle &&
        m.state.lastSettle.handNo === 1,
      20000
    );
    assert.ok(settle1.state.lastSettle.winnerId);
    const total = settle1.state.players.reduce((sum, p) => sum + p.points, 0);
    assert.equal(total, 20);

    autoPlay = false;
    alice.send({ type: 'next' });
    const betting2 = await alice.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'betting' && m.state.handNo === 2
    );
    const turn2 = betting2.state.turn.playerId;
    byId(turn2).send({ type: 'act', action: 'raise' });
    const mustBet = await alice.waitFor(
      (m) =>
        m.type === 'state' &&
        m.state.phase === 'betting' &&
        m.state.handNo === 2 &&
        m.state.roundHasBet === true &&
        m.state.turn &&
        m.state.turn.playerId !== turn2
    );
    assert.equal(mustBet.state.you.canPass, false);
    byId(mustBet.state.turn.playerId).send({ type: 'act', action: 'raise' });

    const drawing2 = await alice.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'drawing' && m.state.handNo === 2
    );
    assert.equal(drawing2.state.pot, 2);

    autoPlay = true;
    const settle2 = await alice.waitFor(
      (m) =>
        m.type === 'state' &&
        m.state.phase === 'settle' &&
        m.state.lastSettle &&
        m.state.lastSettle.handNo === 2,
      20000
    );
    assert.ok(settle2.state.lastSettle.winnerId);

    // 断线重连
    bob.close();
    await new Promise((r) => setTimeout(r, 150));
    const bob2 = makeClient(url);
    clients.push(bob2);
    await bob2.opened;
    bob2.send({ type: 'rejoin', code, token: bobToken });
    const reJoined = await bob2.waitFor((m) => m.type === 'joined');
    assert.equal(reJoined.playerId, bobId);
    const reState = await bob2.waitFor(
      (m) => m.type === 'state' && m.state.you.id === bobId
    );
    assert.ok(reState.state.players.some((p) => p.id === bobId));

    // 聊天
    bob2.send({ type: 'chat', text: '大家好' });
    const chatState = await bob2.waitFor(
      (m) =>
        m.type === 'state' &&
        m.state.chat &&
        m.state.chat.some((c) => c.text === '大家好' && c.playerId === bobId)
    );
    assert.ok(chatState);
  } finally {
    for (const c of clients) c.close();
    await new Promise((r) => setTimeout(r, 50));
    await app.close();
  }
});
