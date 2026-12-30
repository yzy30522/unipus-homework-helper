// ==UserScript==
// @name         U校园作业 AI 助手（半自动 · 只填不交）
// @namespace    https://github.com/yzy30522/unipus-homework-helper
// @version      0.4.0
// @description  适配 U校园AI版「老师作业」页：抓取页面 DOM 中的音频直链转写，逐题调用 OpenAI 兼容 AI 作答并填入，提交始终由本人完成
// @homepage     https://github.com/yzy30522/unipus-homework-helper
// @supportURL   https://github.com/yzy30522/unipus-homework-helper/issues
// @license      MIT
// @match        https://uai.unipus.cn/*
// @match        https://ucloud.unipus.cn/*
// @match        https://*.unipus.cn/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  var CFG_KEY = 'wb_unipus_homework_cfg_v1';
  var USAGE_KEY = 'wb_unipus_homework_usage_v1';
  var FREE_TEXT = ['THUDM/GLM-Z1-9B-0414', 'THUDM/GLM-4-9B-0414', 'Qwen/Qwen3-8B', 'Qwen/Qwen2.5-7B-Instruct', 'tencent/Hunyuan-MT-7B', 'XingChenAGI/Xing4.0-29B'];
  var FREE_ASR = ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'];
  var TEXT_PRICE = { 'deepseek-ai/DeepSeek-V4.1-Flash': { in: 2, out: 8 } }; // 元 / 百万 token
  var ASR_PRICE = { 'Qwen/Qwen3-ASR-1.7B': 0.00022 }; // 元 / 秒
  function loadUsage() {
    return Object.assign({ calls: 0, promptTokens: 0, completionTokens: 0, asrSecs: 0, cost: 0 }, GM_getValue(USAGE_KEY, null) || {});
  }
  function saveUsage(u) { GM_setValue(USAGE_KEY, u); }
  function textUnitPrice(model) {
    if (FREE_TEXT.some(function (m) { return m.toLowerCase() === String(model).toLowerCase(); })) return { in: 0, out: 0 };
    return TEXT_PRICE[model] || { in: 2, out: 8 };
  }
  function asrUnitPrice(model) {
    if (FREE_ASR.some(function (m) { return m.toLowerCase() === String(model).toLowerCase(); })) return 0;
    return ASR_PRICE[model] != null ? ASR_PRICE[model] : 0.00022;
  }
  var DEFAULTS = {
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    textModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    transModel: '',
    asrModel: 'Qwen/Qwen3-ASR-1.7B',
    batchSize: 5,
    asrWorkers: 4,
    autoFill: true,
    enableAsr: true,
    debug: false
  };
  var HOST_ID = 'wb-unipus-homework-host';
  var isTop = window.top === window;

  function loadCfg() { return Object.assign({}, DEFAULTS, GM_getValue(CFG_KEY, null) || {}); }
  function saveCfg(c) { GM_setValue(CFG_KEY, c); }
  var cfg = loadCfg();

  function log() {
    if (!cfg.debug) return;
    try { console.log('[U校园作业助手]', Array.prototype.slice.call(arguments)); } catch (e) {}
  }
  function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function maskText(s) {
    return String(s || '')
      .replace(/[A-Za-z0-9_-]{24,}/g, '[LONG_STRING]')
      .replace(/\b1[3-9]\d{9}\b/g, '[PHONE]')
      .replace(/[\w.-]+@[\w.-]+\.\w+/g, '[EMAIL]')
      .replace(/\b\d{8,}\b/g, '[ID]');
  }
  function maskUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      var u = new URL(raw, location.href);
      u.hash = '';
      Array.from(u.searchParams.keys()).forEach(function (k) {
        if (/(token|key|secret|auth|sign|ticket|session)/i.test(k)) u.searchParams.set(k, '[REDACTED]');
      });
      return u.toString().slice(0, 500);
    } catch (e) { return raw.slice(0, 500); }
  }
  function isUiSound(url) { return /question_num\/question\.mp3/i.test(url || ''); }

  // ---------- 真实页面解析 ----------
  // 结构：#homework-root .question-wrap
  //   .question-branch-title (分节标题)
  //   .question-basic (一组听力题)
  //     audio.unipus-audio-h5 (第1个长音频=短文，其余短音频=逐题提问)
  //     .layout-reply-container -> 多个 .option-wrap，每个含 .ques-title + .option(.caption/.content)
  function parseHomework() {
    var basics = Array.from(document.querySelectorAll('.question-basic'));
    if (!basics.length) return null;

    var questions = [];
    var globalNo = 0;
    var optionWrapNo = 0;
    var groupNo = 0;

    basics.forEach(function (basic) {
      groupNo++;
      // 分节标题与说明：向前找最近的 .question-branch-title
      var section = '';
      var directions = '';
      var prev = basic.previousElementSibling;
      while (prev && !section) {
        if (prev.classList && prev.classList.contains('question-branch-title')) section = clean(prev.innerText);
        prev = prev.previousElementSibling;
      }
      var dirEl = basic.parentElement && basic.parentElement.querySelector('strong');
      if (dirEl && dirEl.parentElement) directions = clean(dirEl.parentElement.innerText);

      // 音频：按 DOM 顺序，过滤 1 秒题号提示音
      var audioNodes = Array.from(basic.querySelectorAll('audio.unipus-audio-h5'));
      var audioList = [];
      audioNodes.forEach(function (a) {
        var u = a.currentSrc || a.getAttribute('src') || '';
        if (!/^https?:/.test(u) || isUiSound(u)) return;
        if (audioList.some(function (x) { return x.url === u; })) return;
        audioList.push({ url: u, duration: isFinite(a.duration) ? a.duration : 0 });
      });
      // 长音频（>20s）为短文，其余为逐题提问；若都没有长音频则取最长的一条
      var passage = null;
      var longs = audioList.filter(function (x) { return x.duration >= 20; });
      if (longs.length) passage = longs[0];
      else if (audioList.length) {
        passage = audioList.slice().sort(function (a, b) { return b.duration - a.duration; })[0];
      }
      var qAudios = audioList.filter(function (x) { return !passage || x.url !== passage.url; });

      // 题目容器：所有 .option-wrap 及其父级 .ques-title
      var optionWraps = Array.from(basic.querySelectorAll('.option-wrap'));
      optionWraps.forEach(function (ow, idx) {
        globalNo++;
        optionWrapNo++;
        var titleEl = ow.parentElement && ow.parentElement.querySelector('.ques-title');
        var localNo = titleEl ? clean(titleEl.innerText) : (idx + 1) + '.';
        var options = Array.from(ow.querySelectorAll('.option')).map(function (o, oi) {
          var cap = o.querySelector('.caption');
          var content = o.querySelector('.content');
          return {
            letter: clean(cap ? cap.innerText : String.fromCharCode(65 + oi)),
            text: clean(content ? content.innerText : o.innerText),
            selected: o.classList.contains('selected'),
            el: o
          };
        });
        questions.push({
          uid: 'hw-' + globalNo,
          index: globalNo,
          optionWrapIndex: optionWrapNo,
          group: groupNo,
          localNo: localNo,
          section: section,
          directions: directions,
          type: options.length ? 'choice' : 'unknown',
          stem: localNo + ' ' + section,
          options: options,
          fillEl: null,
          passageAudio: passage ? passage.url : '',
          questionAudio: qAudios[idx] ? qAudios[idx].url : '',
          listening: !!(passage || qAudios.length)
        });
      });

      // 组内非选择题（填空 / 翻译 / 选词填空 / 写作）：找各类文本输入控件
      var inputs = Array.from(basic.querySelectorAll('textarea, input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="button"]):not([type="submit"]), select, [contenteditable="true"]'))
        .filter(function (el) { return !el.closest('.option-wrap'); });
      inputs.forEach(function (el) {
        globalNo++;
        var box = el.closest('.question-basic') || el.parentElement;
        var row = el.closest('[class*="question-item"], [class*="question-row"], li, tr, .component-htmlview') || el.parentElement;
        var label = '';
        var title = row && row.querySelector('.ques-title, [class*="ques-title"], .component-htmlview');
        if (title) label = clean(title.innerText);
        if (!label) {
          var prev = el.previousElementSibling;
          while (prev && !label) {
            if (clean(prev.innerText)) label = clean(prev.innerText);
            prev = prev.previousElementSibling;
          }
        }
        if (!label) {
          var bt = box.querySelector('.ques-title, .component-htmlview');
          if (bt) label = clean(bt.innerText);
        }
        questions.push({
          uid: 'hw-' + globalNo,
          index: globalNo,
          group: groupNo,
          localNo: globalNo + '.',
          section: section,
          directions: directions,
          type: el.tagName === 'TEXTAREA' || el.getAttribute('contenteditable') === 'true' ? 'essay' : 'blank',
          stem: label || clean(el.getAttribute('placeholder') || '写作/填空'),
          options: [],
          fillEl: el,
          passageAudio: '',
          questionAudio: '',
          listening: false
        });
      });
    });

    // 兜底：不在 .question-basic 里的填空/写作题
    var outside = Array.from(document.querySelectorAll('.question-wrap textarea, .question-wrap input[type="text"], .question-wrap [contenteditable="true"]'))
      .filter(function (el) { return !el.closest('.question-basic'); });
    outside.forEach(function (el) {
      globalNo++;
      var dir = clean((el.closest('[class*="question"], .question-wrap') || document.body).innerText).slice(0, 400);
      questions.push({
        uid: 'hw-' + globalNo,
        index: globalNo,
        group: 0,
        localNo: globalNo + '.',
        section: '写作/填空',
        directions: dir,
        type: 'essay',
        stem: dir.slice(0, 300),
        options: [],
        fillEl: el,
        passageAudio: '',
        questionAudio: '',
        listening: false
      });
    });

    if (!questions.length) return null;
    var audioSet = [];
    questions.forEach(function (q) {
      [q.passageAudio, q.questionAudio].forEach(function (u) {
        if (u && audioSet.indexOf(u) < 0) audioSet.push(u);
      });
    });
    return { questions: questions, audioUrls: audioSet };
  }

  // ---------- 通用兜底解析（其他作业版式） ----------
  function parseGeneric() {
    var CTRL = 'input[type="radio"],input[type="checkbox"],input[type="text"],textarea,select';
    var QSEL = '[data-question-id],[class*="question"],[class*="quiz"],[class*="subject"],fieldset,section,li';
    var ctrls = Array.prototype.filter.call(document.querySelectorAll(CTRL), function (e) {
      var r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0;
    });
    var buckets = new Map();
    ctrls.forEach(function (c) {
      var box = c.parentElement;
      for (var d = 0; box && d < 8; d++) {
        if (box.matches && box.matches(QSEL) && box.querySelectorAll(CTRL).length <= 20) break;
        box = box.parentElement;
      }
      box = box || document.body;
      if (!buckets.has(box)) buckets.set(box, []);
      buckets.get(box).push(c);
    });
    var qs = [];
    Array.from(buckets.keys()).forEach(function (box) {
      var list = buckets.get(box);
      qs.push({
        uid: 'gen-' + (qs.length + 1),
        index: qs.length + 1,
        group: 0, localNo: (qs.length + 1) + '.', section: '', directions: '',
        type: list.some(function (e) { return e.type === 'radio' || e.type === 'checkbox'; }) ? 'choice' : 'blank',
        stem: maskText(clean(box.innerText)).slice(0, 600),
        options: list.filter(function (e) { return e.type === 'radio' || e.type === 'checkbox'; }).map(function (e, i) {
          return { letter: String.fromCharCode(65 + i), text: clean(e.value || (e.parentElement ? e.parentElement.innerText : '')), selected: !!e.checked, el: e };
        }),
        fillEl: list.filter(function (e) { return e.type !== 'radio' && e.type !== 'checkbox'; })[0] || null,
        passageAudio: '', questionAudio: '', listening: /听|listen|audio/i.test(box.innerText)
      });
    });
    return qs.length ? { questions: qs, audioUrls: [] } : null;
  }

  function scanPage() { return parseHomework() || parseGeneric(); }

  // ---------- 填入 ----------
  function setNativeValue(el, value) {
    if (el.tagName === 'SELECT') {
      var opts = Array.from(el.options || []);
      var v = clean(value).toLowerCase();
      var match = opts.find(function (o) {
        return clean(o.value).toLowerCase() === v || clean(o.text).toLowerCase() === v ||
          clean(o.text).toLowerCase().indexOf(v) >= 0;
      });
      if (!match) return false;
      var ssetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      if (ssetter && ssetter.set) ssetter.set.call(el, match.value);
      else el.value = match.value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return true;
  }

  function fillQuestion(q, answer) {
    if (!q || !answer) return false;
    var done = false;
    if (q.options.length && answer.choice) {
      var want = String(answer.choice).toUpperCase().replace(/[^A-H]/g, '');
      var norm = function (s) { return clean(s).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, ''); };
      var wantText = norm(answer.choiceText || '');
      // 优先按选项原文精确定位，避免选项易序或字母错位；其次才按字母
      var pick = null;
      if (wantText) {
        pick = q.options.find(function (o) { return norm(o.text) === wantText; }) ||
          q.options.find(function (o) {
            var t = norm(o.text);
            return t && wantText && (t.indexOf(wantText) >= 0 || wantText.indexOf(t) >= 0);
          });
      }
      if (!pick && want) {
        pick = q.options.find(function (o) { return want.indexOf(o.letter.toUpperCase()) >= 0; });
      }
      if (pick) {
        var wraps = document.querySelectorAll('.option-wrap');
        var liveWrap = q.optionWrapIndex ? wraps[q.optionWrapIndex - 1] : null;
        var target = null;
        if (liveWrap) {
          var caps = liveWrap.querySelectorAll('.option .caption');
          for (var c = 0; c < caps.length; c++) {
            if (clean(caps[c].innerText).toUpperCase() === pick.letter.toUpperCase()) {
              target = caps[c].closest('.option');
              break;
            }
          }
        }
        if (!target && pick.el && pick.el.isConnected) target = pick.el;
        if (target && !target.classList.contains('selected')) {
          target.click();
          done = true;
        }
      }
    }
    var text = cleanFillText(answer.text || '');
    if (!text && answer.blanks) {
      text = Array.isArray(answer.blanks) ? answer.blanks.join(' ') : String(answer.blanks);
    }
    if (text && q.fillEl) {
      var el = q.fillEl.isConnected ? q.fillEl : null;
      if (el) {
        if (el.getAttribute('contenteditable') === 'true') el.innerText = text;
        else done = setNativeValue(el, text);
      }
    }
    return done;
  }

  // ---------- 帧间通信（兼容未来 iframe 版式） ----------
  var reqSeq = 0;
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.source !== 'wb-hw') return;
    if (d.type === 'scan') {
      e.source.postMessage({ source: 'wb-hw-reply', reqId: d.reqId, payload: scanPage() }, '*');
    } else if (d.type === 'fill') {
      var ok = fillQuestion(d.q, d.answer);
      e.source.postMessage({ source: 'wb-hw-reply', reqId: d.reqId, payload: { ok: ok } }, '*');
    }
  });
  function broadcast(type, extra, timeout, collectAll) {
    var reqId = 'r' + (++reqSeq);
    return new Promise(function (resolve) {
      var results = [];
      var frames = Array.from(document.querySelectorAll('iframe'));
      var done = false;
      var timer = setTimeout(finish, timeout || 600);
      function onMsg(e) {
        var d = e.data;
        if (!d || d.source !== 'wb-hw-reply' || d.reqId !== reqId) return;
        results.push(d.payload);
        if (!collectAll) finish();
      }
      function finish() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve(collectAll ? results : results.some(function (r) { return r && r.ok; }));
      }
      window.addEventListener('message', onMsg);
      if (!collectAll && !frames.length) { finish(); return; }
      frames.forEach(function (f) {
        try { f.contentWindow.postMessage(Object.assign({ source: 'wb-hw', type: type, reqId: reqId }, extra || {}), '*'); }
        catch (err) {}
      });
    });
  }

  // ---------- AI ----------
  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest !== 'function') { reject(new Error('需要油猴/脚本猫的跨源请求权限')); return; }
      GM_xmlhttpRequest(Object.assign({
        timeout: 90000,
        onload: function (r) { resolve(r); },
        onerror: function (e) { reject(new Error('网络请求失败：' + (e.error || ''))); },
        ontimeout: function () { reject(new Error('请求超时')); }
      }, opts));
    });
  }

  function chatOnce(messages, model) {
    var useModel = model || cfg.textModel;
    return gmRequest({
      method: 'POST',
      url: cfg.baseUrl.replace(/\/$/, '') + '/chat/completions',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
      data: JSON.stringify({ model: useModel, messages: messages, temperature: 0, max_tokens: 4096 })
    }).then(function (r) {
      if (r.status < 200 || r.status >= 300) throw new Error('AI 接口 ' + r.status + '：' + (r.responseText || '').slice(0, 200));
      var j = JSON.parse(r.responseText);
      var u = j.usage || {};
      if (u.prompt_tokens || u.completion_tokens) {
        var p = textUnitPrice(useModel);
        var st = loadUsage();
        st.calls++;
        st.promptTokens += Number(u.prompt_tokens) || 0;
        st.completionTokens += Number(u.completion_tokens) || 0;
        st.cost += ((Number(u.prompt_tokens) || 0) * p.in + (Number(u.completion_tokens) || 0) * p.out) / 1000000;
        saveUsage(st);
      }
      return j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '';
    });
  }

  function chat(messages, model) {
    return chatOnce(messages, model).catch(function (e) {
      if (!/429/.test(e.message)) throw e;
      return new Promise(function (res) { setTimeout(res, 2500); }).then(function () { return chatOnce(messages, model); });
    });
  }

  function parseJsonLoose(text) {
    var s = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
      .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    var a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) s = s.slice(a, b + 1);
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  function recordAsr(bytes, url) {
    var dur = 0;
    try {
      var a = Array.from(document.querySelectorAll('audio')).find(function (x) {
        return (x.currentSrc || x.getAttribute('src') || '') === url;
      });
      if (a && isFinite(a.duration)) dur = a.duration;
    } catch (e) {}
    if (!dur) dur = bytes / 16000; // 无 duration 时按 128kbps 估算
    var st = loadUsage();
    st.asrSecs += dur;
    st.cost += dur * asrUnitPrice(cfg.asrModel);
    saveUsage(st);
  }

  function transcribe(url) {
    return gmRequest({ method: 'GET', url: url, responseType: 'arraybuffer', timeout: 45000 }).then(function (r) {
      if (r.status < 200 || r.status >= 300) throw new Error('音频下载 ' + r.status);
      var bytes = r.response && (r.response.byteLength || r.response.length) || 0;
      var blob = new Blob([r.response], { type: 'audio/mpeg' });
      var form = new FormData();
      form.append('model', cfg.asrModel);
      form.append('file', blob, 'audio.mp3');
      var endpoint = cfg.baseUrl.replace(/\/$/, '') + '/audio/transcriptions';
      return fetch(endpoint, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + cfg.apiKey },
        body: form
      }).then(function (res) {
        return res.text().then(function (txt) {
          if (!res.ok) throw new Error('ASR ' + res.status + '：' + txt.slice(0, 200));
          return JSON.parse(txt).text || '';
        });
      }).catch(function (fetchErr) {
        return gmRequest({
          method: 'POST', url: endpoint,
          headers: { 'Authorization': 'Bearer ' + cfg.apiKey },
          data: form
        }).then(function (gr) {
          if (gr.status < 200 || gr.status >= 300) throw new Error('ASR ' + gr.status + '：' + (gr.responseText || '').slice(0, 200));
          return JSON.parse(gr.responseText).text || '';
        }).catch(function () { throw fetchErr; });
      }).then(function (txt) { recordAsr(bytes, url); return txt; });
    });
  }

  function transcribeAll(urls, onProgress) {
    var map = {};
    var cursor = 0;
    var workers = Math.max(1, Math.min(6, cfg.asrWorkers || 4));
    function worker() {
      if (cursor >= urls.length) return Promise.resolve();
      var u = urls[cursor++];
      onProgress('音频转写 ' + cursor + '/' + urls.length);
      return transcribe(u).then(function (t) { map[u] = clean(t); }).catch(function (e) {
        log('ASR 失败', maskUrl(u), e.message);
        map[u] = '[转写失败：' + e.message + ']';
      }).then(worker);
    }
    var chain = [];
    for (var i = 0; i < workers; i++) chain.push(worker());
    return Promise.all(chain).then(function () { return map; });
  }

  function hasHan(s) { return /[\u4e00-\u9fa5]/.test(String(s || '')); }
  function hasLatin(s) { return /[A-Za-z]/.test(String(s || '')); }
  function isTransQ(q) {
    return /翻译|translation/i.test((q.section || '') + ' ' + (q.directions || '') + ' ' + (q.stem || '').slice(0, 80));
  }
  function detectTargetLang(q) {
    var instr = (q.section || '') + ' ' + (q.directions || '');
    if (/英译汉|英翻中|译成中文|译为汉语|into\s*chinese|to\s*chinese/i.test(instr)) return 'zh';
    if (/汉译英|中译英|中翻英|译成英语|译为英文|into\s*english|to\s*english/i.test(instr)) return 'en';
    // 无明确方向说明时，按待译原文语言反推
    return hasHan(q.stem) ? 'en' : 'zh';
  }

  function buildPrompt(q, transcriptMap, retryHint) {
    var isTrans = isTransQ(q);
    var target = isTrans ? detectTargetLang(q) : '';
    var item = {
      index: q.index,
      section: q.section,
      directions: q.directions,
      passage: transcriptMap[q.passageAudio] || '',
      question: transcriptMap[q.questionAudio] || q.stem,
      options: q.options.map(function (o) { return o.letter + '. ' + o.text; }),
      stem: q.stem
    };
    if (isTrans) item.targetLanguage = target === 'en' ? 'English（英文）' : 'Chinese（中文）';
    var sys;
    if (isTrans) {
      sys = '你是严谨的英语翻译助手。请按题目要求的翻译方向完成翻译，只输出译文。' +
        '判断规则：优先依题目中的方向说明（如「将中文译成英文 / Translate into English」→ 英文；「译成中文 / into Chinese」→ 中文）；' +
        '若无明确方向，则原文是中文就译成英文，原文是英文就译成中文。本次目标语言：' + (target === 'en' ? '英文' : '中文') + '。' +
        '必须把整段/整句全部译完，逐句不遗漏，绝不能只译第一句；text 字段只放译文本身，不要中文解释、不要引号、不要编号、不要「译文：」前缀。' +
        '只输出严格 JSON：{"answers":[{"index":题号,"text":"完整译文","explanation":"简短中文说明翻译方向"}]}。';
    } else if (q.options.length) {
      sys = '你是大学英语词汇与语法选择题助手。请结合完整句意、固定搭配、近义词辨析和语法变形，选出最恰当的一项；' +
        '有听力转写时以转写内容为准。只输出严格 JSON：' +
        '{"answers":[{"index":题号,"choice":"单个大写字母","choiceText":"逐字复制所选选项原文","explanation":"简短中文依据"}]}。' +
        'choice 只能是一个字母，choiceText 必须与页面选项完全一致，不要多选。';
    } else {
      sys = '你是大学英语填空题助手。请根据句子语境、固定搭配和语法（时态、主谓一致、单复数、词性转换、大小写）给出应填入空格的答案。' +
        '只输出严格 JSON：{"answers":[{"index":题号,"text":"填入内容","blanks":["空1","空2"],"explanation":"简短中文依据"}]}。' +
        'text 只放应填入的词或短语本身，不要加句号、引号、中文解释或「答案：」前缀；多个空按先后顺序放进 blanks 数组。';
    }
    var user = JSON.stringify([item]);
    if (retryHint) user += '\n\n【重要纠正】你上一轮的输出有问题：' + retryHint + '。请严格按上述要求重新作答。';
    return [
      { role: 'system', content: sys },
      { role: 'user', content: user }
    ];
  }

  function cleanFillText(s) {
    return String(s || '').trim()
      .replace(/^(译文|答案|翻译|Translation|Answer)\s*[:：]\s*/i, '')
      .replace(/^["“”'`]+|["“”'`]+$/g, '')
      .trim();
  }

  function solveAll(questions, audioUrls, onProgress) {
    var transcriptMap = {};
    var p = (cfg.enableAsr && audioUrls.length) ? transcribeAll(audioUrls, onProgress).then(function (m) { transcriptMap = m; }) : Promise.resolve();
    return p.then(function () {
      var results = new Array(questions.length);
      var order = questions.map(function (q, i) { return { q: q, i: i }; });
      function askOne(item, retryHint) {
        var model = isTransQ(item.q) ? (cfg.transModel || cfg.textModel) : cfg.textModel;
        return chat(buildPrompt(item.q, transcriptMap, retryHint), model).then(function (text) {
          var parsed = parseJsonLoose(text);
          var arr = parsed && Array.isArray(parsed.answers) ? parsed.answers : [];
          return arr.find(function (x) { return Number(x.index) === item.q.index; }) || arr[0] || null;
        });
      }
      function solveOne(item) {
        var hint = '';
        function attempt(n) {
          return askOne(item, hint).then(function (ans) {
            var q = item.q;
            var problem = null;
            if (!ans) problem = '未解析到 JSON 答案';
            else if (isTransQ(q)) {
              var tgt = detectTargetLang(q);
              var txt = cleanFillText(ans.text);
              if (tgt === 'en' && (!hasLatin(txt) || (hasHan(txt) && txt.length > 12))) {
                problem = '本题要求译成英文，但你输出的是中文，请只输出英文译文';
              } else if (tgt === 'zh' && (!hasHan(txt) && hasLatin(txt))) {
                problem = '本题要求译成中文，但你输出的是英文，请只输出中文译文';
              } else if (!txt) {
                problem = 'text 字段为空，请输出完整译文';
              } else {
                ans.text = txt;
              }
            } else if (q.options.length) {
              var letter = clean(ans.choice || '').toUpperCase().replace(/[^A-H]/g, '');
              var valid = q.options.some(function (o) { return o.letter.toUpperCase() === letter; });
              if (!valid) problem = 'choice 字母不在选项列表中，请从 ' + q.options.map(function (o) { return o.letter; }).join('/') + ' 中选一个';
            } else if (!cleanFillText(ans.text || (Array.isArray(ans.blanks) ? ans.blanks.join(' ') : ans.blanks))) {
              problem = '未给出填空内容，请只输出应填入的词或短语';
            } else {
              ans.text = cleanFillText(ans.text || (Array.isArray(ans.blanks) ? ans.blanks.join(' ') : ans.blanks));
            }
            if (problem && n < 3) {
              hint = problem;
              return attempt(n + 1);
            }
            results[item.i] = { index: q.index, answer: problem ? null : ans, error: problem };
          }).catch(function (e) {
            results[item.i] = { index: item.q.index, answer: null, error: e.message };
          });
        }
        return attempt(1);
      }
      var chain = Promise.resolve();
      order.forEach(function (item, idx) {
        chain = chain.then(function () {
          onProgress('AI 作答 ' + (idx + 1) + '/' + order.length);
          return solveOne(item);
        });
      });
      return chain.then(function () {
        var missing = [];
        results.forEach(function (r, i) { if (!r || !r.answer) missing.push(order[i]); });
        if (!missing.length) return;
        onProgress('补答 ' + missing.length + ' 题');
        var c2 = Promise.resolve();
        missing.forEach(function (item) { c2 = c2.then(function () { return solveOne(item); }); });
        return c2;
      }).then(function () { return { results: results, transcriptMap: transcriptMap }; });
    });
  }

  // ---------- UI ----------
  if (!isTop) return;

  var host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483646;font:13px/1.5 system-ui,sans-serif;';
  var shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<style>' +
    '.p{width:400px;max-height:85vh;display:flex;flex-direction:column;background:#fff;color:#1f2937;border:1px solid #d1d5db;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.16);overflow:hidden}' +
    '.h{display:flex;align-items:center;justify-content:space-between;padding:9px 12px;background:#f3f4f6;border-bottom:1px solid #e5e7eb}' +
    '.h b{font-weight:600;font-size:13px}.h button{border:0;background:none;cursor:pointer;color:#4b5563;font-size:12px}' +
    '.h #bal{font-size:11px;color:#2563eb;cursor:pointer;margin-left:auto;margin-right:8px;white-space:nowrap}' +
    '.preset{flex:1;min-width:110px;padding:6px 4px;font-size:11px;margin:0 0 6px;border:1px solid #d1d5db;border-radius:6px;background:#fff;color:#111827;cursor:pointer}' +
    '.preset:hover{background:#eff6ff;border-color:#93c5fd}' +
    '.tabs{display:flex;border-bottom:1px solid #e5e7eb}.tabs button{flex:1;border:0;background:#f9fafb;padding:7px;cursor:pointer;font:inherit;color:#4b5563}' +
    '.tabs button.on{background:#fff;color:#2563eb;font-weight:600;border-bottom:2px solid #2563eb}' +
    '.b{padding:10px 12px;overflow:auto;flex:1}' +
    'button.act{width:100%;padding:7px;margin:0 0 8px;border:1px solid #d1d5db;border-radius:6px;background:#fff;color:#111827;cursor:pointer;font:inherit;text-align:left}' +
    'button.act:hover{background:#f9fafb}' +
    'button.pri{background:#2563eb;color:#fff;border-color:#2563eb}button.pri:hover{background:#1d4ed8}' +
    'label{display:block;font-size:12px;color:#4b5563;margin:6px 0 3px}' +
    'input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;font:inherit;background:#fff;color:#111827}' +
    '.tip{font-size:11px;color:#6b7280;margin:6px 0}' +
    '.card{border:1px solid #e5e7eb;border-radius:8px;padding:8px;margin:0 0 8px}' +
    '.card .stem{font-size:12px;color:#374151;max-height:46px;overflow:auto;word-break:break-word}' +
    '.card .ans{font-size:12px;color:#065f46;background:#ecfdf5;border-radius:5px;padding:5px 7px;margin-top:6px;word-break:break-word}' +
    '.card .err{font-size:12px;color:#991b1b;background:#fef2f2;border-radius:5px;padding:5px 7px;margin-top:6px}' +
    '.card .tr{font-size:11px;color:#4b5563;background:#f9fafb;border-radius:5px;padding:5px 7px;margin-top:5px;max-height:70px;overflow:auto;word-break:break-word}' +
    '.card button{margin-top:6px;padding:4px 8px;font-size:11px;border:1px solid #d1d5db;border-radius:5px;background:#fff;cursor:pointer}' +
    'pre{white-space:pre-wrap;word-break:break-all;max-height:160px;overflow:auto;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:8px;font-size:11px}' +
    '.row{display:flex;gap:6px;align-items:center}.row input{width:auto}' +
    '</style>' +
    '<div class="p"><div class="h"><b>U校园作业 AI 助手 · 只填不交</b><span id="bal" title="本地累计费用估算，点击打开控制台查真实余额">累计 ¥0.00</span><button id="toggle">收起</button></div>' +
    '<div class="tabs"><button data-tab="q" class="on">题目</button><button data-tab="s">设置</button><button data-tab="d">诊断</button></div>' +
    '<div class="b">' +
    '<div id="tab-q">' +
    '<p class="tip">仅填入选项/文本，绝不自动点提交。音频直链从页面读取，不需要点播放。</p>' +
    '<button class="act pri" id="run">扫描 + 转写 + AI 作答</button>' +
    '<button class="act" id="fillall">把已生成答案全部填入页面</button>' +
    '<div id="status" class="tip">等待操作…</div>' +
    '<div id="cards"></div>' +
    '</div>' +
    '<div id="tab-s" style="display:none">' +
    '<label>一键切换模型组合</label>' +
    '<div class="row" style="flex-wrap:wrap">' +
    '<button class="preset" id="presetFree">免费 · 0 元</button>' +
    '<button class="preset" id="presetFast">免费快 · Qwen3-8B</button>' +
    '<button class="preset" id="presetPaid">高准确 · 付费</button>' +
    '</div>' +
    '<p class="tip">免费模型需硅基流动实名认证；名单与限速以官方定价页为准。点预设后记得保存配置。</p>' +
    '<label>接口地址（OpenAI 兼容）</label><input type="text" id="baseUrl">' +
    '<label>API Key（仅存本机油猴）</label><input type="password" id="apiKey">' +
    '<label>文字模型（选择 / 填空）</label><input type="text" id="textModel">' +
    '<label>翻译专用模型（留空则同文字模型）</label><input type="text" id="transModel">' +
    '<label>听力转写模型</label><input type="text" id="asrModel">' +
    '<label class="row"><input type="checkbox" id="autoFill"> AI 出答案后自动填入页面</label>' +
    '<label class="row"><input type="checkbox" id="enableAsr"> 自动转写页面音频</label>' +
    '<label class="row"><input type="checkbox" id="debug"> 调试日志</label>' +
    '<button class="act pri" id="save">保存配置</button>' +
    '<button class="act" id="test">测试接口连通性</button>' +
    '<button class="act" id="balBtn">打开硅基流动控制台查真实余额 ↗</button>' +
    '<button class="act" id="clearUsage">清空本地费用统计</button>' +
    '<div id="sbal" class="tip">费用统计加载中…</div>' +
    '<div id="smsg" class="tip">尚未测试接口</div>' +
    '</div>' +
    '<div id="tab-d" style="display:none">' +
    '<p class="tip">识别异常时导出脱敏快照发给我。</p>' +
    '<button class="act" id="diag">导出脱敏诊断 JSON</button>' +
    '<pre id="dlog">等待操作…</pre>' +
    '</div>' +
    '</div></div>';
  document.documentElement.appendChild(host);

  var $ = function (id) { return shadow.getElementById(id); };
  var state = { scan: null, results: [], transcriptMap: {} };
  function setStatus(t) { $('status').textContent = t; }
  function setDlog(t) { $('dlog').textContent = t; }
  function toast(t) {
    setStatus(t); setDlog(t);
    if ($('smsg')) $('smsg').textContent = t;
  }

  ['baseUrl', 'apiKey', 'textModel', 'transModel', 'asrModel', 'autoFill', 'enableAsr', 'debug'].forEach(function (k) {
    var el = $(k);
    if (el.type === 'checkbox') el.checked = !!cfg[k];
    else el.value = cfg[k] || '';
  });

  shadow.querySelectorAll('.tabs button').forEach(function (btn) {
    btn.addEventListener('click', function () {
      shadow.querySelectorAll('.tabs button').forEach(function (b) { b.classList.remove('on'); });
      btn.classList.add('on');
      ['q', 's', 'd'].forEach(function (t) { $('tab-' + t).style.display = (t === btn.dataset.tab) ? '' : 'none'; });
    });
  });
  $('toggle').addEventListener('click', function (e) {
    var bodyEl = shadow.querySelector('.tabs').nextElementSibling;
    var hidden = bodyEl.style.display === 'none';
    bodyEl.style.display = hidden ? '' : 'none';
    e.target.textContent = hidden ? '收起' : '展开';
  });
  $('save').addEventListener('click', function () {
    cfg = {
      baseUrl: $('baseUrl').value.trim(), apiKey: $('apiKey').value.trim(),
      textModel: $('textModel').value.trim(), transModel: $('transModel').value.trim(), asrModel: $('asrModel').value.trim(),
      batchSize: cfg.batchSize, asrWorkers: cfg.asrWorkers,
      autoFill: $('autoFill').checked, enableAsr: $('enableAsr').checked, debug: $('debug').checked
    };
    saveCfg(cfg);
    toast('配置已保存到本机');
  });
  $('test').addEventListener('click', function () {
    $('save').click();
    toast('正在测试接口，请稍候…');
    chat([{ role: 'user', content: '回复 OK' }]).then(function (t) {
      toast('接口连通：' + clean(t).slice(0, 60));
      renderUsage();
    }).catch(function (e) { toast('接口测试失败：' + e.message); });
  });

  function fmtMoney(v) {
    var n = Number(v);
    return isFinite(n) ? '¥' + n.toFixed(2) : '¥--';
  }
  function renderUsage() {
    var u = loadUsage();
    $('bal').textContent = '累计 ' + fmtMoney(u.cost);
    $('sbal').textContent = '本地累计估算 ' + fmtMoney(u.cost) +
      '（AI 调用 ' + u.calls + ' 次，输入 ' + u.promptTokens + ' / 输出 ' + u.completionTokens + ' token，转写 ' + Math.round(u.asrSecs) + ' 秒）。' +
      '硅基流动国内站已下线 /v1/user/info 余额接口，真实余额请点上方按钮到控制台查看；免费模型按 0 元计。';
  }
  function openConsole() {
    try { window.open('https://cloud.siliconflow.cn/', '_blank', 'noopener'); }
    catch (e) { toast('请手动打开 https://cloud.siliconflow.cn/ 查看余额'); }
  }
  $('bal').addEventListener('click', openConsole);
  $('balBtn').addEventListener('click', openConsole);
  $('clearUsage').addEventListener('click', function () {
    saveUsage({ calls: 0, promptTokens: 0, completionTokens: 0, asrSecs: 0, cost: 0 });
    renderUsage();
    toast('本地费用统计已清零');
  });

  var PRESETS = {
    presetFree: { textModel: 'THUDM/GLM-Z1-9B-0414', asrModel: 'FunAudioLLM/SenseVoiceSmall', name: '免费组合（GLM-Z1-9B + SenseVoiceSmall）' },
    presetFast: { textModel: 'Qwen/Qwen3-8B', asrModel: 'FunAudioLLM/SenseVoiceSmall', name: '免费快速（Qwen3-8B + SenseVoiceSmall）' },
    presetPaid: { textModel: 'deepseek-ai/DeepSeek-V4.1-Flash', asrModel: 'Qwen/Qwen3-ASR-1.7B', name: '高准确率付费组合' }
  };
  Object.keys(PRESETS).forEach(function (id) {
    $(id).addEventListener('click', function () {
      var p = PRESETS[id];
      $('textModel').value = p.textModel;
      $('transModel').value = p.transModel || '';
      $('asrModel').value = p.asrModel;
      $('save').click();
      toast('已选 ' + p.name + '，可点「测试接口连通性」验证');
    });
  });

  renderUsage();

  function answerText(ans) {
    if (!ans) return '未生成';
    var p = [];
    if (ans.choice) p.push('选项 ' + ans.choice + (ans.choiceText ? '（' + ans.choiceText.slice(0, 60) + '）' : ''));
    if (ans.text) p.push('填写：' + String(ans.text).slice(0, 120));
    if (ans.explanation) p.push('解析：' + ans.explanation);
    return p.join(' ｜ ') || '未生成';
  }

  function renderCards() {
    var box = $('cards');
    box.innerHTML = '';
    if (!state.scan) return;
    state.scan.questions.forEach(function (q, i) {
      var r = state.results[i];
      var card = document.createElement('div');
      card.className = 'card';
      var stem = document.createElement('div');
      stem.className = 'stem';
      var optPreview = q.options.map(function (o) { return o.letter + '. ' + o.text.slice(0, 50); }).join(' / ');
      stem.textContent = '#' + q.index + ' [' + q.type + (q.listening ? '·听力' : '') + '] ' +
        (q.options.length ? optPreview : q.stem.slice(0, 120));
      card.appendChild(stem);
      var qT = state.transcriptMap[q.questionAudio];
      var pT = state.transcriptMap[q.passageAudio];
      if (qT || pT) {
        var tr = document.createElement('div');
        tr.className = 'tr';
        tr.textContent = (pT ? '短文：' + pT.slice(0, 180) + '\n' : '') + (qT ? '提问：' + qT.slice(0, 220) : '');
        card.appendChild(tr);
      }
      var info = document.createElement('div');
      info.className = (r && r.error) ? 'err' : 'ans';
      info.textContent = (r && r.error) ? ('错误：' + r.error) : answerText(r && r.answer);
      card.appendChild(info);
      if (r && r.answer) {
        var btn = document.createElement('button');
        btn.textContent = '单独填入本题';
        btn.addEventListener('click', function () { fillOne(q, r.answer); });
        card.appendChild(btn);
      }
      box.appendChild(card);
    });
  }

  function fillOne(q, answer) {
    if (!q || !answer) return Promise.resolve(false);
    var ok = false;
    try { ok = fillQuestion(q, answer); } catch (e) { log('fill error', e); }
    if (ok) return Promise.resolve(true);
    return broadcast('fill', { q: q, answer: answer }, 600, false);
  }

  function fillAll() {
    if (!state.scan) return Promise.resolve();
    var todo = [];
    state.results.forEach(function (r, i) {
      if (r && r.answer && state.scan.questions[i]) todo.push({ q: state.scan.questions[i], a: r.answer });
    });
    var chain = Promise.resolve();
    todo.forEach(function (item) { chain = chain.then(function () { return fillOne(item.q, item.a); }); });
    return chain.then(function () { setStatus('已填入 ' + todo.length + ' 题，请核对后自行点击提交'); });
  }
  $('fillall').addEventListener('click', fillAll);

  $('run').addEventListener('click', function () {
    if (!cfg.apiKey) { toast('请先在「设置」里填写 API Key'); return; }
    var scan = scanPage();
    state.scan = scan;
    state.results = [];
    state.transcriptMap = {};
    if (!scan || !scan.questions.length) {
      setStatus('未识别到题目，请切到「诊断」导出页面结构');
      return;
    }
    var audios = scan.audioUrls || [];
    var costBefore = loadUsage().cost;
    setStatus('识别到 ' + scan.questions.length + ' 题、' + audios.length + ' 段音频；开始处理…');
    renderCards();
    solveAll(scan.questions, audios, setStatus).then(function (out) {
      state.results = out.results;
      state.transcriptMap = out.transcriptMap;
      renderCards();
      setStatus('AI 作答完成，共 ' + out.results.length + ' 题；转写 ' + Object.keys(out.transcriptMap).length + ' 段音频');
      if (cfg.autoFill) return fillAll();
    }).then(function () {
      renderUsage();
      setStatus($('status').textContent + '；本次约耗 ' + fmtMoney(Math.max(0, loadUsage().cost - costBefore)) + '（本地估算）');
    }).catch(function (e) { setStatus('执行失败：' + e.message); });
  });

  $('diag').addEventListener('click', function () {
    var scan = scanPage() || { questions: [], audioUrls: [] };
    var payload = {
      capturedAt: new Date().toISOString(),
      url: maskUrl(location.href),
      title: maskText(document.title || ''),
      cfg: Object.assign({}, cfg, { apiKey: '[REDACTED]' }),
      basics: document.querySelectorAll('.question-basic').length,
      optionWraps: document.querySelectorAll('.option-wrap').length,
      basicSummary: Array.from(document.querySelectorAll('.question-basic')).map(function (b, i) {
        var counts = {};
        Array.from(b.querySelectorAll('input,textarea,select,[contenteditable],button,.option,[class*="blank"],[class*="word"]')).forEach(function (el) {
          var k = el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
          counts[k] = (counts[k] || 0) + 1;
        });
        return { i: i + 1, cls: b.className, text: maskText(clean(b.innerText)).slice(0, 160), controls: counts };
      }),
      audioElements: Array.from(document.querySelectorAll('audio')).map(function (a) {
        return { src: maskUrl(a.currentSrc || a.getAttribute('src') || ''), duration: isFinite(a.duration) ? a.duration : null };
      }),
      scan: {
        audioUrls: scan.audioUrls.map(maskUrl),
        questions: scan.questions.map(function (q) {
          return {
            index: q.index, section: q.section, type: q.type, stem: q.stem,
            options: q.options.map(function (o) { return o.letter + '. ' + o.text; }),
            passageAudio: maskUrl(q.passageAudio), questionAudio: maskUrl(q.questionAudio),
            hasFillEl: !!q.fillEl
          };
        })
      }
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'unipus-homework-diag-' + Date.now() + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    setDlog('已导出诊断：' + payload.basics + ' 组、' + payload.optionWraps + ' 个选项组、' + scan.questions.length + ' 题、' + scan.audioUrls.length + ' 段音频');
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('显示 / 隐藏 U校园作业助手', function () {
      host.style.display = host.style.display === 'none' ? '' : 'none';
    });
  }
})();
