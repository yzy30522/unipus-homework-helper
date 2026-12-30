// ==UserScript==
// @name         U校园作业页结构探针（诊断用）
// @namespace    https://github.com/yzy30522/unipus-homework-helper
// @version      0.1.1
// @description  采集 U校园AI版 老师作业页的 DOM 结构、按钮与音频源，导出脱敏 JSON 用于排查适配问题
// @homepage     https://github.com/yzy30522/unipus-homework-helper
// @supportURL   https://github.com/yzy30522/unipus-homework-helper/issues
// @license      MIT
// @match        https://uai.unipus.cn/*
// @match        https://ucloud.unipus.cn/*
// @match        https://*.unipus.cn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  var HOST_ID = 'wb-unipus-probe-host';
  if (document.getElementById(HOST_ID)) return;

  var SENSITIVE = /(token|key|secret|auth|sign|ticket|session|stu(no|id|num)|student_?id|phone|mobile|email|idcard)/i;
  var MEDIA_HINT = /\.(mp3|wav|m4a|ogg|aac|mp4|webm|m3u8|ts)(\?|$)|audio|video|media|sound|voice/i;

  function maskUrl(raw) {
    if (!raw || typeof raw !== 'string') return raw || '';
    try {
      var u = new URL(raw, location.href);
      u.hash = '';
      Array.from(u.searchParams.keys()).forEach(function (k) {
        if (SENSITIVE.test(k)) u.searchParams.set(k, '[REDACTED]');
      });
      return u.toString().slice(0, 500);
    } catch (e) {
      return String(raw).slice(0, 500);
    }
  }

  function maskText(s) {
    return String(s || '')
      .replace(/[A-Za-z0-9_-]{24,}/g, '[LONG_STRING]')
      .replace(/\b1[3-9]\d{9}\b/g, '[PHONE]')
      .replace(/[\w.-]+@[\w.-]+\.\w+/g, '[EMAIL]')
      .replace(/\b\d{8,}\b/g, '[ID]');
  }

  function visible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function collectMedia() {
    var elements = [];
    var nodes = document.querySelectorAll('audio, video, source');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      elements.push({
        tag: el.tagName,
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className : '',
        src: maskUrl(el.getAttribute('src') || ''),
        currentSrc: maskUrl(el.currentSrc || ''),
        srcObjectType: el.srcObject ? (el.srcObject.constructor ? el.srcObject.constructor.name : 'object') : '',
        duration: isFinite(el.duration) ? el.duration : null,
        readyState: el.readyState,
        networkState: el.networkState,
        paused: el.paused,
        visible: visible(el),
        error: el.error ? el.error.code : null
      });
    }

    var resources = [];
    try {
      var entries = performance.getEntriesByType('resource') || [];
      for (var j = 0; j < entries.length; j++) {
        var name = entries[j].name || '';
        if (MEDIA_HINT.test(name)) {
          resources.push({
            url: maskUrl(name),
            initiatorType: entries[j].initiatorType || '',
            transferSize: entries[j].transferSize || 0
          });
        }
      }
    } catch (e) {
      resources.push({ error: String(e) });
    }
    return { elements: elements, resources: resources.slice(0, 80) };
  }

  function collectButtons() {
    var out = [];
    var nodes = document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]');
    for (var i = 0; i < nodes.length && out.length < 150; i++) {
      var el = nodes[i];
      if (!visible(el)) continue;
      var text = maskText((el.innerText || el.value || el.getAttribute('aria-label') || '').trim()).slice(0, 60);
      if (!text) continue;
      out.push({
        tag: el.tagName,
        text: text,
        id: el.id || '',
        className: typeof el.className === 'string' ? el.className.slice(0, 160) : ''
      });
    }
    return out;
  }

  function sanitizeTree(root, maxNodes, maxChars) {
    var count = 0;
    var chars = 0;
    function walk(node) {
      if (count >= maxNodes || chars >= maxChars) return '';
      if (node.nodeType === Node.TEXT_NODE) {
        var t = maskText((node.nodeValue || '').trim());
        if (!t) return '';
        t = t.slice(0, 120);
        chars += t.length;
        return t;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      var tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'svg' || tag === 'noscript') return '';
      count++;
      var attrs = [];
      var list = node.attributes || [];
      for (var i = 0; i < list.length && i < 12; i++) {
        var a = list[i];
        if (a.name === 'style' || SENSITIVE.test(a.name)) continue;
        var val = a.value || '';
        if (a.name === 'src' || a.name === 'href') val = maskUrl(val);
        else val = maskText(val).slice(0, 80);
        attrs.push(a.name + '="' + val.replace(/"/g, '&quot;') + '"');
      }
      var open = '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>';
      var inner = '';
      for (var c = 0; c < node.childNodes.length; c++) {
        if (count >= maxNodes || chars >= maxChars) {
          inner += '<!--TRUNCATED-->';
          break;
        }
        inner += walk(node.childNodes[c]);
      }
      var out = open + inner + '</' + tag + '>';
      chars += out.length;
      return out;
    }
    return walk(root);
  }

  function collectPage() {
    var main = document.querySelector('main, #root, #app, .app, body') || document.body;
    return {
      capturedAt: new Date().toISOString(),
      url: maskUrl(location.href),
      title: maskText(document.title || ''),
      frame: window.top === window ? 'top' : 'iframe',
      media: collectMedia(),
      buttons: collectButtons(),
      visibleText: maskText((document.body.innerText || '').slice(0, 20000)),
      sanitizedHtml: sanitizeTree(main, 3500, 250000)
    };
  }

  function downloadFile(name, content) {
    var blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function pickRawMediaUrl(data) {
    var i, m;
    for (i = 0; i < data.media.elements.length; i++) {
      m = data.media.elements[i];
      if (m.currentSrc && !m.currentSrc.startsWith('blob:')) return m.currentSrc;
      if (m.src && !m.src.startsWith('blob:')) return m.src;
    }
    for (i = 0; i < data.media.resources.length; i++) {
      m = data.media.resources[i];
      if (m.url && MEDIA_HINT.test(m.url)) return m.url;
    }
    return '';
  }

  function tryGrabAudio(data, log) {
    var raw = pickRawMediaUrl(data);
    if (!raw) {
      log('未找到可直接请求的音频 URL；可能只有 blob: 或 MSE 加密流。');
      return;
    }
    log('尝试获取音频：' + maskUrl(raw));
    var done = false;
    function saveBlob(blob, via) {
      if (done) return;
      done = true;
      if (!blob || blob.size < 256) {
        log('获取失败或内容过小（via ' + via + '）');
        return;
      }
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'unipus-audio-sample-' + Date.now() + '.bin';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
      log('音频已下载（' + via + '，' + blob.size + ' 字节，' + (blob.type || '类型未知') + '）');
    }
    if (typeof GM_xmlhttpRequest === 'function') {
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url: raw,
          responseType: 'arraybuffer',
          timeout: 20000,
          onload: function (res) {
            saveBlob(new Blob([res.response], { type: res.responseHeaders && /audio\/|video\//i.test(res.responseHeaders) ? 'audio/mpeg' : 'application/octet-stream' }), 'GM_xmlhttpRequest');
          },
          onerror: function () { log('GM_xmlhttpRequest 失败，尝试 fetch…'); fetch(raw).then(function (r) { return r.blob(); }).then(function (b) { saveBlob(b, 'fetch'); }).catch(function (e) { log('fetch 也失败：' + e.message); }); },
          ontimeout: function () { log('音频请求超时'); }
        });
        return;
      } catch (e) {
        log('GM_xmlhttpRequest 异常：' + e.message);
      }
    }
    fetch(raw).then(function (r) { return r.blob(); }).then(function (b) { saveBlob(b, 'fetch'); }).catch(function (e) { log('fetch 失败：' + e.message); });
  }

  var host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.5 system-ui,sans-serif;';
  var shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<style>' +
    '.p{width:320px;background:#fff;color:#1f2937;border:1px solid #d1d5db;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.12);overflow:hidden}' +
    '.h{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:#f3f4f6;font-weight:600;border-bottom:1px solid #e5e7eb}' +
    '.b{padding:10px 12px}' +
    'button{display:block;width:100%;margin:0 0 8px;padding:7px 10px;border:1px solid #d1d5db;border-radius:6px;background:#fff;color:#111827;cursor:pointer;font:inherit;text-align:left}' +
    'button:hover{background:#f9fafb}' +
    '.primary{background:#2563eb;color:#fff;border-color:#2563eb}.primary:hover{background:#1d4ed8}' +
    'pre{white-space:pre-wrap;word-break:break-all;max-height:150px;overflow:auto;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:8px;font-size:11px;margin:0}' +
    '.tip{color:#6b7280;font-size:11px;margin:0 0 10px}' +
    '</style>' +
    '<div class="p"><div class="h"><span>U校园作业页探针 v0.1</span><button id="toggle" style="width:auto;margin:0;padding:2px 8px">收起</button></div>' +
    '<div class="b" id="body"><p class="tip">只读诊断，不修改页面、不提交答案。先打开一道老师作业，再点采集。</p>' +
    '<button class="primary" id="collect">采集当前页并导出 JSON</button>' +
    '<button id="audio">尝试抓取一段听力音频</button>' +
    '<pre id="log">等待操作…</pre></div></div>';
  document.documentElement.appendChild(host);

  var logEl = shadow.getElementById('log');
  var bodyEl = shadow.getElementById('body');
  function log(msg) {
    logEl.textContent = (logEl.textContent === '等待操作…' ? '' : logEl.textContent + '\n') + msg;
  }

  shadow.getElementById('toggle').addEventListener('click', function (e) {
    var hidden = bodyEl.style.display === 'none';
    bodyEl.style.display = hidden ? '' : 'none';
    e.target.textContent = hidden ? '收起' : '展开';
  });

  var latest = null;
  shadow.getElementById('collect').addEventListener('click', function () {
    latest = collectPage();
    var name = 'unipus-probe-' + Date.now() + '.json';
    downloadFile(name, JSON.stringify(latest, null, 2));
    log('已导出 ' + name);
    log('媒体元素 ' + latest.media.elements.length + ' 个，按钮 ' + latest.buttons.length + ' 个，HTML ' + latest.sanitizedHtml.length + ' 字符');
  });

  shadow.getElementById('audio').addEventListener('click', function () {
    if (!latest) latest = collectPage();
    tryGrabAudio(latest, log);
  });
})();
