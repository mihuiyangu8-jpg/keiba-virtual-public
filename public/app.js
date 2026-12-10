'use strict';
let me = null;
let guestMode = false;
function requireLogin() { guestMode = false; renderAuth(); window.scrollTo(0, 0); }
let currentDateOffset = 0;
let currentRace = null;
let selected = [];
let betType = 'win';
const TYPE_SIZE = { win: 1, place: 1, quinella: 2, wide: 2, trio: 3, trifecta: 3 };
const TYPE_LABEL = { win: '単勝', place: '複勝', quinella: '馬連', wide: 'ワイド', trio: '3連複', trifecta: '3連単' };

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n || 0).toLocaleString('ja-JP');

async function init() {
  const { user } = await api('/api/me');
  me = user;
  renderAuth();
  loadRaces();
  if (me) { loadFeed(); loadRanking(); loadMyPage(); }
}
function renderAuth() {
  $('authView').hidden = !!me || guestMode;
  $('appView').hidden = !me && !guestMode;
  $('guestBar').hidden = !!me;
  $('userBox').innerHTML = me
    ? `${esc(me.nickname)} さん / 残高 ${fmt(me.balance)}pt <button id="logoutBtn">ログアウト</button>`
    : guestMode ? '<button id="guestLoginBtn">ログイン / 登録</button>' : '';
  if (me) $('logoutBtn').onclick = async () => { await api('/api/logout', { method: 'POST' }); me = null; guestMode = false; renderAuth(); loadRaces(); };
  if (!me && guestMode) $('guestLoginBtn').onclick = requireLogin;
}
$('guestBtn').onclick = () => { guestMode = true; renderAuth(); };
$('guestRegisterBtn').onclick = requireLogin;

// ---- auth forms ----
$('tabRegister').onclick = () => { $('registerForm').hidden = false; $('loginForm').hidden = true; $('tabRegister').classList.add('active'); $('tabLogin').classList.remove('active'); };
$('tabLogin').onclick = () => { $('registerForm').hidden = true; $('loginForm').hidden = false; $('tabLogin').classList.add('active'); $('tabRegister').classList.remove('active'); };
$('registerForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try { const { user } = await api('/api/register', { method: 'POST', body: JSON.stringify(f) }); me = user; renderAuth(); loadRaces(); loadFeed(); loadRanking(); loadMyPage(); }
  catch (err) { $('authError').textContent = err.message; }
};
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try { const { user } = await api('/api/login', { method: 'POST', body: JSON.stringify(f) }); me = user; renderAuth(); loadRaces(); loadFeed(); loadRanking(); loadMyPage(); }
  catch (err) { $('authError').textContent = err.message; }
};

