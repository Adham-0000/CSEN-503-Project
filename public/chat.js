/* Member 3 - behaviour of the mobile chat UI (chat.html): connection, sending, receiving, rendering. */
(() => {
  'use strict';
  const Proto = window.CSEN503Protocol;               // shared protocol library (Member 2)
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------------ state
  let me = null;                  // my username
  let ws = null;                  // current WebSocket
 let state = {
  protocol: 'json',
  contacts: {},
  groups: [],
  groupChats: {}
};
  let activePeer = null;
let activeGroupId = null;
let selectedGroupId = null;
  let onlineUsers = [];           // from server "presence" messages
  let conn = 'offline';           // 'offline' | 'connecting' | 'online'
  let attempt = 0;                // reconnect attempts so far
  let reconnectTimer = null, hbTimer = null, pongTimer = null;
  let leaving = false;            // true when the user pressed log out
  let sessionToken = null;
let pendingPassword = null;
let authMode = 'login';
let authPending = false;
  const dedup = new Proto.ClientDeduplicator(2000);   // in-memory duplicate filter

  const PROTO_LABEL = { json: 'JSON', pipe: 'Pipe', binary: 'Binary' };
  const MAX_MSGS_PER_CHAT = 500;
  const HEARTBEAT_MS = 15000, PONG_TIMEOUT_MS = 8000;

  // ------------------------------------------------------------ persistence
  // Chat logs live in the browser, one key per username. localStorage can throw
  // (private mode / full), so every access is wrapped.
  const storeKey = (u) => `csen503:chat:${u}`;
  const sessionKey = (u) => `csen503:session:${u}`;
  function loadState(u) {
    try {
      const raw = localStorage.getItem(storeKey(u));
      if (raw) { const s = JSON.parse(raw); if (s && s.contacts) {
  s.groups = Array.isArray(s.groups) ? s.groups : [];

s.groupChats =
  s.groupChats && typeof s.groupChats === 'object'
    ? s.groupChats
    : {};

return s;
}}
    } catch (_) {}
  return {
  protocol: 'json',
  contacts: {},
  groups: [],
  groupChats: {}
};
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

function ensureGroupChat(groupId) {
  if (!state.groupChats[groupId]) {
    state.groupChats[groupId] = {
      msgs: [],
      unread: 0
    };
  }

  return state.groupChats[groupId];
}


    if (!state.contacts[peer]) state.contacts[peer] = { msgs: [], unread: 0 };
    return state.contacts[peer];
  }
  function ensureGroupChat(groupId) {
  if (!state.groupChats[groupId]) {
    state.groupChats[groupId] = {
      msgs: [],
      unread: 0
    };
  }

  return state.groupChats[groupId];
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
    if ($('status')) $('status').className = `status-dot ${next}`;
    if ($('statusText')) $('statusText').textContent = text;
    if ($('rttDot')) $('rttDot').className = `status-dot ${next}`;
    if ($('chatStatusDot')) $('chatStatusDot').className = `status-dot ${next}`;
    if ($('status2')) $('status2').className = `status-dot ${next} sr-only`;
    if ($('statusText2')) $('statusText2').textContent = text;
    const banner = $('banner');
    if (banner) {
      banner.textContent =
        next === 'connecting'
          ? 'Reconnecting to server \u2014 messages will send automatically...'
          : 'Offline \u2014 messages will be sent when you reconnect';
      banner.classList.toggle('show', next !== 'online' && (activePeer !== null || activeGroupId !== null));
    }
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

  const meta = {
    protocol: state.protocol
  };

  let type = 'auth';

  // Reconnect using the saved session token.
  if (sessionToken) {
    meta.sessionToken = sessionToken;
  } else {
    if (!pendingPassword) {
      toast('Please log in again');
      sock.close();
      return;
    }

    meta.password = pendingPassword;

    // First-time account creation.
    if (authMode === 'register') {
      type = 'register';
    }
  }

  authPending = true;

  sendEnvelope(
    Proto.buildEnvelope({
      type,
      from: me,
      body: me,
      meta
    })
  );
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
  const body = input.value;

  if (!body.trim()) return;

  // GROUP MESSAGE
  if (activeGroupId) {
    if (conn !== 'online') {
      toast('Please reconnect before sending a group message.');
      return;
    }

    const env = Proto.buildEnvelope({
      type: 'group_msg',
      from: me,
      room: activeGroupId,
      body
    });

    const check = Proto.validateClientMessage(env);

    if (!check.valid) {
      toast(check.errors.join('; '));
      return;
    }

    const sent = sendEnvelope(env);

    if (!sent) {
      toast('Message could not be sent.');
      return;
    }

    const chat = ensureGroupChat(activeGroupId);

    chat.msgs.push({
      id: env.id,
      dir: 'out',
      from: me,
      room: activeGroupId,
      body,
      ts: env.ts || Date.now(),
      status: 'pending'
    });

    trim(chat);
    saveState();

    input.value = '';
    autoGrow();
    renderMessages();
    input.focus();

    return;
  }

  // PRIVATE MESSAGE (existing functionality)
  if (!activePeer) return;

  const env = Proto.buildEnvelope({
    type: 'msg',
    from: me,
    to: activePeer,
    body
  });

  const check = Proto.validateClientMessage(env);

  if (!check.valid) {
    toast(check.errors.join('; '));
    return;
  }

  const msg = {
    id: env.id,
    dir: 'out',
    from: me,
    to: activePeer,
    body,
    ts: env.ts,
    status: 'pending'
  };

  const c = ensureContact(activePeer);
  c.msgs.push(msg);

  trim(c);
  saveState();

  input.value = '';
  autoGrow();

  renderMessages();
  renderContacts();

  if (conn === 'online') transmit(msg);

  input.focus();
}

  const trim = (c) => { if (c.msgs.length > MAX_MSGS_PER_CHAT) c.msgs.splice(0, c.msgs.length - MAX_MSGS_PER_CHAT); };

  // -------------------------------------------------------------- receiving
  function handleFrame(data) {
    let envelope;
    try { envelope = Proto.decodeFrame(data).envelope; }
    catch (err) { console.warn('bad frame', err); return; }

    switch (envelope.type) {
      
case 'auth_ok': {
  authPending = false;

  // Adopt the canonical username returned by the server (e.g. Phone1 vs phone1).
  if (typeof envelope.to === 'string' && envelope.to.trim()) {
    me = envelope.to.trim();
    if ($('meName')) $('meName').textContent = me;
    try { localStorage.setItem('csen503:lastUser', me); } catch (_) {}
  }

  // Save the session token returned by the server.
  const token = envelope.meta?.sessionToken;

  if (typeof token === 'string' && token.length > 0) {
    sessionToken = token;

    try {
      localStorage.setItem(sessionKey(me), token);
    } catch (_) {}
  }

  // Never keep the password after authentication.
  pendingPassword = null;
  authMode = 'login';
  $('password').value = '';

  attempt = 0;

  state.protocol = Proto.normalizeProtocol(
    envelope.meta?.protocol || state.protocol
  );

  saveState();
  setConn('online');
  startHeartbeat();
  sendPing();
  renderSettings();

  resendPending();
  requestGroups();
  requestAllPrivateHistory();
renderGroups();


  break;
}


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
        if (info.action === 'group_created' && info.group) {
  const g = info.group;

  state.groups.push({
    group_id: g.groupId,
    group_name: g.groupName,
    created_by: g.createdBy,
    member_count: g.members.length
  });

  selectedGroupId = g.groupId;

  $('newGroupName').value = '';
  $('groupMember').placeholder =
    `Add member to ${g.groupName}`;

  $('groupError').textContent = '';

  saveState();
  renderGroups();
  toast('Group created successfully!');
}

if (info.action === 'member_added') {
  $('groupMember').value = '';
  $('groupError').textContent = '';
  toast('Member added successfully!');
  if (activeGroupId && activeGroupId === info.room && conn === 'online') {
    sendEnvelope(Proto.buildEnvelope({
      type: 'join_room',
      from: me,
      room: activeGroupId,
      body: activeGroupId
    }));
  }
}

if (info.action === 'member_removed') {
  $('groupError').textContent = '';
  toast(info.username ? `Removed ${info.username} from group` : 'Member removed successfully!');
  if (info.room && state.groupChats?.[info.room]?.members) {
    state.groupChats[info.room].members = state.groupChats[info.room].members.filter(
      m => m.username !== info.username
    );
    saveState();
    if (activeGroupId === info.room) {
      renderGroupMembers();
    }
  }
  if (activeGroupId && activeGroupId === info.room && conn === 'online') {
    sendEnvelope(Proto.buildEnvelope({
      type: 'join_room',
      from: me,
      room: activeGroupId,
      body: activeGroupId
    }));
  }
}
// Update the status of an outgoing group message.
if (info.room && state.groupChats?.[info.room]) {
  const groupChat = state.groupChats[info.room];

  const groupMsg = groupChat.msgs.find(
    m => m.id === (envelope.meta?.msgId || info.id)
  );

  if (groupMsg) {
    groupMsg.status =
      info.deliveredCount > 0 ? 'delivered' : 'sent';

    saveState();

    if (activeGroupId === info.room) {
      renderMessages();
    }
  }
}
        const msg = findMessage(envelope.meta?.msgId || info.id);
        if (msg && msg.status !== 'delivered') {
          // delivered = recipient's phone was online; otherwise the server stored it for them
          msg.status = info.delivered ? 'delivered' : 'sent';
          saveState(); if (activePeer) renderMessages(); renderContacts();
        }
        break;
      }
case 'history_res':
  if (envelope.meta?.scope === 'private') {
    receivePrivateHistory(envelope);
  } else if (envelope.meta?.scope === 'all_private') {
    receiveAllPrivateHistory(envelope);
  } else {
    receiveGroupHistory(envelope);
  }
  break;
     case 'room_list': {
  let data;

  try {
    data = JSON.parse(envelope.body || '[]');
  } catch (_) {
    break;
  }

  // Normal group list
  if (Array.isArray(data)) {
    state.groups = data;
    if (selectedGroupId && !state.groups.some(g => (g.group_id || g.groupId) === selectedGroupId)) {
      selectedGroupId = null;
    }
    if (!selectedGroupId && state.groups.length > 0) {
      selectedGroupId = state.groups[0].group_id || state.groups[0].groupId;
    }
    const selGroup = state.groups.find(g => (g.group_id || g.groupId) === selectedGroupId);
    if ($('groupMember')) {
      $('groupMember').placeholder = selGroup
        ? `Add member to ${selGroup.group_name || selGroup.groupName}...`
        : 'Add member to selected group...';
    }
    saveState();
    renderGroups();

    if (activeGroupId) {
      const stillMember = state.groups.some(g => (g.group_id || g.groupId) === activeGroupId);
      if (!stillMember) {
        toast('You were removed from this group.');
        closeChat();
      } else {
        renderPeerHeader();
        if (envelope.meta?.action === 'groups_updated' && conn === 'online') {
          sendEnvelope(Proto.buildEnvelope({
            type: 'join_room',
            from: me,
            room: activeGroupId,
            body: activeGroupId
          }));
        }
      }
    }
  }

  // Group details received after joining a group
  else if (
    data &&
    typeof data === 'object' &&
    envelope.meta?.action === 'joined_room'
  ) {
    const groupId =
      envelope.meta.room || data.group_id || data.groupId;

    if (groupId) {
      const groupChat = ensureGroupChat(groupId);

      groupChat.members = Array.isArray(data.members)
        ? data.members
        : [];

      groupChat.info = data;

      saveState();
            if (activeGroupId === groupId) {
        renderGroupMembers();
      }
    }
  }

  break;
}
case 'error': {
  const message = envelope.body || 'Server error';

  // An authentication error should return the user
  // to the login screen without reconnecting repeatedly.
  if (authPending) {
    authPending = false;
    pendingPassword = null;
    sessionToken = null;

    try {
      if (me) {
        localStorage.removeItem(sessionKey(me));
      }
    } catch (_) {}

    const old = ws;
    ws = null;

    me = null;
    activePeer = null;
    leaving = true;

    clearTimeout(reconnectTimer);
    stopHeartbeat();

    if (old) {
      old.onclose = null;
      old.onmessage = null;
      old.onerror = null;

      try {
        old.close();
      } catch (_) {}
    }

    $('loginError').textContent = message;

    setConn('offline');
    show('login');
  } else {
    toast(message);
  }

  break;
}

case 'group_msg':
  receiveGroupMessage(envelope);
  break;
      case 'msg':
        receiveMessage(envelope);
        break;
      default: break;
    }
  }

function receiveGroupMessage(env) {
  const groupId = env.room;

  if (!groupId || !env.from) return;

  const chat = ensureGroupChat(groupId);

  // Prevent duplicate messages.
  if (chat.msgs.some(m => m.id === env.id)) return;

  chat.msgs.push({
    id: env.id,
    dir: 'in',
    from: env.from,
    room: groupId,
    body: env.body,
    ts: env.ts || Date.now(),
    seq: env.seq,
    status: 'delivered'
  });

  trim(chat);

  if (activeGroupId === groupId) {
    renderMessages();
  } else {
  chat.unread += 1;
  renderGroups();
}

  saveState();
}

function receiveGroupHistory(env) {
  if (env.meta?.scope !== 'group') return;

  const groupId = env.meta.room;

  if (!groupId) return;

  let history;

  try {
    history = JSON.parse(env.body || '[]');
  } catch (error) {
    console.error('Could not read group history:', error);
    return;
  }

  if (!Array.isArray(history)) return;

  const chat = ensureGroupChat(groupId);

  // Keep existing live messages and remove duplicates.
  const messagesById = new Map();

  for (const message of chat.msgs) {
    if (message.id) {
      messagesById.set(message.id, message);
    }
  }

  // Merge messages retrieved from SQLite.
  for (const message of history) {
    if (!message.id) continue;

    const existing = messagesById.get(message.id);
    const sender = message.from || existing?.from;

    messagesById.set(message.id, {
      ...existing,
      id: message.id,
      dir: sender === me ? 'out' : 'in',
      from: sender,
      room: groupId,
      body: message.body ?? existing?.body ?? '',
      ts: message.ts || existing?.ts || Date.now(),
      seq: message.seq ?? existing?.seq,
      status:
        existing?.status === 'pending'
          ? 'sent'
          : existing?.status ||
            (sender === me ? 'sent' : 'delivered')
    });
  }

  chat.msgs = Array.from(messagesById.values());

  // Display messages in chronological order.
  chat.msgs.sort((a, b) => {
    const timeDifference = Number(a.ts) - Number(b.ts);

    if (timeDifference !== 0) return timeDifference;

    return (Number(a.seq) || 0) - (Number(b.seq) || 0);
  });

  trim(chat);
  saveState();

  if (activeGroupId === groupId) {
    renderMessages();
  }
}

function receivePrivateHistory(env) {
  const peer = env.meta?.peer;
  if (!peer) return;

  let history;
  try {
    history = JSON.parse(env.body || '[]');
  } catch (error) {
    console.error('Could not read private history:', error);
    return;
  }
  if (!Array.isArray(history)) return;

  const contact = ensureContact(peer);
  const messagesById = new Map();
  for (const m of contact.msgs) {
    if (m.id) messagesById.set(m.id, m);
  }

  for (const m of history) {
    if (!m.id) continue;
    const existing = messagesById.get(m.id);
    const sender = m.from || existing?.from;
    messagesById.set(m.id, {
      ...existing,
      id: m.id,
      dir: sender === me ? 'out' : 'in',
      from: sender,
      to: m.to || existing?.to || (sender === me ? peer : me),
      body: m.body ?? existing?.body ?? '',
      ts: m.ts || existing?.ts || Date.now(),
      seq: m.seq ?? existing?.seq,
      status:
        existing?.status === 'delivered'
          ? 'delivered'
          : (sender === me ? (existing?.status || 'sent') : 'delivered')
    });
  }

  contact.msgs = Array.from(messagesById.values());
  contact.msgs.sort((a, b) => {
    const diff = Number(a.ts) - Number(b.ts);
    if (diff !== 0) return diff;
    return (Number(a.seq) || 0) - (Number(b.seq) || 0);
  });

  trim(contact);
  saveState();
  renderContacts();
  if (activePeer === peer) {
    renderMessages();
  }
}

function requestPrivateHistory(peer) {
  return sendEnvelope(Proto.buildEnvelope({
    type: 'history_req',
    from: me,
    to: peer,
    body: '',
    meta: { limit: 100 }
  }));
}

function requestAllPrivateHistory() {
  return sendEnvelope(Proto.buildEnvelope({
    type: 'history_req',
    from: me,
    body: '',
    meta: { scope: 'all_private', limit: 500 }
  }));
}

function receiveAllPrivateHistory(env) {
  let history;
  try {
    history = JSON.parse(env.body || '[]');
  } catch (error) {
    console.error('Could not read inbox history:', error);
    return;
  }
  if (!Array.isArray(history) || !history.length) return;

  const byPeer = new Map();
  for (const m of history) {
    if (!m.id || !m.from || !m.to) continue;
    const peer = m.from === me ? m.to : m.from;
    if (!peer || peer === me) continue;
    if (!byPeer.has(peer)) byPeer.set(peer, []);
    byPeer.get(peer).push(m);
  }

  for (const [peer, msgs] of byPeer.entries()) {
    const contact = ensureContact(peer);
    const messagesById = new Map();
    for (const existing of contact.msgs) {
      if (existing.id) messagesById.set(existing.id, existing);
    }
    for (const m of msgs) {
      const existing = messagesById.get(m.id);
      const sender = m.from || existing?.from;
      messagesById.set(m.id, {
        ...existing,
        id: m.id,
        dir: sender === me ? 'out' : 'in',
        from: sender,
        to: m.to || existing?.to,
        body: m.body ?? existing?.body ?? '',
        ts: m.ts || existing?.ts || Date.now(),
        seq: m.seq ?? existing?.seq,
        status:
          existing?.status === 'delivered'
            ? 'delivered'
            : (sender === me ? (existing?.status || 'sent') : 'delivered')
      });
    }
    contact.msgs = Array.from(messagesById.values());
    contact.msgs.sort((a, b) => {
      const diff = Number(a.ts) - Number(b.ts);
      if (diff !== 0) return diff;
      return (Number(a.seq) || 0) - (Number(b.seq) || 0);
    });
    trim(contact);
  }

  saveState();
  renderContacts();
  if (activePeer) {
    renderMessages();
  }
}



  function receiveMessage(env) {
    if (!env.from || !env.to || !me || env.to.toLowerCase() !== me.toLowerCase()) return;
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
      li.className = 'empty';
      li.textContent = 'No chats yet. Type a username above, or tap someone who is online.';
      list.appendChild(li);
      updateTabBadges();
      return;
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
    updateTabBadges();
  }

function updateTabBadges() {
  const directUnread = Object.values(state.contacts).reduce((sum, c) => sum + (Number(c.unread) || 0), 0);
  const groupsUnread = Object.values(state.groupChats).reduce((sum, g) => sum + (Number(g.unread) || 0), 0);

  const dEl = $('directUnreadDot');
  if (dEl) {
    dEl.hidden = directUnread <= 0;
    dEl.textContent = directUnread > 99 ? '99+' : String(directUnread);
  }
  const gEl = $('groupsUnreadDot');
  if (gEl) {
    gEl.hidden = groupsUnread <= 0;
    gEl.textContent = groupsUnread > 99 ? '99+' : String(groupsUnread);
  }
}

function renderGroups() {
  const list = $('groups');
  list.textContent = '';

  if (!state.groups.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No groups yet. Create your first group above.';
    list.appendChild(empty);
    updateTabBadges();
    return;
  }

  for (const group of state.groups) {
    const groupId = group.group_id || group.groupId;
    const groupName = group.group_name || group.groupName || 'Group';
    const li = document.createElement('li');
    li.className = 'group-row';
    li.classList.toggle('selected', selectedGroupId === groupId);

    const av = document.createElement('div');
    av.className = 'avatar';
    av.textContent = initial(groupName);

    const main = document.createElement('div');
    main.className = 'c-main';

    const name = document.createElement('div');
    name.className = 'c-name';
    name.textContent = groupName;

    const count = group.member_count ?? group.members?.length ?? 1;
    const roleLabel = group.role ? ` \u00B7 ${group.role}` : '';
    const details = document.createElement('div');
    details.className = 'c-last';
    details.textContent = `${count} ${count === 1 ? 'member' : 'members'}${roleLabel}`;

    main.append(name, details);

    const side = document.createElement('div');
    side.className = 'c-side';
    const chat = groupId ? ensureGroupChat(groupId) : null;
    const lastMsg = chat?.msgs?.[chat.msgs.length - 1];
    if (lastMsg) {
      const ts = document.createElement('span');
      ts.textContent = hhmm(lastMsg.ts);
      side.appendChild(ts);
    }
    const unread = Number(chat?.unread || 0);
    if (unread > 0) {
      const badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = unread > 99 ? '99+' : String(unread);
      side.appendChild(badge);
    }

    li.append(av, main, side);
    li.onclick = () => {
      openGroup(group);
    };

    list.appendChild(li);
  }
  updateTabBadges();
}

// Request the groups belonging to the authenticated user.
function requestGroups() {
  sendEnvelope(Proto.buildEnvelope({
    type: 'list_groups',
    from: me,
    body: ''
  }));
}

// Create a new group.
function createGroupFromInput() {
  const name = $('newGroupName').value.trim();

  $('groupError').textContent = '';

  if (!name || name.length > 64) {
    $('groupError').textContent =
      'Group name must contain 1-64 characters.';
    return;
  }

  const sent = sendEnvelope(Proto.buildEnvelope({
    type: 'create_group',
    from: me,
    body: name
  }));

  if (!sent) {
    $('groupError').textContent = 'Not connected to the server.';
  }
}

// Add a member to the selected group.
function addMemberToSelectedGroup() {
  const username = $('groupMember').value.trim();

  $('groupError').textContent = '';

  if (!selectedGroupId) {
    $('groupError').textContent =
      'Please select a group first.';
    return;
  }

  if (!SAFE_ID.test(username)) {
    $('groupError').textContent = 'Enter a valid username.';
    return;
  }

  const sent = sendEnvelope(Proto.buildEnvelope({
    type: 'add_group_member',
    from: me,
    to: username,
    room: selectedGroupId,
    body: ''
  }));

  if (!sent) {
    $('groupError').textContent = 'Not connected to the server.';
  }
}

// Remove a member from a group (admin only).
function removeMemberFromGroup(groupId, username) {
  if (!groupId || !SAFE_ID.test(username)) {
    toast('Invalid group or username.');
    return;
  }

  if (conn !== 'online') {
    toast('Not connected to the server.');
    return;
  }

  const sent = sendEnvelope(Proto.buildEnvelope({
    type: 'remove_group_member',
    from: me,
    to: username,
    room: groupId,
    body: ''
  }));

  if (!sent) {
    toast('Could not send remove request.');
  }
}

  const lastTs = (peer) => { const m = state.contacts[peer].msgs; return m.length ? m[m.length - 1].ts : 0; };

  function renderOnline() {
    const others = onlineUsers.filter((u) => u !== me);
    const row = $('onlineRow');
    row.textContent = '';
    if (!others.length) {
      row.textContent = 'Nobody else online yet';
      return;
    }
    for (const u of others) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'online-user';
      btn.onclick = () => openChat(u);

      const av = document.createElement('div');
      av.className = 'avatar on';
      av.textContent = initial(u);

      const lbl = document.createElement('span');
      lbl.className = 'online-user-name';
      lbl.textContent = u;

      btn.append(av, lbl);
      row.appendChild(btn);
    }
  }

