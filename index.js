// Teamfight Damage - Pengu Loader plugin v0.10.1
// 在 League 客戶端內查詢特定時間段的對英雄傷害（物理/魔法/真實），
// 資料走 LCU 本機接口，不需要 Riot API key。
// 重點驗證對象：ARAM 大混亂（Mayhem / KIWI / queue 2400）這類公開 API
// 不支援的模式，LCU 的 game-timelines 是否仍回傳每分鐘 damageStats。
//
// 入口：對戰詳情頁右側「團戰傷害查詢」按鈕，或 Ctrl+Shift+D。
// i18n：繁中/簡中/English/日本語/한국어，自動偵測客戶端語言，面板可切換。
// 選角與遊戲進行中不顯示按鈕，避免干擾聊天與操作。

const VERSION = '0.10.1';
const LOG = '[teamfight-damage]';

let panel = null;
let recentGames = [];
let selectedGameId = null;
let championNames = null; // championId -> name
let itemIconPaths = null; // itemId -> iconPath
let itemComponents = {}; // itemId -> [組件 itemId]，重建裝備時扣組件用
let itemCategories = {}; // itemId -> [分類]，辨識消耗品/飾品用
let lastResult = null;
let currentView = 'damage'; // damage | ping | casts // { rows, title, subtitle, kind }
let currentDetailGameId = null; // 使用者目前在客戶端開啟的對戰詳情
let lastDetailHeader = '';
let capturedHeaderSig = '';
let internalQuery = false; // 插件自己的 fetch 不觸發詳情偵測
let detailButton = null;
let currentPhase = null;

const QUEUE_NAMES = {
  420: '單雙排', 440: '彈性積分', 400: '一般對戰', 430: '一般對戰',
  450: 'ARAM', 2400: 'ARAM 大混亂', 1700: '競技場', 1900: 'URF',
  480: '快速對戰', 490: '快速對戰', 3100: '自訂對戰', 3110: '自訂對戰',
  3270: '自訂 ARAM 大混亂',
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function fetchJson(url) {
  internalQuery = true;
  let res;
  try { res = await fetch(url); } finally { internalQuery = false; }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
  return { ok: res.ok, status: res.status, data };
}

// ---------- 資料正規化（LCU 與 Match-V5 形狀都吃） ----------

function normalizeGames(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.games?.games)) return data.games.games;
  if (Array.isArray(data?.games)) return data.games;
  return [];
}

function normalizeFrames(timeline) {
  if (!timeline) return { frames: [], frameInterval: null };
  const frames = timeline.frames || timeline.info?.frames || timeline.timeline?.frames || [];
  const frameInterval = timeline.frameInterval || timeline.info?.frameInterval || null;
  return { frames: Array.isArray(frames) ? frames : [], frameInterval };
}

function participantFrame(frame, participantId) {
  const pf = frame?.participantFrames;
  if (!pf) return null;
  if (Array.isArray(pf)) return pf.find(p => p.participantId === participantId) || null;
  return pf[String(participantId)] || pf[participantId] || null;
}

// 與 Discord bot 相同的選幀語意：start 取不晚於 startMin 的最後一幀（floor），
// end 取不早於 endMin 的第一幀（ceil），確保區間內的團戰被涵蓋。
// timeline 每分鐘一幀，所以 41.0-41.5 實際計算的是 41-42 幀之間，
// 畫面上會明示實際幀區間，不假裝有半分鐘解析度。
function findFrames(frames, startMin, endMin) {
  if (!frames.length) return null;
  const minute = f => (f.timestamp || 0) / 60000;
  let startIdx = 0;
  for (let i = frames.length - 1; i >= 0; i--) {
    if (minute(frames[i]) <= startMin) { startIdx = i; break; }
  }
  let endIdx = frames.length - 1;
  for (let i = 0; i < frames.length; i++) {
    if (minute(frames[i]) >= endMin) { endIdx = i; break; }
  }
  if (endIdx <= startIdx) {
    if (endIdx + 1 < frames.length) endIdx += 1;
    else if (startIdx > 0) startIdx -= 1;
    else return null;
  }
  return { start: frames[startIdx], end: frames[endIdx], startIdx, endIdx };
}

function damageBetween(startFrame, endFrame, participantId) {
  const get = frame => participantFrame(frame, participantId)?.damageStats || {};
  const s = get(startFrame);
  const e = get(endFrame);
  const diff = (a, b) => Math.max(0, (a || 0) - (b || 0));
  return {
    physical: diff(e.physicalDamageDoneToChampions, s.physicalDamageDoneToChampions),
    magic: diff(e.magicDamageDoneToChampions, s.magicDamageDoneToChampions),
    trueDamage: diff(e.trueDamageDoneToChampions, s.trueDamageDoneToChampions),
    physicalTaken: diff(e.physicalDamageTaken, s.physicalDamageTaken),
    magicTaken: diff(e.magicDamageTaken, s.magicDamageTaken),
    trueTaken: diff(e.trueDamageTaken, s.trueDamageTaken),
  };
}

function finalDamage(participant) {
  const st = participant.stats || participant;
  return {
    physical: st.physicalDamageDealtToChampions || 0,
    magic: st.magicDamageDealtToChampions || 0,
    trueDamage: st.trueDamageDealtToChampions || 0,
    physicalTaken: st.physicalDamageTaken || 0,
    magicTaken: st.magicDamageTaken || 0,
    trueTaken: st.trueDamageTaken || 0,
  };
}

function positionLabel(p) {
  const raw = p.teamPosition || p.individualPosition || p.timeline?.lane || '';
  const role = p.timeline?.role || '';
  const map = { TOP: 'TOP', JUNGLE: 'JUNGLE', MIDDLE: 'MIDDLE', MID: 'MIDDLE', BOTTOM: 'BOTTOM', BOT: 'BOTTOM', UTILITY: 'UTILITY', SUPPORT: 'UTILITY' };
  if (map[raw]) {
    if (raw === 'BOTTOM' && role === 'DUO_SUPPORT') return 'UTILITY';
    return map[raw];
  }
  return '';
}


// 全場結算的 pings 總數與 QWER 施放次數（timeline 沒有施放事件，無法切時間段）
const PING_FIELDS = [
  // 順序與配色比照使用者原本的 pings.py 圖表
  'allInPings', 'commandPings', 'pushPings', 'retreatPings', 'visionClearedPings',
  'assistMePings', 'enemyMissingPings', 'enemyVisionPings', 'getBackPings',
  'holdPings', 'needVisionPings', 'onMyWayPings', 'basicPings', 'dangerPings',
];
function pingAndCasts(p) {
  const st = p.stats || p;
  const pingBreakdown = PING_FIELDS.map(f => ({ field: f, count: st[f] || 0 }));
  const pings = pingBreakdown.reduce((sum, x) => sum + x.count, 0);
  const casts = [st.spell1Casts || 0, st.spell2Casts || 0, st.spell3Casts || 0, st.spell4Casts || 0];
  const summonerCasts = [st.summoner1Casts || 0, st.summoner2Casts || 0];
  return { pings, pingBreakdown, casts, summonerCasts };
}

