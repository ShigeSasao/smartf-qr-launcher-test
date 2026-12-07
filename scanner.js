'use strict';

const testFingerprint = 'd9a0f0de61c53d5c7e89a4ab783bf266ba472e1fecf1ddc42702ccf6e4f76a90';
const settingsKey = 'smartf-qr-pages-test-endpoint-v1';
const detailPattern = /^[0-9]{1,20}$/;
const batchLimit = 20;

async function validateEndpoint(value, cryptoApi = globalThis.crypto) {
  const endpoint = new URL(String(value).trim());
  const pages = endpoint.searchParams.getAll('page');
  if (endpoint.origin !== 'https://script.google.com' || endpoint.username ||
      endpoint.password || endpoint.hash || !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint.pathname) ||
      (pages.length && (pages.length !== 1 || pages[0] !== 'mobile')) ||
      [...endpoint.searchParams.keys()].some(key => key !== 'page')) {
    throw new Error('明細が付いていないスマホ版TESTのURLを入力してください。');
  }
  endpoint.search = '';
  const bytes = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(endpoint.href));
  const fingerprint = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  if (fingerprint !== testFingerprint) throw new Error('登録済みのSmartF TESTと一致しません。');
  return endpoint.href;
}

function readDetail(payload, testEndpoint) {
  const raw = String(payload ?? '').trim();
  if (detailPattern.test(raw)) return raw;
  if (raw.length > 500) return null;
  try {
    const source = new URL(raw);
    const trusted = new URL(testEndpoint);
    if (source.origin !== trusted.origin || source.pathname !== trusted.pathname ||
        source.username || source.password || source.hash) return null;
    const modes = source.searchParams.getAll('page');
    const ids = source.searchParams.getAll('id');
    return modes.length === 1 && modes[0] === 'mobile' &&
      ids.length === 1 && detailPattern.test(ids[0]) ? ids[0] : null;
  } catch {
    return null;
  }
}

function handoff(ids, testEndpoint) {
  if (!Array.isArray(ids) || !ids.length || ids.length > batchLimit ||
      new Set(ids).size !== ids.length || !ids.every(id => typeof id === 'string' && detailPattern.test(id))) {
    throw new Error('明細を確認してください。');
  }
  const target = new URL(testEndpoint);
  target.searchParams.set('page', 'mobile');
  if (ids.length === 1) target.searchParams.set('id', ids[0]);
  else target.hash = new URLSearchParams({ qrBatch: ids.join(',') }).toString();
  return target.href;
}

function scanRegion(width, height, centered) {
  const cropWidth = centered ? Math.round(width * 0.6) : width;
  const cropHeight = centered ? Math.round(height * 0.6) : height;
  const limit = centered ? 1152 : 800;
  const scale = Math.min(1, limit / Math.max(cropWidth, cropHeight));
  return {
    x: Math.floor((width - cropWidth) / 2),
    y: Math.floor((height - cropHeight) / 2),
    cropWidth,
    cropHeight,
    width: Math.max(1, Math.round(cropWidth * scale)),
    height: Math.max(1, Math.round(cropHeight * scale)),
  };
}

