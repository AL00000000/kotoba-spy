"use strict";
/* ことばスパイ
 * 進行は「ホスト」が持つ state が正。オンラインでは参加者は操作(action)をホストへ送り、
 * ホストが反映して全員に state を配る。ローカルでは自分がホスト。
 * AI からの操作は window.kotobaSpy（末尾）を使う。
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const LS = { name: "kspy_name", pid: "kspy_pid", decks: "kspy_decks", use: "kspy_use" };
  const PEER_PREFIX = "kotobaspy-";
  // 端末どうしの経路探し(STUN)を複数用意。VPNや携帯回線の一部ではそれでも直接つながらないことがある。
  const PEER_OPTS = { config: { iceServers: [
    { urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ] } };
  const TEAM_JA = { red: "赤", blue: "青" };
  const KIND_JA = { red: "赤", blue: "青", neutral: "どちらでもない", assassin: "暗殺者" };

  // ---------- 端末ごとの情報 ----------
  // タブごとに別人として扱う（同じブラウザの2タブで参加しても混ざらないように）。再読み込みでは同じ人のまま。
  let myPid = sessionStorage.getItem(LS.pid);
  if (!myPid) { myPid = Math.random().toString(36).slice(2, 10); sessionStorage.setItem(LS.pid, myPid); }
  let mode = null;          // "local" | "host" | "client"
  let state = null;         // ゲーム全体
  let localView = "op";     // ローカル時の見え方
  let peer = null, hostConn = null, conns = [];
  let roomCode = "";
  let pendingClue = null;   // 注意ダイアログ待ちのヒント
  let lastRevealed = -1;
  // この画面の版（index.html が付ける app.js?v=）。ホストの版と違うと新しい操作が通らないので、そろえる
  const APP_VER = ((document.querySelector('script[src*="app.js"]') || {}).src || "").match(/[?&]v=([^&]+)/)?.[1] || "";
  let verWarned = false;
  let clockOffset = 0;      // 参加者の時計 - ホストの時計（ミリ秒）

  // ---------- お題 ----------
  function splitWords(text) {
    const seen = new Set(), out = [];
    for (let w of String(text).split(/[\n\r,、，;；\t 　]+/)) {
      w = w.replace(/^[\s\d０-９.．)）\-・*]+/, "").trim();  // 「1. りんご」「- りんご」の番号や記号を除く
      if (!w || w.length > 12 || seen.has(w)) continue;
      seen.add(w); out.push(w);
    }
    return out;
  }
  function customDecks() { try { return JSON.parse(localStorage.getItem(LS.decks)) || {}; } catch { return {}; } }
  function allDecks() {
    const d = {};
    for (const [k, v] of Object.entries(window.BUILTIN_DECKS)) d[k] = Array.isArray(v) ? v : splitWords(v);  // 配列のデッキ（ポケモン）は区切らずそのまま
    for (const [k, v] of Object.entries(customDecks())) d[k] = v;
    return d;
  }
  function usedDeckNames() {
    try { const u = JSON.parse(localStorage.getItem(LS.use)); if (Array.isArray(u) && u.length) return u; } catch {}
    return ["標準", "ゆるい生活"];
  }
  function wordPool() {
    const decks = allDecks(), set = new Set();
    for (const n of usedDeckNames()) (decks[n] || []).forEach((w) => set.add(w));
    return [...set];
  }
  function addDeck(name, words) {
    const list = Array.isArray(words) ? splitWords(words.join("\n")) : splitWords(words);
    if (!name) throw new Error("お題の名前がありません");
    if (window.BUILTIN_DECKS[name]) throw new Error("その名前は標準のお題と同じです");
    const c = customDecks(); c[name] = [...new Set([...(c[name] || []), ...list])];
    localStorage.setItem(LS.decks, JSON.stringify(c));
    const use = new Set(usedDeckNames()); use.add(name);
    localStorage.setItem(LS.use, JSON.stringify([...use]));
    return c[name].length;
  }

  // ---------- 盤面づくり ----------
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function makeGame(players, words) {
    let pool = shuffle(words && words.length >= 25 ? [...words] : wordPool());
    if (pool.length < 25) pool = shuffle([...new Set([...pool, ...splitWords(window.BUILTIN_DECKS["標準"])])]);
    const first = Math.random() < 0.5 ? "red" : "blue", second = first === "red" ? "blue" : "red";
    const kinds = shuffle([...Array(9).fill(first), ...Array(8).fill(second), ...Array(7).fill("neutral"), "assassin"]);
    return {
      words: pool.slice(0, 25), kinds, revealed: Array(25).fill(false),
      first, turn: first, turnNo: 0, marks: {}, phase: "clue", clue: null, guessesLeft: 0,
      log: [], winner: null, players: players || {}, seq: 0,
      timeLimit: savedTimeLimit(), phaseAt: Date.now(),
    };
  }
  const other = (t) => (t === "red" ? "blue" : "red");
  function remaining(s, team) { return s.kinds.filter((k, i) => k === team && !s.revealed[i]).length; }

  // ---------- 重なりの判定（ヒント vs 盤面の語） ----------
  function norm(s) {
    return String(s).normalize("NFKC").toLowerCase()
      .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)) // カタカナ→ひらがな
      .replace(/[\s・]/g, "");
  }
  function longestCommon(a, b) {
    let best = "", dp = Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      let prev = 0;
      for (let j = 1; j <= b.length; j++) {
        const tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1] ? prev + 1 : 0;
        if (dp[j] > best.length) best = a.slice(i - dp[j], i);
        prev = tmp;
      }
    }
    return best;
  }
  const KANJI = /[㐀-䶿一-鿿豈-﫿々]/;
  /** ヒントと盤面の語の重なりを返す（めくられていない語が対象）。 */
  function checkClue(word, s = state) {
    const warnings = [], c = norm(word);
    s.words.forEach((w, i) => {
      if (s.revealed[i]) return;
      const reasons = [];
      const common = longestCommon(c, norm(w));
      if (common.length >= 2) reasons.push(`「${common}」の${common.length}文字が同じ`);
      const kanji = [...new Set([...String(word).normalize("NFKC")].filter((ch) => KANJI.test(ch) && w.includes(ch)))];
      if (kanji.length) reasons.push(`同じ漢字「${kanji.join("・")}」を含む`);
      if (reasons.length) warnings.push({ word: w, index: i, reasons });
    });
    return warnings;
  }

  // ---------- 操作（ホスト側で実行） ----------
  function canAct(s, pid, kind) {
    if (mode === "local") return true;
    const p = s.players[pid];
    if (!p) return false;
    if (p.team !== s.turn) return false;
    return kind === "clue" ? p.role === "spy" : p.role === "op";
  }
  function applyAction(s, a, pid) {
    const err = (m) => ({ ok: false, error: m });
    switch (a.type) {
      case "setRole": {
        if (!["red", "blue"].includes(a.team) || !["spy", "op"].includes(a.role)) return err("チームか役割が不正です");
        if (a.role === "spy") {
          const taken = Object.entries(s.players).find(([id, p]) => id !== pid && p.team === a.team && p.role === "spy");
          if (taken) return err(`${TEAM_JA[a.team]}チームの出題者はもういます`);
        }
        s.players[pid] = { ...(s.players[pid] || {}), name: a.name || s.players[pid]?.name || "名無し", team: a.team, role: a.role, online: true };
        return { ok: true };
      }
      case "rename": {
        const name = String(a.name || "").trim().slice(0, 12);
        if (!name) return err("名前を入れてください");
        if (!s.players[pid]) return err("まだ部屋に入っていません");
        s.players[pid].name = name;
        return { ok: true };
      }
      case "clue": {
        if (s.winner) return err("ゲームは終わっています");
        if (s.phase !== "clue") return err("いまはヒントを出す番ではありません");
        if (!canAct(s, pid, "clue")) return err(`いまヒントを出せるのは${TEAM_JA[s.turn]}チームの出題者です`);
        const word = String(a.word || "").trim();
        const n = Number(a.number);
        if (!word) return err("ヒントが空です");
        if (!(Number.isInteger(n) && n >= 0 && n <= 9) && a.number !== "∞") return err("数字は0〜9か∞です");
        const warnings = checkClue(word, s);
        if (warnings.length && !a.force) return { ok: false, needConfirm: true, warnings };
        const num = a.number === "∞" ? "∞" : n;
        s.clue = { word, number: num, team: s.turn, warned: warnings.length > 0 };
        s.guessesLeft = num === "∞" || num === 0 ? 99 : num + 1;
        s.phase = "guess"; s.phaseAt = Date.now(); s.guessCount = 0; s.lastUndo = null;
        s.log.push({ t: "clue", team: s.turn, word, number: num, warned: warnings.length > 0 });
        return { ok: true, warnings };
      }
      case "guess": {
        if (s.winner) return err("ゲームは終わっています");
        if (s.phase !== "guess") return err("まだヒントが出ていません");
        if (!canAct(s, pid, "guess")) return err(`いま選べるのは${TEAM_JA[s.turn]}チームの回答者です`);
        let i = Number.isInteger(a.index) ? a.index : s.words.indexOf(a.word);
        if (i < 0 || i > 24) return err("そのことばは盤面にありません");
        if (s.revealed[i]) return err("もうめくられています");
        s.revealed[i] = true;
        const k = s.kinds[i], team = s.turn;
        s.log.push({ t: "guess", team, word: s.words[i], kind: k });
        s.guessCount = (s.guessCount || 0) + 1;
        s.lastIndex = i;
        if (k === "assassin") { finish(s, other(team), `${TEAM_JA[team]}チームが暗殺者を選んだ`); return { ok: true, kind: k }; }
        if (remaining(s, "red") === 0) { finish(s, "red", "赤チームが全部当てた"); return { ok: true, kind: k }; }
        if (remaining(s, "blue") === 0) { finish(s, "blue", "青チームが全部当てた"); return { ok: true, kind: k }; }
        if (k === team) { s.guessesLeft--; if (s.guessesLeft <= 0) switchTurn(s); }
        else switchTurn(s);
        return { ok: true, kind: k };
      }
      case "undoClue": {
        // 数字の言い間違いなどで、出したヒントを取り消して出し直す（まだ誰もカードを選んでいないときだけ）
        if (s.winner || s.phase !== "guess" || !s.clue) return err("取り消せるヒントはありません");
        if (s.guessCount) return err("もうカードが選ばれたので、ヒントは取り消せません");
        if (!canAct(s, pid, "clue")) return err(`取り消せるのは${TEAM_JA[s.turn]}チームの出題者です`);
        const c = s.clue;
        s.log.push({ t: "undo", team: s.turn, word: c.word, number: c.number });
        s.lastUndo = { word: c.word, number: c.number };
        s.clue = null; s.guessesLeft = 0; s.phase = "clue"; s.phaseAt = Date.now();
        return { ok: true };
      }
      case "mark": {
        // カードの印（全員に見える。手番が変わると消える）
        const i = Number(a.index);
        if (!(Number.isInteger(i) && i >= 0 && i < 25) || s.revealed[i]) return err("そのカードには印をつけられません");
        if (mode !== "local" && !s.players[pid]) return err("まだ部屋に入っていません");
        // 印は人ごと（誰がつけたか分かるように pid で持つ）。自分の印だけつけ外しできる
        if (!s.marks || Array.isArray(s.marks)) s.marks = {};
        const who = s.marks[i] || [], j = who.indexOf(pid);
        if (j >= 0) who.splice(j, 1); else who.push(pid);
        if (who.length) s.marks[i] = who; else delete s.marks[i];
        return { ok: true };
      }
      case "clearMarks": {
        // 自分の印をまとめて外す
        if (!s.marks || Array.isArray(s.marks)) s.marks = {};
        for (const k of Object.keys(s.marks)) {
          const who = s.marks[k].filter((p) => p !== pid);
          if (who.length) s.marks[k] = who; else delete s.marks[k];
        }
        return { ok: true };
      }
      case "endTurn": {
        if (s.winner || s.phase !== "guess") return err("いまは手番を終えられません");
        if (!canAct(s, pid, "guess")) return err("手番を終えられるのは手番チームの回答者です");
        s.log.push({ t: "end", team: s.turn });
        switchTurn(s);
        return { ok: true };
      }
      case "setTimer": {
        const sec = Number(a.seconds);
        if (!(Number.isInteger(sec) && sec >= 0 && sec <= 3600)) return err("制限時間は0〜3600秒です");
        s.timeLimit = sec; s.phaseAt = Date.now();
        localStorage.setItem("kspy_timer", String(sec));
        return { ok: true };
      }
      case "newGame": {
        const g = makeGame(s.players, a.words);
        g.timeLimit = s.timeLimit || 0;
        Object.assign(s, g);
        return { ok: true };
      }
      default: return err("知らない操作です: " + a.type);
    }
  }
  function switchTurn(s) { s.turnNo = (s.turnNo || 0) + 1; s.marks = {}; s.turn = other(s.turn); s.phase = "clue"; s.clue = null; s.guessesLeft = 0; s.phaseAt = Date.now(); }
  function savedTimeLimit() { const v = Number(localStorage.getItem("kspy_timer")); return Number.isInteger(v) && v > 0 ? v : 0; }
  function finish(s, winner, reason) { s.winner = winner; s.phase = "over"; s.log.push({ t: "win", team: winner, reason }); }

  /** 操作を実行。ホスト/ローカルは即実行、クライアントはホストへ送る。 */
  function act(a) {
    if (!state) return { ok: false, error: "ゲームが始まっていません" };
    if (mode === "client") {
      // 注意判定だけは手元で先にやる（はいを押したら force 付きで送る）
      if (a.type === "clue" && !a.force) {
        const w = checkClue(a.word);
        if (w.length) return { ok: false, needConfirm: true, warnings: w };
      }
      hostConn && hostConn.send({ type: "action", action: a, pid: myPid });
      return { ok: true, sent: true };
    }
    const r = applyAction(state, a, myPid);
    if (r.ok) commit();
    return r;
  }
  function commit() { state.seq++; state.sentAt = Date.now(); state.ver = APP_VER; broadcast(); render(); }
  function broadcast() { if (mode === "host") conns.forEach((c) => c.open && c.send({ type: "state", state })); }

  // ---------- 通信 ----------
  function genCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; return Array.from({ length: 5 }, () => A[Math.floor(Math.random() * A.length)]).join(""); }
  function myName() { return ($("#nameInput").value.trim() || "名無し").slice(0, 12); }

  function startLocal() {
    mode = "local";
    state = makeGame({});
    enterGame();
  }
  // 直接つながらない回線（VPN・スマホ回線など）向けの中継。PeerJS 既定の TURN は応答しないため、2つの中継を同時に使う。
  //  1) 公開 MQTT ブローカー（wss・8084番。回線によってはこのポートが塞がれている）
  //  2) PeerJS の仲介サーバー（0.peerjs.com・443番）。接続用の CANDIDATE メッセージにゲームのデータを載せて転送してもらう。
  //     1通の上限は約17KBで超えると切断されるため、4000字ずつに分けて送る。
  const RELAY_URL = "wss://broker.emqx.io:8084/mqtt";
  const RELAY_NS = "kotobaspy-v1/";
  const P2P_WAIT_MS = 5000, RELAY_WAIT_MS = 12000;
  const relayTopic = (code) => RELAY_NS + code;
  let relay = null;
  function relayConnect(will) {
    if (!window.mqtt) return null;
    return mqtt.connect(RELAY_URL, { connectTimeout: 8000, reconnectPeriod: 3000, clean: true, will });
  }
  // --- PeerJS 仲介サーバー経由 ---
  const PJS_CHUNK = 4000, PJS_CID = "kspy-relay";
  function pjsReady(p) { return !!(p && p.open && p.socket && p.socket._socket && p.socket._socket.readyState === 1); }
  function pjsSend(p, dst, obj) {
    if (!pjsReady(p)) return false;
    const s = JSON.stringify(obj), n = Math.ceil(s.length / PJS_CHUNK) || 1, id = Math.random().toString(36).slice(2, 9);
    for (let k = 0; k < n; k++) {
      p.socket.send({ type: "CANDIDATE", dst, payload: { type: "data", candidate: { candidate: "" }, connectionId: PJS_CID, relay: { id, k, n, d: s.slice(k * PJS_CHUNK, (k + 1) * PJS_CHUNK) } } });
    }
    return true;
  }
  function pjsListen(p, onMsg) {
    const parts = new Map();
    p.socket.on("message", (m) => {
      const r = m && m.type === "CANDIDATE" && m.payload && m.payload.connectionId === PJS_CID && m.payload.relay;
      if (!r) return;
      if (p._lostMessages) p._lostMessages.delete(PJS_CID); // PeerJS が「宛先不明の候補」として溜め込むのを捨てる
      let s = r.d;
      if (r.n > 1) {
        const key = m.src + "/" + r.id, a = parts.get(key) || [];
        a[r.k] = r.d; parts.set(key, a);
        if (a.filter((x) => x != null).length < r.n) return;
        parts.delete(key); s = a.join("");
      }
      let obj; try { obj = JSON.parse(s); } catch { return; }
      onMsg(obj, m.src);
    });
  }

  const RESUME = "kspy_resume", REJOIN = "kspy_rejoin";
  /** 新しい版を全員に反映：ホストは部屋の中身を残して読み込み直し、参加者にも読み込み直してもらう */
  async function newerVersion() {
    try {
      const cur = (document.querySelector('script[src*="app.js"]').src.match(/[?&]v=([^&]+)/) || [])[1];
      const html = await (await fetch(location.pathname + "?nocache=" + Date.now(), { cache: "no-store" })).text();
      const latest = (html.match(/app\.js\?v=([\w-]+)/) || [])[1];
      return cur && latest && latest !== cur ? latest : null;
    } catch { return null; }
  }
  function reloadAllForUpdate() {
    const players = JSON.parse(JSON.stringify(state.players));
    sessionStorage.setItem(RESUME, JSON.stringify({ code: roomCode, players, timeLimit: state.timeLimit || 0, at: Date.now() }));
    conns.forEach((c) => c.open && c.send({ type: "reload" }));
    toast("新しい版を読み込み直しています…");
    setTimeout(() => { location.href = location.pathname + "?r=" + roomCode; }, 900);
  }
  function startHost(resume) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。「この端末だけで遊ぶ」は使えます。");
    roomCode = resume ? resume.code : genCode();
    lobbyMsg("部屋を作っています…");
    const T = relayTopic(roomCode);
    const ready = () => {
      if (mode === "host") return;
      mode = "host";
      if (resume) {
        // 読み込み直す前の参加者（チーム・役割）を残して新しいゲームを始める
        sessionStorage.removeItem(RESUME);
        Object.values(resume.players).forEach((p) => { p.online = false; });
        resume.players[myPid] = { ...(resume.players[myPid] || {}), name: myName(), online: true };
        state = makeGame(resume.players);
        state.timeLimit = resume.timeLimit || 0;
      } else state = makeGame({ [myPid]: { name: myName(), team: "red", role: "spy", online: true } });
      enterGame();
    };
    // 中継から来た人は pid ごとに1つの「接続」として扱い、最後に声が届いた経路で返す
    const relayConn = (pid, send) => {
      let c = conns.find((x) => x._relay && x._pid === pid);
      if (!c) { c = { _relay: true, _pid: pid, open: true }; conns.push(c); }
      c.send = send;
      return c;
    };
    // 直接接続（P2P）と PeerJS 中継
    if (window.Peer) {
      peer = new Peer(PEER_PREFIX + roomCode, PEER_OPTS);
      peer.on("open", () => {
        ready();
        pjsListen(peer, (m, src) => {
          if (!m || !m.pid) return;
          const pid = String(m.pid);
          if (m.type === "bye") { const c = conns.find((x) => x._relay && x._pid === pid); if (c) dropConn(c); return; }
          onHostData(relayConn(pid, (x) => pjsSend(peer, src, x)), m);
        });
      });
      peer.on("connection", (c) => {
        conns.push(c);
        c.on("data", (m) => onHostData(c, m));
        c.on("close", () => dropConn(c));
      });
      peer.on("disconnected", () => { try { peer.reconnect(); } catch {} }); // 仲介サーバーから切れたらつなぎ直す（中継に要る）
      peer.on("error", (e) => {
        // 読み込み直した直後は前の部屋のIDがまだ残っていることがある。少し待って取り直す
        if (resume && e.type === "unavailable-id" && mode !== "host") { lobbyMsg("部屋を作り直しています…"); setTimeout(() => location.reload(), 2000); return; }
        if (mode !== "host") lobbyMsg("接続エラー: " + e.type); else console.warn("peer error", e.type); });
    }
    // MQTT 中継
    relay = relayConnect({ topic: T + "/host", payload: JSON.stringify({ type: "bye" }), qos: 0, retain: false });
    if (relay) {
      relay.on("connect", () => { relay.subscribe(T + "/up"); ready(); });
      relay.on("message", (topic, buf) => {
        let m; try { m = JSON.parse(buf.toString()); } catch { return; }
        if (!m || !m.pid) return;
        const pid = String(m.pid);
        if (m.type === "bye") { const c = conns.find((x) => x._relay && x._pid === pid); if (c) dropConn(c); return; }
        onHostData(relayConn(pid, (x) => relay.publish(T + "/down/" + pid, JSON.stringify(x))), m);
      });
    }
  }
  function dropConn(c) {
    conns = conns.filter((x) => x !== c);
    if (c._pid && state && state.players[c._pid]) { state.players[c._pid].online = false; commit(); }
  }
  function onHostData(c, m) {
    if (!m || typeof m !== "object") return;
    if (m.type === "hello") {
      c._pid = String(m.pid);
      const p = state.players[c._pid];
      if (p) { p.online = true; p.name = String(m.name || p.name).slice(0, 12); }
      else {
        // 人数の少ないチームの回答者として入れる
        const cnt = (t) => Object.values(state.players).filter((x) => x.team === t).length;
        state.players[c._pid] = { name: String(m.name || "名無し").slice(0, 12), team: cnt("red") <= cnt("blue") ? "red" : "blue", role: "op", online: true };
      }
      commit();
    } else if (m.type === "action") {
      if (m.action && (m.action.type === "newGame" || m.action.type === "setTimer")) return; // 新しいゲームと制限時間はホストだけ
      const r = applyAction(state, m.action || {}, c._pid);
      if (r.ok) commit(); else c.send({ type: "error", error: r.error || "注意があります" });
    }
  }
  function startClient(code) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。");
    code = code.trim().toUpperCase();
    if (!code) return lobbyMsg("部屋コードを入れてください");
    roomCode = code;
    lobbyMsg("つないでいます…");
    const hostId = PEER_PREFIX + code, T = relayTopic(code);
    let via = null; // "p2p" | "relay"
    const reached = { mqtt: false, pjs: false };
    const onData = (m, path) => {
      if (!m) return;
      if (m.type === "state") {
        // 中継では最初に返事が来た経路で送る
        if (via === "relay" && !hostConn) hostConn = path === "pjs" ? { send: (x) => pjsSend(peer, hostId, { ...x, pid: myPid }) } : { send: (x) => relay.publish(T + "/up", JSON.stringify({ ...x, pid: myPid })) };
        if (m.state.sentAt) clockOffset = Date.now() - m.state.sentAt;
        // ホストの方が新しい版なら、自分も読み込み直してそろえる（同じ部屋・同じチームのまま入り直す）。自分の方が新しいときは知らせるだけ
        if (APP_VER && m.state.ver && m.state.ver !== APP_VER) {
          const tries = Number(sessionStorage.getItem("verReload") || 0);
          if (m.state.ver > APP_VER && tries < 2) {
            sessionStorage.setItem("verReload", String(tries + 1));
            sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: 0 }));
            location.href = location.pathname + "?r=" + code;
            return;
          }
          if (m.state.ver < APP_VER && !verWarned) { verWarned = true; toast("部屋を作った人の画面が古い版です。部屋を作った人が「新しいゲーム」を押すと全員そろいます"); }
        } else sessionStorage.removeItem("verReload");
        sessionStorage.removeItem(REJOIN);
        const first = !state; state = m.state; if (first) enterGame(); else render();
      } else if (m.type === "reload") {
        sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: 0 }));
        toast("新しい版を読み込み直しています…");
        setTimeout(() => { location.href = location.pathname + "?r=" + code; }, 300);
      } else if (m.type === "error") toast(m.error);
      else if (m.type === "bye") toast("ホストとの接続が切れました");
    };
    const useRelay = () => {
      if (via) return;
      via = "relay"; hostConn = null;
      lobbyMsg("中継サーバー経由でつないでいます…");
      // PeerJS 中継（443番）
      const sayHelloPjs = () => { if (pjsSend(peer, hostId, { type: "hello", pid: myPid, name: myName() })) reached.pjs = true; };
      if (peer) { if (peer.open) sayHelloPjs(); else peer.on("open", sayHelloPjs); }
      // MQTT 中継
      relay = relayConnect({ topic: T + "/up", payload: JSON.stringify({ type: "bye", pid: myPid }), qos: 0, retain: false });
      if (relay) {
        relay.on("connect", () => {
          reached.mqtt = true; mode = "client";
          relay.subscribe([T + "/down/" + myPid, T + "/host"], () => relay.publish(T + "/up", JSON.stringify({ type: "hello", pid: myPid, name: myName() })));
        });
        relay.on("message", (topic, buf) => { let m; try { m = JSON.parse(buf.toString()); } catch { return; } onData(m, "mqtt"); });
      }
      mode = "client";
      setTimeout(() => {
        if (state) return;
        // 新しい版への読み込み直しの途中なら、ホストが戻るまで何度か入り直す
        const rj = JSON.parse(sessionStorage.getItem(REJOIN) || "null");
        if (rj && rj.code === code && rj.n < 6) {
          sessionStorage.setItem(REJOIN, JSON.stringify({ code, n: rj.n + 1 }));
          lobbyMsg("部屋を作った人の画面が戻るのを待っています…");
          return setTimeout(() => location.reload(), 1500);
        }
        if (!reached.mqtt && !reached.pjs) lobbyMsg("中継サーバーにもつながりませんでした。回線（会社・学校のWi‑Fiなど）が通信を止めている可能性があります。別の回線（スマホのモバイル回線など）で開き直してください。");
        else lobbyMsg("部屋が見つかりません。部屋を作った人に、ページを開いたままか確認してもらい、だめなら部屋を作った人がページを読み込み直して部屋を作り直し、新しい招待URLを送ってもらってください。");
      }, RELAY_WAIT_MS);
    };
    if (!window.Peer) return useRelay();
    peer = new Peer(PEER_OPTS);
    const timer = setTimeout(useRelay, P2P_WAIT_MS);
    peer.on("open", () => {
      pjsListen(peer, (m) => onData(m, "pjs"));
      if (via) return;
      const c = peer.connect(hostId, { reliable: true });
      c.on("open", () => {
        if (via) return c.close();
        via = "p2p"; clearTimeout(timer);
        hostConn = c; mode = "client";
        c.send({ type: "hello", pid: myPid, name: myName() });
      });
      c.on("data", (m) => onData(m, "p2p"));
      c.on("close", () => { if (via === "p2p") toast("ホストとの接続が切れました"); });
    });
    peer.on("disconnected", () => { if (via === "relay") { try { peer.reconnect(); } catch {} } });
    // 部屋が見つからない・シグナリング失敗でも、ホストが中継だけで待っている場合があるので中継を試す
    peer.on("error", (e) => { if (!via && e.type !== "peer-unavailable") { clearTimeout(timer); useRelay(); } });
  }

  // ---------- 画面 ----------
  function lobbyMsg(t) { $("#lobbyMsg").textContent = t; }
  let toastTimer;
  function toast(t) { const el = $("#toast"); el.textContent = t; el.classList.remove("hidden"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add("hidden"), 2600); }

  function enterGame() {
    localStorage.setItem(LS.name, myName());
    $("#lobby").classList.add("hidden");
    $("#game").classList.remove("hidden");
    $("#localView").classList.toggle("hidden", mode !== "local");
    document.querySelectorAll(".join-btn").forEach((b) => b.classList.toggle("hidden", mode === "local"));
    $("#btnNew").classList.toggle("hidden", mode === "client");
    $("#timerSel").classList.toggle("hidden", mode === "client");
    $("#btnRename").classList.toggle("hidden", mode === "local");
    if (mode !== "local") {
      const url = location.origin + location.pathname + "?r=" + roomCode;
      $("#roomInfo").innerHTML = `部屋コード <code>${roomCode}</code> <button id="btnCopyUrl">招待URLをコピー</button>`;
      $("#btnCopyUrl").onclick = () => { navigator.clipboard.writeText(url); toast("コピーしました"); };
      history.replaceState(null, "", "?r=" + roomCode);
    } else $("#roomInfo").textContent = "この端末だけで遊んでいます";
    render();
  }

  /** いまこの画面の人が「出題者として見ているか」 */
  function iAmSpy() {
    if (mode === "local") return localView === "spy";
    return state.players[myPid]?.role === "spy";
  }
  function me() { return mode === "local" ? { team: state.turn, role: localView } : state.players[myPid] || {}; }

  function render() {
    if (!state) return;
    const s = state, spy = iAmSpy() || !!s.winner, m = me();
    // カード
    const board = $("#board");
    if (board.children.length !== 25) {
      board.innerHTML = "";
      for (let i = 0; i < 25; i++) {
        const d = document.createElement("div");
        // 回答はカード右上のボタンだけ（カードの他の場所は押しても何も起きない）
        d.className = "card"; d.setAttribute("role", "gridcell");
        d.innerHTML = '<span class="word"></span><button class="pick" type="button">選ぶ</button><span class="mark-names"></span>';
        d.querySelector(".pick").addEventListener("click", (e) => { e.stopPropagation(); onCardClick(i); });
        // 「選ぶ」以外の場所を押すと印をつける／外す（全員に見える・手番が変わると消える）
        d.addEventListener("click", () => { if (!state || state.revealed[i]) return; report(act({ type: "mark", index: i })); });
        board.appendChild(d);
      }
    }
    const canGuess = !s.winner && s.phase === "guess" && (mode === "local" ? localView === "op" : m.role === "op" && m.team === s.turn);
    [...board.children].forEach((d, i) => {
      const k = s.kinds[i], rev = s.revealed[i];
      d.className = "card k-" + (rev || spy ? k : "hidden") + (rev ? " revealed" : "") + (spy && !rev ? " spy" : "") + (canGuess && !rev ? " clickable" : "");
      if (rev && i === s.lastIndex && lastRevealed !== s.seq) d.classList.add("hit");
      d.querySelector(".word").textContent = s.words[i];
      d.dataset.index = i; d.dataset.word = s.words[i];
      d.dataset.state = rev ? "revealed:" + k : spy ? "hidden:" + k : "hidden";
      d.setAttribute("aria-label", `${i + 1}番 ${s.words[i]}` + (rev ? `（めくり済み・${KIND_JA[k]}）` : spy ? `（${KIND_JA[k]}）` : ""));
      const who = rev || Array.isArray(s.marks) ? [] : (s.marks && s.marks[i]) || [];
      d.classList.toggle("marked", who.length > 0);
      d.querySelector(".mark-names").innerHTML = mode === "local" ? "" : who.map((p) => { const pl = s.players[p]; const nm = pl ? pl.name : "?"; return `<span class="mk-${pl ? pl.team : "x"}" title="${esc(nm)}"><i class="full">${esc(nm)}</i><i class="ini">${esc([...nm][0] || "?")}</i></span>`; }).join("");
      const pick = d.querySelector(".pick");
      pick.hidden = !(canGuess && !rev);
      pick.setAttribute("aria-label", `「${s.words[i]}」を選ぶ`);
    });
    lastRevealed = s.seq;
    fitWords();
    const myMarks = s.marks && !Array.isArray(s.marks) ? Object.entries(s.marks).filter(([k, who]) => !s.revealed[k] && who.includes(myPid)).length : 0;
    $("#btnClearMarks").classList.toggle("hidden", myMarks === 0);
    $("#btnClearMarks").textContent = `自分の印を消す（${myMarks}）`;
    // チーム
    $("#countRed").textContent = remaining(s, "red");
    $("#countBlue").textContent = remaining(s, "blue");
    $("#panelRed").classList.toggle("active", !s.winner && s.turn === "red");
    $("#panelBlue").classList.toggle("active", !s.winner && s.turn === "blue");
    for (const t of ["red", "blue"]) for (const r of ["spy", "op"]) {
      const el = $("#" + t + (r === "spy" ? "Spy" : "Ops"));
      el.innerHTML = "";
      Object.entries(s.players).filter(([, p]) => p.team === t && p.role === r).forEach(([id, p]) => {
        const sp = document.createElement("span");
        sp.textContent = p.name; if (id === myPid) { sp.className = "me"; sp.title = "押すと名前を変えられます"; sp.onclick = renameMe; } if (!p.online) sp.classList.add("off");
        el.appendChild(sp);
      });
      if (mode === "local") el.textContent = r === "spy" ? "（この端末）" : "（この端末）";
    }
    // 状況
    const st = $("#status");
    if (s.winner) st.textContent = `🏆 ${TEAM_JA[s.winner]}チームの勝ち！`;
    else if (s.phase === "clue") st.textContent = `${TEAM_JA[s.turn]}チームの出題者がヒントを考えています`;
    else st.textContent = `${TEAM_JA[s.turn]}チームの回答者が選んでいます（あと${s.guessesLeft >= 99 ? "何回でも" : s.guessesLeft + "回"}）`;
    st.style.color = s.winner ? "#ffd84a" : s.turn === "red" ? "#ffb3ab" : "#b7d3ff";
    renderTimer();
    // ヒントが新しく出たら、音を鳴らして画面中央に一瞬大きく出す（最初の表示では鳴らさない）
    const clueCount = s.log.filter((e) => e.t === "clue").length;
    if (seenClues !== null && clueCount > seenClues && s.clue) announceClue(s.clue);
    seenClues = clueCount;
    // 回答でカードがめくられたら、当たり/はずれ/暗殺者の効果音（最初の表示では鳴らさない）
    const guesses = s.log.filter((e) => e.t === "guess");
    if (seenGuesses !== null && guesses.length > seenGuesses) {
      const g = guesses[guesses.length - 1];
      guessSound(g.kind === "assassin" ? "assassin" : g.kind === g.team ? "hit" : "miss");
    }
    seenGuesses = guesses.length;
    renderClueArea(s, m);
    renderLog(s);
    document.querySelectorAll(".view-btn").forEach((b) => b.classList.toggle("on", b.dataset.view === localView));
  }

  /** カードのことばを折り返さず横1行に収める（はみ出す語だけ文字を小さくする） */
  function fitWords() {
    document.querySelectorAll("#board .card .word").forEach((w) => {
      w.style.fontSize = "";
      const avail = w.parentElement.clientWidth - 10;
      if (w.scrollWidth > avail && avail > 0) {
        const base = parseFloat(getComputedStyle(w).fontSize);
        w.style.fontSize = Math.max(8, Math.floor(base * avail / w.scrollWidth)) + "px";
      }
    });
  }
  window.addEventListener("resize", fitWords);

  /** その手番の制限秒数：1ターン目は選んだ時間、2ターン目以降は1分短く（30秒より短くはしない） */
  function turnLimit(s) { return (s.turnNo || 0) >= 1 ? Math.max(30, s.timeLimit - 60) : s.timeLimit; }
  /** 残り秒数（制限なし・終局なら null）。時間切れでも進行は止めない */
  function timeLeft(s = state) {
    if (!s || !s.timeLimit || s.winner || !s.phaseAt) return null;
    return turnLimit(s) - (Date.now() - clockOffset - s.phaseAt) / 1000;
  }
  let seenClues = null;
  let audioCtx = null;
  // ブラウザは操作のあとでないと音を出せないので、最初のクリックで音の準備をしておく
  const unlockAudio = () => {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {}
  };
  document.addEventListener("pointerdown", unlockAudio);
  document.addEventListener("keydown", unlockAudio);
  /** 「ピロン」と2音のやわらかいチャイム */
  function chime() {
    if (localStorage.getItem("kspy_mute") === "1") return;
    try {
      unlockAudio();
      const ctx = audioCtx, t0 = ctx.currentTime;
      [[880, 0], [1318.5, 0.13]].forEach(([f, dt]) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = "sine"; o.frequency.value = f;
        g.gain.setValueAtTime(0, t0 + dt);
        g.gain.linearRampToValueAtTime(0.22, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + dt + 0.6);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0 + dt); o.stop(t0 + dt + 0.65);
      });
    } catch {}
  }
  let seenGuesses = null;
  /** 当たり＝明るい上がり3音、はずれ＝低い下がり2音、暗殺者＝低いブザー */
  function guessSound(kind) {
    if (localStorage.getItem("kspy_mute") === "1") return;
    try {
      unlockAudio();
      const ctx = audioCtx, t0 = ctx.currentTime;
      const notes = kind === "hit" ? [[784, 0, "triangle", 0.25], [988, 0.09, "triangle", 0.25], [1319, 0.18, "triangle", 0.4]]
        : kind === "miss" ? [[392, 0, "square", 0.22], [262, 0.16, "square", 0.4]]
        : [[110, 0, "sawtooth", 0.9], [116, 0, "sawtooth", 0.9]];
      notes.forEach(([f, dt, type, len]) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = type; o.frequency.value = f;
        const vol = type === "triangle" ? 0.25 : 0.09;
        g.gain.setValueAtTime(0, t0 + dt);
        g.gain.linearRampToValueAtTime(vol, t0 + dt + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, t0 + dt + len);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0 + dt); o.stop(t0 + dt + len + 0.05);
      });
    } catch {}
  }
  function announceClue(c) {
    chime();
    const el = $("#clueFlash");
    el.className = "clue-flash " + c.team;
    el.innerHTML = `<div class="cf-label">${TEAM_JA[c.team]}チームのヒント</div><div class="cf-word">${esc(c.word)}<span>× ${esc(c.number)}</span></div>`;
    void el.offsetWidth;             // アニメーションをやり直すため
    el.classList.add("show");
  }

  function renderTimer() {
    const el = $("#timer"), left = timeLeft();
    const sel = $("#timerSel");
    if (sel && state && document.activeElement !== sel) sel.value = String(state.timeLimit || 0);
    if (left === null) { el.classList.add("hidden"); document.body.classList.remove("timeup"); return; }
    el.classList.remove("hidden");
    const up = left <= 0, sec = Math.max(0, Math.ceil(left));
    el.textContent = up ? "時間です" : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    el.classList.toggle("timeup", up);
    document.body.classList.toggle("timeup", up);
  }
  setInterval(renderTimer, 250);

  function renderClueArea(s, m) {
    const area = $("#clueArea");
    const canClue = !s.winner && s.phase === "clue" && (mode === "local" ? localView === "spy" : m.role === "spy" && m.team === s.turn);
    const key = [s.seq, canClue, s.phase, localView, m.team, m.role].join("|");
    if (area.dataset.key === key) return;
    area.dataset.key = key;
    area.innerHTML = "";
    if (s.winner) {
      area.innerHTML = `<span>${esc(s.log[s.log.length - 1].reason)}</span>`;
      if (mode !== "client") { const b = btn("もう一度", "red", () => act({ type: "newGame" })); area.appendChild(b); }
      return;
    }
    if (canClue) {
      area.innerHTML = `<input id="clueWord" placeholder="ヒント（1語）" maxlength="20" aria-label="ヒント">
        <select id="clueNum" aria-label="数字">${["0","1","2","3","4","5","6","7","8","9","∞"].map((n) => `<option ${n === "1" ? "selected" : ""}>${n}</option>`).join("")}</select>`;
      area.appendChild(btn("ヒントを出す", s.turn, submitClue));
      if (s.lastUndo) { $("#clueWord").value = s.lastUndo.word; $("#clueNum").value = String(s.lastUndo.number); }
      $("#clueWord").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) submitClue(); });
      return;
    }
    if (s.phase === "guess" && s.clue) {
      area.innerHTML = `<span class="clue-show">${esc(s.clue.word)}<small>× ${s.clue.number}</small></span>`;
      const canEnd = mode === "local" ? localView === "op" : m.role === "op" && m.team === s.turn;
      if (canEnd) area.appendChild(btn("手番を終える", "gray", () => report(act({ type: "endTurn" }))));
      const isGiver = mode === "local" ? localView === "spy" : m.role === "spy" && m.team === s.turn;
      if (isGiver && !s.guessCount) area.appendChild(btn("ヒントを出し直す（数字の間違いなど）", "gray", () => { if (confirm("出したヒントを取り消して、出し直しますか？")) report(act({ type: "undoClue" })); }));
      return;
    }
    area.innerHTML = mode === "local" && s.phase === "clue"
      ? `<span>ヒント待ち…（下の「出題者」に切り替えるとヒントを出せます）</span>` : `<span>ヒント待ち…</span>`;
  }
  function btn(text, cls, fn) { const b = document.createElement("button"); b.textContent = text; b.className = cls; b.onclick = fn; return b; }
  function esc(t) { return String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
  function report(r) { if (r && !r.ok && r.error) toast(r.error); return r; }

  /** 記録はチームごとに、そのチームの色の側に出す（確認の結果はヒントを出した側、勝敗は両方） */
  function renderLog(s) {
    for (const [team, id] of [["blue", "#logBlue"], ["red", "#logRed"]]) {
      const ol = $(id);
      if (!ol) continue;
      ol.innerHTML = s.log.filter((e) => e.t === "win" || (e.t === "judge" ? other(e.team) : e.team) === team).map(logItem).join("");
      ol.scrollTop = ol.scrollHeight;
    }
  }
  function logItem(e) {
    {
      const tc = "t-" + e.team;
      if (e.t === "undo") return `<li class="${tc}">${TEAM_JA[e.team]}がヒント「${esc(e.word)}」× ${e.number} を取り消しました</li>`;
      if (e.t === "clue") return `<li class="${tc}">${TEAM_JA[e.team]}のヒント：<b>${esc(e.word)}</b> × ${e.number}${e.warned ? " ⚠" : ""}</li>`;
      if (e.t === "guess") return `<li class="${tc}">${TEAM_JA[e.team]}が「${esc(e.word)}」→ ${KIND_JA[e.kind]}</li>`;
      if (e.t === "end") return `<li class="${tc}">${TEAM_JA[e.team]}が手番を終えた</li>`;
      if (e.t === "win") return `<li class="${tc}">🏆 ${TEAM_JA[e.team]}の勝ち（${esc(e.reason)}）</li>`;
      return "";
    }
  }

  function onCardClick(i) {
    const s = state;
    if (!s || s.winner || s.phase !== "guess" || s.revealed[i]) return;
    if (mode === "local" && localView !== "op") return toast("回答者の見え方に切り替えてから選んでください");
    report(act({ type: "guess", index: i }));
  }

  // ---------- ヒント提出と注意ダイアログ ----------
  function submitClue() {
    const word = $("#clueWord").value.trim();
    const number = $("#clueNum").value;
    if (!word) return toast("ヒントを入れてください");
    const a = { type: "clue", word, number: number === "∞" ? "∞" : Number(number) };
    const r = act(a);
    if (r.needConfirm) showWarn(a, r.warnings); else report(r);
  }
  function showWarn(a, warnings) {
    pendingClue = a;
    $("#warnList").innerHTML = warnings.map((w) => `<li><b>${esc(w.word)}</b>：${w.reasons.map(esc).join("、")}</li>`).join("");
    $("#warnModal").classList.remove("hidden");
    $("#warnYes").focus();
  }
  $("#warnYes").onclick = () => {
    $("#warnModal").classList.add("hidden");
    if (pendingClue) report(act({ ...pendingClue, force: true }));
    pendingClue = null;
  };
  $("#warnNo").onclick = () => { $("#warnModal").classList.add("hidden"); pendingClue = null; $("#clueWord")?.focus(); };

  // ---------- お題ダイアログ ----------
  function renderDecks() {
    const decks = allDecks(), use = new Set(usedDeckNames()), custom = customDecks();
    $("#deckList").innerHTML = Object.entries(decks).map(([n, ws]) =>
      `<label><input type="checkbox" data-deck="${esc(n)}" ${use.has(n) ? "checked" : ""}> ${esc(n)}（${ws.length}語）` +
      (custom[n] ? ` <button class="del" data-del="${esc(n)}">削除</button>` : "") + `</label>`).join("") +
      `<p class="hint">いま使う語の数：${wordPool().length}語（25語以上必要）</p>`;
    $("#deckList").querySelectorAll("[data-deck]").forEach((cb) => cb.onchange = () => {
      const u = [...$("#deckList").querySelectorAll("[data-deck]:checked")].map((x) => x.dataset.deck);
      localStorage.setItem(LS.use, JSON.stringify(u)); renderDecks();
    });
    $("#deckList").querySelectorAll("[data-del]").forEach((b) => b.onclick = (e) => {
      e.preventDefault();
      if (!confirm(`お題「${b.dataset.del}」を削除しますか？`)) return;
      const c = customDecks(); delete c[b.dataset.del]; localStorage.setItem(LS.decks, JSON.stringify(c));
      localStorage.setItem(LS.use, JSON.stringify(usedDeckNames().filter((x) => x !== b.dataset.del))); renderDecks();
    });
  }
  function aiPrompt(theme, count) {
    return `ボードゲームの「お題カード」に使う日本語の単語を${count}個作ってください。\n` +
      `テーマ：${theme || "自由（身近な名詞を幅広く）"}\n` +
      `条件：\n- 名詞だけ。1〜8文字くらい\n- 多くの人が知っていることば\n- 同じ漢字や同じ言葉を含む単語どうしはなるべく避ける\n` +
      `- いろいろな連想ができる、意味の広いことばを多めに\n- 1行に1語。番号・説明・見出しは付けない`;
  }
  $("#btnWords").onclick = () => { renderDecks(); $("#wordsModal").classList.remove("hidden"); };
  $("#wordsClose").onclick = () => $("#wordsModal").classList.add("hidden");
  $("#btnCopyPrompt").onclick = () => {
    navigator.clipboard.writeText(aiPrompt($("#aiTheme").value.trim(), $("#aiCount").value));
    if (!$("#deckName").value) $("#deckName").value = $("#aiTheme").value.trim();
    toast("AIに頼む文をコピーしました");
  };
  $("#btnSaveDeck").onclick = () => {
    try {
      const n = addDeck($("#deckName").value.trim(), $("#deckText").value);
      $("#deckMsg").textContent = `保存しました（${n}語）`; $("#deckText").value = ""; renderDecks();
    } catch (e) { $("#deckMsg").textContent = e.message; }
  };

  // ---------- その他のボタン ----------
  /** 入ったあとに自分の名前を変える（ホストが反映して全員に配る） */
  function renameMe() {
    if (!state || mode === "local") return;
    const cur = state.players[myPid]?.name || myName();
    const v = prompt("新しい名前（12文字まで）", cur);
    if (v == null) return;
    const name = v.trim().slice(0, 12);
    if (!name || name === cur) return;
    $("#nameInput").value = name;
    localStorage.setItem(LS.name, name);
    report(act({ type: "rename", name }));
  }
  $("#btnRename").onclick = renameMe;
  $("#btnRules").onclick = () => $("#rulesModal").classList.remove("hidden");
  document.querySelectorAll("[data-close]").forEach((b) => b.onclick = () => b.closest(".modal").classList.add("hidden"));
  $("#timerSel").onchange = (e) => report(act({ type: "setTimer", seconds: Number(e.target.value) }));
  // スマホを横向きにする（全画面にしてから向きを固定する。iPhone などは固定できないので案内だけ出す）
  const isTouch = matchMedia("(pointer: coarse)").matches;
  const landscape = () => matchMedia("(orientation: landscape)").matches;
  function updateRotateBtn() { const b = $("#btnRotate"); b.classList.toggle("hidden", !isTouch); b.textContent = landscape() ? "縦にする" : "横にする"; }
  $("#btnRotate").onclick = async () => {
    try {
      if (landscape()) {
        try { screen.orientation.unlock(); } catch {}
        if (document.fullscreenElement) await document.exitFullscreen();
        return;
      }
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen({ navigationUI: "hide" });
      await screen.orientation.lock("landscape");
    } catch {
      if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch {} }
      toast("この端末では自動で横にできません。画面の回転ロックを外して、スマホを横にしてください");
    }
  };
  matchMedia("(orientation: landscape)").addEventListener("change", updateRotateBtn);
  updateRotateBtn();
  $("#btnClearMarks").onclick = () => report(act({ type: "clearMarks" }));
  $("#btnNew").onclick = async () => {
    const latest = mode === "host" ? await newerVersion() : null;
    if (latest) {
      if (confirm("新しい版があります。全員の画面を読み込み直して（チームと役割はそのまま）新しいゲームを始めますか？")) reloadAllForUpdate();
      return;
    }
    if (confirm("新しいゲームを始めますか？")) act({ type: "newGame" });
  };
  document.querySelectorAll(".join-btn").forEach((b) => b.onclick = () => report(act({ type: "setRole", team: b.dataset.team, role: b.dataset.role, name: myName() })));
  document.querySelectorAll(".view-btn").forEach((b) => b.onclick = () => { localView = b.dataset.view; render(); });
  $("#btnCreate").onclick = () => startHost();
  $("#btnJoin").onclick = () => startClient($("#joinCode").value);
  $("#btnLocal").onclick = startLocal;
  $("#nameInput").value = localStorage.getItem(LS.name) || "";
  const qr = new URLSearchParams(location.search).get("r");
  const resumeData = JSON.parse(sessionStorage.getItem(RESUME) || "null");
  if (resumeData && resumeData.code === qr && Date.now() - resumeData.at < 120000) {
    $("#nameInput").value = myName();
    startHost(resumeData);
  } else
  if (qr) {
    // 招待URLから来た人：ロビーを通さず、そのまま部屋に入る（名前は前回のもの。初めてのときだけ聞く）
    $("#joinCode").value = qr;
    let nm = (localStorage.getItem(LS.name) || "").trim();
    if (!nm) nm = (prompt("名前を入れてください（12文字まで）", "") || "").trim() || "ゲスト" + Math.floor(Math.random() * 90 + 10);
    $("#nameInput").value = nm.slice(0, 12);
    $("#lobby").classList.add("invite");
    const back = document.createElement("a");
    back.href = location.pathname; back.className = "invite-back"; back.textContent = "最初の画面に戻る";
    $("#lobbyMsg").after(back);
    startClient(qr);
  }

  // ---------- AI から操作するための口 ----------
  window.kotobaSpy = {
    help() {
      return [
        "kotobaSpy.startLocal() / startHost(name) / join(code, name) : 始める",
        "kotobaSpy.view() : 盤面・手番・ヒント・残り数（出題者の見え方なら色付き）",
        "kotobaSpy.setView('spy'|'op') : ローカルで見え方を切り替える",
        "kotobaSpy.rename(name) : オンラインで自分の名前を変える",
        "kotobaSpy.setRole(team, role) : オンラインで 'red'|'blue' と 'spy'|'op' を選ぶ",
        "kotobaSpy.clue(word, number, {force}) : ヒントを出す。重なりがあると {needConfirm, warnings} が返る。force:true で出す",
        "kotobaSpy.checkClue(word) : 重なりだけ調べる",
        "kotobaSpy.guess(wordOrIndex) / endTurn() / newGame(words?)",
        "kotobaSpy.addDeck(name, words) / decks() / setDecks(names)",
      ].join("\n");
    },
    startLocal() { $("#lobby").classList.contains("hidden") || startLocal(); return this.view(); },
    startHost(name) { if (name) $("#nameInput").value = name; startHost(); return "部屋を作っています。少し待って view() を見てください"; },
    join(code, name) { if (name) $("#nameInput").value = name; startClient(code); return "接続中"; },
    view() {
      if (!state) return { started: false };
      const spy = iAmSpy() || !!state.winner;
      return {
        mode, room: roomCode || null, me: me(),
        turn: state.turn, phase: state.phase, winner: state.winner, clue: state.clue,
        guessesLeft: state.phase === "guess" ? (state.guessesLeft >= 99 ? "unlimited" : state.guessesLeft) : null,
        remaining: { red: remaining(state, "red"), blue: remaining(state, "blue") },
        cards: state.words.map((w, i) => ({ index: i, word: w, revealed: state.revealed[i],
          kind: state.revealed[i] || spy ? state.kinds[i] : undefined })),
        log: state.log,
      };
    },
    setView(v) { localView = v === "spy" ? "spy" : "op"; render(); return localView; },
    rename(name) { name = String(name || "").trim().slice(0, 12); $("#nameInput").value = name; localStorage.setItem(LS.name, name); return act({ type: "rename", name }); },
    setRole(team, role) { return act({ type: "setRole", team, role, name: myName() }); },
    checkClue(word) { return state ? checkClue(word) : []; },
    clue(word, number, opt = {}) {
      const r = act({ type: "clue", word, number: number === "∞" ? "∞" : Number(number), force: !!opt.force });
      return r;
    },
    guess(x) { return act(typeof x === "number" ? { type: "guess", index: x } : { type: "guess", word: String(x) }); },
    endTurn() { return act({ type: "endTurn" }); },
    undoClue() { return act({ type: "undoClue" }); },
    setTimer(seconds) { return act({ type: "setTimer", seconds: Number(seconds) }); },
    mute(on = true) { localStorage.setItem("kspy_mute", on ? "1" : "0"); return on; },
    timeLeft() { const t = timeLeft(); return t === null ? null : Math.max(0, Math.round(t)); },
    newGame(words) { return act({ type: "newGame", words: words ? splitWords(Array.isArray(words) ? words.join("\n") : words) : undefined }); },
    addDeck(name, words) { return addDeck(name, words); },
    decks() { const d = allDecks(); return { using: usedDeckNames(), all: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.length])) }; },
    setDecks(names) { localStorage.setItem(LS.use, JSON.stringify(names)); return wordPool().length; },
  };
})();
