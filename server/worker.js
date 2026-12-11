// スローモ・リコシェ 通信対戦サーバー v1
// ルームコード方式 1v1。DOが審判（順序・スロー・HP・アイテム抽選）、
// 移動/発射/照準はイベント中継。命中判定は被弾側クライアントが申告する。

export class Room {
  constructor(state, env) {
    this.state = state;
    this.players = new Map(); // ws -> {slot, name, hp, gauge, aiming, slowUntil}
    this.started = false;
    this.round = 0;
    this.wins = [0, 0];
    this.itemTimer = null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("tank room", { status: 200 });
    }
    if (this.players.size >= 2) {
      return new Response("room full", { status: 409 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const slot = this.players.has(0) || [...this.players.values()].some(p => p.slot === 0) ? 1 : 0;
    const player = { slot, name: url.searchParams.get("name") || ("P" + (slot + 1)), hp: 3, gauge: 4.0, aiming: false, slowUntil: 0, lastAimStart: 0 };
    this.players.set(server, player);
    server.send(JSON.stringify({ t: "welcome", slot, players: this.roster(), wins: this.wins }));
    this.broadcast({ t: "roster", players: this.roster() }, server);
    if (this.players.size === 2 && !this.started) this.startRound();

    server.addEventListener("message", (ev) => this.onMessage(server, player, ev.data));
    const close = () => {
      if (!this.players.delete(server)) return;
      this.broadcast({ t: "left", slot: player.slot });
      this.started = false;
      if (this.itemTimer) { clearInterval(this.itemTimer); this.itemTimer = null; }
    };
    server.addEventListener("close", close);
    server.addEventListener("error", close);
    return new Response(null, { status: 101, webSocket: client });
  }

  roster() {
    return [...this.players.values()].map(p => ({ slot: p.slot, name: p.name, hp: p.hp }));
  }

  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.players.keys()) {
      if (ws !== except) { try { ws.send(s); } catch (e) {} }
    }
  }

  startRound() {
    this.started = true;
    this.round++;
    for (const p of this.players.values()) { p.hp = 3; p.gauge = 4.0; p.aiming = false; }
    this.broadcast({ t: "start", round: this.round, wins: this.wins, at: Date.now() + 1500 });
    if (this.itemTimer) clearInterval(this.itemTimer);
    this.itemTimer = setInterval(() => this.spawnItem(), 8000);
  }

  spawnItem() {
    if (!this.started) return;
    const types = ["shield", "rapid", "spread", "power", "seeker", "arc", "heal", "sword", "snipe"];
    const type = types[Math.floor(Math.random() * types.length)];
    // アリーナ中央付近のランダム位置（クライアント側で空きセルに丸める）
    const x = Math.round((Math.random() * 8 - 4) * 100) / 100;
    const z = Math.round((Math.random() * 10 - 5) * 100) / 100;
    this.broadcast({ t: "item", id: Date.now(), type, x, z });
  }

  onMessage(ws, player, data) {
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    const now = Date.now();
    switch (msg.t) {
      case "move":
      case "fire":
        msg.slot = player.slot; msg.at = now;
        this.broadcast(msg, ws);
        break;
      case "aim_start": {
        player.aiming = true;
        player.lastAimStart = now;
        // ゲージが尽きる予定時刻を一緒に配る（終了は追加通信なしで揃う）
        player.slowUntil = now + player.gauge * 1000;
        this.broadcast({ t: "aim_start", slot: player.slot, until: player.slowUntil, at: now }, ws);
        ws.send(JSON.stringify({ t: "aim_ack", until: player.slowUntil, gauge: player.gauge }));
        break;
      }
      case "aim_end": {
        if (player.aiming) {
          const used = Math.min(player.gauge, (now - player.lastAimStart) / 1000);
          player.gauge = Math.max(0, player.gauge - used);
          player.aiming = false;
        }
        this.broadcast({ t: "aim_end", slot: player.slot, at: now }, ws);
        break;
      }
      case "gauge": {
        // クライアントの回復計算を上限4.0で受け入れる（v1簡易）
        if (typeof msg.gauge === "number") player.gauge = Math.max(0, Math.min(4.0, msg.gauge));
        break;
      }
      case "hit": {
        // 被弾側の申告。dmgは1〜3に制限
        const dmg = Math.max(1, Math.min(3, msg.dmg | 0 || 1));
        player.hp = Math.max(0, player.hp - dmg);
        this.broadcast({ t: "hp", slot: player.slot, hp: player.hp, dmg });
        if (player.hp <= 0 && this.started) {
          this.started = false;
          const winner = 1 - player.slot;
          this.wins[winner]++;
          this.broadcast({ t: "round_end", winner, wins: this.wins });
          if (this.itemTimer) { clearInterval(this.itemTimer); this.itemTimer = null; }
          if (this.wins[winner] >= 2) {
            this.broadcast({ t: "match_end", winner, wins: this.wins });
            this.wins = [0, 0]; this.round = 0;
          } else {
            setTimeout(() => { if (this.players.size === 2) this.startRound(); }, 3000);
          }
        }
        break;
      }
      case "heal": {
        player.hp = Math.min(3, player.hp + 1);
        this.broadcast({ t: "hp", slot: player.slot, hp: player.hp, dmg: -1 });
        break;
      }
      case "item_taken":
        msg.slot = player.slot;
        this.broadcast(msg, ws);
        break;
      case "rematch":
        if (this.players.size === 2 && !this.started) { this.wins = [0, 0]; this.round = 0; this.startRound(); }
        break;
      case "ping":
        ws.send(JSON.stringify({ t: "pong", at: now, echo: msg.at }));
        break;
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      const room = (url.searchParams.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
      if (!room) return new Response("room required", { status: 400 });
      const id = env.ROOM.idFromName(room);
      return env.ROOM.get(id).fetch(request);
    }
    if (url.pathname === "/health") return new Response("ok");
    return Response.redirect("https://saboten-apps.github.io/slowmo-ricochet/", 302);
  }
};