function renderPeerHeader() {
  if ($('chatProtoLabel')) {
    $('chatProtoLabel').textContent = PROTO_LABEL[state.protocol] || state.protocol;
  }

  if (activeGroupId) {
    const group = state.groups.find(
      g => (g.group_id || g.groupId) === activeGroupId
    );
    const count = group?.member_count ?? ensureGroupChat(activeGroupId).members?.length ?? 1;

    $('peerName').textContent =
      group?.group_name || group?.groupName || 'Group Chat';
    $('peerState').textContent =
      `${count} ${count === 1 ? 'member' : 'members'} \u00B7 ${conn === 'online' ? 'Online' : 'Offline'}`;
    return;
  }

  if (!activePeer) return;

  $('peerName').textContent = activePeer;
  $('peerState').textContent =
    onlineUsers.includes(activePeer)
      ? 'online'
      : 'offline - messages are saved for them';
}

  const TICKS = { pending: ['\u{1F552}', 'Waiting to send'], sent: ['\u2713', 'Sent to server'], delivered: ['\u2713\u2713', 'Delivered'] };

function renderMessages() {
  const box = $('messages');

  const stick =
    box.scrollHeight - box.scrollTop - box.clientHeight < 80;

  box.textContent = '';

  let messages = [];

  if (activeGroupId) {
    messages = ensureGroupChat(activeGroupId).msgs;
  } else if (activePeer) {
    messages = ensureContact(activePeer).msgs;
  }

  for (const m of messages) {
    const isOut = m.dir === 'out';
    const row = document.createElement('div');
    row.className = 'msg-row ' + (isOut ? 'out' : 'in');

    if (isOut) {
      const bubble = document.createElement('div');
      bubble.className = 'bubble mine';

      const text = document.createElement('div');
      text.textContent = m.body;

      const meta = document.createElement('div');
      meta.className = 'bubble-meta';

      const time = document.createElement('span');
      time.textContent = hhmm(m.ts);
      meta.appendChild(time);

      const [sym, label] = TICKS[m.status] || TICKS.pending;
      const tick = document.createElement('span');
      tick.className = 'tick ' + (m.status || 'pending');
      tick.textContent = sym;
      tick.title = label;
      meta.appendChild(tick);

      bubble.append(text, meta);
      row.appendChild(bubble);
    } else {
      const senderName = m.from || activePeer || '?';
      const av = document.createElement('div');
      av.className = 'msg-avatar';
      av.textContent = initial(senderName);

      const col = document.createElement('div');
      col.className = 'msg-col';

      const header = document.createElement('div');
      header.className = 'msg-sender-line';
      const sName = document.createElement('strong');
      sName.textContent = senderName;
      const sTime = document.createElement('span');
      sTime.textContent = hhmm(m.ts);
      header.append(sName, sTime);

      const bubble = document.createElement('div');
      bubble.className = 'bubble theirs';
      bubble.textContent = m.body;

      col.append(header, bubble);
      row.append(av, col);
    }

    box.appendChild(row);
  }

  if (stick) {
    box.scrollTop = box.scrollHeight;
  }
}

  function syncProtoPills(groupId, activeProto) {
    const grp = $(groupId);
    if (!grp) return;
    for (const btn of grp.querySelectorAll('.proto-pill')) {
      const isAct = btn.dataset.proto === activeProto;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-checked', String(isAct));
    }
  }

  function renderSettings() {
    $('protoSelect').value = state.protocol;
    $('loginProto').value = state.protocol;
    syncProtoPills('inboxProtoGroup', state.protocol);
    syncProtoPills('loginProtoGroup', state.protocol);
    if ($('chatProtoLabel')) {
      $('chatProtoLabel').textContent = PROTO_LABEL[state.protocol] || state.protocol;
    }
  }

  // ------------------------------------------------------------- navigation
  function openChat(peer) {
    if (!SAFE_ID.test(peer) || peer === me) { toast('Invalid username'); return; }
    activePeer = peer;
    activeGroupId = null;
    const c = ensureContact(peer);
    c.unread = 0; saveState();
    renderContacts();
    show('chat');
    renderGroupMembers();
    renderPeerHeader(); setConn(conn);
    renderMessages();
    $('messages').scrollTop = $('messages').scrollHeight;
    if (conn === 'online') {
      requestPrivateHistory(peer);
    }
  }

