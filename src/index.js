// フリップラウンジ — Cloudflare Workers + Durable Objects（無料プランで動く構成）
//
// 招待URL:  https://<あなたのworker>.workers.dev/?r=ABC123
// 通信:     /ws/ABC123  → 部屋ごとに1つの Durable Object（Room）が全員をまとめる

const MAX_PLAYERS = 100;              // 1部屋の上限
const MAX_IMG_CHARS = 400_000;        // 手書き画像1枚の上限（dataURLの文字数）
const ROOM_TTL_MS = 12 * 60 * 60 * 1000; // 誰もいなくなって12時間で部屋を片付け
const CODE_RE = /^[A-Z0-9]{4,12}$/;
const PID_RE = /^[a-zA-Z0-9]{8,32}$/;
const IMG_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return new Response("bad room code", { status: 400 });
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("websocket only", { status: 426 });
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
      return stub.fetch(request);
    }
    // それ以外は public/ の画面を返す
    return env.ASSETS.fetch(request);
  },
};

const clean = (s, max) =>
  String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.s = null;              // 部屋の状態
    this.answers = new Map();   // pid -> 画像(dataURL)
    // ping/pong はDOを起こさずに自動応答（リクエスト数の節約）
    if (typeof WebSocketRequestResponsePair !== "undefined" && ctx.setWebSocketAutoResponse) {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("s")) ?? null;
      if (this.s) {
        const list = await ctx.storage.list({ prefix: "a:" });
        for (const [k, v] of list) this.answers.set(k.slice(2), v);
      }
    });
  }

  // ---------- 接続 ----------
  async fetch(request) {
    const url = new URL(request.url);
    const code = (url.pathname.split("/").pop() || "").toUpperCase();
    const pid = url.searchParams.get("pid") || "";
    const name = clean(url.searchParams.get("name"), 12) || "ななし";

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    if (!PID_RE.test(pid)) {
      this.fail(server, 4002, "接続情報が正しくありません");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (!this.s) {
      this.s = {
        code, hostPid: pid, players: {}, phase: "lobby", mode: "flip",
        topic: "", round: 0, roundId: 0, judge: null, history: [],
      };
    }
    const s = this.s;

    if (!s.players[pid]) {
      if (Object.keys(s.players).length >= MAX_PLAYERS) this.pruneOffline(server);
      if (Object.keys(s.players).length >= MAX_PLAYERS) {
        this.fail(server, 4001, `この部屋は満員です（${MAX_PLAYERS}人まで）`);
        return new Response(null, { status: 101, webSocket: client });
      }
      s.players[pid] = { name, joinedAt: Date.now() };
    } else {
      s.players[pid].name = name;
    }

    // 同じ人の古い接続（別タブ・切れかけ）は閉じる
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== server && this.pidOf(ws) === pid) {
        try { ws.close(4000, "別の画面で開かれました"); } catch {}
      }
    }
    server.serializeAttachment({ pid });

    // ホストがいなければ入ってきた人がホスト
    if (!this.online(server).has(s.hostPid)) s.hostPid = pid;

    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    this.broadcast();
    // 回答オープン中に入ってきた人には画像も送る
    if (s.phase === "revealed" || s.phase === "cleared") this.sendAnswers(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- メッセージ ----------
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string") return;
    if (raw === "ping") { try { ws.send("pong"); } catch {} return; }
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const pid = this.pidOf(ws);
    const s = this.s;
    if (!pid || !s || !s.players[pid]) return;
    const isHost = pid === s.hostPid;

    switch (msg.type) {
      case "submit": {
        if (s.phase !== "answering") return;
        const img = String(msg.img || "");
        if (img.length > MAX_IMG_CHARS || !IMG_RE.test(img)) {
          return this.toast(ws, "画像が大きすぎるか、形式が正しくありません");
        }
        this.answers.set(pid, img);
        await this.ctx.storage.put("a:" + pid, img);
        break;
      }
      case "retract": {
        if (s.phase !== "answering") return;
        this.answers.delete(pid);
        await this.ctx.storage.delete("a:" + pid);
        break;
      }
      case "rename": {
        const n = clean(msg.name, 12);
        if (n) s.players[pid].name = n;
        break;
      }

      // ----- ここからホストだけ -----
      case "start": {
        if (!isHost) return;
        s.mode = msg.mode === "owarema" ? "owarema" : "flip";
        s.topic = clean(msg.topic, 60);
        s.round = 1;
        s.judge = null;
        this.pruneOffline();
        await this.newRound();
        break;
      }
      case "topic": {
        if (!isHost || s.phase !== "answering") return;
        s.topic = clean(msg.topic, 60);
        break;
      }
      case "reveal": {
        if (!isHost || s.phase !== "answering") return;
        s.phase = "revealed";
        s.judge = null;
        await this.save();
        this.broadcast();
        for (const w of this.ctx.getWebSockets()) this.sendAnswers(w);
        return;
      }
      case "judge": {
        if (!isHost || s.mode !== "owarema" || s.phase !== "revealed") return;
        if (msg.match) {
          s.phase = "cleared";
          s.judge = "match";
          s.history.unshift({ topic: s.topic, rounds: s.round, at: Date.now() });
          s.history = s.history.slice(0, 10);
        } else {
          s.judge = "miss";
        }
        break;
      }
      case "next": {
        if (!isHost || (s.phase !== "revealed" && s.phase !== "cleared")) return;
        if (typeof msg.topic === "string") s.topic = clean(msg.topic, 60);
        if (s.phase === "cleared" || msg.reset) s.round = 1; else s.round += 1;
        s.judge = null;
        await this.newRound();
        break;
      }
      case "lobby": {
        if (!isHost) return;
        s.phase = "lobby";
        s.judge = null;
        s.round = 0;
        this.pruneOffline();
        await this.clearAnswers();
        break;
      }
      case "host": {
        if (!isHost || !s.players[msg.pid] || !this.online().has(msg.pid)) return;
        s.hostPid = msg.pid;
        break;
      }
      default:
        return;
    }
    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code === 1005 ? 1000 : code, reason); } catch {}
    await this.left(ws);
  }

  async webSocketError(ws) {
    await this.left(ws);
  }

  async left(ws) {
    const s = this.s;
    if (!s) return;
    const pid = this.pidOf(ws);
    const on = this.online(ws);
    if (pid && pid === s.hostPid && !on.has(pid) && on.size > 0) {
      // ホストが抜けたら、いちばん先に来た人に交代
      const next = [...on].sort((a, b) => (s.players[a]?.joinedAt ?? 0) - (s.players[b]?.joinedAt ?? 0))[0];
      s.hostPid = next;
      await this.save();
    }
    this.broadcast(ws);
  }

  async alarm() {
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
      this.s = null;
      this.answers.clear();
    } else {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    }
  }

  // ---------- 補助 ----------
  pidOf(ws) {
    try { return ws.deserializeAttachment()?.pid ?? null; } catch { return null; }
  }

  online(exclude) {
    const set = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const p = this.pidOf(ws);
      if (p) set.add(p);
    }
    return set;
  }

  pruneOffline(extraWs) {
    const on = this.online();
    if (extraWs) { const p = this.pidOf(extraWs); if (p) on.add(p); }
    for (const p of Object.keys(this.s.players)) {
      if (!on.has(p) && p !== this.s.hostPid) {
        delete this.s.players[p];
        this.answers.delete(p);
      }
    }
  }

  async newRound() {
    this.s.phase = "answering";
    this.s.roundId += 1;
    await this.clearAnswers();
  }

  async clearAnswers() {
    const keys = [...this.answers.keys()].map((p) => "a:" + p);
    this.answers.clear();
    for (let i = 0; i < keys.length; i += 128) {
      await this.ctx.storage.delete(keys.slice(i, i + 128));
    }
  }

  async save() {
    await this.ctx.storage.put("s", this.s);
  }

  view(exclude) {
    const s = this.s;
    const on = this.online(exclude);
    const players = Object.entries(s.players)
      .map(([pid, p]) => ({
        pid, name: p.name, online: on.has(pid), joinedAt: p.joinedAt,
        submitted: this.answers.has(pid),
      }))
      .sort((a, b) => a.joinedAt - b.joinedAt);
    return {
      type: "state", code: s.code, hostPid: s.hostPid, phase: s.phase, mode: s.mode,
      topic: s.topic, round: s.round, roundId: s.roundId, judge: s.judge,
      history: s.history, players, max: MAX_PLAYERS,
    };
  }

  broadcast(exclude) {
    if (!this.s) return;
    const data = JSON.stringify(this.view(exclude));
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(data); } catch {}
    }
  }

  sendAnswers(ws) {
    const data = JSON.stringify({
      type: "answers", roundId: this.s.roundId, answers: Object.fromEntries(this.answers),
    });
    try { ws.send(data); } catch {}
  }

  toast(ws, text) {
    try { ws.send(JSON.stringify({ type: "toast", text })); } catch {}
  }

  fail(ws, code, text) {
    try {
      ws.send(JSON.stringify({ type: "error", text }));
      ws.close(code, "closed");
    } catch {}
  }
}