// ---- main tabs ----
document.querySelectorAll('.mainTabs button').forEach((b) => {
  b.onclick = () => {
    if (!me && b.dataset.view !== 'races') { requireLogin(); return; }
    document.querySelectorAll('.mainTabs button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    for (const v of ['races', 'feed', 'ranking', 'mypage']) $('view-' + v).hidden = v !== b.dataset.view;
  };
});

// ---- races ----
function dateStr(offset) {
  const d = new Date(Date.now() + 9 * 3600 * 1000 + offset * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}
$('dateToday').onclick = () => { currentDateOffset = 0; $('dateToday').classList.add('active'); $('dateTomorrow').classList.remove('active'); loadRaces(); };
$('dateTomorrow').onclick = () => { currentDateOffset = 1; $('dateTomorrow').classList.add('active'); $('dateToday').classList.remove('active'); loadRaces(); };
$('refreshBtn').onclick = async () => { await api('/api/refresh', { method: 'POST' }).catch(() => {}); loadRaces(); if (currentRace) openRace(currentRace); };

async function loadRaces() {
  const { races } = await api('/api/races?date=' + dateStr(currentDateOffset));
  $('lastUpdated').textContent = '最終取得 ' + new Date().toLocaleTimeString('ja-JP') + '（1分ごとに自動更新）';
  $('raceList').innerHTML = races.length
    ? races.map((r) => `<div class="raceCard" data-id="${r.id}">
        <b>${esc(r.venue)} ${r.raceNo}R</b> ${esc(r.name)} <span class="badge">${esc(r.surface)}${esc(r.distance)}</span>
        <span class="badge">発走 ${esc(r.postTime || '--:--')}</span>
        ${r.status === 'finished' ? '<span class="badge">確定</span>' : ''}
      </div>`).join('')
    : '<div class="card">レース情報はまだ取得できていません。しばらく待つか「更新」を押してください。</div>';
  document.querySelectorAll('.raceCard').forEach((el) => { el.onclick = () => openRace(el.dataset.id); });
}

async function openRace(raceId) {
  currentRace = raceId; selected = [];
  const data = await api('/api/races/' + raceId);
  const r = data.race;
  const trendText = Object.entries(data.trend).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([no, c]) => `${no}番(${c})`).join(' / ') || 'まだ投票がありません';
  $('raceDetail').innerHTML = `
    <div class="card">
      <h3>${esc(r.venue)} ${r.raceNo}R ${esc(r.name)}</h3>
      <p><small>発走 ${esc(r.postTime || '--:--')} / ${esc(r.surface)}${esc(r.distance)} / 状態: ${r.status === 'finished' ? '確定' : '受付中'}</small></p>
      ${r.finish ? `<p>結果: ${r.finish.join(' → ')}</p>` : ''}
      <p><small>みんなの投票傾向: ${esc(trendText)}</small></p>
      <table><thead><tr><th>枠</th><th>馬番</th><th>馬名</th><th>騎手</th><th>単勝</th><th>人気</th><th></th></tr></thead>
      <tbody>${data.entries.map((e) => `<tr data-no="${e.horseNo}">
        <td>${e.frame || ''}</td><td>${e.horseNo}</td><td>${esc(e.horseName)}</td><td>${esc(e.jockey)}</td>
        <td>${e.winOdds ? e.winOdds.toFixed(1) : '-'}</td><td>${e.popularity || '-'}</td>
        <td><button class="pickBtn" data-no="${e.horseNo}">選ぶ</button></td></tr>`).join('')}</tbody></table>
      <div id="betBox">
        ${!me ? `<p>このレースに投票するには登録が必要です（無料・100,000pt付与）。</p><button id="goRegisterBtn" class="primary">登録して投票する</button>`
        : `<div class="row">${Object.keys(TYPE_LABEL).map((t) => `<button class="chip betType ${t === betType ? 'active' : ''}" data-t="${t}">${TYPE_LABEL[t]}</button>`).join('')}</div>
        <p>選択中: <b id="selectedText">なし</b>（${TYPE_LABEL[betType]}は${TYPE_SIZE[betType]}頭で1組）</p>
        <label>1点の金額（100pt単位）<input id="stakeInput" type="number" value="100" step="100" min="100"></label>
        <label>予想コメント（任意・フィードに共有する場合）<input id="betComment" type="text" maxlength="500"></label>
        <label><input type="checkbox" id="sharePost" checked style="width:auto"> この投票を予想フィードに投稿する</label>
        <button id="placeBetBtn" class="primary">仮想投票する</button>
        <p id="betError" class="error"></p>`}
      </div>
      <div class="commentBox">
        <h4>レース掲示板</h4>
        <div>${data.comments.map((c) => `<p><b>${esc(c.nickname)}</b> <small>${esc(c.createdAt)}</small><br>${esc(c.body)}</p>`).join('') || '<small>コメントはまだありません</small>'}</div>
        <input id="raceCommentInput" placeholder="このレースについてコメント">
        <button id="raceCommentBtn">コメントする</button>
      </div>
    </div>`;
  document.querySelectorAll('.pickBtn').forEach((b) => { b.onclick = () => togglePick(Number(b.dataset.no)); });
  document.querySelectorAll('.betType').forEach((b) => { b.onclick = () => { betType = b.dataset.t; selected = []; openRace(raceId); }; });
  if ($('goRegisterBtn')) $('goRegisterBtn').onclick = requireLogin;
  if ($('placeBetBtn')) $('placeBetBtn').onclick = placeBet;
  $('raceCommentBtn').onclick = async () => {
    if (!me) { requireLogin(); return; }
    const body = $('raceCommentInput').value.trim();
    if (!body) return;
    await api(`/api/races/${raceId}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    openRace(raceId);
  };
}
function togglePick(no) {
  if (selected.includes(no)) selected = selected.filter((n) => n !== no);
  else selected.push(no);
  document.querySelectorAll('#raceDetail tr[data-no]').forEach((tr) => tr.classList.toggle('selected', selected.includes(Number(tr.dataset.no))));
  if ($('selectedText')) $('selectedText').textContent = selected.length ? selected.join(', ') : 'なし';
}
async function placeBet() {
  if (!me) { requireLogin(); return; }
  const size = TYPE_SIZE[betType];
  if (selected.length === 0 || selected.length % size !== 0) {
    $('betError').textContent = `${TYPE_LABEL[betType]}は${size}頭ずつの組み合わせで選んでください（選択中 ${selected.length}頭）`;
    return;
  }
  const combos = [];
  for (let i = 0; i < selected.length; i += size) combos.push(selected.slice(i, i + size));
  try {
    const { balance } = await api('/api/bets', {
      method: 'POST',
      body: JSON.stringify({ raceId: currentRace, type: betType, combos, stakePerCombo: Number($('stakeInput').value), shareAsPost: $('sharePost').checked, comment: $('betComment').value }),
    });
    me.balance = balance; renderAuth(); loadFeed(); loadMyPage(); openRace(currentRace);
    alert('投票しました');
  } catch (err) { $('betError').textContent = err.message; }
}

// ---- feed ----
$('postBtn').onclick = async () => {
  if (!me) { requireLogin(); return; }
  const body = $('postBody').value.trim();
  if (!body) return;
  await api('/api/posts', { method: 'POST', body: JSON.stringify({ body }) });
  $('postBody').value = ''; loadFeed();
};
async function loadFeed() {
  const { posts } = await api('/api/feed');
  $('feedList').innerHTML = posts.length ? posts.map((post) => `
    <div class="postCard">
      <b>${esc(post.nickname)}</b> <small>${esc(post.createdAt)}</small>
      <p style="white-space:pre-wrap">${esc(post.body)}</p>
      <button class="likeBtn" data-id="${post.id}">${post.liked ? '♥' : '♡'} ${post.likeCount}</button>
      <button class="commentToggle" data-id="${post.id}">コメント</button>
      ${post.betId ? `<button class="copyBetBtn" data-id="${post.id}">この予想に乗る</button>` : ''}
      <div class="commentArea" id="comments-${post.id}"></div>
    </div>`).join('') : '<div class="card">投稿はまだありません</div>';
  document.querySelectorAll('.likeBtn').forEach((b) => { b.onclick = async () => { if (!me) { requireLogin(); return; } await api(`/api/posts/${b.dataset.id}/like`, { method: 'POST' }); loadFeed(); }; });
  document.querySelectorAll('.commentToggle').forEach((b) => { b.onclick = () => loadComments(Number(b.dataset.id)); });
  document.querySelectorAll('.copyBetBtn').forEach((b) => { b.onclick = () => copyBet(Number(b.dataset.id)); });
}
async function loadComments(postId) {
  const { comments } = await api(`/api/posts/${postId}/comments`);
  $('comments-' + postId).innerHTML = `
    ${comments.map((c) => `<p><b>${esc(c.nickname)}</b> <small>${esc(c.createdAt)}</small><br>${esc(c.body)}</p>`).join('')}
    <input id="ci-${postId}" placeholder="コメントを書く"> <button id="cb-${postId}">送信</button>`;
  $('cb-' + postId).onclick = async () => {
    const body = $('ci-' + postId).value.trim();
    if (!body) return;
    await api(`/api/posts/${postId}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    loadComments(postId);
  };
}
async function copyBet(postId) {
  if (!me) { requireLogin(); return; }
  try {
    const { bet } = await api('/api/posts/bet-source?postId=' + postId);
    const stake = prompt(`この予想に乗ります。1点の金額（100pt単位）を入力してください`, String(bet.stakePerCombo));
    if (!stake) return;
    const { balance } = await api('/api/bets', {
      method: 'POST',
      body: JSON.stringify({ raceId: bet.raceId, type: bet.type, combos: bet.combos, stakePerCombo: Number(stake), shareAsPost: false }),
    });
    me.balance = balance; renderAuth(); loadMyPage();
    alert('同じ買い目で投票しました');
  } catch (err) { alert(err.message); }
}

// ---- ranking ----
let rankMode = 'balance';
$('rankBalance').onclick = () => { rankMode = 'balance'; $('rankBalance').classList.add('active'); $('rankRecovery').classList.remove('active'); loadRanking(); };
$('rankRecovery').onclick = () => { rankMode = 'recovery'; $('rankRecovery').classList.add('active'); $('rankBalance').classList.remove('active'); loadRanking(); };
async function loadRanking() {
  const { rankings } = await api('/api/rankings');
  const sorted = [...rankings].sort((a, b) => rankMode === 'balance'
    ? b.balance - a.balance
    : (b.recoveryRate ?? -1) - (a.recoveryRate ?? -1));
  $('rankingList').innerHTML = sorted.map((r, i) => `
    <div class="card"><b>${i + 1}位 ${esc(r.nickname)}</b> / 残高 ${fmt(r.balance)}pt
    / 回収率 ${r.recoveryRate === null ? '-' : r.recoveryRate + '%'} / 精算済み投票 ${r.settledBets}件</div>`).join('')
    || '<div class="card">登録ユーザーはまだいません</div>';
}

// ---- mypage ----
async function loadMyPage() {
  if (!me) return;
  $('profileBox').innerHTML = `<h3>${esc(me.nickname)}</h3>
    <p>${esc(me.email)}</p><p style="white-space:pre-wrap">${esc(me.bio)}</p>
    <p>残高: <b>${fmt(me.balance)}pt</b></p>`;
  const { bets } = await api('/api/my/bets');
  $('myBets').innerHTML = bets.length ? bets.map((b) => `
    <div class="betCard"><b>${esc(b.typeLabel)}</b> ${b.combos.map((c) => c.join('-')).join(' / ')}
    <br><small>${esc(b.raceId)} / ${fmt(b.stakePerCombo)}pt × ${b.combos.length}点 = ${fmt(b.totalStake)}pt / ${esc(b.createdAt)}</small>
    <br><span class="${b.status}">${b.status === 'won' ? `的中 +${fmt(b.payout)}pt` : b.status === 'lost' ? '不的中' : '未確定'}</span></div>`).join('')
    : '<div class="card">投票履歴はまだありません</div>';
}

// Auto-refresh race info every 60 seconds.
setInterval(() => { if (!$('view-races').hidden) { loadRaces(); if (currentRace) openRace(currentRace); } }, 60 * 1000);

init().catch((e) => { $('authError').textContent = e.message; $('authView').hidden = false; });