function renderGroupMembers() {
  const panel = $('groupMembersPanel');

  if (!panel) return;

  if (!activeGroupId) {
    panel.hidden = true;
    panel.innerHTML = '';
    return;
  }

  const chat = ensureGroupChat(activeGroupId);
  const members = chat.members || [];

  panel.hidden = false;
  panel.innerHTML = '';

  const heading = document.createElement('span');
  heading.className = 'members-heading';
  heading.textContent = `Members (${members.length})`;
  panel.appendChild(heading);

  const memberList = document.createElement('div');
  memberList.className = 'group-member-list';

  const isAdmin = members.some(m => m.username === me && m.role === 'admin');
  const groupSummary = state.groups.find(g => (g.group_id || g.groupId) === activeGroupId);
  const creator = chat.info?.created_by || groupSummary?.created_by;

  members.forEach(member => {
    const item = document.createElement('span');
    item.className = 'group-member';

    const username = document.createElement('strong');
    username.textContent = member.username || 'Unknown';

    const sep = document.createElement('span');
    sep.className = 'member-sep';
    sep.textContent = '\u00B7';

    const role = document.createElement('small');
    role.textContent = member.role || 'member';

    item.append(username, sep, role);

    if (isAdmin && member.username && member.username !== me && member.username !== creator) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'remove-member-btn';
      removeBtn.textContent = '\u00D7';
      removeBtn.title = `Remove ${member.username}`;
      removeBtn.setAttribute('aria-label', `Remove ${member.username}`);
      removeBtn.onclick = () => removeMemberFromGroup(activeGroupId, member.username);
      item.appendChild(removeBtn);
    }

    memberList.appendChild(item);
  });

  panel.appendChild(memberList);

  if (isAdmin) {
    const addRow = document.createElement('div');
    addRow.className = 'inline-add-member';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inline-add-input';
    input.placeholder = 'Add member username...';
    input.maxLength = 64;
    input.autocomplete = 'off';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inline-add-btn';
    btn.textContent = 'Add';

    const submitAdd = () => {
      const target = input.value.trim();
      if (!SAFE_ID.test(target)) {
        toast('Enter a valid username.');
        return;
      }
      if (conn !== 'online') {
        toast('Not connected to the server.');
        return;
      }
      const sent = sendEnvelope(Proto.buildEnvelope({
        type: 'add_group_member',
        from: me,
        to: target,
        room: activeGroupId,
        body: ''
      }));
      if (sent) input.value = '';
    };

    btn.onclick = submitAdd;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submitAdd();
    });

    addRow.append(input, btn);
    panel.appendChild(addRow);
  }
}

