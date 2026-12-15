/* tjm 图片解密（浏览器端）
 *
 * 加密模型：
 *   普通图片   = 只用站点内置密码加密（TJM2 flags=1）→ 自动解密
 *   私密图片   = 内置密码加密后再用文章密码加密一层（叠加）
 *               读者输入文章密码 → 解外层 → 露出内层 → 再用内置密码解开
 *
 * 兼容：只加密了一层自定义密码的旧文件也能解。
 */
(function () {
  'use strict';
  var MAGIC1 = [0x54, 0x4a, 0x4d, 0x31];
  var MAGIC2 = [0x54, 0x4a, 0x4d, 0x32];
  var VERIFY_SALT = new TextEncoder().encode('tjm-verify');
  var VERIFY_ITER = 150000;
  var keyCache = new Map();
  var STORE_KEY = 'tjm-pass';

  function enc(s) { return new TextEncoder().encode(s); }
  function toB64(buf) { var s = ''; var b = new Uint8Array(buf); for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
  function same(a, arr) { for (var i = 0; i < 4; i++) if (a[i] !== arr[i]) return false; return true; }
  function isTjm(u8) { return same(u8, MAGIC1) || same(u8, MAGIC2); }
  function concat(a, b) { var c = new Uint8Array(a.length + b.length); c.set(a, 0); c.set(b, a.length); return c; }

  function defaultPassword() { return window.__TJM_DEFAULT__ || ''; }

  // 新命名是 示例.tjm，名字里没有扩展名，只能从解密后的字节判断类型
  function sniffMime(bytes) {
    var b = bytes;
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
    if (b.length >= 12) {
      var brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      if (/avif|avis/i.test(brand)) return 'image/avif';
      if (/heic|heix|mif1/i.test(brand)) return 'image/heic';
    }
    return 'application/octet-stream';
  }

  function guessMime(src) {
    var m = /\.(png|jpe?g|gif|webp|avif|bmp)\.tjm(\?|$)/i.exec(src);
    if (!m) return 'application/octet-stream';
    var ext = m[1].toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    return 'image/' + ext;
  }

  function deriveKey(password, salt, iterations) {
    var cacheKey = password + '|' + toB64(salt) + '|' + iterations;
    if (keyCache.has(cacheKey)) return keyCache.get(cacheKey);
    var p = crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveKey'])
      .then(function (base) {
        return crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
          base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
      });
    keyCache.set(cacheKey, p);
    return p;
  }

  function verifyPassword(password, verifyB64) {
    if (!verifyB64) return Promise.resolve(true);
    return crypto.subtle.importKey('raw', enc(password), 'PBKDF2', false, ['deriveBits'])
      .then(function (base) {
        return crypto.subtle.deriveBits({ name: 'PBKDF2', salt: VERIFY_SALT, iterations: VERIFY_ITER, hash: 'SHA-256' }, base, 256);
      })
      .then(function (bits) { return toB64(bits) === verifyB64; });
  }

  // 解开一层
  function decryptLayer(buf, password) {
    var u8 = new Uint8Array(buf);
    if (u8.length < 56) return Promise.reject(new Error('文件不完整'));
    var iterations, salt, nonce, data, tag;
    if (same(u8, MAGIC1)) {
      iterations = new DataView(u8.buffer).getUint32(4, false);
      salt = u8.slice(8, 24); nonce = u8.slice(24, 36);
      data = u8.slice(36, u8.length - 16); tag = u8.slice(u8.length - 16);
    } else if (same(u8, MAGIC2)) {
      iterations = new DataView(u8.buffer).getUint32(5, false);
      salt = u8.slice(9, 25); nonce = u8.slice(25, 37);
      data = u8.slice(37, u8.length - 16); tag = u8.slice(u8.length - 16);
    } else {
      return Promise.reject(new Error('不是 tjm 文件'));
    }
    return deriveKey(password, salt, iterations).then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, concat(data, tag));
    }).then(function (plain) { return new Uint8Array(plain); });
  }

  function applyPlain(img, bytes) {
    var blob = new Blob([bytes], { type: sniffMime(bytes) || guessMime(img.getAttribute('data-tjm-src')) });
    img.src = URL.createObjectURL(blob);
    img.classList.add('tjm-ready');
    var fig = img.closest('.tjm-figure');
    if (fig) { fig.classList.remove('tjm-pending'); fig.classList.remove('tjm-locked'); fig.classList.add('tjm-revealed'); }
  }

  function markLocked(img) {
    var fig = img.closest('.tjm-figure');
    if (fig) { fig.classList.remove('tjm-pending'); fig.classList.add('tjm-locked'); }
  }

  function fetchBuf(img) {
    if (img.__tjmBuf) return Promise.resolve(img.__tjmBuf);
    return fetch(img.getAttribute('data-tjm-src'), { cache: 'force-cache', credentials: 'omit' })
      .then(function (res) {
        if (!res.ok) throw new Error('下载失败（HTTP ' + res.status + '）');
        return res.arrayBuffer();
      })
      .then(function (buf) { img.__tjmBuf = buf; return buf; });
  }

  function setMsg(lock, text, kind) {
    var el = lock.querySelector('.tjm-msg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'tjm-msg' + (kind ? ' ' + kind : '');
  }

  function allImages() { return [].slice.call(document.querySelectorAll('img[data-tjm-src]')); }
  function pendingImages() { return allImages().filter(function (i) { return i.__tjmNeedPass && !i.classList.contains('tjm-ready'); }); }

  // 先用内置密码试；失败则标记为需要文章密码
  function tryBuiltin(img) {
    var builtin = defaultPassword();
    return fetchBuf(img).then(function (buf) {
      if (!builtin) { img.__tjmNeedPass = true; markLocked(img); return; }
      return decryptLayer(buf, builtin)
        .then(function (plain) { applyPlain(img, plain); })
        .catch(function () { img.__tjmNeedPass = true; markLocked(img); });
    }).catch(function (e) { img.__tjmNeedPass = true; img.__tjmError = e.message; markLocked(img); });
  }

  // 用文章密码解锁：先解外层；如果里面还是 tjm，就再用内置密码解内层
  function unlockOne(img, password) {
    var builtin = defaultPassword();
    return fetchBuf(img).then(function (buf) {
      return decryptLayer(buf, password).then(function (outer) {
        if (isTjm(outer)) {
          if (!builtin) throw new Error('缺少站点内置密码');
          return decryptLayer(outer, builtin).then(function (plain) { applyPlain(img, plain); });
        }
        applyPlain(img, outer);
      });
    });
  }

  function unlock(lock, password) {
    var imgs = pendingImages();
    var btn = lock.querySelector('.tjm-unlock');
    if (btn) { btn.disabled = true; btn.textContent = '解密中…'; }
    setMsg(lock, '正在校验密码…');
    return verifyPassword(password, lock.getAttribute('data-tjm-verify') || '')
      .then(function (ok) {
        if (!ok) throw new Error('密码不对');
        var done = 0;
        return imgs.reduce(function (chain, img) {
          return chain.then(function () {
            return unlockOne(img, password).then(function () {
              done++;
              setMsg(lock, '解密中 ' + done + '/' + imgs.length + '…');
            });
          });
        }, Promise.resolve()).then(function () {
          try { sessionStorage.setItem(STORE_KEY, password); } catch (e) {}
          setMsg(lock, '已解锁 ' + imgs.length + ' 张图片', 'ok');
          lock.hidden = true;
        });
      })
      .catch(function (e) {
        setMsg(lock, e.message || '解密失败', 'err');
        if (btn) { btn.disabled = false; btn.textContent = '解锁图片'; }
        throw e;
      });
  }

  function scan() {
    var lock = document.querySelector('.tjm-lock');
    if (!lock || lock.__tjmReady) return;
    lock.__tjmReady = true;

    var imgs = allImages().filter(function (img) { return !img.__tjmScanned; });
    if (!imgs.length) return;

    imgs.forEach(function (img) { img.__tjmScanned = true; tryBuiltin(img); });

    var check = setInterval(function () {
      var waiting = imgs.filter(function (i) { return !i.classList.contains('tjm-ready') && !i.__tjmNeedPass && !i.__tjmError; });
      if (waiting.length) return;
      clearInterval(check);

      var need = pendingImages();
      if (!need.length) { lock.hidden = true; return; }
      lock.hidden = false;
      lock.querySelector('.tjm-lock-title').textContent = '本文有 ' + need.length + ' 张加密图片';

      var btn = lock.querySelector('.tjm-unlock');
      var input = lock.querySelector('.tjm-pass');
      if (btn && !btn.__tjmBound) {
        btn.__tjmBound = true;
        btn.addEventListener('click', function () { unlock(lock, (input && input.value) || '').catch(function () {}); });
        if (input) input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); unlock(lock, input.value).catch(function () {}); }
        });
      }

      var saved = '';
      try { saved = sessionStorage.getItem(STORE_KEY) || ''; } catch (e) {}
      if (saved) {
        unlock(lock, saved).catch(function () { try { sessionStorage.removeItem(STORE_KEY); } catch (e) {} });
      } else {
        setMsg(lock, '输入密码后解锁本文图片');
      }
    }, 120);
  }

  var timer = null;
  function schedule() { clearTimeout(timer); timer = setTimeout(scan, 120); }

  ['swup:page:view', 'swup:content:replace', 'swup:visit:end', 'pjax:complete'].forEach(function (ev) {
    document.addEventListener(ev, schedule);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();
  window.addEventListener('load', schedule);

  if (window.MutationObserver) {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  }
})();