function setup() {
  const byId = id => document.getElementById(id);
  const video = byId('video');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const ids = new Set();
  let stream = null;
  let generation = 0;
  let timer = 0;
  let feedbackTimer = 0;
  let opening = false;
  let previousPayload = '';
  let tryCenter = false;
  let audio = null;
  let testEndpoint = '';
  const status = value => { byId('status').textContent = value; };

  function render() {
    const count = byId('count');
    count.textContent = (ids.size ? '✓ ' : '') + '読取済み ' + ids.size + '件';
    count.classList.toggle('has-reads', ids.size > 0);
    if (!ids.size) clearFeedback();
    byId('transfer').disabled = byId('clear').disabled = ids.size === 0;
    byId('rows').replaceChildren(...Array.from(ids, id => {
      const row = document.createElement('li');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'secondary';
      remove.textContent = '削除';
      remove.setAttribute('aria-label', '明細 ' + id + ' を削除');
      remove.onclick = () => {
        ids.delete(id);
        render();
        status('選択を更新しました。');
      };
      row.append('明細ID ' + id, remove);
      return row;
    }));
  }

  function clearFeedback() {
    clearTimeout(feedbackTimer);
    video.classList.remove('scan-success');
  }

  function signal() {
    clearFeedback();
    video.classList.add('scan-success');
    feedbackTimer = setTimeout(clearFeedback, 650);
    try {
      navigator.vibrate?.(45);
      if (audio?.state !== 'running') return;
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.frequency.value = 760;
      gain.gain.value = 0.07;
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start();
      oscillator.stop(audio.currentTime + 0.09);
    } catch {}
  }

  function stop() {
    generation += 1;
    clearTimeout(timer);
    clearFeedback();
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    opening = false;
    previousPayload = '';
    tryCenter = false;
    video.srcObject = null;
    video.hidden = true;
    byId('camera').disabled = !testEndpoint;
    byId('camera').textContent = 'カメラ開始';
  }

  function scan(epoch) {
    if (epoch !== generation || !stream) return;
    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      // Alternate the full view with a higher-detail crop for small printed QR codes.
      const region = scanRegion(video.videoWidth, video.videoHeight, tryCenter);
      if (canvas.width !== region.width) canvas.width = region.width;
      if (canvas.height !== region.height) canvas.height = region.height;
      context.drawImage(video, region.x, region.y, region.cropWidth, region.cropHeight,
        0, 0, region.width, region.height);
      const pixels = context.getImageData(0, 0, region.width, region.height);
      const raw = window.jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' })?.data;
      tryCenter = !tryCenter && !raw;
      if (raw && raw !== previousPayload) {
        const id = readDetail(raw, testEndpoint);
        if (!id) status('TEST用の作業指示書QRを読み取ってください。');
        else if (ids.has(id)) status('この明細は読取済みです。');
        else if (ids.size >= batchLimit) status('一度に読み取れるのは20件までです。');
        else {
          ids.add(id);
          render();
          signal();
          status('読み取り成功。次のQRをかざせます。');
        }
      }
      previousPayload = raw || '';
    }
    timer = setTimeout(() => {
      try { scan(epoch); } catch {
        stop();
        status('読み取りを続けられませんでした。カメラを開き直してください。');
      }
    }, 115);
  }

  const settings = byId('settings');
  const endpointField = byId('endpoint');
  const setupStatus = byId('setup-status');
  async function connect(value, remember) {
    try {
      testEndpoint = await validateEndpoint(value);
      if (remember) {
        try { localStorage.setItem(settingsKey, testEndpoint); }
        catch { setupStatus.textContent = 'このブラウザでは設定を保持できません。'; }
      }
      byId('camera').disabled = false;
      endpointField.value = testEndpoint + '?page=mobile';
      settings.open = false;
      status('TESTに接続できます。カメラを開始してください。');
    } catch (error) {
      setupStatus.textContent = error.message || 'TESTのURLを確認してください。';
    }
  }
  byId('endpoint-form').onsubmit = event => {
    event.preventDefault();
    setupStatus.textContent = '';
    void connect(endpointField.value, true);
  };
  try {
    const stored = localStorage.getItem(settingsKey);
    if (stored) void connect(stored, false);
  } catch {}

  byId('camera').onclick = async () => {
    if (stream) {
      stop();
      status('カメラを停止しました。');
      return;
    }
    if (opening || !testEndpoint) return;
    if (!navigator.mediaDevices?.getUserMedia || !context || typeof window.jsQR !== 'function') {
      status('カメラを利用できません。HTTPSの専用画面をブラウザで開いてください。');
      return;
    }
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (Audio) {
        audio ??= new Audio();
        audio.resume().catch(() => {});
      }
    } catch {}
    const epoch = ++generation;
    opening = true;
    byId('camera').disabled = true;
    status('カメラを開いています…');
    try {
      const opened = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }
      });
      if (epoch !== generation) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }
      stream = opened;
      video.srcObject = opened;
      video.hidden = false;
      await video.play();
      if (epoch !== generation) return;
      byId('camera').disabled = false;
      byId('camera').textContent = 'カメラ停止';
      status('作業指示書のQRを映像の中央に合わせてください。');
      scan(epoch);
    } catch {
      if (epoch !== generation) return;
      stop();
      status('カメラを開けませんでした。ブラウザのカメラ許可を確認してください。');
    } finally {
      if (epoch === generation) opening = false;
    }
  };

  byId('clear').onclick = () => { ids.clear(); render(); status('読み取った明細をクリアしました。'); };
  byId('transfer').onclick = () => {
    const destination = handoff([...ids], testEndpoint);
    stop();
    window.location.assign(destination);
  };
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (stream || opening)) {
      stop();
      status('カメラを停止しました。続けるにはカメラを開始してください。');
    }
  });
}

if (typeof document !== 'undefined') setup();
if (typeof module !== 'undefined') module.exports = { validateEndpoint, readDetail, handoff, scanRegion };