function openGroup(group) {
  const groupId = group.group_id || group.groupId;

  if (!groupId) {
    toast('Invalid group');
    return;
  }

  selectedGroupId = groupId;
  activeGroupId = groupId;
  activePeer = null;

  const chat = ensureGroupChat(groupId);
  chat.unread = 0;

  saveState();
  renderGroups();

  show('chat');
  renderGroupMembers();
  renderPeerHeader();
  setConn(conn);
  renderMessages();

  $('messages').scrollTop = $('messages').scrollHeight;

  if (conn === 'online') {
    sendEnvelope(Proto.buildEnvelope({
      type: 'join_room',
      from: me,
      room: groupId,
      body: groupId
    }));
    requestGroupHistory(groupId);
  }
}

function requestGroupHistory(groupId) {
  return sendEnvelope(Proto.buildEnvelope({
    type: 'history_req',
    from: me,
    room: groupId,
    body: '',
    meta: {
      limit: 100
    }
  }));
}

 function closeChat() {
  activePeer = null;
  activeGroupId = null;

  show('list');
  renderContacts();
  renderGroups();

  $('banner').classList.remove('show');
}

  // ------------------------------------------------------------------ login
  
function login(mode = 'login') {
  const name = $('username').value.trim();
  const password = $('password').value;

  if (!SAFE_ID.test(name)) {
    $('loginError').textContent =
      'Use letters, numbers, dot, dash or underscore.';
    return;
  }

  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 128
  ) {
    $('loginError').textContent =
      'Password must contain 8-128 characters.';
    return;
  }

  $('loginError').textContent = '';

  me = name;
  leaving = false;
  attempt = 0;

  // Start a fresh password-based authentication.
  sessionToken = null;
  pendingPassword = password;
  authMode = mode;
  authPending = true;

  state = loadState(me);
  state.protocol = Proto.normalizeProtocol($('loginProto').value);

  try {
    // Remove the old local token; a new one arrives after login.
    localStorage.removeItem(sessionKey(me));

    localStorage.setItem('csen503:lastUser', me);
    localStorage.setItem('csen503:lastProto', state.protocol);
  } catch (_) {}

  saveState();

  $('meName').textContent = me;

  renderSettings();
  renderContacts();
  renderOnline();

  show('list');
  connect();
}