const PING_LABELS = {
  'zh-TW': { allInPings: '全力進攻', assistMePings: '協助我', basicPings: '基本', commandPings: '指令', dangerPings: '危險', enemyMissingPings: '敵人消失', enemyVisionPings: '敵方視野', getBackPings: '撤退', holdPings: '守住', needVisionPings: '需要視野', onMyWayPings: '正在路上', pushPings: '推進', retreatPings: '後撤', visionClearedPings: '視野清除' },
  'zh-CN': { allInPings: '全力进攻', assistMePings: '协助我', basicPings: '基本', commandPings: '指令', dangerPings: '危险', enemyMissingPings: '敌人消失', enemyVisionPings: '敌方视野', getBackPings: '撤退', holdPings: '守住', needVisionPings: '需要视野', onMyWayPings: '正在路上', pushPings: '推进', retreatPings: '后撤', visionClearedPings: '视野清除' },
  en: { allInPings: 'All In', assistMePings: 'Assist Me', basicPings: 'Basic', commandPings: 'Command', dangerPings: 'Danger', enemyMissingPings: 'Enemy Missing', enemyVisionPings: 'Enemy Vision', getBackPings: 'Get Back', holdPings: 'Hold', needVisionPings: 'Need Vision', onMyWayPings: 'On My Way', pushPings: 'Push', retreatPings: 'Retreat', visionClearedPings: 'Vision Cleared' },
  ja: { allInPings: 'オールイン', assistMePings: '手伝って', basicPings: '基本', commandPings: '指示', dangerPings: '危険', enemyMissingPings: '敵不在', enemyVisionPings: '敵の視界', getBackPings: '下がって', holdPings: '守って', needVisionPings: '視界が必要', onMyWayPings: '向かっている', pushPings: 'プッシュ', retreatPings: '撤退', visionClearedPings: '視界クリア' },
  ko: { allInPings: '올인', assistMePings: '도와줘', basicPings: '기본', commandPings: '명령', dangerPings: '위험', enemyMissingPings: '적 사라짐', enemyVisionPings: '적 시야', getBackPings: '후퇴', holdPings: '지켜', needVisionPings: '시야 필요', onMyWayPings: '가는 중', pushPings: '푸시', retreatPings: '물러나', visionClearedPings: '시야 제거' },
};
// 官方 ping 圖示（CommunityDragon game/assets/ux/minimap/pings，內嵌避免外部依賴）
const PING_ICONS = {
  allInPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADmklEQVR42q2VQUhUURSGL49ePKKFixZuQmajtW8jgYFuIggXMbRpaqFtFFoEkYkGRa2jhQtDCYQYcFHhIjDCZYyb0FWNyFQopQYOhZEPiun8ev7hdvT2ZrIDP17eu3O+/55z3tXtE7GoHdL1QeOwqAPSdWYMiJ5Cuj5oDDKfroNxXHRTtHDqRLQjWUN5EaNTVBB1ORP6rKB7GNd38p2MRMwHBlgm9MUiwBO3km+Q/qAEE5Cuy6oREQNrPrf7FyZGJZ9ITSyCZXs0SKel8WT7x1xSg8ZvJNUkce98XTkXfWhpcdRYKyRr6CreJa7sCzmYD7m9yg5wxjrQH8Dhkpupiz3RGuFY1+TZs3txlSYIn5FneFfoidYJx9rmQ2VhQmeiPWyAerlrong73sQakLoJA4ewZ1r2Ao51pgG/BRBKZgxAKf7SgG+CcM8AlVoDyA2GbYE/sSWWjonSuSN/qDqTUGnv6WglfyZaqb5IUlEN2rNfckB5bWV9SAOR9/uHU4QMAI6pTw65spoIGUgJhwjPNIA+BiqQEq4GoAqqEKrAlORqxEBnRgvkhC2/CFfh9JWp4XiruRaAtTcKSIhv2R8q23MnJ6Z6pfSfnic//UGjEcrPhTsEDGXte5WW7Wdle+7DUXaCjQEOpf1s1YCwAjFiLhbbc8LXCbAG0A7MBL8OHw6BIQoHr1aaIJx6PBxvEm4NoB2YCQwmvw7CVWOuwRgVLUMtR11ZVZm+G2/aIfPMpGiLVGhZ9Eb/IseGDt5912RcFr2iAYFv4ZQhAwovE2wMNA1vE01qBSqEhwxgJgCngfNd0cpnGdxHQ/FXGFD1Nw1vPeaWCQ8ZwEwATCl8GwagoUsxDZQaMZGTJLOit3Kqj3K67xbom5m+E1f9cgOOy8rfj8usuHsTlqG/megWvSY8dLP5cLk13xPOk2OPMcB/6eswEKpEn2gNEvgXwkMGCPcNsOQhA6yENxPdhOdETwC/diFeIzhkgHDVA35yGLgMA5A/E0WwWfp5uTRWa4Ep94XBxIDqXYHo17JuILkF2nxggAUm2DSw2ogBzIbCJ00L+1lalLlBA1BjBgjHgCq8zZlgJTBoGLj/agCDCbho1sKtCX5urESmAUl6VrSU746W8NIKg4kB1UHNuYywM7FfTrDABLtugCbgzhfgEMuVFXYmbD7C6wYQsnjIh1oaal5P3ueaDxguIoefs84B0w+4gfBDo5z798jZfORww2/aMDc0kSyigwAAAABJRU5ErkJggg==',
  commandPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEYklEQVR4nL2Xf0icdRzHXzp3PPa4+Qh6KIR6npMcbqsmbAy3I4fNFkIhFpF/ZIE6vCjNpCIK+mPCEt1AE6whhAUZI7djukHJ4Nxljhj5x/rB9KYpHo/RPZbPfDqd9cc9p8/dfO7Oq/WBDzzf+36+n/fr+/k+3+/3niQSt0rdk4AR4Mq/yLVtcwI/6f6z7s7/Q1g0ilub++5Z3x5Yj4DY9SABqo3itsGFe7bhlfUIiLrtQCTFGVcIvAo8JeQXJwkHT6RnNHRlGQPUsQtL8pna31jjb4LvQw8wxZq2Gi1x8nbEAbYSBxDLqtOtbQOZerMS6AJOxEoeqwJPAG8CheLhKqwtfXuQsqOP0BTkjvrbqscVbK9pLYDLLDxaBbKA58PE4zRra1+heKQq1GwEDiYC8DrwqFBaLuyqeSMfKRukbEghugsSCBLWdwfzpYoXRVLIIYXnNvq3AXAcKJBeeE9K3efYGSXOzFLEpxsz9OcKoGCrIDOAcqBA2O8gdZ/DdEv5u5sX/d3Ni2b9lqJSQTxWY9ebDdsBOA4g7HeY5cbf3byoTVxd0iauLkWDEI/VhB7tW/UbV+UVoJw0KQ+QgD8thY/lRA5YmfOuazeGp5VLZwG8rLGmzf1oJzPXL5RW2lPzi3eEATxesRNBSgceAcZYVmaAUeC8EaBcBygAVNNpA9qN4Wmld+PY/wT4C2hQ+lrsEkyl5hcXmQxN1d0O2HQIbwjABhRIzzaRcap7y5cFIOD9QTOIj+p+Vwe3K30tCHtL76buPfqQUdj2uXcjp7+31aeMnLfpmt5kQzLUiSuonqEVMwCL7YBF2gQMVa2B4F5Hqu+0R4iHmTp+eUW9ORpqemFzCbzAudX5qVp15GNNLDqQtzEq02bMkZxR1YQlIztHPlM7D7wcymBtG8gSy6rD1h8ATdsEGP1icdXnXQbcIQDjLvgMcKvfDSOfc86YzQJALKsWrW0DG/eBLp4RbYzcWT+rjrvQxU+Hfo+8C3L1zjLx0Emsr3XnRVQgzNSxC2oIyDRI8RnFrwNvAbNmAAAlelCZeOgkUlNXjiW7yBJtdmYW8P0SUD5q9RnEPwRuGmPMbsNc4B3gKGnSbmtr/8PikWeCPbEucL1fdQ8ht9ctoCm/Eyx7O4aZR4TfZ7MEl8INIHfUzcWQvc9U99AC4IsmHg0gBNEIjAchXoobQnUPLahjF306gKl4LICQnQXmVM9FVM9QPOLI7XWhZn808fgAlpXrLCu9LCsBf49zmnUCrMOma2H+x6WeX9GUNTTFhaZ8GSt9PBUA+BS4tro4j9xRr5gFqd9e9mvffw3BQ6Y/nsTxAgB8ANxRPS5F7qiXtxBX5S6noou/D9z5rwFmdAhUj0tRPS7jrRmQu5wysApc0/2B2SlgUihxTGaf/ka1DS4ExMNVt4BbQCcQ9UiOtHg/TIxm1yGeFEoc7EjbnaKfdLeBZmAqgZwJQXwFTBKc+SVM/nLFskQqYISwA3sIfoolNPN/APy8kuzoaTDGAAAAAElFTkSuQmCC',
  pushPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAE7ElEQVR4nLWXf0xbVRTHP4VHB4M6iAPLBqOVju0pzi3ZshiZ2mLHUBcM+o8mM2rcH/7h/iJIHJlhm5qg0UWNi8Ms8Uc0ZqQxwWRlBZYhZn/o5v5YfA5aWdkWGnSBwZyF1s0/7n2P96CUNsaT3Lx7zz3vfr/33HPPec9GdnIvUApUyPFV4A/g9yzXMcSWBfCrQDVwD1Ap9VeAa0AfcOz/IuA3gYNfLbHMhrQJ2dNJZOUNJc1cEfAk8AYATZuqefpB2Lyu0GIV+MVB9/kIWuxxqWnLhkA6DzwCdKFwh87mNfhVBwDJBVb5wOnwHAd6rwEJ/pw6DHyZKYGcZQhgAIe0GULaDJBYZOn12DnYUCxHe4x3M5B0RxBdACxks7uArufLgbwFJErwhhOcOGeTBAYzIZDOA4OyzQCXgHPLrub1FFOQB/ACUPVfCUSBvSTZRpImkoRIspIHnCtQyEMBFMghd755N9jxbbChYEOhBcXiJa9sFmLpCCzaHwA1ZQVprXbVemTPg7i6LuBl4BDwFdBlJpEpARfgZXUhPFW7chkC0FCrE/gA+BE4hNPhxulAghtBmimBxwDYWAbpA1cnMe8FpwM2r4UtFWaLqN7JJBNWAp8DLjqb3Tm7a62ztxcMb/+jd+cIaQmK8238NAZHhyJSfwL4GJjMbDdi9y78KvjVDMwNsQMJPhmK8POYrjtlBs+EQCnwEgB+1Z0F+BytgQlC2i2ZOSNAi3xaJB2BUuAA2e4+pP1FSJskpN0yaU+lAk9NQGg8wIeAh1pnLnu2l1Mkbt/tkfE7VprF83HUFrjCGe1vY+xXV3J6dAXwOiKWviYev2h+fXEQKniA14BGAI6/6OIhj0goZ8O3OPbDBEMRqKuGHR5o3uqiT7tBnzZNvzZtJJ/O5lL8aiG9l8Zp/15ffYx4vAtTsTITqATqUOgAwFsDB3evZ7Us/2fDCd4PXuFC7CriGlUB66hXc+nXAKYBaFRX4VdL8KuibOvVc39PlIFhiMdngb3IWmHOA3XotVwHt4peBaPAO8DbwBj92rQEPyvn7Qa4WXw1KWuDOQaqgXwONzuoV52GNi6PdMtahbVldi7EtiMCtBfolUcGcARQaNqUb0GYnBLPlu4RqfkVuKlPmz0gslN7APq1WAqydtnAWlDCiKAVRB72LE7VHUEd/CSiJpxPRWAQERwx2gMx9gfMJOZo65mgf3jKpKuS7YhscLh5PVavJukIjnAmooN/ZAaH1LfgOaAVAJ/qpPF+B33Dk/QPi3sdj4PwVlTa7zDA61XINzaV5N3gdb44N43w0j75tMhStcANfANAPuav4DycxbmyL4Jym7uAZ7fcxX3lRZYVWgMRQhok+Q14kyU+aJbKhKPAZ8ArhsanFuNTC2lQRRwMhQWBOo990TohTTQhny4FDqk94JbAewF4Qp3Fp5ZQL6/WctUjpEVoDeijFpJ8l87cvFwRsAt4BnDjulvkg32+smUg56X7/A3eOqmPjiJqQFoxe0D8B0CJAQ4QvJhgfAbKHbC1AurVNTSYCtNUXNSG/T0jDAyDSErvAd9mwnlpAgCXr48ifkRHEUcDCgl2qrBTFbng5twdBoZ1cBAVNCPwhQSqJIFVJt1xRMa7jP5xqfAo5kSUZFb2goi7HswUfCEBncQG2R+VwNY/IYWNwA6DRJIY4n5nBazLvx0pYZx6gRR+AAAAAElFTkSuQmCC',
  retreatPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAD90lEQVR42r2WT0hUURTGJSrGaYxBcXqi5GgiFSa4HIgWQilWCIIJihhCYIsgaJmroJUliBKRUUGCEJYkqREEkdKmCJSSxvKqmdQsUqFRmY2v77N7xsst/ztd+MF75517v++cue++SdriyAOlFv9tUKwFjFowlpdocR/oo2C5N7DMWY1hIqHjnIjPBotd8l3DuCYnUeJB8BB87kgvmF2EqMklf2bkiMdDAw8SZaAeTFd4A9MQjNkGGIOBceS8AucTUf0gsMVj5n2PUziLnEltYkfHNYpX+lC9FsPPEEU3Jlg1hKMSP+7x0wDYuS6UgbflaD03nYB7hXiY8FrinU6B60lKmgCvwdGdMPAUTN9PL4gbwPWMiAuIRflsMa/YrfIFaIBc3674KYpb1cdwP6UrnwJKrvmMBggNEDwr3qr4AdCxVvW8tu8pbnYB8TsgsBUDN8Bww/7Mb1hQKothUQXC1T4n4uaVuaTO50z5EQPKzK31LXdqCDRsVvwQxUl3RmFUqoKZCMVJl1MUEwPdTlGUBsgjZ6ULvNYGnoDczYh3U/yKPzgvi9FIzm7PuF29UIeYdAHCcdOVPieqTTRtZuMNhzz+4cdO0bxZPQyMrmeAoPWRlS4UiQFycl11CAyCsU5uKGw6908rXX4DiAfmsMEmRUCo8AW+4vkHycMczpWN+xOxL2BgPf0aihOKiwGcgFyUtNIAsA3QoBhoZS7niAGwQAOamtXED4J+s3pgVt8PDuP5M5qwDWjx58xhrnQB4nYX+rTWX+M2GKny6vNeY1R/GeyB+C0awJE7J+IduNYG7jIHnJEuUFyzwAMN8Y//6kIpCBPuYOs1YvwFkHEVqOb0fDUSDLkjWSG3OTVfPkAXgQzOCXegm+YHTHTs/5EtDJYlp4UpbB0kTK4FMqqBKvGmxQ2UJKeJgdNABueEK3BEm5/sMm+aGGiJVy/iKiu0JAYgzteKie3AHBm61Uoj4gPgmJXbrrsQEQMqGFqyu9DLm7bUfNNADOJKG2gEJ0C20YGX8jMY7R8wOpCt5zRqIcUuiIG29Px4F/jej5qvlQt6cOo5uz1hgmdK8x7cROwT6QoUxn9bXkucOTpXET/WAMpFUcB8axQYWTaAHR0xDZALOPkIDp0ZICYURMbqUzJ/iLjAGJ9JHudwbh3WwDE+I+sab85M3IB5srkWEu/EBDGAin/ZBhgTA8xdb70KGBQD73QX5taaICYoQuw/pxIX8TUMsPoFioM3IKkOqJRduxT+YKqCvftsxk3kw4I/n0O9+NAQXkvczrfXowa1qElt2bH3gFqFcRP5vosJYsbs/FXXpSa1rZG9AThyQRNFNU2MbXiNHRy5ZDsL/AZsxYUec1dvHwAAAABJRU5ErkJggg==',
  visionClearedPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAFBUlEQVR4nK2Xa2xURRTHfy27zW1nA0u1awlbS+lKiLEI9bVd2ypteajZdIWUxIIKQZCIUUP8QJCAzw+SKonyCRRJ44MEWQpFUhoq0NBCo+gnAzELFoFAV2Rv6065tAv1w53bx7Jt2ZZ/cjJzz5mZ85+zZ87swPDIG8F2z5AyjOPXVNsEfD3C/CLgLdVvAr66F6S+BzrsU/I7gA6gYJhxbmAPEFZyCihL1llq3Pd9QJ59Sj7i8YWWrniYuTlAjjarGOey9QDTgfLxEliCw5mZVlBM2mMVAodTB54D8hPMnQm4J76w5tbk6s1ZwHWgYqwE8oHPgDcAhC9gN6UyA/AAW4EFcXPnqtYJIIoXacAk4JFkCcwH6oD52uwyhK/SKXyByUCa8AUmC6+fQSQODJpblpqZjShZrAGIkkWTLH0yBGyonTlXfOzR5pSRPrNIs4zCFxDiYa9HnqwnvHV1SBGZhjqiaTMKE61ZALgwE3NUpAJ/AJ36Nxuvd+3/4rpsrZOD7D2RfdsikR+3RjATtBMbl7GxCBs3Ji5cPhWbBjYNMXep0DxzNMxkTL/bCKQCPwM7AbqbdhOuWRG2SIRrluv6D5/Qe/EMmOf8Pcx88SRYy64VVtgwI/RMMgTaFYGnMYtOr2ytk6bsl8rxS0C1IusBPKK0ClFaNWQxrXBepuq+mgwBC+3AUdXvUdIL/KUcA6wE1gKI0qo7opBeOC/dnj0NzChsAnJHIxBfilOABsAtiiuRJ/YDbFO2KsCFM1sTXn+Ga932KXdsAZDNe6VsCUZkS7AbgJjRqNYMASFi3BqJAJiFp2bQdwdmViN8lVliwUqHKPLbAXsiAtwGoCf86VJdtgQlMcNyaBGoAS6MRKBAEXArp/cLXwDhC7gAcDiHjk5MoB/y2HfIlmBItgRNRQyAWuCj4QisAt4RxZVuURJAPBGYOMSaJAFihknkxF6A0LUv3+T2fzrAQ4mmW7qb2NMgXSQwjwJbnER1iOqI2eVgdINdS8HceC4kjkAFsMX6GPQT5ACjRyA+KQ/uQLbVh2RbvamIkQIcxzxRCQlYeB2zqpUwkA+IBSszRZF/IDQJCMjW+h7ZWq/L1nqd6FVrxDngHDG2MEoSxsOrZAngxpl9U3j9k1zrtmcl3PGpehmuWR3GrCEQvXoEaFTmRmLcGDz+bghYyADKsGlrAY9r47ceUbrYyup+XFpT2N57/neAXUpcwOeYUTwJrAf+tsYnSsLh0A0cBA4DyOZgKH7AjV8bupTzduADzFBXAW51rRcBywbPSYaAhQYgJJuDyOa9QwzG6cNWeHepNlc5RRT5c5SuRMmYCZzDrGrx6DVOHzYwd38M2KyIuIXXjyjyo6KQC2xQMgYCMaOXmBEkZqR3Ney8bKlla500rl0xgPOYl9Er9qypD4ryas21oTYbTZvg2lCbnVH+8gP2vFlPAi8C5WOJAKhbs+fP3/oVsrXOUN3jmFEAQDz1vAZY/7K0tOmPjtHlnagFLrne3xfJa+zrw+Fsx+E8y8AVvAlowuE8K8qr2/MORPpEefUV4Bclq2BsOWDhKAzZuQF0MlBkPlTSKdsOGfLUT4ZsO3RT2dYDO8ZL4Axwoa/r3wmRHe/+Q1TPJKofiRtznKjeQFQX8tiea0T1CZg/UdM4/PbDDewGwnb3jJGeZs8CzcBF1Q55aSVTCRPBC7yt+iM9TldgnoyjmEf0niKPcTzl/wdao5RshJLZiAAAAABJRU5ErkJggg==',
  assistMePings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADxklEQVR42r2WTUhUURTHDzbCEAZCBQWmDpExCBJ9UJFYCdmnCuOEaLbJpEWbyFYpUVERZSYWFpkIES1aWQSFhIsEXbRoMWiM6RPn5ZBYY8Q49SZw+p/HvdfLk1FMnQM/3psr3v/vnvOYeaRVFwgAQ9ABsihFVWKHb8sOUImXwyU1lILarE7fWv2bAg0JavIltC7kgCKNXSsigNMnE2gHQY1u0AnKaXGVAarAI0E+aXUdjNP6NeN0LD9MGW4DDII+crmDwKCSfBPw+rBGL7npCMgX1zpyUTnI0CgCVaAfmCAguAdWkagztsBB7zjdLo8wSoLD+fPHesumxR+jsoIfUgKh7wVBBpsOgjeglZHBirrCGO3MZoEusIVEHVQC/fUJhkOFQFAIJBiMSMIi4xyqKPIEaY+HBXRMOpRn0q0Tpr1vW3UMa1JAdSBXjMApYLAAt98poLhUHFMCL2tj9Kz2j47aD+gCzhGQetieVE/Tp4YEiNO2DWP22iGvwWtM2ucrOiyBTSunKCtziK9pg1jXmCNc6g0TEcDYHdVoh9XtnZRhuA+rp/+OL5pMAFi2QNWOiQUFNq6RArnkqCLQzafm04MEd0MTiCQVABAYZRA6k1SgyfdLhD8HcypHCIzoY5ACGIOJz1ZSAZyeu5Dec8FKIhCnEm9ItT9JtZILYc2+iPrHfZ4Qr+E6gofMShvAxgot4IF/ita5h6jZ/5PlneAAX4iIeQW2zy9w1GuqjS8WT/IaGMH91DwCUQiMQmDSGY7xcbDkOM1TFRzGyI1x6iiHiy6EETrjEJBYVFHwlUoLwjw6BjLT2snfgTJaoNZJAYwhKgQsfQzu3vq/DgEFBCb425ElwBjfy5OLcDctVAjqAAbGYFBAtPCwd0KJdZ6eng11tLodfyMyHDSDQlK1sEDNHIG7vogSOL//ezIBENeC9wsWWS7YQoDBGOTGlhLY4zERHNcF1My5A7mZUiAH0P8IZIEOTUCOwRQCo2oMLHIOHdnpCQHDZnW6EFhaXQMm7cszlUD1jgmcjrsQoqsn4tRTH6fivJD+oiJoAydpiXXAFti0dlbgYWWU28sCCGaJEO6lQCPIESxbfQAmBwsJSwno4NTLGuwcA1of0ccggp+Cm6BypcK5ToFBvPXwU2+BBLX4I1j7BvooBZUN3vJbEYKlgCUEQGrqMQSCCJ79ddyeLQWKKQV1mQV4DErgbKEUuJGaMbhomFECL/CiSTQAXoOttMLlUgLNvlmB3R4WYI6BFVfws4ACwansAAtkColuTeC+CE9f6vb/AMlLIPTuM8geAAAAAElFTkSuQmCC',
  enemyMissingPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAC/ElEQVR42sXWXUiTURwG8D+nXjhZgwkWkpIsu0iIKBpEKdLHshh6Exjd6IWU0AddREQURp9gGmLQRUgfGH3AkqLAAisJiqIwhXDSWr3GLEzKKTnNreZ6zjhH3+Z28eZefOCHKMPn2TkbvGQ6c0mD5VIprDdYTCbDyFwqoCHBDek0nIKzkoPSmGJ4DH68yw+Cu5DFlRUxXcHfdSIakG7NdASDLKhR5bYM8l88qE3oHj6p/y6PGe0rp4H83PiAV3JEFpiOCzqEbDv5hCo362s5o4V+tfPYP9qmu4fXObJJBx8RXYM8MplawwAd5UGUhSGWfEDqEUTUGx9hIkvBs9LBOs7v5kFRkkLkaaMWaa3VRlEYSTEiKAZI5k8AI4I49mkjUDzmdtIX+Lx6GekQwJDhJCPCKxxMDjB3DbnQCG84J3/5JuYfeshjws0aPkxEbw3uqOtq2KMNhtszYkqozRY9VsG/E9Fr2AWms0MMMI5YW8DUgGp5XQXgho6tTiYHTJnpAEJ5KTxSQwzvWmUe1Fs5QFMjDANchg9sfYorwJXZo9uLNTVgM80wcyAHVPLhvt1OPtA9J7Vg4ofQc0IbWZRJH4ni8iiNKRHl0J2sXKkoYf2y/Em6y7sFl5N1oyicqty+gPyyvJjSmL2qvPMqH09WjqMfFOXgJaJKSmMY5/QSem4fT37sOzdoX4lIeAFVlObMF+WgY8BYYvmRSvbDUL6RLEimGpBYDpF1qyhgtpyZ/iqmyLN30d/48Qd6JUuSDV4IdDbxqHDhgBbsuc7HBXEyRNQiX2dJbGrAuWptyLWGBVDqKy1kffDN6gEqzeAVxABxAijXxRBBffKtvIJmVY4rGMLRT8AIynU54KhVJ7AELonnPNBb67Rw7PnUQwp+HxUPJ0T0Ca6QBSkCrywPiXI1wDjCliEGwGwNyFk4OSDP6isIJVzBsNVXoFIHXc4C1nW5hv/sf8CjTYe1KBG9lw6BnWQsHyHKywqZKm9MKLd+BKjy/TQL2SKLt/3vP/gLp/1sCOxvnooAAAAASUVORK5CYII=',
  enemyVisionPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADzElEQVR42r2WXUhTYRjHT7XgOFadMsexSTtWCMEQVt0Moo8VBBIEkgSBGVl0I910E2RhZASBgeBFUVEXi0AESbrJECwqhcAQpJwfKx06p6Ro8+N44fo/9Ly6N8+ykx8P/BDme97/b8/7cab8R2lgH3MaFIH9zDawapULSsED0Ah6mF7mDXjIY3JXOrgSxJieU073PIVOdy8jRIaYyuWKZIAj4DmI5TrUWKlLjz3N8s2NGcF5po1gUhDK8iWvaIYQ+MicBE7b6aqiVIOw5lC7SzZ7BpJ7giZI/iNmicszoClqN6bqAtV2w8tAmKjPzh+zCq/VfTNgvCHbP5FOpF7PT5CAHYkt4psTdbp/ziJ4vMjljopNmFaA+ZITSJ7IyJyXWOqklMnhBZIAumFSKNMGejp3BqaXEiBIgKlIJxEErQFV623a4Z8UE6RsMhM7PapADpSDRyBcm52fmMY4Jq0IzYm5v+GZz+Cy1VFrBcPXtxojCw9KOzzB4Y3AyxLh4s2euKWAtcQ4CTC7UgUuUvhJp3uYB1sJxFmgGCgs0YhTIiRMonmHfxZMpZO4qRkTLHBvkcBVLdeOAFUxCTARiESDqvadSNsF3S8E6lIFvKBLXbe+C0GTHAqkIzWKc00CdxS5joBb4C2hQvKsyx232EOEiQtN3JjngFTlJIGN1oeBkxYCJgQiGNMCggAliwiBOt03arWJzzjdQxz+BFgWSXxlCRaQu4D/x5lSEOTg89yB/oVvLwtQOOQ6OdwLLMsLXrPECAtIXNMMIdBCiGDihDOzn29NSeBFlm+UwlngsLJEGeAZ6Duoan1opzwheJdzYOqsSx8E/QUADDZlH5iwEDYLXfoA5iLeg2OAa2mJZpKAdURaU5lZhILFmxbPJLAc0T/CNyg2SgiECZqMRChUkjBkODguniMBptKOgEHhOx1qHwXTRAJqOxi+vz1vlJYCrScmbm/LG6al4HGCCC2Bx6GSQAjsVmxUIwjXZOXFIkZgjv4WODNj9Nnf0BxKb/Emd7TWjW7h6B3GPsLnRAWwVYdYol1IECEsQyG6YhVehNYj+KdYDogMcXgzdxVlX6I9VSJl/U2SQWi01uLioXB0o5NOlBxuv0pJAO2XBRirdwe1n8IJvqiWXTdAt7Z+Yze9luVjJ1Ozfe8PjP3EHAMrVo9JAjdkBMEJK4GG37+YhMAlsKLl5U50sAQEpPCEjley/XD7Eq9YIp4qQOGATsNdsKplgBAYvLDJM9iWE5g5npHZQVKgCqxJGeADSaSEv+Sbbs3qKAhxcBWHr3kZyw3+BS61fTHo9INvAAAAAElFTkSuQmCC',
  getBackPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACuklEQVR42tWXQWsTQRTHl8WF+RKSQ/wAHjxIrK1ED15KIVATP0LvVlBWv0Gl9RowIIVCA9b2sAdBj8mpKrSX9ZBDtxC8rJeFuKf4f8w8Z9jtZjvLltKFH4TszPz/M/PmzVun4nMHBOCXIpD/Xf3D4jskvPrAJdjEzlWbWAY+ibH49EjMCWWC8VXbRp3CfRASWfGcCd2uL/tWf5pggwdcW3KjwSsvnn0RKZgX8fG1F6+vuJG45YSA+m6BZhXxz+AETEj4TyBSAJHFoA2QRmBggv6n4BA0rcVX7ronLMzQCuy+8RIQZ0jwjtsy6ZN77qmtiQ0W//pezMwBaSU6j9zIwcxAmGFC72jmZp/vH8Rfw8RWacDxYDzz6SfJaut/kB2DA7CpeKk4BD+oDbXlfrwStB0gLAvMPhkY6FmY4kwX3M52VP/1QKBN5GKCT0ej6LiFa4hgve8kbpdoOFGxCXM76HQ4TvEq+EDPHuB3Ui3V6lRtxgT95hyR68BLbJ7zrgy4MXgBHiqeltBSPAOj7mM3MsdkHaWZz+3ccA/HSshoH4JtZSQC5yWcgRF4B/aFcMK9t17C4150dwRmetUGVNBAmMXX2y5xXsIZmyCUgZjHzaTtAGjxAgNDFp9/E/PLwCZ4BbANv7WBrIlyA2MbAzPQkdFODEG463uFBmrfAhI3DIylgeItqD8ItfA2GIIJDBQG4aJjmBrHsHfpY+igjaQHxp3lkmOYS0S4cMzLhzvUnIj84lS8VGMqvm+Xiunp8yoUXEYBeL7gMmqBgMWn+1aXkV4FsOg6/gmOjGt4U3EAjk1xYHsd64KkjYJkxAWJnkVCgcmDgVxBMigpSKxKsnauJNNHFMSgUklmZYJmi5nbFqUprYSTL0rty3JeaopgGCkpy6UwFTW8NVyW38gPE/Np2H6a3ZiP02v/PP8HAGTepkmI+gEAAAAASUVORK5CYII=',
  holdPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAFCklEQVR4nL2Wf2xTVRTHP21fu45NN1ChBLKtax0+kYQECCidyI8qf0hi9r/+qw41xhACwX/AqHHRRKOZf5r4nyHhnxrD0oGMDQU3YPxIyrp1b2sgK7CxCmyU9hX849333n2lpSNGT3LT13PPOd/vPeeee6+LR2UxEBTfGjBbxmbhopTE053xlBLzZmCf5AAwDIwDveJ3IdIqxg5graQfB34B+kyFSwJ+G3gHgM0hQ3sqBXC7JPgtYLICcDOwxKFReIqIiDeQAh0FOAH8DPSZGTDA/V74aBtEwq1WgMvaHS5NwaUpuJxJCZDmCgQA7rA6EGL1cnhpOWwK1lsz/WPw05k0V7OvCc2EC1gDdLEp2Mon20KsCXgc4fSS8Fdn80CRyewDoAi4jbU3egAPKxf7SjLglNFska+PjvFHCuCt0unq0iIAWhaXny8lXFlS5fjZ0pOYA/L4vDW0h72Ad8GhDSnQP1ZAL94HfERX1VkzxuoxCYwDKU5rrSUB8uw5cpNAowd6vLSHALy0LPMBbpFyMEpQZDJrgE5cLwDQnyoABaZzRbreXFGGYApIKcAccAHYyHntb9SAsYv9/hpaAgoTmVkgw+GzYeAedueUF7sE48AyXgg04Pe5LH3s3C10lgAXgYJbMobEDTvQ5qBXZOiuGE8qc8JP4eWgXb7xGZmgtQcMAlckAuDllaCXiUwACAD1fNlRz061lnhijniiAOSFrY+o6iWq1qFl7vHV8eucEiU1wMsR0GQCmiAwjvMgsR23q7BDrQc8RFUfUbXSyj1i9Y/GgALajLlgDcweNmQYeJrhq3csTbStBqPmLu7m7jOaKboVD48bZNEpkkMRy9sStnf/2XQO4265ZKpkAsbxeuGavY3WrvRb32c0YwXVpcCQZsdY12S3+rm06W8d5TKBk4JATtKZGxFA57RWncCgJh9FCnIJzqXN2CfLETCZ6cgr3RiUa3ivKgHZZn2wVtIXROxJKmQgCdzmT03nxMhDq4avttWhC9e/JnMPKOIYunPw43E7g9G2GvyAH+gfyTM8VQRmgFw5AhlgSjCVU21nYCBVoHckTyWJJ+Yq+tpZyADXyxEAOC9+bZD2sJdIyA60/9cJ9sVuUCrxxCx7j1xzgBt3iJhPmq05LLuVEpgCoDcp97GP9nCDw+pYMkvviP20MsBvOmz2v9EAyFezuaiMbFZ6ri8FTgEweCAMGPUD6B6YZjB9myHNzs6WtkW48fB7Ut54bjY0PUNnxCCdE+Xe8M2YsNiI8aoCHs3ADOKepjfhnOmMPEtnJODQ9SXnHeCGXcACN6V3xAQfk8Gh/M22C9gNhNiuwrcdzcib6WZunoOxafqS80AaqAFWsLWtlkO7ltDod7bex4cnOZY0wbuBWDUCNcDrFon1wTo6Iw1saFokCBhWB2NpQUKxwKGWRlGzwXSB7oEpUTITvAd5g1cgYMqLwG4UdgDQ1fE8URV0ySeeyOJz59m+aqnk95B4AvYeGQVApwc4BEyXA3n84wKeQ+FTYKdFYqvq9Cl91MUTDy1wOIrOZ5XAF0LABPgA+BCALzoaiaqNmC1mE8hzIJblt4tZ8f974Idqj9SFEgAjC9+h4yKqLqKrY4Vj/kDsGseT8+RyowL8KFD1lVydgFNU4HMgxLomeDcSQsFF90CKoTQYLbwfuLLQgE9KACAKvG+RcOGSwPdgniP/IQFT3sNoV5cE/r9LKxD6NwH+AWdIvcswKcrVAAAAAElFTkSuQmCC',
  needVisionPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACvklEQVR42u2Xz2sTQRzFv5RGchDJQfBHpTFEhFy81BYpUkpDCXqzFiLCngUrQtWb7UVKvYlQbUGJl/wJWg8Bc/GkgpcKZdMkUiJCSAk5JEIEje+twzC7smliuz31wQcms9/Ne/OdYULkUH3qBsgB24ccSAdp/hnYu/ApqBDvQElepFuy+bCj2TBYSzdYo2r3VVFQkqFIiaa+AQhrREhU+tQJH6LE6ECjxw5Eie/3GpoG2S5kiA5wNlI2tsE0b/GZESCjyPpD73C44OJMpOgigjmTQbFBWd7fb4OOos05YKOGkDJBqKIJagoutPGrmz8AsFouns02NTMXvtHEIXm+QmPCMecIairmO+yWi1V4kIvDOkDWCTAe/xvi61LHxHvoTDOOvZ9Z0w3DnOQZYFSHINbYd67cN4B3xd6O+Jv/FGukZrQ/C0bF0C2wDj44XIrVZH6qJk9nG6ClD1t+riOpREWOhm1QluMRYsv1kYquIXyH7z6Y2pHx2I6IfFTkwTXx0SmwrEMAmBT5RUaANo0ZAuOmrKSbDEEwbhsBGnyXpgbLYEx6UEwHMM3Jo6t1rl4FcOa4enYBAeqeLjQM85j0oaTeBvdNp9uPIFUjQFVtQ9Vbb7Q/2e/VuyXHwluykPoluTmNPnRPZprahGM1j5rfmsVUYS9X8yJDANthIm4jjA4AY73fHOt5mk7G9UWjzDN7+RG6C9Z1EHUTelutb0KYKt6Cld1WPiDdtQ2eg3kFxtB0IiSGPHOsuWewLfuoO2r/9WGTTUUaB/BkhF26LQHqsQpQ/yfAWrqpAixJHxqQ3jWkCIEjPjUhVXM6uADca+LV5LmQqy4ATQBbriT0/nvhM9RsgMsSgKweApSDDBAFORmULzTy3oScwzMGWAXDEpCiMHnDEMAJQThWvFbmgWsB2C44d8CywEuFdfiv9X/1B7/Ic8FxrXO5AAAAAElFTkSuQmCC',
  onMyWayPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADMUlEQVR42t2WXUhTYRjHd6Fw4ngxwg4HJHRpscAbCbSYqJHVEMpaWBB4ExiBXVlkiRlKdiH2YQiFEJGYxYgibV4sLNJuggoEIb86tR1FitggJn6suf7veJ91NnbcrG1CD/wuds7D+f/eh/e8Z4Z1VB6oANY45IKkFoX3ghEwG4dh0JJsgVagZpqLVbGsZjaCvZFkynmf0csoT7qAUGpTTc5gMILRP0ht9mCqBHKBE0yKFTXzEQKvwqwI5iIFPWOgESS9armAGktA7nSSwCDYmgqBsjgCC+kQcHIB/0YIlIA3QuEeN4JXojeh3OFYEGTTDHrsQP4vBXK4gCJ3DG+YwMP0CWQYCgA72yvBJrAD3DNkm6aldscybT5CanvmM2QZp9DTx/vN4DQ4CPLXG24FL8AEfr0Ep/hDScCXgMAocINPYDBRCRmht8AEQyy3MYFJJrFOATNwZ24vcgvFVUyAuAmy9cKt4DGFS019AdPQYoALgIQF2vnY3cLuKrfcq/iNZ7v9GonbYKc2eDNoBDMM49H6+Zw7H5ZokxkyhK+cbjDAZKRmu4fuQzKEdKnPw+5Bvp8zgUNrjvrkGyOLEFJxfYpzBGQxgRoKly7cn6FTjpCaHnk1EmMsBJ9hBRI+EkC4Tyy1KVzgPYVLl+0/WY8Gv2g5NBUhgbrLw1dNA95Vao5eoVh+IiTBQgiIqAhWtde0K4+JfT4gNfSQwLnwBERLNZOIKUCwaVCQDgqtWg+EByImwKuZHoIQlzY0htAypqFiGpMhjHII0Vr3DfeXo/sx1TCY2BeNbG2s770TD3UhwLWGAE3Dg14F4YrUOuDRW7E2HP1MwEnhsaoMTW+Bi4EQPQGCVqyLdLE3yII5r+P+a0ZTEegniS3nH3jXEFgr/JexrvOHJvwKQHji1QDesc3CXh3s3iCDAuKO3FLNDiXGKDgG/qqOMwGSSEQAb5I2fAiUJOOr2EUi8lWHTze85YmXBXO6QAGgSo4EvvnTxsP136PDxX0n5wyCMB0OT0GJwAbGGcKuynG55+OSfM3hEwpL2RHNeAosIKV1ADwniajw/SAtlQ+uMxEefAakvUhk27884Dd/q57ciWvmKAAAAABJRU5ErkJggg==',
  basicPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEYklEQVR4nL2Xf0icdRzHXzp3PPa4+Qh6KIR6npMcbqsmbAy3I4fNFkIhFpF/ZIE6vCjNpCIK+mPCEt1AE6whhAUZI7djukHJ4Nxljhj5x/rB9KYpHo/RPZbPfDqd9cc9p8/dfO7Oq/WBDzzf+36+n/fr+/k+3+/3niQSt0rdk4AR4Mq/yLVtcwI/6f6z7s7/Q1g0ilub++5Z3x5Yj4DY9SABqo3itsGFe7bhlfUIiLrtQCTFGVcIvAo8JeQXJwkHT6RnNHRlGQPUsQtL8pna31jjb4LvQw8wxZq2Gi1x8nbEAbYSBxDLqtOtbQOZerMS6AJOxEoeqwJPAG8CheLhKqwtfXuQsqOP0BTkjvrbqscVbK9pLYDLLDxaBbKA58PE4zRra1+heKQq1GwEDiYC8DrwqFBaLuyqeSMfKRukbEghugsSCBLWdwfzpYoXRVLIIYXnNvq3AXAcKJBeeE9K3efYGSXOzFLEpxsz9OcKoGCrIDOAcqBA2O8gdZ/DdEv5u5sX/d3Ni2b9lqJSQTxWY9ebDdsBOA4g7HeY5cbf3byoTVxd0iauLkWDEI/VhB7tW/UbV+UVoJw0KQ+QgD8thY/lRA5YmfOuazeGp5VLZwG8rLGmzf1oJzPXL5RW2lPzi3eEATxesRNBSgceAcZYVmaAUeC8EaBcBygAVNNpA9qN4Wmld+PY/wT4C2hQ+lrsEkyl5hcXmQxN1d0O2HQIbwjABhRIzzaRcap7y5cFIOD9QTOIj+p+Vwe3K30tCHtL76buPfqQUdj2uXcjp7+31aeMnLfpmt5kQzLUiSuonqEVMwCL7YBF2gQMVa2B4F5Hqu+0R4iHmTp+eUW9ORpqemFzCbzAudX5qVp15GNNLDqQtzEq02bMkZxR1YQlIztHPlM7D7wcymBtG8gSy6rD1h8ATdsEGP1icdXnXQbcIQDjLvgMcKvfDSOfc86YzQJALKsWrW0DG/eBLp4RbYzcWT+rjrvQxU+Hfo+8C3L1zjLx0Emsr3XnRVQgzNSxC2oIyDRI8RnFrwNvAbNmAAAlelCZeOgkUlNXjiW7yBJtdmYW8P0SUD5q9RnEPwRuGmPMbsNc4B3gKGnSbmtr/8PikWeCPbEucL1fdQ8ht9ctoCm/Eyx7O4aZR4TfZ7MEl8INIHfUzcWQvc9U99AC4IsmHg0gBNEIjAchXoobQnUPLahjF306gKl4LICQnQXmVM9FVM9QPOLI7XWhZn808fgAlpXrLCu9LCsBf49zmnUCrMOma2H+x6WeX9GUNTTFhaZ8GSt9PBUA+BS4tro4j9xRr5gFqd9e9mvffw3BQ6Y/nsTxAgB8ANxRPS5F7qiXtxBX5S6noou/D9z5rwFmdAhUj0tRPS7jrRmQu5wysApc0/2B2SlgUihxTGaf/ka1DS4ExMNVt4BbQCcQ9UiOtHg/TIxm1yGeFEoc7EjbnaKfdLeBZmAqgZwJQXwFTBKc+SVM/nLFskQqYISwA3sIfoolNPN/APy8kuzoaTDGAAAAAElFTkSuQmCC',
  dangerPings: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACuklEQVR42tWXQWsTQRTHl8WF+RKSQ/wAHjxIrK1ED15KIVATP0LvVlBWv0Gl9RowIIVCA9b2sAdBj8mpKrSX9ZBDtxC8rJeFuKf4f8w8Z9jtZjvLltKFH4TszPz/M/PmzVun4nMHBOCXIpD/Xf3D4jskvPrAJdjEzlWbWAY+ibH49EjMCWWC8VXbRp3CfRASWfGcCd2uL/tWf5pggwdcW3KjwSsvnn0RKZgX8fG1F6+vuJG45YSA+m6BZhXxz+AETEj4TyBSAJHFoA2QRmBggv6n4BA0rcVX7ronLMzQCuy+8RIQZ0jwjtsy6ZN77qmtiQ0W//pezMwBaSU6j9zIwcxAmGFC72jmZp/vH8Rfw8RWacDxYDzz6SfJaut/kB2DA7CpeKk4BD+oDbXlfrwStB0gLAvMPhkY6FmY4kwX3M52VP/1QKBN5GKCT0ej6LiFa4hgve8kbpdoOFGxCXM76HQ4TvEq+EDPHuB3Ui3V6lRtxgT95hyR68BLbJ7zrgy4MXgBHiqeltBSPAOj7mM3MsdkHaWZz+3ccA/HSshoH4JtZSQC5yWcgRF4B/aFcMK9t17C4150dwRmetUGVNBAmMXX2y5xXsIZmyCUgZjHzaTtAGjxAgNDFp9/E/PLwCZ4BbANv7WBrIlyA2MbAzPQkdFODEG463uFBmrfAhI3DIylgeItqD8ItfA2GIIJDBQG4aJjmBrHsHfpY+igjaQHxp3lkmOYS0S4cMzLhzvUnIj84lS8VGMqvm+Xiunp8yoUXEYBeL7gMmqBgMWn+1aXkV4FsOg6/gmOjGt4U3EAjk1xYHsd64KkjYJkxAWJnkVCgcmDgVxBMigpSKxKsnauJNNHFMSgUklmZYJmi5nbFqUprYSTL0rty3JeaopgGCkpy6UwFTW8NVyW38gPE/Np2H6a3ZiP02v/PP8HAGTepkmI+gEAAAAASUVORK5CYII=',
};
const PING_COLORS = ['red', 'blue', 'green', 'orange', 'purple', 'brown', 'pink', 'gray', 'cyan', 'magenta', 'yellow', '#f0e6d2', '#c8aa6e', '#ff6b35'];
function pingLabel(field) {
  return (PING_LABELS[currentLang] || PING_LABELS.en)[field] || field;
}
function participantItems(p) {
  const st = p.stats || p;
  return [st.item0, st.item1, st.item2, st.item3, st.item4, st.item5, st.item6]
    .filter(id => id && id > 0);
}


