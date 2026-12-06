/* Member 3 - behaviour of the mobile chat UI (chat.html): connection, sending, receiving, rendering. */
(() => {
  'use strict';
  const Proto = window.CSEN503Protocol;               // shared protocol library (Member 2)
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ state
  let me = null;                  // my username
  let ws = null;                  // current WebSocket
  let state = { protocol: 'json', contacts: {} };   // saved in localStorage per user
  let activePeer = null;          // chat currently open (null = list screen)
  let onlineUsers = [];           // from server "presence" messages
  let conn = 'offline';           // 'offline' | 'connecting' | 'online'
  let attempt = 0;                // reconnect attempts so far
  let reconnectTimer = null, hbTimer = null, pongTimer = null;
  let leaving = false;            // true when the user pressed log out
  const dedup = new Proto.ClientDeduplicator(2000);   // in-memory duplicate filter

  const PROTO_LABEL = { json: 'JSON', pipe: 'Pipe', binary: 'Binary' };
  const MAX_MSGS_PER_CHAT = 500;
  const HEARTBEAT_MS = 15000, PONG_TIMEOUT_MS = 8000;

  // ------------------------------------------------------------ persistence
  // Chat logs live in the browser, one key per username. localStorage can throw
  // (private mode / full), so every access is wrapped.
  const storeKey = (u) => `csen503:chat:${u}`;
  function loadState(u) {
    try {
      const raw = localStorage.getItem(storeKey(u));
      if (raw) { const s = JSON.parse(raw); if (s && s.contacts) return s; }
    } catch (_) {}
    return { protocol: 'json', contacts: {} };
  }
  function saveState() {
    if (!me) return;
    try { localStorage.setItem(storeKey(me), JSON.stringify(state)); } catch (_) {}
  }

  // --------------------------------------------------------------- helpers
  const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;
  function toast(text) {
    const t = $('toast'); t.textContent = text; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600);
  }
  const hhmm = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function show(screen) {
    for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === screen);
  }
  function ensureContact(peer) {
    if (!state.contacts[peer]) state.contacts[peer] = { msgs: [], unread: 0 };
    return state.contacts[peer];
  }
  function findMessage(id) {
    for (const c of Object.values(state.contacts)) {
      const m = c.msgs.find((x) => x.id === id);
      if (m) return m;
    }
    return null;
  }

  // ------------------------------------------------------- connection state
  function setConn(next) {
    conn = next;
    const text = { online: 'Connected', connecting: 'Connecting...', offline: 'Offline' }[next];
    for (const [pill, label] of [['status', 'statusText'], ['status2', 'statusText2']]) {
      $(pill).className = `status ${next}`;
      $(label).textContent = text;
    }
    $('banner').classList.toggle('show', next !== 'online' && activePeer !== null);
    renderPeerHeader();
  }

  function connect() {
    if (!me || leaving) return;
    clearTimeout(reconnectTimer);
    setConn('connecting');
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${scheme}//${location.host}`);
    sock.binaryType = 'arraybuffer';
    ws = sock;

    // Every handler ignores events from an old socket that we already replaced.
    sock.onopen = () => {
      if (sock !== ws) return;
      // First frame: identify ourselves, and say which protocol we want to talk.
      sendEnvelope(Proto.buildEnvelope({ type: 'auth', from: me, body: me, meta: { protocol: state.protocol } }));
    };
    sock.onmessage = (ev) => { if (sock === ws) handleFrame(ev.data); };
    sock.onclose = () => { if (sock === ws) handleDisconnect(); };
    sock.onerror = () => {};   // onclose always follows; nothing extra to do
  }

  function handleDisconnect() {
    stopHeartbeat();
    setConn('offline');
    if (leaving) return;
    // exponential back-off: 1s, 2s, 4s, 8s, then every 8s
    const delay = Math.min(8000, 1000 * 2 ** attempt);
    attempt += 1;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, delay);
  }

  // Throw away a socket we no longer trust (no pong) and reconnect right away.
  function dropSocket() {
    const old = ws;
    ws = null;
    if (old) { old.onclose = old.onmessage = old.onopen = old.onerror = null; try { old.close(); } catch (_) {} }
    handleDisconnect();
  }

  // Close whatever socket we have and open a fresh one right now (no waiting for back-off).
  function reconnectNow() {
    const old = ws; ws = null;
    if (old) { old.onclose = old.onmessage = old.onopen = old.onerror = null; try { old.close(); } catch (_) {} }
    stopHeartbeat(); clearTimeout(reconnectTimer); attempt = 0; connect();
  }

  function startHeartbeat() {
    stopHeartbeat();
    hbTimer = setInterval(sendPing, HEARTBEAT_MS);
  }
  function stopHeartbeat() { clearInterval(hbTimer); clearTimeout(pongTimer); }
  function sendPing() {
    if (conn !== 'online') return;
    sendEnvelope(Proto.buildEnvelope({ type: 'ping', from: me, body: 'ping', ts: Date.now() }));
    clearTimeout(pongTimer);
    pongTimer = setTimeout(dropSocket, PONG_TIMEOUT_MS);   // no pong => connection is dead
  }

  // ---------------------------------------------------------------- sending
  function sendEnvelope(env) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try { ws.send(Proto.encodeFrame(env, state.protocol).frame); return true; }
    catch (err) { console.error('send failed', err); return false; }
  }

  function transmit(msg) {
    // Same id every time => if the server already has it, it answers "duplicate" instead of delivering twice.
    return sendEnvelope(Proto.buildEnvelope({ type: 'msg', id: msg.id, from: me, to: msg.to, body: msg.body, ts: msg.ts }));
  }

  function resendPending() {
    for (const [peer, c] of Object.entries(state.contacts)) {
      for (const m of c.msgs) if (m.dir === 'out' && m.status === 'pending') transmit(m);
    }
  }

  function sendCurrent() {
    const input = $('msgInput');
    const body = input.value;                    // exactly as typed (keeps new lines, spaces, \n and \t characters)
    if (!body.trim() || !activePeer) return;      // but never send an empty / blank message
    const env = Proto.buildEnvelope({ type: 'msg', from: me, to: activePeer, body });
    const check = Proto.validateClientMessage(env);
    if (!check.valid) { toast(check.errors.join('; ')); return; }

    const msg = { id: env.id, dir: 'out', from: me, to: activePeer, body, ts: env.ts, status: 'pending' };
    const c = ensureContact(activePeer);
    c.msgs.push(msg);
    trim(c); saveState();
    input.value = ''; autoGrow();
    renderMessages(); renderContacts();
    if (conn === 'online') transmit(msg);          // otherwise it stays "pending" and goes out after reconnect
    input.focus();
  }
  const trim = (c) => { if (c.msgs.length > MAX_MSGS_PER_CHAT) c.msgs.splice(0, c.msgs.length - MAX_MSGS_PER_CHAT); };

  // -------------------------------------------------------------- receiving
  function handleFrame(data) {
    let envelope;
    try { envelope = Proto.decodeFrame(data).envelope; }
    catch (err) { console.warn('bad frame', err); return; }

    switch (envelope.type) {
      case 'auth_ok':
        attempt = 0;
        state.protocol = Proto.normalizeProtocol(envelope.meta?.protocol || state.protocol);
        saveState(); setConn('online'); startHeartbeat(); renderSettings();
        resendPending();                              // push out anything typed while offline
        break;

      case 'presence':
        onlineUsers = envelope.meta?.onlineUsers || [];
        renderOnline(); renderContacts(); renderPeerHeader();
        break;

      case 'protocol_ack':
        state.protocol = Proto.normalizeProtocol(envelope.meta?.protocol || envelope.body);
        saveState(); renderSettings();
        toast(`Now using ${PROTO_LABEL[state.protocol]}`);
        break;

      case 'pong': {
        clearTimeout(pongTimer);
        const sent = Number(envelope.meta?.clientTs);
        if (sent) $('rtt').textContent = `${Math.max(0, Date.now() - sent)} ms`;
        break;
      }

      case 'ack': {
        let info = {};
        try { info = JSON.parse(envelope.body || '{}'); } catch (_) {}
        const msg = findMessage(envelope.meta?.msgId || info.id);
        if (msg && msg.status !== 'delivered') {
          // delivered = recipient's phone was online; otherwise the server stored it for them
          msg.status = info.delivered ? 'delivered' : 'sent';
          saveState(); if (activePeer) renderMessages(); renderContacts();
        }
        break;
      }

      case 'error':
        toast(envelope.body || 'Server error');
        break;

      case 'msg':
        receiveMessage(envelope);
        break;
      default: break;
    }
  }

  function receiveMessage(env) {
    if (!env.from || env.to !== me) return;
    // Two layers of duplicate protection: in-memory filter + the saved log (survives refresh).
    if (dedup.checkAndRecord(env.id) || findMessage(env.id)) return;
    const c = ensureContact(env.from);
    c.msgs.push({ id: env.id, dir: 'in', from: env.from, to: me, body: env.body, ts: env.ts || Date.now(), seq: env.seq });
    trim(c);
    if (activePeer === env.from) { renderMessages(); } else { c.unread += 1; }
    saveState(); renderContacts();
  }

  // -------------------------------------------------------------- rendering
  function initial(name) { return (name[0] || '?').toUpperCase(); }

  function renderContacts() {
    const list = $('contacts');
    list.textContent = '';
    const peers = Object.keys(state.contacts).sort((a, b) => lastTs(b) - lastTs(a));
    if (!peers.length) {
      const li = document.createElement('li');
      li.className = 'empty'; li.style.display = 'block'; li.style.cursor = 'default';
      li.textContent = 'No chats yet. Type a username above, or tap someone who is online.';
      list.appendChild(li); return;
    }
    for (const peer of peers) {
      const c = state.contacts[peer];
      const last = c.msgs[c.msgs.length - 1];
      const li = document.createElement('li');
      li.onclick = () => openChat(peer);

      const av = document.createElement('div');
      av.className = 'avatar' + (onlineUsers.includes(peer) ? ' on' : '');
      av.textContent = initial(peer);

      const main = document.createElement('div'); main.className = 'c-main';
      const name = document.createElement('div'); name.className = 'c-name'; name.textContent = peer;
      const prev = document.createElement('div'); prev.className = 'c-last';
      prev.textContent = last ? (last.dir === 'out' ? 'You: ' : '') + last.body : 'No messages yet';
      main.append(name, prev);

      const side = document.createElement('div'); side.className = 'c-side';
      side.textContent = last ? hhmm(last.ts) : '';
      if (c.unread) {
        const b = document.createElement('div'); b.className = 'badge'; b.textContent = c.unread; side.appendChild(b);
      }
      li.append(av, main, side);
      list.appendChild(li);
    }
  }
  const lastTs = (peer) => { const m = state.contacts[peer].msgs; return m.length ? m[m.length - 1].ts : 0; };

  function renderOnline() {
    const others = onlineUsers.filter((u) => u !== me);
    const row = $('onlineRow');
    row.textContent = '';
    row.append(others.length ? 'Online now: ' : 'Online now: nobody else yet');
    for (const u of others) {
      const chip = document.createElement('span');
      chip.className = 'chip'; chip.textContent = u; chip.onclick = () => openChat(u);
      row.appendChild(chip);
    }
  }

  function renderPeerHeader() {
    if (!activePeer) return;
    $('peerName').firstChild.nodeValue = activePeer;
    $('peerState').textContent = onlineUsers.includes(activePeer) ? 'online' : 'offline - messages are saved for them';
  }

  const TICKS = { pending: ['\u{1F552}', 'Waiting to send'], sent: ['\u2713', 'Sent to server'], delivered: ['\u2713\u2713', 'Delivered'] };

  function renderMessages() {
    const box = $('messages');
    const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.textContent = '';
    const c = state.contacts[activePeer];
    if (!c) return;
    for (const m of c.msgs) {
      const b = document.createElement('div');
      b.className = 'bubble' + (m.dir === 'out' ? ' mine' : '');
      const text = document.createElement('div'); text.textContent = m.body;
      const meta = document.createElement('div'); meta.className = 'meta';
      const time = document.createElement('span'); time.textContent = hhmm(m.ts);
      meta.appendChild(time);
      if (m.dir === 'out') {
        const [sym, label] = TICKS[m.status] || TICKS.pending;
        const t = document.createElement('span');
        t.className = 'tick ' + m.status; t.textContent = sym; t.title = label;
        meta.appendChild(t);
      }
      b.append(text, meta);
      box.appendChild(b);
    }
    if (stick) box.scrollTop = box.scrollHeight;
  }

  function renderSettings() {
    $('protoSelect').value = state.protocol;
    $('meProto').textContent = `using ${PROTO_LABEL[state.protocol]} protocol`;
  }

  // ------------------------------------------------------------- navigation
  function openChat(peer) {
    if (!SAFE_ID.test(peer) || peer === me) { toast('Invalid username'); return; }
    activePeer = peer;
    const c = ensureContact(peer);
    c.unread = 0; saveState();
    $('peerName').textContent = peer;
    const small = document.createElement('small'); small.id = 'peerState'; $('peerName').appendChild(small);
    show('chat');
    renderPeerHeader(); setConn(conn);
    renderMessages();
    $('messages').scrollTop = $('messages').scrollHeight;
  }
  function closeChat() { activePeer = null; show('list'); renderContacts(); $('banner').classList.remove('show'); }

  // ------------------------------------------------------------------ login
  function login() {
    const name = $('username').value.trim();
    if (!SAFE_ID.test(name)) { $('loginError').textContent = 'Use 1-32 letters, numbers, dot, dash or underscore.'; return; }
    $('loginError').textContent = '';
    me = name; leaving = false; attempt = 0;
    state = loadState(me);
    state.protocol = Proto.normalizeProtocol($('loginProto').value);
    try { localStorage.setItem('csen503:lastUser', me); localStorage.setItem('csen503:lastProto', state.protocol); } catch (_) {}
    saveState();
    $('meName').firstChild ? ($('meName').firstChild.nodeValue = me) : null;
    renderSettings(); renderContacts(); renderOnline();
    show('list'); connect();
  }
  function logout() {
    leaving = true; stopHeartbeat(); clearTimeout(reconnectTimer);
    if (ws) { const s = ws; ws = null; s.onclose = null; try { s.close(); } catch (_) {} }
    try { localStorage.removeItem('csen503:lastUser'); } catch (_) {}
    me = null; activePeer = null; onlineUsers = []; setConn('offline'); show('login');
  }

  // ----------------------------------------------------------------- wiring
  $('loginBtn').onclick = login;
  $('username').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('logoutBtn').onclick = logout;
  $('backBtn').onclick = closeChat;
  $('sendBtn').onclick = sendCurrent;
  const isTouch = window.matchMedia('(pointer: coarse)').matches;
  function autoGrow() { const t = $('msgInput'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 120) + 'px'; }
  $('msgInput').addEventListener('input', autoGrow);
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isTouch) { e.preventDefault(); sendCurrent(); }
  });
  $('newPeerBtn').onclick = () => { const p = $('newPeer').value.trim(); if (p) { $('newPeer').value = ''; openChat(p); } };
  $('newPeer').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('newPeerBtn').click(); });
  $('protoSelect').onchange = (e) => {
    const next = e.target.value;
    if (conn !== 'online') { state.protocol = next; saveState(); renderSettings(); return; }
    // Ask the server to switch; we only change ours when it answers with protocol_ack.
    sendEnvelope(Proto.createProtocolSwitch(me, next));
  };

  // Phones sleep and change networks: when the page becomes visible again, reconnect now.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !me) return;
    if (conn === 'online') sendPing(); else { attempt = 0; connect(); }
  });
  window.addEventListener('offline', () => { if (me) dropSocket(); });          // network lost: stop trusting the socket
  window.addEventListener('online', () => { if (me) reconnectNow(); });          // network back: reconnect immediately

  // Remember the last username/protocol for quick re-login.
  try {
    const u = localStorage.getItem('csen503:lastUser'), p = localStorage.getItem('csen503:lastProto');
    if (p) $('loginProto').value = p;
    if (u) { $('username').value = u; login(); }
  } catch (_) {}
})();