function resumeSession(username, token, preferredProtocol) {
  if (
    !SAFE_ID.test(username) ||
    typeof token !== 'string' ||
    !token
  ) {
    return;
  }

  me = username;
  $('meName').textContent = username;
  leaving = false;
  attempt = 0;

  sessionToken = token;
  pendingPassword = null;
  authMode = 'login';
  authPending = true;

  state = loadState(me);

  state.protocol = Proto.normalizeProtocol(
    preferredProtocol || state.protocol || 'json'
  );

  renderSettings();
  renderContacts();
  renderOnline();

  show('list');
  connect();
}

  function logout() {
    leaving = true;
    if (me) {
  try {
    localStorage.removeItem(sessionKey(me));
  } catch (_) {}
}

sessionToken = null;
pendingPassword = null;
authPending = false;
     stopHeartbeat(); clearTimeout(reconnectTimer);
    if (ws) { const s = ws; ws = null; s.onclose = null; try { s.close(); } catch (_) {} }
    try { localStorage.removeItem('csen503:lastUser'); } catch (_) {}
    me = null; activePeer = null; onlineUsers = []; setConn('offline'); show('login');
  }

  // ----------------------------------------------------------------- wiring
let uiAuthMode = 'login';
function setAuthUiMode(mode) {
  uiAuthMode = mode === 'register' ? 'register' : 'login';
  const isReg = uiAuthMode === 'register';
  $('authTitle').textContent = isReg ? 'Create account' : 'Welcome back';
  $('authSubtitle').textContent = isReg
    ? 'Register a new CSEN 503 team account'
    : 'Log in to your CSEN 503 team account';
  $('loginBtn').hidden = isReg;
  $('registerBtn').hidden = !isReg;
  $('authSwitchPrompt').textContent = isReg ? 'Already have an account?' : "Don't have an account?";
  $('authSwitchBtn').textContent = isReg ? 'Log in' : 'Sign up';
  $('loginError').textContent = '';
}