// 結構探針：只印欄位名與計數，不印數值與玩家資料。
// 用來定案大混亂 timeline 的 participantFrames 到底長什麼樣。
function describeTimelineShape(timelineData, frames) {
  const shape = { topKeys: timelineData ? Object.keys(timelineData) : [] };
  const frame = frames[Math.floor(frames.length / 2)] || frames[0];
  if (!frame) return shape;
  shape.frameKeys = Object.keys(frame);
  const pf = frame.participantFrames;
  shape.participantFramesType = Array.isArray(pf) ? 'array' : typeof pf;
  if (pf && typeof pf === 'object') {
    const keys = Object.keys(pf);
    shape.participantFrameKeys = keys.slice(0, 12);
    const first = Array.isArray(pf) ? pf[0] : pf[keys[0]];
    if (first && typeof first === 'object') {
      shape.firstParticipantKeys = Object.keys(first);
      const damagePaths = [];
      const walk = (obj, path, depth) => {
        if (!obj || typeof obj !== 'object' || depth > 3) return;
        for (const k of Object.keys(obj)) {
          if (/damage/i.test(k)) damagePaths.push(`${path}.${k}`);
          walk(obj[k], `${path}.${k}`, depth + 1);
        }
      };
      walk(first, 'pf', 0);
      shape.damagePaths = damagePaths.slice(0, 30);
    }
  }
  const eventTypes = {};
  for (const f of frames) {
    for (const ev of f.events || []) eventTypes[ev.type] = (eventTypes[ev.type] || 0) + 1;
  }
  shape.eventTypes = eventTypes;
  return shape;
}

