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

function renderGroups() {
  const list = $('groups');
  list.textContent = '';

  if (!state.groups.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No groups yet. Create your first group.';
    list.appendChild(empty);
    return;
  }

  for (const group of state.groups) {
    const groupId = group.group_id || group.groupId;
    const li = document.createElement('li');
    li.className = 'group-row';

    const topRow = document.createElement('div');
    topRow.style.display = 'flex';
    topRow.style.alignItems = 'center';
    topRow.style.justifyContent = 'space-between';
    topRow.style.gap = '10px';

    const name = document.createElement('strong');
    name.textContent = group.group_name || group.groupName;

    topRow.appendChild(name);

    const chat = groupId ? ensureGroupChat(groupId) : null;
    const unread = Number(chat?.unread || 0);

    if (unread > 0) {
      const badge = document.createElement('span');
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.style.background = '#0f766e';
      badge.style.color = 'white';
      badge.style.borderRadius = '50%';
      badge.style.minWidth = '22px';
      badge.style.height = '22px';
      badge.style.display = 'inline-flex';
      badge.style.alignItems = 'center';
      badge.style.justifyContent = 'center';
      badge.style.fontSize = '12px';
      badge.style.fontWeight = 'bold';

      topRow.appendChild(badge);
    }

    const details = document.createElement('small');
    details.textContent =
      `${group.member_count ?? group.members?.length ?? 1} members`;

    li.append(topRow, details);

    li.classList.toggle('selected', selectedGroupId === groupId);

    li.onclick = () => {
      openGroup(group);
    };

    list.appendChild(li);
  }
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
    row.append(others.length ? 'Online now: ' : 'Online now: nobody else yet');
    for (const u of others) {
      const chip = document.createElement('span');
      chip.className = 'chip'; chip.textContent = u; chip.onclick = () => openChat(u);
      row.appendChild(chip);
    }
  }

 
function renderPeerHeader() {
  if (activeGroupId) {
    const group = state.groups.find(
      g => (g.group_id || g.groupId) === activeGroupId
    );

    const header = $('peerName');

    header.textContent =
      group?.group_name || group?.groupName || 'Group Chat';

    const small = document.createElement('small');
    small.id = 'peerState';

    small.textContent =
      `${group?.member_count ?? 1} members`;

    header.appendChild(small);
    return;
  }

  if (!activePeer) return;

  $('peerName').firstChild.nodeValue = activePeer;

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
    const b = document.createElement('div');

    b.className =
      'bubble' + (m.dir === 'out' ? ' mine' : '');

    const text = document.createElement('div');
    text.textContent = m.body;

    const meta = document.createElement('div');
    meta.className = 'meta';

    // Show the sender's name in group conversations.
    if (activeGroupId) {
      const sender = document.createElement('strong');
      sender.textContent =
        m.from === me ? 'You' : m.from;

      meta.appendChild(sender);
    }

    const time = document.createElement('span');
    time.textContent = hhmm(m.ts);

    meta.appendChild(time);

    if (m.dir === 'out') {
      const [sym, label] =
        TICKS[m.status] || TICKS.pending;

      const tick = document.createElement('span');

      tick.className = 'tick ' + m.status;
      tick.textContent = sym;
      tick.title = label;

      meta.appendChild(tick);
    }

    b.append(text, meta);
    box.appendChild(b);
  }

  if (stick) {
    box.scrollTop = box.scrollHeight;
  }
}


  function renderSettings() {
    $('protoSelect').value = state.protocol;
    $('meProto').textContent = `using ${PROTO_LABEL[state.protocol]} protocol`;
  }

  // ------------------------------------------------------------- navigation
  function openChat(peer) {
    if (!SAFE_ID.test(peer) || peer === me) { toast('Invalid username'); return; }
    activePeer = peer;
    activeGroupId = null;
    const c = ensureContact(peer);
    c.unread = 0; saveState();
    $('peerName').textContent = peer;
    const small = document.createElement('small'); small.id = 'peerState'; $('peerName').appendChild(small);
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

  const heading = document.createElement('strong');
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

    const role = document.createElement('small');
    role.textContent = member.role || 'member';

    item.appendChild(username);
    item.appendChild(role);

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

  const groupName =
    group.group_name || group.groupName || 'Group Chat';

  $('peerName').textContent = groupName;

  const small = document.createElement('small');
  small.id = 'peerState';
  small.textContent =
    `${group.member_count ?? group.members?.length ?? 1} members`;

  $('peerName').appendChild(small);

  show('chat');
  renderGroupMembers();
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

  $('meName').firstChild
    ? ($('meName').firstChild.nodeValue = me)
    : null;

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
  const meName = $('meName');

if (meName.firstChild) {
  meName.firstChild.nodeValue = username;
}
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
$('loginBtn').onclick = () => login('login');

$('registerBtn').onclick = () => login('register');

$('username').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') login('login');
});

$('password').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') login('login');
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
    $('loginProto').value = p;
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