$('authSwitchBtn').onclick = () => setAuthUiMode(uiAuthMode === 'login' ? 'register' : 'login');

$('togglePasswordBtn').onclick = () => {
  const pw = $('password');
  const showing = pw.type === 'text';
  pw.type = showing ? 'password' : 'text';
  $('togglePasswordText').textContent = showing ? 'Show' : 'Hide';
  $('togglePasswordBtn').setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
};

function setInboxTab(tab) {
  const isDirect = tab === 'direct';
  $('tabDirect').classList.toggle('active', isDirect);
  $('tabDirect').setAttribute('aria-selected', String(isDirect));
  $('tabGroups').classList.toggle('active', !isDirect);
  $('tabGroups').setAttribute('aria-selected', String(!isDirect));
  $('directPanel').hidden = !isDirect;
  $('groupsPanel').hidden = isDirect;
}

$('tabDirect').onclick = () => setInboxTab('direct');
$('tabGroups').onclick = () => setInboxTab('groups');

function switchProtocol(next) {
  const normalized = Proto.normalizeProtocol(next);
  $('protoSelect').value = normalized;
  $('loginProto').value = normalized;
  syncProtoPills('loginProtoGroup', normalized);
  if (conn !== 'online') {
    state.protocol = normalized;
    saveState();
    renderSettings();
    return;
  }
  sendEnvelope(Proto.createProtocolSwitch(me, normalized));
}