function evaluateTimeline(timelineRes, participants, startMin, endMin) {
  const { frames, frameInterval } = normalizeFrames(timelineRes?.data);
  const picked = timelineRes?.ok ? findFrames(frames, startMin, endMin) : null;
  let damageStatsCount = 0;
  if (picked) {
    for (const p of participants) {
      if (participantFrame(picked.end, p.participantId)?.damageStats) damageStatsCount++;
    }
  }
  return {
    status: timelineRes?.status ?? null, frames, frameInterval,
    picked, damageStatsCount,
    shape: frames.length ? describeTimelineShape(timelineRes.data, frames) : null,
  };
}


// 擊殺事件傷害：CHAMPION_KILL 事件可能帶 victimDamageDealt /
// victimDamageReceived 明細（每筆含 participantId 與物理/魔法/真實）。
// 這是「對被擊殺者造成的貢獻傷害」，不含消耗與未擊殺的傷害，
// 但有精確時間戳，適合看一波團誰打了多少。
const KILL_DAMAGE_FIELDS = [
  'victimDamageDealt', 'victimDamageReceived',
  'victimTeamfightDamageDealt', 'victimTeamfightDamageReceived',
];

function killEvents(frames) {
  const events = [];
  for (const f of frames) {
    for (const ev of f.events || []) {
      if (ev.type === 'CHAMPION_KILL') events.push(ev);
    }
  }
  return events;
}

function describeKillEvents(frames) {
  const events = killEvents(frames);
  const info = { killCount: events.length, fieldCounts: {}, sampleKeys: [] };
  for (const field of KILL_DAMAGE_FIELDS) {
    info.fieldCounts[field] = events.filter(ev => Array.isArray(ev[field]) && ev[field].length).length;
  }
  if (events.length) info.sampleKeys = Object.keys(events[0]);
  const sample = events.find(ev => KILL_DAMAGE_FIELDS.some(f => Array.isArray(ev[f]) && ev[f].length));
  if (sample) {
    const field = KILL_DAMAGE_FIELDS.find(f => Array.isArray(sample[f]) && sample[f].length);
    info.sampleEntryKeys = Object.keys(sample[field][0] || {});
    info.sampleField = field;
  }
  return info;
}

function killDamageBetween(frames, startMin, endMin, participants) {
  const startMs = startMin * 60000;
  const endMs = endMin >= 999 ? Infinity : endMin * 60000;
  const byId = {};
  for (const p of participants) {
    byId[p.participantId] = {
      physical: 0, magic: 0, trueDamage: 0,
      physicalTaken: 0, magicTaken: 0, trueTaken: 0,
    };
  }
  let usedEvents = 0;
  for (const ev of killEvents(frames)) {
    const ts = ev.timestamp ?? 0;
    if (ts < startMs || ts > endMs) continue;
    const dealt = ev.victimTeamfightDamageDealt || ev.victimDamageDealt || [];
    const received = ev.victimTeamfightDamageReceived || ev.victimDamageReceived || [];
    if (!dealt.length && !received.length) continue;
    usedEvents++;
    for (const d of dealt) {
      const row = byId[d.participantId];
      if (!row) continue;
      row.physical += d.physicalDamage || 0;
      row.magic += d.magicDamage || 0;
      row.trueDamage += d.trueDamage || 0;
    }
    const victim = byId[ev.victimId];
    if (victim) {
      for (const d of received) {
        victim.physicalTaken += d.physicalDamage || 0;
        victim.magicTaken += d.magicDamage || 0;
        victim.trueTaken += d.trueDamage || 0;
      }
    }
  }
  return { byId, usedEvents };
}


// ---------- i18n ----------
// 語言：優先使用者在面板選的，其次客戶端 locale，最後繁中。
const I18N = {
  'zh-TW': {
    title: '團戰傷害查詢', entrySub: '查詢這一場的時間段傷害', close: '關閉',
    subtitle: '查詢特定時間段的對英雄傷害，支援 ARAM 大混亂等公開 API 不支援的模式（經 SGP）。',
    loadRecent: '讀取最近對局', orManual: '或手動輸入',
    start: '開始（分）', end: '結束（分）', dealt: '對英雄傷害', taken: '承受傷害',
    query: '查詢', exportPng: '輸出 PNG', physical: '物理', magic: '魔法', trueDmg: '真實',
    minutes: '分鐘', frameRange: '實際幀區間', killRange: '擊殺貢獻傷害', fullGame: '全場結算',
    endWord: '結束',
    itemsAtEnd: '裝備為區間結束時持有（依購買/出售事件重建）', itemsFinal: '裝備為結算裝備',
    footnote: 'timeline 每分鐘一幀，輸入 41.0-41.5 實際計算 41-42 幀之間。',
    querying: '查詢中…', queryFailed: '查詢失敗', loadingRecent: '讀取最近對局中…',
    loadFailed: '讀取失敗', noRecent: '沒有讀到最近對局',
    recentSummary: (n, m) => `最近 ${n} 場，其中 ARAM 大混亂 ${m} 場。點一場，再按查詢。`,
    selectFirst: '先選一場對局，或輸入 gameId。',
    endAfterStart: '結束分鐘要大於開始分鐘。',
    identifyFail: '無法自動判斷目前是哪一場，請從最近對局列表選。',
    queryingMatch: id => `查詢這一場（gameId ${id}）…`,
    exportFirst: '先查詢一場，再輸出 PNG。',
    timelineOk: (src, frames, count, total, a, b) =>
      `timeline 正常（來源 ${src}）：${frames} 幀、${count}/${total} 人有 damageStats。實際計算 ${a}-${b} 分。`,
    mayhem: 'ARAM 大混亂',
  },
  'zh-CN': {
    title: '团战伤害查询', entrySub: '查询这一场的时间段伤害', close: '关闭',
    subtitle: '查询特定时间段的对英雄伤害，支持 ARAM 大混战等公开 API 不支持的模式（经 SGP）。',
    loadRecent: '读取最近对局', orManual: '或手动输入',
    start: '开始（分）', end: '结束（分）', dealt: '对英雄伤害', taken: '承受伤害',
    query: '查询', exportPng: '导出 PNG', physical: '物理', magic: '魔法', trueDmg: '真实',
    minutes: '分钟', frameRange: '实际帧区间', killRange: '击杀贡献伤害', fullGame: '全场结算',
    endWord: '结束',
    itemsAtEnd: '装备为区间结束时持有（依购买/出售事件重建）', itemsFinal: '装备为结算装备',
    footnote: 'timeline 每分钟一帧，输入 41.0-41.5 实际计算 41-42 帧之间。',
    querying: '查询中…', queryFailed: '查询失败', loadingRecent: '读取最近对局中…',
    loadFailed: '读取失败', noRecent: '没有读到最近对局',
    recentSummary: (n, m) => `最近 ${n} 场，其中 ARAM 大混战 ${m} 场。点一场，再按查询。`,
    selectFirst: '先选一场对局，或输入 gameId。',
    endAfterStart: '结束分钟要大于开始分钟。',
    identifyFail: '无法自动判断目前是哪一场，请从最近对局列表选。',
    queryingMatch: id => `查询这一场（gameId ${id}）…`,
    exportFirst: '先查询一场，再导出 PNG。',
    timelineOk: (src, frames, count, total, a, b) =>
      `timeline 正常（来源 ${src}）：${frames} 帧、${count}/${total} 人有 damageStats。实际计算 ${a}-${b} 分。`,
    mayhem: 'ARAM 大混战',
  },
  en: {
    title: 'Teamfight Damage', entrySub: 'Damage by time segment for this match', close: 'Close',
    subtitle: 'Champion damage in a chosen time segment, including modes the public API does not support such as ARAM Mayhem (via SGP).',
    loadRecent: 'Load recent matches', orManual: 'or enter manually',
    start: 'Start (min)', end: 'End (min)', dealt: 'Damage to champions', taken: 'Damage taken',
    query: 'Query', exportPng: 'Export PNG', physical: 'Physical', magic: 'Magic', trueDmg: 'True',
    minutes: 'min', frameRange: 'actual frame range', killRange: 'kill-contribution damage', fullGame: 'Full game',
    endWord: 'end',
    itemsAtEnd: 'Items held at segment end (rebuilt from buy/sell events)', itemsFinal: 'Final items',
    footnote: 'Timeline frames are 1 minute apart; 41.0-41.5 computes frames 41-42.',
    querying: 'Querying…', queryFailed: 'Query failed', loadingRecent: 'Loading recent matches…',
    loadFailed: 'Load failed', noRecent: 'No recent matches found',
    recentSummary: (n, m) => `${n} recent matches, ${m} ARAM Mayhem. Pick one, then Query.`,
    selectFirst: 'Pick a match first, or enter a gameId.',
    endAfterStart: 'End minute must be greater than start minute.',
    identifyFail: 'Could not identify the current match; pick one from the recent list.',
    queryingMatch: id => `Querying this match (gameId ${id})…`,
    exportFirst: 'Query a match first, then export PNG.',
    timelineOk: (src, frames, count, total, a, b) =>
      `Timeline OK (source ${src}): ${frames} frames, damageStats for ${count}/${total}. Computing ${a}-${b} min.`,
    mayhem: 'ARAM Mayhem',
  },
  ja: {
    title: '集団戦ダメージ', entrySub: 'この試合の時間帯別ダメージ', close: '閉じる',
    subtitle: '指定した時間帯のチャンピオンへのダメージ。ARAM メイヘムなど公開 API 非対応モードにも対応（SGP 経由）。',
    loadRecent: '最近の試合を読み込む', orManual: 'または手動入力',
    start: '開始（分）', end: '終了（分）', dealt: 'チャンピオンへのダメージ', taken: '受けたダメージ',
    query: '検索', exportPng: 'PNG 出力', physical: '物理', magic: '魔法', trueDmg: '確定',
    minutes: '分', frameRange: '実際のフレーム範囲', killRange: 'キル貢献ダメージ', fullGame: '試合全体',
    endWord: '終了',
    itemsAtEnd: '区間終了時点の所持アイテム（購入/売却イベントから復元）', itemsFinal: '最終アイテム',
    footnote: 'timeline は1分間隔。41.0-41.5 は 41-42 フレーム間で計算します。',
    querying: '検索中…', queryFailed: '検索失敗', loadingRecent: '最近の試合を読み込み中…',
    loadFailed: '読み込み失敗', noRecent: '最近の試合が見つかりません',
    recentSummary: (n, m) => `最近 ${n} 試合、うち ARAM メイヘム ${m} 試合。選んで検索してください。`,
    selectFirst: '試合を選ぶか gameId を入力してください。',
    endAfterStart: '終了分は開始分より大きくしてください。',
    identifyFail: '現在の試合を自動判定できません。一覧から選んでください。',
    queryingMatch: id => `この試合を検索中（gameId ${id}）…`,
    exportFirst: '先に試合を検索してから PNG を出力してください。',
    timelineOk: (src, frames, count, total, a, b) =>
      `timeline 正常（ソース ${src}）：${frames} フレーム、damageStats ${count}/${total} 人。${a}-${b} 分を計算。`,
    mayhem: 'ARAM メイヘム',
  },
  ko: {
    title: '한타 피해량', entrySub: '이 경기의 시간대별 피해량', close: '닫기',
    subtitle: '지정한 시간대의 챔피언 피해량. ARAM 아수라장 등 공개 API 미지원 모드도 지원합니다(SGP 경유).',
    loadRecent: '최근 경기 불러오기', orManual: '또는 수동 입력',
    start: '시작(분)', end: '종료(분)', dealt: '챔피언 피해량', taken: '받은 피해량',
    query: '조회', exportPng: 'PNG 내보내기', physical: '물리', magic: '마법', trueDmg: '고정',
    minutes: '분', frameRange: '실제 프레임 구간', killRange: '킬 기여 피해량', fullGame: '전체 경기',
    endWord: '종료',
    itemsAtEnd: '구간 종료 시 보유 아이템(구매/판매 이벤트로 복원)', itemsFinal: '최종 아이템',
    footnote: 'timeline은 1분 간격입니다. 41.0-41.5는 41-42 프레임으로 계산합니다.',
    querying: '조회 중…', queryFailed: '조회 실패', loadingRecent: '최근 경기 불러오는 중…',
    loadFailed: '불러오기 실패', noRecent: '최근 경기를 찾지 못했습니다',
    recentSummary: (n, m) => `최근 ${n}경기, ARAM 아수라장 ${m}경기. 선택 후 조회하세요.`,
    selectFirst: '경기를 선택하거나 gameId를 입력하세요.',
    endAfterStart: '종료 분이 시작 분보다 커야 합니다.',
    identifyFail: '현재 경기를 자동 판별할 수 없습니다. 목록에서 선택하세요.',
    queryingMatch: id => `이 경기 조회 중(gameId ${id})…`,
    exportFirst: '먼저 경기를 조회한 뒤 PNG를 내보내세요.',
    timelineOk: (src, frames, count, total, a, b) =>
      `timeline 정상(출처 ${src}): ${frames}프레임, damageStats ${count}/${total}명. ${a}-${b}분 계산.`,
    mayhem: 'ARAM 아수라장',
  },
};

