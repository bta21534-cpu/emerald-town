const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const { randomInt } = require('node:crypto');

const APP_ID = process.env.FIREBASE_APP_ID || 'emerald-town-50f';
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'emerald-town-2f632';
const STAKE = 10000;
const CHOICES = ['가위', '바위', '보'];

function getAdminApp() {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON 환경 변수가 설정되지 않았습니다.');
  const serviceAccount = JSON.parse(raw);
  serviceAccount.private_key = String(serviceAccount.private_key || '').replace(/\\n/g, '\n');
  return initializeApp({ credential: cert(serviceAccount), projectId: PROJECT_ID });
}

function winnerOf(a, b) {
  if (a === b) return 0;
  if ((a === '가위' && b === '보') || (a === '바위' && b === '가위') || (a === '보' && b === '바위')) return 1;
  return -1;
}

function playThreeRounds() {
  const rounds = [];
  let callerWins = 0;
  let targetWins = 0;
  for (let i = 0; i < 3; i++) {
    const caller = CHOICES[randomInt(0, CHOICES.length)];
    const target = CHOICES[randomInt(0, CHOICES.length)];
    const result = winnerOf(caller, target);
    if (result === 1) callerWins++;
    if (result === -1) targetWins++;
    rounds.push({ caller, target, winner: result === 1 ? '나' : result === -1 ? '상대' : '무승부' });
  }
  return { rounds, callerWins, targetWins };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST 요청만 허용됩니다.' });

  try {
    const authorization = String(req.headers.authorization || '');
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!token) return res.status(401).json({ error: '로그인 인증이 필요합니다.' });

    const app = getAdminApp();
    const decoded = await getAuth(app).verifyIdToken(token);
    const { callerNickname, targetNickname, requestId } = req.body || {};
    if (typeof callerNickname !== 'string' || typeof targetNickname !== 'string' ||
        !callerNickname.trim() || !targetNickname.trim() || callerNickname.trim() === targetNickname.trim()) {
      return res.status(400).json({ error: '대결 회원을 올바르게 선택해 주세요.' });
    }
    if (typeof requestId !== 'string' || !/^rps_[a-zA-Z0-9_-]{8,80}$/.test(requestId)) {
      return res.status(400).json({ error: '대결 요청 번호가 올바르지 않습니다.' });
    }

    const firestore = getFirestore(app);
    const root = firestore.collection('artifacts').doc(APP_ID).collection('public').doc('data');
    const callerRef = root.collection('players').doc(encodeURIComponent(callerNickname.trim()));
    const targetRef = root.collection('players').doc(encodeURIComponent(targetNickname.trim()));
    const matchRef = root.collection('rps_matches').doc(requestId);
    const directoryCallerRef = root.collection('member_directory').doc(encodeURIComponent(callerNickname.trim()));
    const game = playThreeRounds();

    const result = await firestore.runTransaction(async transaction => {
      const priorMatch = await transaction.get(matchRef);
      if (priorMatch.exists) return priorMatch.data().result;

      const callerSnap = await transaction.get(callerRef);
      const targetSnap = await transaction.get(targetRef);
      if (!callerSnap.exists || !targetSnap.exists) throw new Error('회원 데이터를 찾을 수 없습니다.');
      const caller = callerSnap.data();
      const target = targetSnap.data();

      if (caller.ownerUid !== decoded.uid || caller.authEmail !== decoded.email) {
        throw new Error('본인 계정 인증 정보가 일치하지 않습니다.');
      }
      if (!target.ownerUid || target.nickname !== targetNickname.trim()) {
        throw new Error('상대 회원 계정을 확인할 수 없습니다.');
      }
      const callerGoldBefore = Math.max(0, Number(caller.gold) || 0);
      const targetGoldBefore = Math.max(0, Number(target.gold) || 0);
      if (callerGoldBefore < STAKE || targetGoldBefore < STAKE) {
        throw new Error('두 회원 모두 10,000원 이상 보유해야 대결할 수 있습니다.');
      }
      if (game.callerWins === game.targetWins) {
        throw new Error('3판 결과가 동점입니다. 다시 대결해 주세요.');
      }

      const callerWon = game.callerWins > game.targetWins;
      const callerGold = callerGoldBefore + (callerWon ? STAKE : -STAKE);
      const targetGold = targetGoldBefore + (callerWon ? -STAKE : STAKE);
      const callerOldStats = caller.stats || {};
      const targetOldStats = target.stats || {};
      const callerStats = {
        ...callerOldStats,
        gamesPlayed: (Number(callerOldStats.gamesPlayed) || 0) + 1,
        gamesWon: (Number(callerOldStats.gamesWon) || 0) + (callerWon ? 1 : 0),
        gameScore: (Number(callerOldStats.gameScore) || 0) + (callerWon ? 100 : 0),
        rpsGamesPlayed: (Number(callerOldStats.rpsGamesPlayed) || 0) + 1,
        rpsGamesWon: (Number(callerOldStats.rpsGamesWon) || 0) + (callerWon ? 1 : 0)
      };
      const targetStats = {
        ...targetOldStats,
        gamesPlayed: (Number(targetOldStats.gamesPlayed) || 0) + 1,
        gamesWon: (Number(targetOldStats.gamesWon) || 0) + (callerWon ? 0 : 1),
        gameScore: (Number(targetOldStats.gameScore) || 0) + (callerWon ? 0 : 100),
        rpsGamesPlayed: (Number(targetOldStats.rpsGamesPlayed) || 0) + 1,
        rpsGamesWon: (Number(targetOldStats.rpsGamesWon) || 0) + (callerWon ? 0 : 1)
      };
      const winnerNickname = callerWon ? caller.nickname : target.nickname;
      const loserNickname = callerWon ? target.nickname : caller.nickname;
      const payload = {
        callerNickname: caller.nickname,
        targetNickname: target.nickname,
        winnerNickname,
        loserNickname,
        amount: STAKE,
        rounds: game.rounds,
        callerWins: game.callerWins,
        targetWins: game.targetWins,
        callerGold,
        targetGold,
        callerStats,
        targetStats,
        settledAt: Date.now()
      };

      transaction.update(callerRef, { gold: callerGold, stats: callerStats });
      transaction.update(targetRef, { gold: targetGold, stats: targetStats });
      const directoryTargetRef = root.collection('member_directory').doc(encodeURIComponent(target.nickname));
      transaction.set(directoryTargetRef, {
        ownerUid: target.ownerUid,
        nickname: target.nickname,
        profilePhoto: typeof target.profilePhoto === 'string' ? target.profilePhoto : '',
        gamesPlayed: targetStats.gamesPlayed,
        gamesWon: targetStats.gamesWon,
        updatedAt: Date.now()
      }, { merge: true });
      transaction.set(directoryCallerRef, {
        ownerUid: decoded.uid,
        nickname: caller.nickname,
        profilePhoto: typeof caller.profilePhoto === 'string' ? caller.profilePhoto : '',
        gamesPlayed: callerStats.gamesPlayed,
        gamesWon: callerStats.gamesWon,
        updatedAt: Date.now()
      }, { merge: true });
      transaction.create(matchRef, { result: payload, createdAt: Date.now() });
      return payload;
    });

    // Rebuild the public game board from server-side player records; private balances are never published.
    const allPlayers = await root.collection('players').get();
    const ranked = allPlayers.docs.map(d => d.data()).filter(p => p && p.nickname)
      .sort((a,b) => (Number(b.stats?.gameScore)||0) - (Number(a.stats?.gameScore)||0))
      .map((p,i) => ({
        rank:i+1,
        nickname:p.nickname,
        winRate:Number(p.stats?.gamesPlayed)>0 ? Math.round((Number(p.stats?.gamesWon)||0)/Number(p.stats.gamesPlayed)*100) : 0
      }));
    await root.collection('public_boards').doc('game').set({ items:ranked, updatedAt:Date.now() });

    return res.status(200).json(result);
  } catch (error) {
    const message = error?.message || '대결 처리 중 서버 오류가 발생했습니다.';
    const status = /인증|로그인|본인 계정/.test(message) ? 401 :
      /요청 번호|선택/.test(message) ? 400 :
      /FIREBASE_SERVICE_ACCOUNT_JSON/.test(message) ? 503 : 409;
    return res.status(status).json({ error: message });
  }
};