$('loginProtoGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.proto-pill');
  if (!btn) return;
  const p = Proto.normalizeProtocol(btn.dataset.proto);
  $('loginProto').value = p;
  syncProtoPills('loginProtoGroup', p);
});

$('inboxProtoGroup').addEventListener('click', (e) => {
  const btn = e.target.closest('.proto-pill');
  if (!btn) return;
  switchProtocol(btn.dataset.proto);
});

$('loginBtn').onclick = () => login('login');

$('registerBtn').onclick = () => login('register');

$('username').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') login(uiAuthMode);
});

$('password').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') login(uiAuthMode);
});
  $('logoutBtn').onclick = logout;
  $('createGroupBtn').onclick = createGroupFromInput;

$('addMemberBtn').onclick = addMemberToSelectedGroup;
$('newGroupName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') createGroupFromInput();
});

$('groupMember').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addMemberToSelectedGroup();
});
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
 
// Restore the last username and an existing session.
try {
  const u = localStorage.getItem('csen503:lastUser');
  const p = localStorage.getItem('csen503:lastProto');

  if (p) {
    const norm = Proto.normalizeProtocol(p);
    $('loginProto').value = norm;
    syncProtoPills('loginProtoGroup', norm);
  }

  if (u) {
    $('username').value = u;

    const savedToken = localStorage.getItem(sessionKey(u));

    if (savedToken) {
      resumeSession(u, savedToken, p);
    }
  }
} catch (_) {}

})();