let currentLang = (() => {
  try {
    const saved = localStorage.getItem('tfd-lang');
    if (saved && I18N[saved]) return saved;
  } catch (e) { /* ignore */ }
  const nav = (navigator.language || '').toLowerCase();
  if (nav.startsWith('zh-tw') || nav.startsWith('zh-hk')) return 'zh-TW';
  if (nav.startsWith('zh')) return 'zh-CN';
  if (nav.startsWith('ja')) return 'ja';
  if (nav.startsWith('ko')) return 'ko';
  if (nav.startsWith('en')) return 'en';
  return 'zh-TW';
})();

function t(key, ...args) {
  const entry = I18N[currentLang]?.[key] ?? I18N['zh-TW'][key] ?? key;
  return typeof entry === 'function' ? entry(...args) : entry;
}

async function detectClientLocale() {
  try {
    if (localStorage.getItem('tfd-lang')) return;
  } catch (e) { /* ignore */ }
  const res = await fetchJson('/riotclient/region-locale');
  const locale = String(res.data?.locale || res.data?.webLanguage || '').toLowerCase();
  if (!locale) return;
  let lang = null;
  if (locale.startsWith('zh_tw') || locale.startsWith('zh_hk')) lang = 'zh-TW';
  else if (locale.startsWith('zh')) lang = 'zh-CN';
  else if (locale.startsWith('ja')) lang = 'ja';
  else if (locale.startsWith('ko')) lang = 'ko';
  else if (locale.startsWith('en')) lang = 'en';
  if (lang && lang !== currentLang) {
    currentLang = lang;
    if (detailButton) detailButton.innerHTML = `${esc(t('title'))}<span>${esc(t('entrySub'))}</span>`;
    console.log(LOG, '語言依客戶端 locale 切換為', lang);
  }
}

// ---------- 靜態資料（英雄名、裝備圖示） ----------

async function loadStaticData() {
  if (!championNames) {
    championNames = {};
    try {
      const { ok, data } = await fetchJson('/lol-game-data/assets/v1/champion-summary.json');
      if (ok && Array.isArray(data)) {
        for (const c of data) championNames[c.id] = c.name || c.alias || String(c.id);
      }
    } catch (e) { console.warn(LOG, 'champion-summary 讀取失敗', e); }
  }
  if (!itemIconPaths) {
    itemIconPaths = {};
    try {
      const { ok, data } = await fetchJson('/lol-game-data/assets/v1/items.json');
      if (ok && Array.isArray(data)) {
        for (const it of data) {
          if (it.iconPath) itemIconPaths[it.id] = it.iconPath;
          if (Array.isArray(it.from) && it.from.length) itemComponents[it.id] = it.from;
          if (Array.isArray(it.categories)) itemCategories[it.id] = it.categories;
        }
      }
      console.log(LOG, `items.json 載入：圖示 ${Object.keys(itemIconPaths).length} 件，合成樹 ${Object.keys(itemComponents).length} 件`);
    } catch (e) { console.warn(LOG, 'items.json 讀取失敗', e); }
  }
}

function championIconUrl(championId) {
  return `/lol-game-data/assets/v1/champion-icons/${championId}.png`;
}

function itemIconUrl(itemId) {
  return itemIconPaths?.[itemId] || '';
}



// 依購買/出售/銷毀/復原事件重建某時間點的持有裝備。
// SGP DETAILS 的 frames 帶完整事件；LCU 精簡 timeline 沒有 ITEM 事件，
// 那種情況回傳 null，呼叫端退回結算裝備並註明。
function reconstructItems(frames, endTimestampMs, participants) {
  const inventory = {};
  // 購買紀錄堆疊：記下每次購買實際吃掉哪些組件，
  // 撤銷合成裝時才能精確還原（全額直購的撤銷不該生出組件）
  const purchaseStack = {};
  for (const p of participants) {
    inventory[p.participantId] = [];
    purchaseStack[p.participantId] = [];
  }
  let sawItemEvent = false;
  const events = [];
  for (const f of frames) {
    for (const ev of f.events || []) {
      if ((ev.timestamp ?? 0) <= endTimestampMs) events.push(ev);
    }
  }
  events.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  const removeOne = (list, itemId) => {
    const i = list.indexOf(itemId);
    if (i >= 0) list.splice(i, 1);
    return i >= 0;
  };
  const dropStackEntry = (stack, itemId) => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].itemId === itemId) return stack.splice(i, 1)[0];
    }
    return null;
  };
  for (const ev of events) {
    const list = inventory[ev.participantId];
    const stack = purchaseStack[ev.participantId];
    if (!list) continue;
    switch (ev.type) {
      case 'ITEM_PURCHASED': {
        sawItemEvent = true;
        if (!ev.itemId) break;
        // 合成成品時組件被吃掉，但事件不一定有 ITEM_DESTROYED，
        // 依合成樹自己扣，否則組件和成品會同時留在裝備欄
        const consumed = [];
        for (const compId of itemComponents[ev.itemId] || []) {
          if (removeOne(list, compId)) consumed.push(compId);
        }
        // 消耗品（藥劑等）在裝備欄滿格時購買會自動消耗、不佔格，
        // timeline 不一定有對應 DESTROYED；若照單全收，後期買的藥劑
        // 會把清單撐過 7 格，截斷時反而丟掉最早完成的裝備。
        const cats = itemCategories[ev.itemId] || [];
        const isConsumable = cats.includes('Consumable') || [2138, 2139, 2140].includes(ev.itemId);
        const heldNonTrinket = list.filter(id => !(itemCategories[id] || []).includes('Trinket')).length;
        // 轉化已補上新件時，隨後的 PURCHASED 不要重複加入
        if ([3040, 3042, 3043, 3120, 3121, 3123].includes(ev.itemId) && list.includes(ev.itemId)) break;
        if (isConsumable && heldNonTrinket >= 6) {
          stack.push({ itemId: ev.itemId, consumed, autoConsumed: true });
          break;
        }
        list.push(ev.itemId);
        stack.push({ itemId: ev.itemId, consumed });
        break;
      }
      case 'ITEM_SOLD':
        sawItemEvent = true;
        removeOne(list, ev.itemId);
        dropStackEntry(stack, ev.itemId);
        break;
      case 'ITEM_DESTROYED': {
        sawItemEvent = true;
        // 水滴系疊滿自動轉化（魔宗→魔劍、大天使→熾天使、冬之降臨→凜冬之臨）：
        // timeline 可能只有舊件 DESTROYED、沒有新件 PURCHASED，
        // 直接移除會讓這件前中期就完成的裝備在後期查詢消失。
        const TRANSFORM = { 3003: 3040, 3004: 3042, 3005: 3043, 3118: 3120, 3119: 3121, 3122: 3123 };
        const upgraded = TRANSFORM[ev.itemId];
        const idx = list.indexOf(ev.itemId);
        if (upgraded && idx >= 0) {
          list[idx] = upgraded;
          dropStackEntry(stack, ev.itemId);
          stack.push({ itemId: upgraded, consumed: [] });
        } else {
          removeOne(list, ev.itemId);
          dropStackEntry(stack, ev.itemId);
        }
        break;
      }
      case 'ITEM_UNDO': {
        // 語意：beforeId = 撤銷前持有的裝備，afterId = 撤銷後得到的裝備。
        // 撤銷購買：before=該裝備, after=0；撤銷出售：before=0, after=該裝備；
        // 轉換類：before=舊裝備, after=新裝備。
        sawItemEvent = true;
        const beforeId = ev.beforeId || 0;
        const afterId = ev.afterId || 0;
        if (beforeId) {
          removeOne(list, beforeId);
          const entry = dropStackEntry(stack, beforeId);
          // 撤銷合成裝購買且沒有換成其他裝備：還原當時吃掉的組件
          if (!afterId && entry?.consumed?.length) {
            list.push(...entry.consumed);
          }
        }
        if (afterId) list.push(afterId);
        break;
      }
    }
  }
  if (!sawItemEvent) return null;
  const TRINKETS = [3340, 3363, 3364, 3513, 3330];
  for (const pid of Object.keys(inventory)) {
    const list = inventory[pid];
    if (list.length > 7) {
      // 先丟消耗品，絕不為了藥劑丟掉完成裝備
      const isCons = id => (itemCategories[id] || []).includes('Consumable') || [2138, 2139, 2140].includes(id);
      let trimmed = [...list];
      for (let i = trimmed.length - 1; i >= 0 && trimmed.length > 7; i--) {
        if (isCons(trimmed[i])) trimmed.splice(i, 1);
      }
      const trinket = trimmed.filter(id => TRINKETS.includes(id)).slice(-1);
      const rest = trimmed.filter(id => !TRINKETS.includes(id)).slice(-(7 - trinket.length));
      inventory[pid] = [...rest, ...trinket];
      console.warn(LOG, `participant ${pid} 重建裝備超過 7 格（${list.length}），已截斷`, list);
    }
  }
  return inventory;
}
// ---------- SGP 探針 ----------
// SGP 是客戶端背後的 Riot 服務，match-history 主機對照表參考現有
// Pengu 插件 Sona 的 SGP_SERVERS（來源 LeagueAkari league-servers.json）。
// token 只送往對照表裡的 Riot SGP 網域，絕不記錄 token 內容。
const sgpCache = new Map(); // gameId -> probeSgp 結果，避免重複查詢同一場
const SGP_MATCH_HISTORY_HOSTS = {
  TW2: 'https://apse1-red.pp.sgp.pvp.net',
  SG2: 'https://apse1-red.pp.sgp.pvp.net',
  PH2: 'https://apse1-red.pp.sgp.pvp.net',
  VN2: 'https://apse1-red.pp.sgp.pvp.net',
  TH2: 'https://apse1-red.pp.sgp.pvp.net',
  OC1: 'https://apse1-red.pp.sgp.pvp.net',
  JP1: 'https://apne1-red.pp.sgp.pvp.net',
  KR: 'https://apne1-red.pp.sgp.pvp.net',
  NA1: 'https://usw2-red.pp.sgp.pvp.net',
  BR1: 'https://usw2-red.pp.sgp.pvp.net',
  LA1: 'https://usw2-red.pp.sgp.pvp.net',
  LA2: 'https://usw2-red.pp.sgp.pvp.net',
  PBE: 'https://usw2-red.pp.sgp.pvp.net',
  EUW1: 'https://euc1-red.pp.sgp.pvp.net',
  EUN1: 'https://euc1-red.pp.sgp.pvp.net',
  TR1: 'https://euc1-red.pp.sgp.pvp.net',
  RU: 'https://euc1-red.pp.sgp.pvp.net',
};

function describeSgpShape(data) {
  const shape = { topKeys: data && typeof data === 'object' ? Object.keys(data) : [] };
  const json = data?.json || data?.info || data;
  if (json && typeof json === 'object') shape.jsonKeys = Object.keys(json).slice(0, 40);
  const interesting = [];
  const walk = (obj, path, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 4 || interesting.length > 40) return;
    for (const k of Object.keys(obj)) {
      if (/frames|damageStats|victimDamage|timeline/i.test(k)) {
        const v = obj[k];
        interesting.push(`${path}.${k}${Array.isArray(v) ? `[${v.length}]` : ''}`);
      }
      walk(obj[k], `${path}.${k}`, depth + 1);
    }
  };
  walk(data, '$', 0);
  shape.interestingPaths = interesting;
  return shape;
}

async function probeSgp(gameId, platformId) {
  if (sgpCache.has(gameId)) return sgpCache.get(gameId);
  const host = SGP_MATCH_HISTORY_HOSTS[platformId];
  if (!host) return { error: `未知 platformId ${platformId}，沒有 SGP 主機對照` };
  const tokenRes = await fetchJson('/entitlements/v1/token');
  const accessToken = tokenRes.data?.accessToken;
  if (!accessToken) return { error: `entitlements token 讀取失敗（HTTP ${tokenRes.status}）` };
  const results = {};
  for (const infoType of ['DETAILS', 'TIMELINE']) {
    if (infoType === 'TIMELINE' && results.DETAILS?.frames?.length) break;
    const url = `${host}/match-history-query/v1/products/lol/${platformId}_${gameId}/${infoType}`;
    try {
      internalQuery = true;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      const text = await res.text().catch(() => '');
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
      results[infoType] = {
        status: res.status,
        shape: data ? describeSgpShape(data) : null,
        frames: normalizeFrames(data?.json || data).frames,
        raw: data,
      };
    } catch (e) {
      results[infoType] = { status: null, error: String(e && e.message || e), frames: [] };
    } finally {
      internalQuery = false;
    }
  }
  console.log(LOG, 'SGP 查詢', JSON.stringify({
    platformId,
    DETAILS: { status: results.DETAILS?.status, frames: results.DETAILS?.frames?.length },
    TIMELINE: results.TIMELINE ? { status: results.TIMELINE.status } : 'skipped',
  }));
  // 只有成功拿到資料才快取，失敗允許下次重試
  if (results.DETAILS?.status === 200) sgpCache.set(gameId, results);
  return results;
}

// ---------- 查詢 ----------

async function loadRecentGames() {
  const { ok, status, data } = await fetchJson(
    '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19');
  if (!ok) throw new Error(`最近對局讀取失敗（HTTP ${status}）`);
  recentGames = normalizeGames(data);
  console.log(LOG, `最近對局 ${recentGames.length} 場`,
    recentGames.map(g => `${g.gameId}:${g.queueId}/${g.gameMode}`).join(' '));
  return recentGames;
}



// ping/施放欄位不在 DETAILS 裡，試 SGP SUMMARY 與無後綴端點
const sgpStatsCache = new Map();
async function probeSgpStats(gameId, platformId) {
  if (sgpStatsCache.has(gameId)) return sgpStatsCache.get(gameId);
  const host = SGP_MATCH_HISTORY_HOSTS[platformId];
  if (!host) return null;
  const tokenRes = await fetchJson('/entitlements/v1/token');
  const accessToken = tokenRes.data?.accessToken;
  if (!accessToken) return null;
  for (const suffix of ['/SUMMARY', '']) {
    const url = `${host}/match-history-query/v1/products/lol/${platformId}_${gameId}${suffix}`;
    try {
      internalQuery = true;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      const text = await res.text().catch(() => '');
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
      console.log(LOG, 'SGP stats 探針', suffix || '(無後綴)', 'HTTP', res.status,
        data ? describeSgpShape(data) : text.slice(0, 120));
      if (res.status === 200 && data) {
        const wrapped = { DETAILS: { raw: data } };
        if (sgpParticipants(wrapped).length) {
          sgpStatsCache.set(gameId, wrapped);
          return wrapped;
        }
      }
    } catch (e) {
      console.warn(LOG, 'SGP stats 探針失敗', suffix, e.message || e);
    } finally {
      internalQuery = false;
    }
  }
  return null;
}

// LCU 結算沒有 ping/施放欄位，從 SGP 的 participants 補
function sgpParticipants(sgp) {
  // 統計欄位可能在 json.participants 或 json.endOfGameResult 底下，
  // 遞迴找第一個帶 spell1Casts / allInPings 的物件陣列
  const search = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    if (Array.isArray(obj)) {
      const hit = obj.find(x => x && typeof x === 'object'
        && (x.spell1Casts !== undefined || x.allInPings !== undefined
          || x.stats?.spell1Casts !== undefined || x.stats?.allInPings !== undefined));
      if (hit) return obj;
      for (const x of obj) { const r = search(x, depth + 1); if (r) return r; }
      return null;
    }
    for (const k of Object.keys(obj)) {
      if (k === 'frames' || k === 'events' || k === 'participantFrames') continue;
      const r = search(obj[k], depth + 1);
      if (r) return r;
    }
    return null;
  };
  for (const infoType of ['DETAILS', 'TIMELINE']) {
    const raw = sgp?.[infoType]?.raw;
    if (!raw) continue;
    const found = search(raw.json || raw, 0);
    if (found?.length) return found;
  }
  return [];
}function mergeSgpStats(participants, sgp) {
  const list = sgpParticipants(sgp);
  if (!list.length) {
    const raw = sgp?.DETAILS?.raw?.json || sgp?.DETAILS?.raw || {};
    console.warn(LOG, 'SGP 回應裡找不到 ping/施放欄位',
      'jsonKeys', Object.keys(raw),
      'endOfGameResultKeys', raw.endOfGameResult ? Object.keys(raw.endOfGameResult) : null);
    return 0;
  }
  const byId = {};
  for (const sp of list) byId[sp.participantId] = sp.stats || sp;
  let merged = 0;
  for (const p of participants) {
    const st = byId[p.participantId];
    if (!st) continue;
    p.stats = { ...(p.stats || {}), ...st };
    if (st.spell1Casts !== undefined || st.allInPings !== undefined) merged++;
  }
  console.log(LOG, `SGP participants 合併 ${merged}/${participants.length}`,
    '範例欄位', Object.keys(list[0]?.stats || list[0] || {}).filter(k => /[Pp]ing|Casts/.test(k)).join(','));
  return merged;
}


// 官方技能與召喚師技能圖示（客戶端資產）
const spellIconCache = new Map();
let summonerSpellIcons = null;
async function loadSpellIcons(participants) {
  if (!summonerSpellIcons) {
    summonerSpellIcons = {};
    try {
      const { ok, data } = await fetchJson('/lol-game-data/assets/v1/summoner-spells.json');
      if (ok && Array.isArray(data)) {
        for (const sp of data) if (sp.iconPath) summonerSpellIcons[sp.id] = sp.iconPath;
      }
    } catch (e) { /* ignore */ }
    console.log(LOG, '召喚師技能圖示', Object.keys(summonerSpellIcons).length, '個');
  }
  const champIds = [...new Set(participants.map(p => p.championId))];
  await Promise.all(champIds.map(async (cid) => {
    if (spellIconCache.has(cid)) return;
    try {
      const { ok, data } = await fetchJson(`/lol-game-data/assets/v1/champions/${cid}.json`);
      const spells = ok ? (data.spells || []).slice(0, 4).map(sp => sp.abilityIconPath || '') : [];
      spellIconCache.set(cid, spells);
    } catch (e) { spellIconCache.set(cid, []); }
  }));
}
function spellIconsFor(p) {
  const qwer = spellIconCache.get(p.championId) || [];
  return [
    summonerSpellIcons?.[p.spell1Id] || '',
    summonerSpellIcons?.[p.spell2Id] || '',
    qwer[0] || '', qwer[1] || '', qwer[2] || '', qwer[3] || '',
  ];
}

async function queryDamage(gameId, startMin, endMin) {
  await loadStaticData();
  const [detail, timeline, acsTimeline] = await Promise.all([
    fetchJson(`/lol-match-history/v1/games/${gameId}`),
    fetchJson(`/lol-match-history/v1/game-timelines/${gameId}`),
    fetchJson(`/lol-acs/v1/gametimelines/${gameId}`),
  ]);
  if (!detail.ok || !detail.data) {
    throw new Error(`對局詳情讀取失敗（HTTP ${detail.status}）`);
  }
  const game = detail.data;
  const participants = game.participants || [];
  const identities = {};
  for (const ident of game.participantIdentities || []) {
    const player = ident.player || {};
    identities[ident.participantId] =
      player.gameName ? `${player.gameName}#${player.tagLine || ''}`.replace(/#$/, '')
        : (player.summonerName || '');
  }

  // 主要來源 game-timelines；讀不到 damageStats 時試 ACS 備援接口
  let evald = evaluateTimeline(timeline, participants, startMin, endMin);
  let source = 'game-timelines';
  const acsEval = evaluateTimeline(acsTimeline, participants, startMin, endMin);
  if (!(evald.picked && evald.damageStatsCount > 0)
      && acsEval.picked && acsEval.damageStatsCount > 0) {
    evald = acsEval;
    source = 'acs-gametimelines';
  }
  let { frames, frameInterval, picked, damageStatsCount } = evald;

  let useTimeline = !!(picked && damageStatsCount > 0);
  let sgp = null;
  if (!useTimeline) {
    try { sgp = await probeSgp(gameId, game.platformId || 'TW2'); }
    catch (e) { sgp = { error: String(e && e.message || e) }; }
    // SGP 若帶有 damageStats 的 frames，直接採用為時間段來源
    for (const infoType of ['TIMELINE', 'DETAILS']) {
      const sgpFrames = sgp?.[infoType]?.frames || [];
      if (!sgpFrames.length) continue;
      const sgpPicked = findFrames(sgpFrames, startMin, endMin);
      let count = 0;
      if (sgpPicked) {
        for (const p of participants) {
          if (participantFrame(sgpPicked.end, p.participantId)?.damageStats) count++;
        }
      }
      if (sgpPicked && count > 0) {
        frames = sgpFrames;
        picked = sgpPicked;
        damageStatsCount = count;
        useTimeline = true;
        source = `sgp-${infoType.toLowerCase()}`;
        console.log(LOG, `採用 SGP ${infoType} frames：${sgpFrames.length} 幀，damageStats ${count}/${participants.length}`);
        break;
      }
    }
  }
  if (!sgp) {
    try { sgp = await probeSgp(gameId, game.platformId || 'TW2'); }
    catch (e) { sgp = { error: String(e && e.message || e) }; }
  }
  if (!mergeSgpStats(participants, sgp)) {
    const statsSgp = await probeSgpStats(gameId, game.platformId || 'TW2');
    if (statsSgp) mergeSgpStats(participants, statsSgp);
  }
  const killInfo = describeKillEvents(frames);
  const killDamage = !useTimeline && frames.length
    ? killDamageBetween(frames, startMin, endMin, participants)
    : null;
  const useKillEvents = !!(killDamage && killDamage.usedEvents > 0);
  const reconstructed = useTimeline
    ? reconstructItems(frames, picked?.end?.timestamp ?? Infinity, participants)
    : null;
  await loadSpellIcons(participants);
  const rows = participants.map(p => ({
    participantId: p.participantId,
    championId: p.championId,
    championName: championNames[p.championId] || `#${p.championId}`,
    playerName: identities[p.participantId] || '',
    position: positionLabel(p),
    teamId: p.teamId || 0,
    items: reconstructed
      ? (reconstructed[p.participantId] || []).slice(0, 7)
      : participantItems(p),
    ...pingAndCasts(p),
    spellIcons: spellIconsFor(p),
    damage: useTimeline
      ? damageBetween(picked.start, picked.end, p.participantId)
      : useKillEvents
        ? killDamage.byId[p.participantId]
        : finalDamage(p),
  })).sort((a, b) => (a.teamId - b.teamId) || (a.participantId - b.participantId));

  const diag = {
    gameId, queueId: game.queueId, gameMode: game.gameMode,
    participants: participants.length,
    source, timelineStatus: evald.status, frames: frames.length,
    acsStatus: acsEval.status, acsFrames: acsEval.frames.length,
    acsDamageStatsCount: acsEval.damageStatsCount,
    shape: evald.shape, killInfo, useKillEvents,
    sgp: sgp ? {
      error: sgp.error || null,
      DETAILS: sgp.DETAILS ? { status: sgp.DETAILS.status, shape: sgp.DETAILS.shape, frames: sgp.DETAILS.frames.length } : null,
      TIMELINE: sgp.TIMELINE ? { status: sgp.TIMELINE.status, shape: sgp.TIMELINE.shape, frames: sgp.TIMELINE.frames.length } : null,
    } : null,
    killUsedEvents: killDamage?.usedEvents ?? 0,
    frameInterval, damageStatsCount,
    startFrameMin: picked ? picked.start.timestamp / 60000 : null,
    endFrameMin: picked ? picked.end.timestamp / 60000 : null,
  };
  console.log(LOG, '查詢診斷', JSON.stringify(diag));

  return { rows, useTimeline, useKillEvents, diag, game, startMin, endMin, itemsReconstructed: !!reconstructed };
}

// ---------- 畫面 ----------

const STYLE = `
.tfd-btn{position:fixed;left:12px;bottom:12px;z-index:999999;padding:6px 14px;font-size:12px;opacity:.88;cursor:pointer;
 background:linear-gradient(180deg,#1e282d,#11181c);color:#cdbe91;border:1px solid #785a28;
 font-family:"Beaufort for LOL","Microsoft JhengHei",sans-serif;font-size:14px;font-weight:bold;letter-spacing:1px;
 box-shadow:0 0 0 1px rgba(0,0,0,.6),0 4px 12px rgba(0,0,0,.6)}
.tfd-btn:hover{color:#f0e6d2;border-color:#c8aa6e}
.tfd-tab-btn{display:inline-block;margin-left:18px;padding:4px 14px;cursor:pointer;vertical-align:middle;
 background:transparent;color:#c8aa6e;border:1px solid #785a28;
 font-family:"Beaufort for LOL","Microsoft JhengHei",sans-serif;font-size:15px;font-weight:bold;letter-spacing:1px}
.tfd-tab-btn:hover{color:#f0e6d2;border-color:#c8aa6e;background:rgba(120,90,40,.18)}
.tfd-detail-entry{position:fixed;top:205px;right:272px;z-index:99998;width:172px;padding:14px 10px;cursor:pointer;
 background:linear-gradient(180deg,#1e282d,#11181c);color:#cdbe91;border:1px solid #785a28;
 font-family:"Beaufort for LOL","Microsoft JhengHei",sans-serif;font-size:17px;font-weight:bold;letter-spacing:2px;
 box-shadow:0 0 0 1px rgba(0,0,0,.6),0 6px 18px rgba(0,0,0,.65);text-align:center}
.tfd-detail-entry span{display:block;margin-top:5px;font-size:11px;font-weight:normal;letter-spacing:0;color:#a09b8c}
.tfd-detail-entry:hover{color:#f0e6d2;border-color:#c8aa6e}
.tfd-detail-btn{position:absolute;top:14px;right:18px;z-index:99998;padding:8px 20px;cursor:pointer;
 background:linear-gradient(180deg,#1e282d,#11181c);color:#cdbe91;border:1px solid #785a28;
 font-family:"Beaufort for LOL","Microsoft JhengHei",sans-serif;font-size:14px;font-weight:bold;letter-spacing:1px;
 box-shadow:0 0 0 1px rgba(0,0,0,.6),0 4px 12px rgba(0,0,0,.6)}
.tfd-detail-btn:hover{color:#f0e6d2;border-color:#c8aa6e}
.tfd-detail-btn.tfd-detail-floating{position:fixed;top:76px;right:340px}
.tfd-panel{position:fixed;right:16px;top:16px;z-index:99999;width:min(980px,96vw);max-height:94vh;overflow:auto;
 background:linear-gradient(180deg,#0a1420,#091428);color:#f0e6d2;border:1px solid #785a28;
 box-shadow:0 0 0 1px rgba(0,0,0,.7),0 12px 40px rgba(0,0,0,.8);padding:16px 18px;
 font-family:"Microsoft JhengHei",sans-serif;font-size:13px}
.tfd-panel h2{font-family:"Beaufort for LOL","Microsoft JhengHei",sans-serif;color:#cdbe91;margin:0 0 4px;font-size:19px;letter-spacing:1px}
.tfd-sub{color:#a09b8c;font-size:12px;margin-bottom:12px}
.tfd-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.tfd-panel button{background:linear-gradient(180deg,#1e282d,#11181c);color:#cdbe91;border:1px solid #785a28;
 padding:6px 14px;cursor:pointer;font-size:13px}
.tfd-panel button:hover{color:#f0e6d2;border-color:#c8aa6e}
.tfd-panel button.tfd-active{background:#785a28;color:#f0e6d2}
.tfd-panel input{background:#010a13;color:#f0e6d2;border:1px solid #463714;padding:6px 8px;width:90px}
.tfd-games{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.tfd-game{display:flex;align-items:center;gap:6px;padding:4px 8px}
.tfd-game img{width:26px;height:26px}
.tfd-status{color:#a09b8c;font-size:12px;margin:8px 0;white-space:pre-wrap}
.tfd-status b{color:#c8aa6e}
.tfd-legend{display:flex;gap:16px;margin:10px 0 6px;color:#a09b8c}
.tfd-legend span::before{content:'';display:inline-block;width:14px;height:9px;margin-right:5px}
.tfd-legend .p::before{background:#e84057}.tfd-legend .m::before{background:#5383e8}.tfd-legend .t::before{background:#ef9f27}
.tfd-chart{margin-top:6px}
.tfd-tab.tfd-active{background:#785a28;color:#fff}
.tfd-minibar{display:flex;align-items:center;gap:6px;margin:1px 0}
.tfd-minilabel{width:76px;text-align:right;font-size:11px;color:#a09b8c;flex:none}
.tfd-key{width:18px;font-weight:700;color:#f0e6d2}
.tfd-minibar .tfd-bar{height:12px}
.tfd-total{font-size:13px;color:#c8aa6e;flex:none}
.tfd-pingicon{width:22px;height:22px;flex:none}
.tfd-spellicon{width:24px;height:24px;flex:none;border:1px solid #463714}
.tfd-player{display:grid;grid-template-columns:190px 1fr 150px;gap:12px;align-items:center;padding:6px 8px}
.tfd-player.team100{background:rgba(83,131,232,.10)}
.tfd-player.team200{background:rgba(232,64,87,.10)}
.tfd-who{display:flex;gap:8px;align-items:center;min-width:0}
.tfd-who img{width:34px;height:34px;border:1px solid #463714}
.tfd-who .nm{color:#f0e6d2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tfd-who .pl{color:#a09b8c;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tfd-bars{display:flex;flex-direction:column;gap:2px}
.tfd-bar{height:13px;position:relative;min-width:0}
.tfd-bar i{position:absolute;left:0;top:0;bottom:0;display:block}
.tfd-bar span{position:absolute;left:calc(100% + 6px);top:-1px;color:#f0e6d2;font-size:12px}
.tfd-items{display:flex;gap:3px}
.tfd-items img{width:24px;height:24px;border:1px solid #463714;background:#010a13}
`;

function ensureStyle() {
  if (!document.head || document.getElementById('tfd-style')) return;
  const style = document.createElement('style');
  style.id = 'tfd-style';
  style.textContent = STYLE;
  document.head.appendChild(style);
}

function modeLabel(game) {
  if (game.queueId === 2400 || game.gameMode === 'KIWI') return t('mayhem');
  return QUEUE_NAMES[game.queueId] || game.gameMode || `queue ${game.queueId}`;
}

function durationLabel(sec) {
  if (!sec) return '';
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}


const VIEW_LABELS = {
  'zh-TW': { damage: '傷害', ping: '通訊信號', casts: '技能施放' },
  'zh-CN': { damage: '伤害', ping: '通讯信号', casts: '技能施放' },
  en: { damage: 'Damage', ping: 'Pings', casts: 'Spell Casts' },
  ja: { damage: 'ダメージ', ping: 'ピン', casts: 'スキル使用' },
  ko: { damage: '피해량', ping: '핑', casts: '스킬 사용' },
};

function tabsHtml() {
  const labels = VIEW_LABELS[currentLang] || VIEW_LABELS.en;
  return `<div class="tfd-row" style="margin:8px 0 4px">${['damage', 'ping', 'casts'].map(v =>
    `<button type="button" class="tfd-tab${currentView === v ? ' tfd-active' : ''}" data-view="${v}">${esc(labels[v])}</button>`).join('')}</div>`;
}

function bindTabs(chart, result, kind) {
  chart.querySelectorAll('.tfd-tab').forEach(btn => {
    btn.onclick = () => { currentView = btn.dataset.view; renderChart(result, kind); };
  });
}

function whoHtml(r) {
  return `<div class="tfd-who">
    <img src="${championIconUrl(r.championId)}" alt="">
    <div><div class="nm">${esc(r.championName)}${r.position ? ` (${esc(r.position)})` : ''}</div>
    <div class="pl">${esc(r.playerName)}</div></div>
  </div>`;
}

function renderChart(result, kind) {
  const { rows, useTimeline, diag } = result;
  const title = kind === 'taken' ? t('taken') : t('dealt');
  const range = useTimeline
    ? `${diag.startFrameMin.toFixed(1)} - ${diag.endFrameMin.toFixed(1)} ${t('minutes')}（${t('frameRange')}）`
    : result.useKillEvents
      ? `${result.startMin} - ${result.endMin >= 999 ? t('endWord') : result.endMin} ${t('minutes')}（${t('killRange')}）`
      : t('fullGame');
  lastResult = { rows, kind, title: `${title} · ${range}`, diag, result };
  const chart = panel.querySelector('.tfd-chart');
  const labels = VIEW_LABELS[currentLang] || VIEW_LABELS.en;

  if (currentView === 'ping') {
    const max = Math.max(1, ...rows.flatMap(r => r.pingBreakdown.map(x => x.count)));
    chart.innerHTML = `
      <h2>${esc(labels.ping)} <span style="font-size:14px;color:#a09b8c">${esc(t('fullGame'))}</span></h2>
      ${tabsHtml()}
      ${rows.map(r => `
        <div class="tfd-player team${r.teamId}">
          ${whoHtml(r)}
          <div class="tfd-bars">
            ${r.pingBreakdown.map((x, i) => x.count ? `
              <div class="tfd-minibar"><img class="tfd-pingicon" src="${PING_ICONS[x.field] || ''}" alt="" title="${esc(pingLabel(x.field))}">
                <div class="tfd-bar" style="width:${Math.max(1, x.count / max * 78)}%"><i style="background:${PING_COLORS[i]};width:100%"></i><span>${x.count}</span></div>
              </div>` : '').join('') || `<div class="pl">—</div>`}
          </div>
          <div class="tfd-total">Σ ${r.pings}</div>
        </div>`).join('')}`;
    bindTabs(chart, result, kind);
    return;
  }

  if (currentView === 'casts') {
    const spellKeys = ['D', 'F', 'Q', 'W', 'E', 'R'];
    const spellColors = ['#a0522d', '#9a7bff', '#ef9f27', '#7bd88f', '#5383e8', '#e84057'];
    const values = r => [...r.summonerCasts, ...r.casts];
    const max = Math.max(1, ...rows.flatMap(r => values(r)));
    chart.innerHTML = `
      <h2>${esc(labels.casts)} <span style="font-size:14px;color:#a09b8c">${esc(t('fullGame'))}</span></h2>
      ${tabsHtml()}
      ${rows.map(r => `
        <div class="tfd-player team${r.teamId}">
          ${whoHtml(r)}
          <div class="tfd-bars">
            ${values(r).map((v, i) => `
              <div class="tfd-minibar">${r.spellIcons?.[i] ? `<img class="tfd-spellicon" src="${esc(r.spellIcons[i])}" alt="" title="${spellKeys[i]}">` : `<span class="tfd-minilabel tfd-key">${spellKeys[i]}</span>`}
                <div class="tfd-bar" style="width:${Math.max(1, v / max * 82)}%"><i style="background:${spellColors[i]};width:100%"></i><span>${v}</span></div>
              </div>`).join('')}
          </div>
        </div>`).join('')}`;
    bindTabs(chart, result, kind);
    return;
  }

  const keys = kind === 'taken'
    ? [['physicalTaken', '#e84057'], ['magicTaken', '#5383e8'], ['trueTaken', '#ef9f27']]
    : [['physical', '#e84057'], ['magic', '#5383e8'], ['trueDamage', '#ef9f27']];
  const max = Math.max(1, ...rows.flatMap(r => keys.map(([k]) => r.damage[k] || 0)));
  chart.innerHTML = `
    <h2>${esc(title)} <span style="font-size:14px;color:#a09b8c">${esc(range)}</span></h2>
    ${tabsHtml()}
    <div class="tfd-legend"><span class="p">${esc(t('physical'))}</span><span class="m">${esc(t('magic'))}</span><span class="t">${esc(t('trueDmg'))}</span></div>
    ${rows.map(r => `
      <div class="tfd-player team${r.teamId}">
        <div class="tfd-who">
          <img src="${championIconUrl(r.championId)}" alt="">
          <div><div class="nm">${esc(r.championName)}${r.position ? ` (${esc(r.position)})` : ''}</div>
          <div class="pl">${esc(r.playerName)}</div>
          <div class="pl">Ping ${r.pings} · Q ${r.casts[0]} W ${r.casts[1]} E ${r.casts[2]} R ${r.casts[3]}</div></div>
        </div>
        <div class="tfd-bars">
          ${keys.map(([k, color]) => `
            <div class="tfd-bar" style="width:${Math.max(0.5, (r.damage[k] || 0) / max * 92)}%">
              <i style="background:${color};width:100%"></i><span>${r.damage[k] || 0}</span>
            </div>`).join('')}
        </div>
        <div class="tfd-items">${r.items.slice(0, 7).map(id => {
          const url = itemIconUrl(id);
          return url ? `<img src="${esc(url)}" alt="" title="${id}">` : '';
        }).join('')}</div>
      </div>`).join('')}
    <div class="tfd-sub" style="margin-top:8px">${esc(result.itemsReconstructed ? t('itemsAtEnd') : t('itemsFinal'))}；${esc(t('footnote'))}</div>`;
  bindTabs(chart, result, kind);
}
function setStatus(html) {
  const el = panel?.querySelector('.tfd-status');
  if (el) el.innerHTML = html;
}

function parseGameIdInput(raw) {
  // 接受純數字、TW2_123456789、或貼上時夾帶的空白與前綴
  const m = String(raw || '').match(/(\d{5,})/);
  return m ? Number(m[1]) : 0;
}

async function runQuery() {
  const gameId = selectedGameId;
  const startMin = Number(panel.querySelector('#tfd-start').value || 0);
  const endRaw = panel.querySelector('#tfd-end').value;
  const endMin = endRaw === '' ? 999 : Number(endRaw);
  const kind = panel.querySelector('#tfd-kind').value;
  if (!gameId) { setStatus(esc(t('selectFirst'))); return; }
  if (!(endMin > startMin)) { setStatus(esc(t('endAfterStart'))); return; }
  setStatus(`${esc(t('querying'))} gameId=${gameId}`);
  console.log(LOG, '查詢 gameId', gameId);
  try {
    const result = await queryDamage(gameId, startMin, endMin);
    const d = result.diag;
    if (result.useTimeline) {
      setStatus(`<b>${esc(modeLabel(result.game))}</b>（queue ${d.queueId} / ${esc(d.gameMode || '')}）` +
        esc(t('timelineOk', d.source, d.frames, d.damageStatsCount, d.participants,
          d.startFrameMin.toFixed(1), d.endFrameMin.toFixed(1))));
    } else if (result.useKillEvents) {
      setStatus(`<b>${esc(modeLabel(result.game))}</b>（queue ${d.queueId} / ${esc(d.gameMode || '')}）` +
        `此模式 timeline 幀沒有 damageStats，改用擊殺事件明細：區間內 ${d.killUsedEvents} 次擊殺。` +
        `下方是<b>擊殺貢獻傷害</b>（對被擊殺者造成的傷害），不含消耗與未擊殺的傷害，口徑與全場結算不同。` +
        `\nSGP 探針：${esc(JSON.stringify(d.sgp))}`);
    } else {
      setStatus(`<b>${esc(modeLabel(result.game))}</b>（queue ${d.queueId} / ${esc(d.gameMode || '')}）` +
        `timeline 有回來但讀不到 damageStats：HTTP ${d.timelineStatus}、${d.frames} 幀、damageStats ${d.damageStatsCount}/${d.participants}` +
        `；ACS 備援 HTTP ${d.acsStatus}、${d.acsFrames} 幀、damageStats ${d.acsDamageStatsCount}/${d.participants}。` +
        `下方先顯示全場結算。擊殺事件探針：\n${esc(JSON.stringify(d.killInfo, null, 1))}` +
        `\nSGP 探針：\n${esc(JSON.stringify(d.sgp, null, 1))}\n把這段截圖給我。`);
    }
    if (endRaw === '' && result.diag.endFrameMin != null) {
      panel.querySelector('#tfd-end').value = result.diag.endFrameMin.toFixed(1);
    } else if (endRaw === '' && result.game.gameDuration) {
      panel.querySelector('#tfd-end').value = (result.game.gameDuration / 60).toFixed(1);
    }
    renderChart(result, kind);
  } catch (e) {
    console.error(LOG, e);
    setStatus(`${esc(t('queryFailed'))}：${esc(e.message || e)}`);
  }
}

// ---------- PNG 輸出 ----------

function loadImage(url) {
  return new Promise(resolve => {
    if (!url) return resolve(null);
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 3000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}

async function exportPng() {
  if (!lastResult) { setStatus(esc(t('exportFirst'))); return; }
  const { rows, kind, title } = lastResult;
  const labels = VIEW_LABELS[currentLang] || VIEW_LABELS.en;
  const W = 1280;
  const isDamage = currentView === 'damage';
  const entriesOf = (r) => currentView === 'ping'
    ? r.pingBreakdown.filter(x => x.count).map(x => ({
        icon: PING_ICONS[x.field], label: pingLabel(x.field),
        value: x.count, color: PING_COLORS[PING_FIELDS.indexOf(x.field)],
      }))
    : [...r.summonerCasts, ...r.casts].map((v, i) => ({
        icon: r.spellIcons?.[i], label: ['D', 'F', 'Q', 'W', 'E', 'R'][i],
        value: v, color: ['#a0522d', '#9a7bff', '#ef9f27', '#7bd88f', '#5383e8', '#e84057'][i],
      }));
  const rowH = isDamage ? 64
    : Math.max(64, ...rows.map(r => Math.max(1, entriesOf(r).length) * 26 + 16));
  const H = 110 + rows.length * rowH + 20;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#091428'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#cdbe91'; ctx.font = 'bold 26px "Microsoft JhengHei", sans-serif';
  ctx.fillText(isDamage ? title : `${labels[currentView]} · ${t('fullGame')}`, 32, 48);

  const keys = kind === 'taken'
    ? [['physicalTaken', '#e84057'], ['magicTaken', '#5383e8'], ['trueTaken', '#ef9f27']]
    : [['physical', '#e84057'], ['magic', '#5383e8'], ['trueDamage', '#ef9f27']];
  const max = isDamage
    ? Math.max(1, ...rows.flatMap(r => keys.map(([k]) => r.damage[k] || 0)))
    : Math.max(1, ...rows.flatMap(r => entriesOf(r).map(e => e.value)));
  if (isDamage) {
    ctx.font = '15px "Microsoft JhengHei", sans-serif';
    [[t('physical'), '#e84057'], [t('magic'), '#5383e8'], [t('trueDmg'), '#ef9f27']].forEach(([label, color], i) => {
      ctx.fillStyle = color; ctx.fillRect(32 + i * 90, 66, 22, 12);
      ctx.fillStyle = '#a09b8c'; ctx.fillText(label, 60 + i * 90, 77);
    });
  }

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const y = 100 + i * rowH;
    ctx.fillStyle = r.teamId === 200 ? 'rgba(232,64,87,.12)' : 'rgba(83,131,232,.12)';
    ctx.fillRect(16, y, W - 32, rowH - 6);
    const champImg = await loadImage(championIconUrl(r.championId));
    if (champImg) ctx.drawImage(champImg, 28, y + 8, 42, 42);
    ctx.fillStyle = '#f0e6d2'; ctx.font = '17px "Microsoft JhengHei", sans-serif';
    ctx.fillText(`${r.championName}${r.position ? ` (${r.position})` : ''}`, 82, y + 28);
    ctx.fillStyle = '#a09b8c'; ctx.font = '13px "Microsoft JhengHei", sans-serif';
    ctx.fillText(r.playerName || '', 82, y + 48);
    if (isDamage) {
      keys.forEach(([k, color], j) => {
        const value = r.damage[k] || 0;
        const w = Math.max(2, value / max * 620);
        ctx.fillStyle = color;
        ctx.fillRect(300, y + 6 + j * 17, w, 13);
        ctx.fillStyle = '#f0e6d2'; ctx.font = '14px "Microsoft JhengHei", sans-serif';
        ctx.fillText(String(value), 308 + w, y + 17 + j * 17);
      });
      let ix = W - 32 - r.items.length * 34;
      for (const id of r.items) {
        const img = await loadImage(itemIconUrl(id));
        if (img) ctx.drawImage(img, ix, y + 12, 30, 30);
        ix += 34;
      }
    } else {
      const entries = entriesOf(r);
      for (let j = 0; j < entries.length; j++) {
        const e = entries[j];
        const ey = y + 8 + j * 26;
        const img = e.icon ? await loadImage(e.icon) : null;
        if (img) ctx.drawImage(img, 300, ey, 22, 22);
        else {
          ctx.fillStyle = '#f0e6d2'; ctx.font = '14px "Microsoft JhengHei", sans-serif';
          ctx.fillText(e.label, 300, ey + 16);
        }
        const w = Math.max(2, e.value / max * 620);
        ctx.fillStyle = e.color;
        ctx.fillRect(332, ey + 4, w, 14);
        ctx.fillStyle = '#f0e6d2'; ctx.font = '14px "Microsoft JhengHei", sans-serif';
        ctx.fillText(String(e.value), 340 + w, ey + 16);
      }
      if (currentView === 'ping') {
        ctx.fillStyle = '#c8aa6e'; ctx.font = '15px "Microsoft JhengHei", sans-serif';
        ctx.fillText(`Σ ${r.pings}`, W - 90, y + 28);
      }
    }
  }

  const a = document.createElement('a');
  a.download = `teamfight-${currentView}-${lastResult.diag.gameId}.png`;
  a.href = canvas.toDataURL('image/png');
  a.click();
  setStatus('PNG 已輸出（下載資料夾）。');
}

function noteDetailGameId(gameId, via) {
  if (!gameId || gameId === currentDetailGameId) return;
  currentDetailGameId = gameId;
  capturedHeaderSig = detailHeaderSignature();
  console.log(LOG, `偵測到開啟對戰詳情 gameId ${gameId}（via ${via}）標頭`, capturedHeaderSig);
  setTimeout(injectDetailButton, 300);
  setTimeout(injectDetailButton, 1200);
}

function captureGameIdFromUrl(url, via) {
  if (internalQuery || !url) return;
  const m = String(url).match(/\/lol-match-history\/v1\/(?:games|game-timelines)\/(\d+)/);
  if (m) noteDetailGameId(Number(m[1]), via);
}

function installFetchHook() {
  if (window.__tfdFetchHooked) return;
  window.__tfdFetchHooked = true;
  const originalFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      captureGameIdFromUrl(typeof input === 'string' ? input : (input && input.url) || '', 'fetch');
    } catch (e) { /* 攔截失敗不能影響客戶端請求 */ }
    return originalFetch(input, init);
  };
  // 客戶端內部也可能走 XHR，兩條都攔
  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try { captureGameIdFromUrl(url, 'xhr'); } catch (e) { /* ignore */ }
    return originalOpen.call(this, method, url, ...rest);
  };
}

// 把入口按鈕注入對戰詳情頁。錨點用候選容器找，找不到就記錄候選
// class 名供下一版精準錨定，絕不亂塞到聊天或選角介面。
function findDetailContainer() {
  const selectors = [
    '[class*="match-history"]', '[class*="game-details"]',
    '[class*="match-details"]', '[class*="game-detail"]',
    '[class*="end-of-game"]', '[class*="postgame"]', '[class*="post-game"]',
  ];
  const found = [];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width > 400 && r.height > 300) found.push({ el, sel, area: r.width * r.height });
    }
  }
  found.sort((a, b) => a.area - b.area);
  return found[0] || null;
}


function findDetailTabs() {
  // 詳情頁分頁：計分板 / 說明 / 數據 / 圖表。用文字定位，不依賴 class 名。
  let chartTab = null;
  let scoreTab = null;
  const els = document.querySelectorAll('div, span, a, li, button');
  for (const el of els) {
    const text = (el.textContent || '').trim();
    if (text !== '圖表' && text !== '計分板') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 16 || r.width > 220 || r.height < 10 || r.height > 80) continue;
    if (r.top < 40 || r.top > 420) continue;
    // 取面積最小的匹配，避免抓到包住整個分頁列的容器
    if (text === '圖表') {
      if (!chartTab || r.width * r.height < chartTab.area) chartTab = { el, area: r.width * r.height };
    } else if (!scoreTab || r.width * r.height < scoreTab.area) {
      scoreTab = { el, area: r.width * r.height };
    }
  }
  return (chartTab && scoreTab) ? chartTab.el : null;
}

function isDetailPageVisible() {
  const text = document.body?.innerText || '';
  return text.includes('計分板') && text.includes('圖表')
    && (text.includes('隊伍 1') || text.includes('隊伍1'));
}

let entryDebugLogged = false;

// 從「遊戲ID：123456789」tooltip 讀 ID：先掃現有文字，沒有就對複製按鈕觸發 hover
function gameIdFromText() {
  const text = document.body?.innerText || '';
  const m = text.match(/遊戲ID[:：]\s*(\d{6,})/) || text.match(/Game ID[:：]\s*(\d{6,})/i);
  return m ? Number(m[1]) : null;
}
async function gameIdFromTooltip() {
  const direct = gameIdFromText();
  if (direct) return direct;
  // 找含「遊戲ID」字樣的最小元素
  const all = [...document.querySelectorAll('div,span,button,a,li')];
  const candidates = all
    .filter(el => /遊戲ID|Game ID/i.test(el.textContent || ''))
    .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)
    .slice(0, 6);
  console.log(LOG, '遊戲ID 候選元素', candidates.map(el =>
    `${el.tagName}.${el.className} "${(el.textContent || '').trim().slice(0, 60)}"`));
  for (const el of candidates) {
    for (const target of [el, el.parentElement, el.parentElement?.parentElement]) {
      if (!target) continue;
      for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
      }
    }
    await new Promise(r => setTimeout(r, 400));
    const found = gameIdFromText();
    if (found) {
      console.log(LOG, '從遊戲ID tooltip 讀到', found);
      return found;
    }
  }
  // 第二條路：點複製按鈕後讀剪貼簿
  for (const el of candidates.slice(0, 3)) {
    try {
      (el.parentElement || el).click();
      await new Promise(r => setTimeout(r, 300));
      const clip = await navigator.clipboard.readText();
      const m = String(clip || '').match(/(\d{6,})/);
      if (m) {
        console.log(LOG, '從剪貼簿讀到遊戲ID', m[1]);
        return Number(m[1]);
      }
      console.log(LOG, '剪貼簿內容不是遊戲ID', String(clip || '').slice(0, 40));
    } catch (e) {
      console.warn(LOG, '剪貼簿讀取失敗', e.message || e);
      break;
    }
  }
  const text = document.body?.innerText || '';
  const idx = text.indexOf('遊戲ID');
  console.warn(LOG, 'tooltip 讀不到遊戲ID，標頭附近文字',
    idx >= 0 ? text.slice(Math.max(0, idx - 40), idx + 80) : '(頁面無遊戲ID字樣)');
  return null;
}
async function identifyGameFromPage() {
  // 0) 最可靠：遊戲ID tooltip
  const fromTooltip = await gameIdFromTooltip();
  if (fromTooltip) return fromTooltip;
  // 1) 先掃 DOM 屬性：遊戲ID 複製按鈕附近可能帶著 id
  try {
    const els = document.querySelectorAll('[title], [aria-label], [data-game-id], [data-id]');
    for (const el of els) {
      const attrs = [el.getAttribute('title'), el.getAttribute('aria-label'),
        el.getAttribute('data-game-id'), el.getAttribute('data-id')].filter(Boolean).join(' ');
      const m = attrs.match(/(?:TW2_|gameId[:=\s]*)?(\d{8,10})/i);
      if (m && /遊戲|game/i.test(attrs)) {
        console.log(LOG, '從 DOM 屬性認出 gameId', m[1]);
        return Number(m[1]);
      }
    }
  } catch (e) { /* ignore */ }

  // 2) 用詳情頁標頭的日期時間 + 模式對照最近對局（每次都重新讀取，避免列表過期）
  const text = document.body?.innerText || '';
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const headerLine = lines.find(l => /\d{4}\/(\d{1,2})\/(\d{1,2})/.test(l) && /\d{1,2}:\d{2}/.test(l))
    || lines.find(l => /\d{4}\/(\d{1,2})\/(\d{1,2})/.test(l)) || '';
  const dateMatch = headerLine.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  const timeMatch = headerLine.match(/(\d{1,2}):(\d{2})/)
    || text.match(/(\d{1,2}):(\d{2})/);
  if (!dateMatch || !timeMatch) {
    console.warn(LOG, '標頭找不到日期時間', headerLine);
    return null;
  }
  const target = new Date(
    Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]),
    Number(timeMatch[1]), Number(timeMatch[2])).getTime();
  try {
    const { ok, data } = await fetchJson(
      '/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=49');
    if (ok) recentGames = normalizeGames(data);
  } catch (e) { /* 用既有列表 */ }
  const isMayhem = text.includes('大混亂') || /mayhem/i.test(text);
  let best = null;
  for (const g of recentGames) {
    if (isMayhem && !(g.queueId === 2400 || g.gameMode === 'KIWI')) continue;
    const creation = g.gameCreation || g.gameStartTimestamp || 0;
    const durationMs = (g.gameDuration || 0) * 1000;
    const diff = Math.min(
      Math.abs(creation - target),
      durationMs ? Math.abs(creation + durationMs - target) : Infinity);
    if (!best || diff < best.diff) best = { game: g, diff };
  }
  console.log(LOG, '認場對照', {
    headerLine, target: new Date(target).toISOString(),
    bestGameId: best?.game?.gameId, bestDiffMin: best ? +(best.diff / 60000).toFixed(2) : null,
    candidates: recentGames.length,
  });
  // 標頭時間可能是開局或結算時間，容許 5 分鐘誤差
  if (best && best.diff < 5 * 60000) return best.game.gameId;
  return null;
}
function detailHeaderSignature() {
  const text = document.body?.innerText || '';
  const line = text.split('\n').map(l => l.trim())
    .find(l => /\d{4}\/(\d{1,2})\/(\d{1,2})/.test(l) && /\d{1,2}:\d{2}/.test(l));
  return line || '';
}

function injectDetailButton() {
  const sig = detailHeaderSignature();
  if (sig && sig !== lastDetailHeader) {
    if (lastDetailHeader) {
      console.log(LOG, '詳情頁切換，清掉舊 gameId', currentDetailGameId, '->', sig);
      currentDetailGameId = null;
    }
    lastDetailHeader = sig;
  }
  if (!document.body) return;
  if (['ChampSelect', 'GameStart', 'InProgress', 'Reconnect'].includes(currentPhase)) {
    if (detailButton) detailButton.style.display = 'none';
    return;
  }
  ensureStyle();
  if (!isDetailPageVisible()) {
    if (detailButton) detailButton.style.display = 'none';
    return;
  }
  if (!detailButton) {
    detailButton = document.createElement('button');
    detailButton.type = 'button';
    detailButton.className = 'tfd-detail-entry';
    detailButton.innerHTML = `${esc(t('title'))}<span>${esc(t('entrySub'))}</span>`;
    detailButton.onclick = async () => {
      // 每次點擊都強制重新認場，新 gameId 覆蓋舊的；認不到就清空，不拿舊場頂替
      selectedGameId = null;
      const sigNow = detailHeaderSignature();
      const identified = await identifyGameFromPage();
      const capturedValid = currentDetailGameId && capturedHeaderSig && capturedHeaderSig === sigNow
        ? currentDetailGameId : null;
      const gameId = identified || capturedValid;
      console.log(LOG, '入口點擊認場', {
        header: sigNow, identified, captured: currentDetailGameId,
        capturedHeader: capturedHeaderSig, chosen: gameId,
      });
      if (gameId) openForGame(gameId);
      else {
        if (!panel) buildPanel();
        panel.style.display = 'block';
        panel.querySelector('.tfd-chart').innerHTML = '';
        setStatus(esc(t('identifyFail')));
      }
    };
    console.log(LOG, '入口按鈕已顯示（詳情頁右側空地）');
  }
  if (detailButton.parentElement !== document.body) document.body.appendChild(detailButton);
  detailButton.style.display = 'block';
}

async function openForGame(gameId) {
  if (!panel) buildPanel();
  panel.style.display = 'block';
  selectedGameId = gameId;
  currentDetailGameId = gameId;
  console.log(LOG, '切換查詢場次 gameId', gameId);
  panel.querySelector('#tfd-start').value = '0';
  panel.querySelector('#tfd-end').value = '';
  setStatus(esc(t('queryingMatch', gameId)));
  await runQuery();
}

// ---------- 面板開關 ----------

function buildPanel() {
  ensureStyle();
  panel = document.createElement('div');
  panel.className = 'tfd-panel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <div class="tfd-row" style="justify-content:space-between">
      <h2>${esc(t('title'))} <span style="font-size:12px;color:#a09b8c">v${VERSION}</span></h2>
      <span>
        <select id="tfd-lang" style="background:#010a13;color:#f0e6d2;border:1px solid #463714;padding:6px">
          <option value="zh-TW">繁體中文</option>
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
          <option value="ja">日本語</option>
          <option value="ko">한국어</option>
        </select>
        <button type="button" id="tfd-close">${esc(t('close'))}</button>
      </span>
    </div>
    <div class="tfd-sub">${esc(t('subtitle'))}</div>
    <div class="tfd-row">
      <label>${esc(t('start'))}<input id="tfd-start" type="number" step="0.5" min="0" value="0"></label>
      <label>${esc(t('end'))}<input id="tfd-end" type="number" step="0.5" min="0" value="1"></label>
      <select id="tfd-kind" style="background:#010a13;color:#f0e6d2;border:1px solid #463714;padding:6px">
        <option value="dealt">${esc(t('dealt'))}</option>
        <option value="taken">${esc(t('taken'))}</option>
      </select>
      <button type="button" id="tfd-query">${esc(t('query'))}</button>
      <button type="button" id="tfd-export">${esc(t('exportPng'))}</button>
    </div>
    <div class="tfd-status"></div>
    <div class="tfd-chart"></div>`;
  document.body.appendChild(panel);
  panel.querySelector('#tfd-close').onclick = () => { panel.style.display = 'none'; };
  const langSelect = panel.querySelector('#tfd-lang');
  langSelect.value = currentLang;
  langSelect.onchange = () => {
    currentLang = langSelect.value;
    try { localStorage.setItem('tfd-lang', currentLang); } catch (e) { /* ignore */ }
    if (detailButton) detailButton.innerHTML = `${esc(t('title'))}<span>${esc(t('entrySub'))}</span>`;
    const wasOpen = panel.style.display !== 'none';
    panel.remove();
    panel = null;
    buildPanel();
    if (wasOpen) panel.style.display = 'block';
  };
  panel.querySelector('#tfd-query').onclick = runQuery;
  panel.querySelector('#tfd-export').onclick = exportPng;
}

async function togglePanel() {
  if (!panel) buildPanel();
  const opening = panel.style.display === 'none';
  panel.style.display = opening ? 'block' : 'none';
  if (opening && !selectedGameId) {
    const gameId = await identifyGameFromPage() || currentDetailGameId;
    if (gameId) {
      selectedGameId = gameId;
    } else {
      try {
        await loadRecentGames();
        selectedGameId = recentGames[0]?.gameId || null;
      } catch (e) { /* ignore */ }
    }
    if (selectedGameId) runQuery();
  }
}


export function init(context) {
  // 先註冊 socket 監聽，按鈕建立失敗不能連帶中斷它
  try {
    context.socket.observe('/lol-gameflow/v1/gameflow-phase', (message) => {
      currentPhase = message.data;
      const hide = ['ChampSelect', 'GameStart', 'InProgress', 'Reconnect'].includes(currentPhase);
      if (hide) {
        if (panel) panel.style.display = 'none';
        if (detailButton) detailButton.style.display = 'none';
      }
    });
  } catch (e) {
    console.error(LOG, 'socket observe 失敗', e);
  }
}

export function load() {
  console.log(LOG, `loaded v${VERSION}（入口在對戰詳情頁，或 Ctrl+Shift+D）`);
  // 快捷鍵最先註冊，後面任何一步出錯都不影響它
  window.addEventListener('keydown', (e) => {
    const isD = e.code === 'KeyD' || (e.key && e.key.toLowerCase() === 'd');
    if (e.ctrlKey && e.shiftKey && isD) {
      e.preventDefault();
      console.log(LOG, 'Ctrl+Shift+D 觸發');
      try {
        if (currentDetailGameId && (!panel || panel.style.display === 'none')) {
          openForGame(currentDetailGameId);
        } else {
          togglePanel();
        }
      } catch (err) { console.error(LOG, '面板開啟失敗', err); }
    }
  });
  installFetchHook();
  detectClientLocale().catch(() => {});
  // 詳情頁可能被客戶端重繪：定時確認入口按鈕還在
  setInterval(() => {
    try { injectDetailButton(); } catch (e) { console.error(LOG, '入口按鈕注入失敗', e); }
  }, 1500);
}

