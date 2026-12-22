#!/usr/bin/env python3
"""Headless Chrome regression for the Notanda page, wired to the real
MCP service process (pro.mira/service/server.mjs) through a small HTTP bridge.

The page runs in headless Chrome; `window.space` is stubbed to mirror Mira's
page bridge (service.call returns the MCP tools/call result, session.send
records what the page tried to send). Every service call goes to the real
service with throwaway data dirs under .tmp/page-test.

Usage: python3 tests/test-pages.py       (needs Google Chrome + models under
~/Library/Application Support/Notanda, or previously downloaded ones)
"""
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(ROOT, "pro.mira", "ui")
SERVICE = os.path.join(ROOT, "pro.mira", "service", "server.mjs")
NODE = os.environ.get("NODE_BIN", "/usr/local/bin/node")
CHROME = os.environ.get(
    "CHROME_BIN",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
)
TMP = os.path.join(ROOT, ".tmp", "page-test")
HOME = os.path.expanduser("~")
REAL_APP = os.path.join(HOME, "Library", "Application Support", "Notanda")
TEST_WAV = os.environ.get("NOTANDA_TEST_WAV") or os.path.join(ROOT, "tests", "fixtures", "zh.wav")

STUB = r"""
<script>
(function(){
  Object.defineProperty(navigator, 'language', { get: function(){ return 'zh-CN'; } });
  Object.defineProperty(navigator, 'languages', { get: function(){ return ['zh-CN']; } });
  var CFG = %s;
  window.__errors = [];
  window.addEventListener('error', function(e){ window.__errors.push(String(e.message||e.error)); });
  window.addEventListener('unhandledrejection', function(e){ window.__errors.push('rejection:'+String(e.reason && e.reason.message || e.reason)); });
  window.__toasts = [];
  window.__statuses = [];
  window.__sent = [];
  window.__streamCbs = [];
  window.space = {
    ui: {
      title: function(){},
      toast: function(t){ window.__toasts.push(t); },
      status: function(a, b){ window.__statuses.push([String(a||''), String(b||'')]); }
    },
    session: {
      bound: function(){ return CFG.bound !== false; },
      send: function(id, sel){
        window.__sent.push({ id: id, selection: sel });
        fetch('/__send', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ id:id, selection: sel }) });
        return Promise.resolve({ ok: true });
      }
    },
    service: {
      call: function(service, tool, args){
        return fetch('/call', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ service:service, tool:tool, args: args || {} }) })
          .then(function(r){ return r.json(); });
      },
      onStream: function(service, cb){ window.__streamCbs.push(cb); return function(){}; }
    }
  };
})();
</script>
"""

WRAP = r"""
<script>
window.addEventListener('load', async function(){
  const log = [];
  const errors = window.__errors;
  function assert(name, cond, extra){ log.push((cond ? 'PASS ' : 'FAIL ') + name + (extra !== undefined && extra !== '' ? ' :: ' + extra : '')); }
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  async function waitFor(fn, ms, step){
    const t0 = Date.now();
    for (;;) {
      let v; try { v = fn(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await wait(step || 150);
    }
  }
  function typeInto(el, text){ el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); }
  const call = (tool, args) => window.space.service.call('notanda-core', tool, args || {});
  window.__tlog = [];
  const toastEl = q('#toast');
  if (toastEl) {
    new MutationObserver(() => {
      if (toastEl.classList.contains('plv-show') && toastEl.textContent) {
        const last = window.__tlog[window.__tlog.length - 1];
        if (last !== toastEl.textContent) window.__tlog.push(toastEl.textContent);
      }
    }).observe(toastEl, { attributes: true, childList: true, characterData: true, subtree: true });
  }
  const sawToast = (sub) => (window.__tlog || []).some(t => t.indexOf(sub) >= 0);
  try {
%s
  } catch (e) { log.push('EXCEPTION ' + (e && e.stack || e)); }
  const pre = document.createElement('pre');
  pre.id = 'results';
  const text = '@@' + log.join('\n') + '\nerrors=' + JSON.stringify(errors) + '\ntoasts=' + JSON.stringify(window.__tlog || []) + '\n@@';
  pre.textContent = text;
  document.body.appendChild(pre);
  try { await fetch('/__result', { method:'POST', headers:{'Content-Type':'text/plain'}, body: text }); } catch (e) {}
});
</script>
"""

SUITE_EMPTY_MODELS = r"""
    await wait(500);
    assert('status chip is yellow (models missing)', document.getElementById('model-dot').className.indexOf('plv-warn') >= 0, document.getElementById('model-dot').className);
    assert('status chip says models missing', document.getElementById('model-text').textContent.indexOf('模型未下载') >= 0, document.getElementById('model-text').textContent);
    assert('download banner shown', !!q('#banner-dl'), q('#banner-dl') && q('#banner-dl').textContent);
    await waitFor(() => q('#mlist .plv-mitem'), 3000);
    assert('seeded meeting still listed', qa('#mlist .plv-mitem').length === 1 && q('#mempty').hidden, qa('#mlist .plv-mitem').length);
    assert('home has no source picker', !q('#btn-source') && !q('#source-menu') && !q('#source-label'));
    assert('home has no title input', !q('#in-title'));
    assert('home has no hero copy above record button', !q('#hero-title') && !q('#hero-sub') && q('#hero-tip').textContent.indexOf('开始录音') >= 0, q('#hero-tip').textContent);
    q('#banner-dl').click();
    await wait(120);
    assert('download modal opens', !q('#modal').hidden && q('#modal-title').textContent.indexOf('下载本地语音模型') >= 0, q('#modal-title').textContent);
    q('#modal-cancel').click();
    await wait(80);
    assert('download modal cancels', q('#modal').hidden);
    // open a recorded meeting and ask to transcribe: the same modal appears instead of failing
    const r = await call('list_meetings');
    const list = JSON.parse(r.content[0].text).data.meetings;
    assert('seeded meeting listed', list.length === 1 && list[0].title === '产品周会', JSON.stringify(list.map ? list.map(x => x.title) : list));
    await waitFor(() => q('#mlist .plv-mitem'), 3000);
    q('#mlist .plv-mitem').click();
    await waitFor(() => q('#v-detail').classList.contains('plv-on'), 3000);
    assert('detail opens from list', q('#v-detail').classList.contains('plv-on') && q('#d-title').value === '产品周会', q('#d-title').value);
    assert('detail has audio panel above minutes/timeline tabs', q('#audio-panel') && q('#d-tabs') && qa('.plv-dtab').length === 2 && q('#audio-panel').getBoundingClientRect().top < q('#d-tabs').getBoundingClientRect().top, qa('.plv-dtab').length);
    assert('detail defaults to timeline tab without minutes', q('#pane-transcript').classList.contains('plv-on') && !q('#pane-minutes').classList.contains('plv-on'));
    assert('transcribe button present', q('#transcribe-label').textContent === '开始转写' && !q('#btn-transcribe').hidden, q('#transcribe-label').textContent);
    q('#btn-transcribe').click();
    await waitFor(() => !q('#modal').hidden, 2000);
    assert('transcribe asks to download models', !q('#modal').hidden && q('#modal-title').textContent.indexOf('下载本地语音模型') >= 0, q('#modal-title').textContent);
    q('#modal-cancel').click();
    await wait(100);
    const t0 = Date.now();
    while (Date.now() - t0 < 500) await wait(100);
    assert('no stream error, service alive', q('#model-text').textContent.indexOf('服务未启动') < 0, q('#model-text').textContent);
"""

SUITE_FLOW = r"""
    await wait(500);
    assert('status chip ready', document.getElementById('model-dot').className.indexOf('plv-ok') >= 0 && document.getElementById('model-text').textContent.indexOf('本地模型就绪') >= 0, document.getElementById('model-text').textContent);
    assert('no download banner when ready', !q('#banner-dl'));
    assert('home has no source picker or title input', !q('#btn-source') && !q('#source-menu') && !q('#in-title'));
    assert('recording page does not fake live transcription', !q('.plv-typing') && q('#rec-live-badge').textContent === '录音中' && q('#rec-live-hint').textContent.indexOf('结束后自动转写') >= 0, JSON.stringify({ badge: q('#rec-live-badge').textContent, hint: q('#rec-live-hint').textContent }));
    assert('views: only home active at boot', q('#v-home').classList.contains('plv-on') && !q('#v-rec').classList.contains('plv-on') && !q('#v-detail').classList.contains('plv-on'));
    await waitFor(() => q('#mlist .plv-mitem'), 3000);
    assert('meeting list renders one item', qa('#mlist .plv-mitem').length === 1, qa('#mlist .plv-mitem').length);
    assert('list item title', q('#mlist .plv-mitem-title').textContent === '产品周会', q('#mlist .plv-mitem-title').textContent);
    assert('list item badge not transcribed', q('#mlist .plv-chip').textContent === '待转写', q('#mlist .plv-chip').textContent);
    q('#mlist .plv-mitem').click();
    await waitFor(() => q('#v-detail').classList.contains('plv-on') && q('#d-title').value === '产品周会', 3000);
    assert('detail view opens', q('#v-detail').classList.contains('plv-on') && !q('#v-home').classList.contains('plv-on'));
    assert('detail header shows date and speaker pill', /^\d{4}\/\d\d\/\d\d \d\d:\d\d$/.test(q('#d-date-text').textContent) && q('#d-spk-count').textContent === '共 1 人', q('#d-date-text').textContent + ' | ' + q('#d-spk-count').textContent);
    assert('detail has audio above tabbed document', q('#audio-panel').getBoundingClientRect().bottom <= q('#d-tabs').getBoundingClientRect().top + 2 && qa('.plv-dtab').length === 2, [q('#audio-panel').getBoundingClientRect().bottom, q('#d-tabs').getBoundingClientRect().top]);
    assert('no leftover old section wrappers', !q('#pane-minutes .plv-d-sec') && !q('.plv-sec-audio') && !q('.plv-tl-head'));
    assert('audio card shows duration', q('#p-dur').textContent === '00:04', q('#p-dur').textContent);

    // --- audio playback / speed / seek ---
    await wait(400);
    assert('audio does not load or ask permission on detail open', !q('#audio-el').getAttribute('src') && q('#audio-seek').disabled && !q('#btn-audio-play').classList.contains('plv-loading'), JSON.stringify({ src: q('#audio-el').getAttribute('src'), seekDisabled: q('#audio-seek').disabled, cls: q('#btn-audio-play').className }));
    q('#btn-audio-play').click();
    const ready = await waitFor(() => !q('#audio-seek').disabled && !!q('#audio-el').getAttribute('src'), 15000, 100);
    assert('audio loads after play click', !!ready && !q('#btn-audio-play').classList.contains('plv-loading'), JSON.stringify({ ready: !!ready, cls: q('#btn-audio-play').className, err: window.__errors }));
    const playing = await waitFor(() => !q('#audio-el').paused && q('#audio-el').currentTime > 0.03, 5000, 100);
    assert('play button starts real playback', !!playing, JSON.stringify({ paused: q('#audio-el').paused, t: q('#audio-el').currentTime, dur: q('#audio-el').duration, readyState: q('#audio-el').readyState, toasts: window.__tlog }));
    assert('play button switches to pause icon', q('#btn-audio-play use').getAttribute('href') === '#i-pause', q('#btn-audio-play use').getAttribute('href'));
    q('#audio-speed').click();
    await wait(100);
    assert('speed cycles to 1.25x and applies to audio', q('#audio-speed').textContent === '1.25×' && Math.abs(q('#audio-el').playbackRate - 1.25) < 0.001, q('#audio-speed').textContent + ' / ' + q('#audio-el').playbackRate);
    q('#audio-speed').click();
    q('#audio-speed').click();
    await wait(100);
    assert('speed cycles to 2x', q('#audio-speed').textContent === '2×' && Math.abs(q('#audio-el').playbackRate - 2) < 0.001, q('#audio-speed').textContent + ' / ' + q('#audio-el').playbackRate);
    const adur = await waitFor(() => isFinite(q('#audio-el').duration) && q('#audio-el').duration > 0 ? q('#audio-el').duration : null, 3000);
    q('#audio-seek').value = '500';
    q('#audio-seek').dispatchEvent(new Event('input', { bubbles: true }));
    q('#audio-seek').dispatchEvent(new Event('change', { bubbles: true }));
    await wait(120);
    assert('seek slider moves playback position', !!adur && Math.abs(q('#audio-el').currentTime - adur * 0.5) < 0.8, JSON.stringify({ dur: adur, cur: q('#audio-el').currentTime }));
    q('#btn-audio-play').click();
    await wait(120);
    assert('play button pauses playback', q('#audio-el').paused && q('#btn-audio-play use').getAttribute('href') === '#i-play', q('#audio-el').paused + ' / ' + q('#btn-audio-play use').getAttribute('href'));
    q('#audio-speed').click();
    await wait(80);
    assert('speed cycles back to 1x', q('#audio-speed').textContent === '1×' && Math.abs(q('#audio-el').playbackRate - 1) < 0.001, q('#audio-speed').textContent + ' / ' + q('#audio-el').playbackRate);
    q('#audio-el').pause();
    q('#audio-el').currentTime = 0;

    assert('timeline empty says no text yet', !q('#tl-empty').hidden && q('#tl-empty-title').textContent === '暂未检测到文字内容', q('#tl-empty-title').textContent);
    assert('transcribe button idle', q('#transcribe-label').textContent === '开始转写' && !q('#btn-transcribe').disabled, q('#transcribe-label').textContent);
    assert('transcribe matches manual-write style below hint', q('#btn-transcribe').classList.contains('plv-ghost') && q('#btn-write-min').classList.contains('plv-ghost') && getComputedStyle(q('#btn-transcribe')).height === getComputedStyle(q('#btn-write-min')).height && getComputedStyle(q('#btn-transcribe')).borderColor === getComputedStyle(q('#btn-write-min')).borderColor && getComputedStyle(q('#btn-transcribe')).color === getComputedStyle(q('#btn-write-min')).color && getComputedStyle(q('#btn-transcribe')).fontSize === getComputedStyle(q('#btn-write-min')).fontSize && q('#btn-transcribe').closest('#tl-empty-actions') && !q('.plv-pane-bar') && q('#btn-transcribe').getBoundingClientRect().top > q('#tl-empty-sub').getBoundingClientRect().bottom && !q('#btn-transcribe').hidden, JSON.stringify({ parent: q('#btn-transcribe').parentElement.id, color1: getComputedStyle(q('#btn-transcribe')).color, color2: getComputedStyle(q('#btn-write-min')).color }));
    assert('timeline is default tab, minutes hidden', getComputedStyle(q('#pane-transcript')).display !== 'none' && getComputedStyle(q('#pane-minutes')).display === 'none');
    q('#d-tab-minutes').click();
    await wait(80);
    assert('minutes tab switches panes', getComputedStyle(q('#pane-minutes')).display !== 'none' && getComputedStyle(q('#pane-transcript')).display === 'none' && q('#d-tab-minutes').getAttribute('aria-selected') === 'true');
    assert('minutes and timeline never show together', getComputedStyle(q('#pane-minutes')).display !== 'none' && getComputedStyle(q('#pane-transcript')).display === 'none');
    assert('empty minutes hides duplicate toolbar and shows clean empty state', q('#min-bar').hidden && getComputedStyle(q('#min-empty')).display !== 'none' && getComputedStyle(q('#d-minutes')).display === 'none');
    assert('agent transcribe+organize CTA available before transcript', !q('#btn-agent-empty').hidden && q('#agent-empty-label').textContent === '交给智能体转写并整理' && q('#btn-agent').hidden && q('#btn-save-min').hidden, JSON.stringify({ hidden: q('#btn-agent-empty').hidden, label: q('#agent-empty-label').textContent }));
    assert('manual write action available before transcript', !q('#btn-write-min').hidden && q('#write-min-label').textContent === '手动写纪要', q('#write-min-label').textContent);
    q('#d-tab-transcript').click();
    await wait(80);
    assert('timeline tab switches back', getComputedStyle(q('#pane-transcript')).display !== 'none' && q('#pane-minutes').classList.contains('plv-on') === false);

    // --- transcribe ---
    q('#btn-transcribe').click();
    const sawJob = await waitFor(() => !q('#job-card').hidden || q('.plv-turn'), 8000, 100);
    assert('job bar shows while transcribing', !!sawJob, JSON.stringify({ jobHidden: q('#job-card').hidden, msg: q('#job-phase').textContent }));
    const turn = await waitFor(() => q('.plv-turn'), 90000, 300);
    assert('transcript renders after job', !!turn, JSON.stringify({ job: q('#job-phase').textContent, toast: window.__tlog }));
    if (turn) {
      assert('transcript text recognized', q('.plv-turn-text').textContent.indexOf('9点') >= 0, q('.plv-turn-text').textContent);
      assert('transcript time shown', /^\d\d:\d\d$/.test(q('.plv-turn-time').textContent), q('.plv-turn-time').textContent);
      assert('speaker chip defaults to S1 label', q('.plv-spk-name').textContent === '发言人 1', q('.plv-spk-name').textContent);
      const avBg = getComputedStyle(q('.plv-spk-av')).backgroundColor;
      const playBg = getComputedStyle(q('#btn-audio-play')).backgroundColor;
      assert('speaker number follows theme accent', !q('.plv-spk-av').getAttribute('style') && avBg === playBg, avBg + ' vs ' + playBg);
      assert('timeline lists transcript turns', q('#tl-empty').hidden && qa('#t-list .plv-turn').length >= 1 && !q('#a-tx'), qa('#t-list .plv-turn').length);
      assert('agent CTA switches to minutes label after transcript', q('#agent-empty-label').textContent === '发给智能体生成纪要', q('#agent-empty-label').textContent);
      assert('retranscribe sits at right of tab row as distinct pill', !q('#btn-retranscribe').hidden && q('#retranscribe-label').textContent === '重新转写' && q('#btn-retranscribe').closest('.plv-d-tabs-row') && !q('#btn-retranscribe').closest('#pane-transcript') && q('#btn-retranscribe').getBoundingClientRect().right <= q('.plv-d-tabs-row').getBoundingClientRect().right + 1 && q('#btn-retranscribe').getBoundingClientRect().left > q('#d-tab-transcript').getBoundingClientRect().right && getComputedStyle(q('#btn-retranscribe')).height === '26px', q('#retranscribe-label').textContent);
      assert('job bar hides after done', q('#job-card').hidden);
      // --- rename speaker (inline in timeline) ---
      q('.plv-spk-name').click();
      await waitFor(() => !q('#modal').hidden && !q('#modal-input').hidden, 2000);
      assert('rename modal opens with input', !q('#modal').hidden && !q('#modal-input').hidden && q('#modal-title').textContent.indexOf('修改说话人名字') >= 0, q('#modal-title').textContent);
      q('#modal-input').value = '张三';
      q('#modal-ok').click();
      await waitFor(() => q('.plv-spk-name') && q('.plv-spk-name').textContent === '张三', 3000);
      assert('speaker chip renamed', q('.plv-spk-name').textContent === '张三', q('.plv-spk-name').textContent);
      const g1 = JSON.parse((await call('get_meeting', { id: '20261221-101500' })).content[0].text).data;
      assert('speaker rename persisted in meta', g1.meta.speakers && g1.meta.speakers.S1 === '张三', JSON.stringify(g1.meta.speakers));
    }

    // --- detail refresh stability / scroll ---
    const turnEl = q('.plv-turn');
    const dbody = q('#d-body');
    assert('detail has one main scroll container', getComputedStyle(dbody).overflowY === 'auto' && getComputedStyle(q('#pane-transcript')).overflowY === 'visible' && getComputedStyle(q('#min-box')).overflowY === 'visible' && getComputedStyle(q('#d-minutes')).overflowY === 'hidden');
    assert('transcript turns have no entrance animation', getComputedStyle(turnEl).animationName === 'none', getComputedStyle(turnEl).animationName);
    dbody.scrollTop = 0;
    await wait(6800);
    assert('detail refresh does not rebuild transcript DOM', q('.plv-turn') === turnEl, 'turn element recreated');
    assert('detail refresh keeps scroll position', q('#d-body').scrollTop === dbody.scrollTop, q('#d-body').scrollTop + ' vs ' + dbody.scrollTop);

    // --- minutes ---
    q('#d-tab-minutes').click();
    await wait(80);
    assert('minutes tab shows minutes pane', getComputedStyle(q('#pane-minutes')).display !== 'none' && getComputedStyle(q('#pane-transcript')).display === 'none');
    assert('agent actions live in minutes pane', q('#btn-agent').closest('#pane-minutes') && q('#btn-agent-empty').closest('#pane-minutes'));
    assert('empty minutes box is clean empty state', q('#min-box').classList.contains('plv-empty') && getComputedStyle(q('#min-empty')).display !== 'none', q('#min-box').className);
    assert('empty minutes shows agent CTA and manual write', !q('#btn-agent-empty').hidden && !q('#btn-write-min').hidden && q('#min-bar').hidden);
    q('#btn-write-min').click();
    await wait(80);
    assert('write button opens minutes editor', q('#min-box').classList.contains('plv-editing') && getComputedStyle(q('#d-minutes')).display !== 'none' && getComputedStyle(q('#min-empty')).display === 'none');
    assert('editing toolbar shows cancel and disabled save', !q('#min-bar').hidden && !q('#btn-cancel-edit').hidden && !q('#btn-save-min').hidden && q('#btn-save-min').disabled && q('#btn-edit-min').hidden);
    typeInto(q('#d-minutes'), '废弃草稿');
    await wait(60);
    assert('draft enables save', !q('#btn-save-min').disabled);
    q('#btn-cancel-edit').click();
    await wait(60);
    assert('cancel restores empty state and clears draft', q('#min-box').classList.contains('plv-empty') && !q('#min-box').classList.contains('plv-editing') && q('#d-minutes').value === '' && q('#min-bar').hidden && getComputedStyle(q('#min-empty')).display !== 'none', q('#min-box').className + ' / ' + q('#d-minutes').value);
    q('#btn-write-min').click();
    await wait(80);
    typeInto(q('#d-minutes'), '## 摘要\n讨论开放时间。\n');
    await wait(80);
    assert('minutes box leaves empty state', !q('#min-box').classList.contains('plv-empty'));
    assert('editing toolbar has save enabled', !q('#btn-save-min').hidden && !q('#btn-save-min').disabled);
    assert('unsaved hint shown', q('#min-state').textContent === '未保存', q('#min-state').textContent);
    q('#btn-save-min').click();
    await waitFor(() => q('#min-state').textContent === '已保存', 3000);
    assert('minutes saved', q('#min-state').textContent === '已保存', q('#min-state').textContent);
    assert('saved toast shown', sawToast('纪要已保存'), JSON.stringify(window.__tlog));
    assert('preview hides editor actions and shows edit/agent links', q('#btn-save-min').hidden && q('#btn-cancel-edit').hidden && !q('#btn-edit-min').hidden && !q('#btn-agent').hidden && !q('#min-bar').hidden);
    assert('saved minutes render as clean preview', q('#min-box').classList.contains('plv-previewing') && getComputedStyle(q('#min-view')).display !== 'none' && q('#min-view').textContent.indexOf('讨论开放时间') >= 0 && getComputedStyle(q('#d-minutes')).display === 'none');
    q('#min-view').click();
    await wait(60);
    assert('clicking preview opens editor with saved text', q('#min-box').classList.contains('plv-editing') && q('#d-minutes').value.indexOf('讨论开放时间') >= 0 && q('#btn-cancel-edit').hidden === false);
    q('#btn-cancel-edit').click();
    await wait(60);
    assert('cancel edit keeps saved preview', q('#min-box').classList.contains('plv-previewing') && q('#min-view').textContent.indexOf('讨论开放时间') >= 0 && !q('#btn-edit-min').hidden);
    const g2 = JSON.parse((await call('get_meeting', { id: '20261221-101500' })).content[0].text).data;
    assert('minutes.md written', (g2.minutes || '').indexOf('讨论开放时间') >= 0, g2.minutes);
    assert('meta minutesUpdatedAt set', typeof g2.meta.minutesUpdatedAt === 'number' && g2.meta.minutesUpdatedAt > 0, g2.meta.minutesUpdatedAt);

    // --- send to agent ---
    q('#btn-agent').click();
    const sent = await waitFor(() => window.__sent.length === 1, 2000);
    assert('session.send called once', sent && window.__sent.length === 1, JSON.stringify(window.__sent));
    if (sent) {
      const s0 = window.__sent[0];
      assert('send prompt id make-minutes', s0.id === 'make-minutes', s0.id);
      assert('send selection names meeting id, dir, transcript state and files', s0.selection.indexOf('会议编号：20261221-101500') >= 0 && s0.selection.indexOf('已有逐字稿') >= 0 && s0.selection.indexOf('transcript.md') >= 0 && s0.selection.indexOf('minutes.md') >= 0, s0.selection.slice(0, 200));
      assert('waiting hint shown', q('#min-state').textContent.indexOf('正在写纪要') >= 0 && q('#min-state').classList.contains('plv-waiting-dots'), q('#min-state').textContent + ' / ' + q('#min-state').className);
    }
    // Simulate the agent writing minutes.md through the same service.
    await call('save_minutes', { id: '20261221-101500', markdown: '## 摘要\n智能体写的纪要。\n\n## 待办事项\n- 确认开放时间（负责人：待确认）\n' });
    const updated = await waitFor(() => q('#d-minutes').value.indexOf('智能体写的纪要') >= 0, 8000, 200);
    assert('agent minutes appear in textarea', !!updated, q('#d-minutes').value.slice(0, 60));
    assert('agent minutes auto-switch to minutes preview', q('#pane-minutes').classList.contains('plv-on') && q('#min-view').textContent.indexOf('智能体写的纪要') >= 0, q('#min-view').textContent.slice(0, 80));
    assert('updated hint shown', q('#min-state').textContent === '纪要已更新' || sawToast('智能体已写入纪要'), q('#min-state').textContent + ' | ' + JSON.stringify(window.__tlog));

    // --- rename title ---
    typeInto(q('#d-title'), '产品周会（改）');
    q('#d-title').dispatchEvent(new Event('change', { bubbles: true }));
    await wait(600);
    const g3 = JSON.parse((await call('get_meeting', { id: '20261221-101500' })).content[0].text).data;
    assert('title persisted in meta', g3.meta.title === '产品周会（改）', g3.meta.title);

    // --- back + list badge ---
    q('#btn-back').click();
    await waitFor(() => q('#v-home').classList.contains('plv-on'), 2000);
    await waitFor(() => {
      const b = q('#mlist .plv-chip');
      return b && b.textContent === '有纪要';
    }, 4000);
    assert('back to home shows minutes badge', q('#mlist .plv-chip') && q('#mlist .plv-chip').textContent === '有纪要', q('#mlist .plv-chip').textContent);
    await waitFor(() => q('#mlist .plv-mitem-title').textContent === '产品周会（改）', 3000);
    assert('list title refreshed', q('#mlist .plv-mitem-title').textContent === '产品周会（改）', q('#mlist .plv-mitem-title').textContent);

    // --- delete ---
    q('#mlist .plv-mitem').click();
    await waitFor(() => q('#v-detail').classList.contains('plv-on'), 3000);
    await wait(200);
    assert('reopening a meeting with minutes defaults to minutes tab', q('#pane-minutes').classList.contains('plv-on') && !q('#pane-transcript').classList.contains('plv-on') && q('#min-view').textContent.indexOf('智能体写的纪要') >= 0, q('#min-view').textContent.slice(0, 60));
    q('#btn-delete').click();
    await waitFor(() => !q('#modal').hidden, 2000);
    assert('delete confirm modal opens', q('#modal-title').textContent.indexOf('删除这段录音') >= 0, q('#modal-title').textContent);
    assert('delete modal ok is danger style', q('#modal-ok').classList.contains('plv-danger'));
    q('#modal-ok').click();
    await waitFor(() => q('#v-home').classList.contains('plv-on'), 4000);
    assert('deleted meeting returns home', q('#v-home').classList.contains('plv-on') && !q('#v-detail').classList.contains('plv-on'));
    await waitFor(() => !q('#mempty').hidden, 3000);
    assert('list empty after delete', qa('#mlist .plv-mitem').length === 0 && !q('#mempty').hidden);
    const gone = JSON.parse((await call('get_meeting', { id: '20261221-101500' })).content[0].text);
    assert('deleted meeting is gone from service', gone.ok === false && gone.error && gone.error.code === 'not_found', JSON.stringify(gone).slice(0, 140));
"""

SUITE_IMPORT = r"""
    await waitFor(() => q('#btn-import'), 3000);
    assert('home offers import next to record', !!q('#btn-import') && q('#import-label').textContent === '导入音频' && q('#btn-record') && q('#import-input').type === 'file', q('#import-label') && q('#import-label').textContent);
    const buf = await (await fetch('/fixture.wav')).arrayBuffer();
    const file = new File([buf], '客户访谈.wav', { type: 'audio/wav' });
    const dt = new DataTransfer();
    dt.items.add(file);
    q('#import-input').files = dt.files;
    q('#import-input').dispatchEvent(new Event('change', { bubbles: true }));
    const sawBanner = await waitFor(() => !q('#import-banner').hidden && q('#import-banner').textContent.indexOf('客户访谈') >= 0, 6000, 50);
    assert('import shows upload/prepare banner', !!sawBanner, q('#import-banner') && q('#import-banner').textContent);
    const opened = await waitFor(() => q('#v-detail').classList.contains('plv-on') && q('#d-title').value === '客户访谈', 30000, 150);
    assert('import creates meeting titled from filename and opens detail', !!opened, q('#d-title') && q('#d-title').value);
    const sawWork = await waitFor(() => !q('#job-card').hidden || q('.plv-turn'), 10000, 100);
    assert('import converts audio and starts transcription automatically', !!sawWork, JSON.stringify({ jobHidden: q('#job-card').hidden, phase: q('#job-phase').textContent }));
    const turn = await waitFor(() => q('.plv-turn'), 90000, 300);
    assert('imported audio is transcribed by the local model', !!turn && q('.plv-turn-text').textContent.length > 0, JSON.stringify({ text: q('.plv-turn-text') && q('.plv-turn-text').textContent, toast: window.__tlog }));
    const lm = JSON.parse((await call('list_meetings')).content[0].text).data.meetings;
    const im = lm.find(m => m.title === '客户访谈');
    assert('imported meeting persists with import source and transcript', !!(im && im.hasTranscript && im.source === 'import' && im.durationSec > 1), JSON.stringify(im));
    if (!im) throw new Error('imported meeting not found');

    // detail export button and scoped availability
    q('#btn-export').click();
    await waitFor(() => !q('#export-modal').hidden, 2000);
    assert('detail export button opens grouped modal', !q('#export-modal').hidden && qa('#export-modal .plv-export-group').length === 3);
    assert('transcript exports enabled, minutes exports disabled before minutes exist', !q('#export-tr-md').disabled && !q('#export-tr-srt').disabled && q('#export-min-md').disabled && q('#export-min-docx').disabled && !q('#export-all-md').disabled, JSON.stringify({ tr: q('#export-tr-md').disabled, min: q('#export-min-md').disabled }));
    q('#export-cancel').click();
    await wait(80);

    const noMin = JSON.parse((await call('export_meeting', { id: im.id, format: 'md', scope: 'minutes' })).content[0].text);
    assert('minutes export without minutes returns no_minutes', noMin.ok === false && noMin.error && noMin.error.code === 'no_minutes', JSON.stringify(noMin).slice(0, 180));
    const trMd = JSON.parse((await call('export_meeting', { id: im.id, format: 'md', scope: 'transcript' })).content[0].text);
    assert('transcript markdown export writes a file', trMd.ok && /逐字稿\.md$/.test(trMd.data.filename) && trMd.data.bytes > 100, JSON.stringify(trMd).slice(0, 200));
    const trTxt = JSON.parse((await call('export_meeting', { id: im.id, format: 'txt', scope: 'transcript' })).content[0].text);
    assert('transcript plain text export writes a file', trTxt.ok && /逐字稿\.txt$/.test(trTxt.data.filename) && trTxt.data.bytes > 100, JSON.stringify(trTxt).slice(0, 200));
    const trSrt = JSON.parse((await call('export_meeting', { id: im.id, format: 'srt', scope: 'transcript' })).content[0].text);
    assert('transcript SRT export writes a file', trSrt.ok && /逐字稿\.srt$/.test(trSrt.data.filename) && trSrt.data.bytes > 50, JSON.stringify(trSrt).slice(0, 200));

    // save minutes and export through the detail modal
    await call('save_minutes', { id: im.id, markdown: '## 摘要\n导入后的纪要。\n\n## 待办事项\n- 整理访谈结论\n' });
    const minLoaded = await waitFor(() => q('#min-view').textContent.indexOf('导入后的纪要') >= 0, 10000, 200);
    assert('saved minutes refresh in detail state', !!minLoaded, q('#min-view').textContent.slice(0, 80));
    q('#btn-export').click();
    await waitFor(() => !q('#export-modal').hidden, 2000);
    assert('minutes exports enabled after saving minutes', !q('#export-min-md').disabled && !q('#export-min-docx').disabled && !q('#export-min-txt').disabled, JSON.stringify({ md: q('#export-min-md').disabled, docx: q('#export-min-docx').disabled }));
    q('#export-min-docx').click();
    const docxToast = await waitFor(() => window.__tlog.some(x => x.indexOf('-纪要.docx') >= 0), 6000, 100);
    assert('detail modal exports minutes as Word document', !!docxToast, JSON.stringify(window.__tlog));
    const minTxtRes = JSON.parse((await call('export_meeting', { id: im.id, format: 'txt', scope: 'minutes' })).content[0].text);
    assert('minutes plain text export writes a file', minTxtRes.ok && /纪要\.txt$/.test(minTxtRes.data.filename) && minTxtRes.data.bytes > 30, JSON.stringify(minTxtRes).slice(0, 200));
    q('#btn-export').click();
    await waitFor(() => !q('#export-modal').hidden, 2000);
    q('#export-tr-md').click();
    const trToast = await waitFor(() => window.__tlog.some(x => x.indexOf('逐字稿') >= 0 && x.indexOf('.md') >= 0), 6000, 100);
    assert('detail modal exports transcript as Markdown', !!trToast, JSON.stringify(window.__tlog));
    assert('no page errors during import and export', window.__errors.length === 0, JSON.stringify(window.__errors));
"""

SUITE_SWITCH = r"""
    await waitFor(() => qa('#mlist .plv-mitem').length === 2, 3000);
    function itemByTitle(title){ return qa('#mlist .plv-mitem').find(el => el.querySelector('.plv-mitem-title').textContent === title); }
    async function openByTitle(title){ itemByTitle(title).click(); await waitFor(() => q('#v-detail').classList.contains('plv-on') && q('#d-title').value === title, 3000); }
    async function backHome(){ q('#btn-back').click(); await waitFor(() => q('#v-home').classList.contains('plv-on'), 2000); }
    await openByTitle('会议 A');
    await waitFor(() => q('.plv-turn-text'), 3000);
    assert('meeting A timeline shows its own transcript', q('.plv-turn-text') && q('.plv-turn-text').textContent.indexOf('会议 A 的内容') >= 0, q('.plv-turn-text') && q('.plv-turn-text').textContent);
    await backHome();
    await openByTitle('会议 B');
    await wait(250);
    assert('meeting B timeline clears previous transcript', qa('#t-list .plv-turn').length === 0 && !q('#tl-empty').hidden, JSON.stringify({ turns: qa('#t-list .plv-turn').length, text: q('#t-list').textContent.slice(0,80), emptyHidden: q('#tl-empty').hidden }));
    q('#d-tab-minutes').click();
    await wait(120);
    assert('untranscribed minutes offers agent transcribe action', !q('#btn-agent-empty').hidden && q('#agent-empty-label').textContent === '交给智能体转写并整理', JSON.stringify({ hidden: q('#btn-agent-empty').hidden, label: q('#agent-empty-label').textContent }));
    q('#btn-agent-empty').click();
    await waitFor(() => window.__sent.length === 1, 2000);
    assert('untranscribed agent send carries meeting id and state', window.__sent.length === 1 && window.__sent[0].id === 'make-minutes' && window.__sent[0].selection.indexOf('会议编号：20261221-102000') >= 0 && window.__sent[0].selection.indexOf('尚未转写') >= 0, JSON.stringify(window.__sent[0] || null).slice(0, 220));
    await backHome();
    await openByTitle('会议 A');
    await waitFor(() => q('.plv-turn-text'), 3000);
    assert('reopening meeting A restores its transcript', qa('#t-list .plv-turn').length === 1 && q('.plv-turn-text').textContent.indexOf('会议 A 的内容') >= 0, q('#t-list').textContent.slice(0,80));
    await backHome();
    const origCall = window.space.service.call.bind(window.space.service);
    let delayA = true;
    window.space.service.call = function(service, tool, args){
      if (delayA && tool === 'get_meeting' && args && args.id === '20261221-101500') {
        delayA = false;
        return new Promise(function(resolve){ setTimeout(function(){ origCall(service, tool, args).then(resolve); }, 500); });
      }
      return origCall(service, tool, args);
    };
    itemByTitle('会议 A').click();
    await wait(40);
    itemByTitle('会议 B').click();
    await waitFor(() => q('#v-detail').classList.contains('plv-on') && q('#d-title').value === '会议 B', 3000);
    await wait(800);
    assert('stale slow meeting response does not overwrite the newer meeting', q('#v-detail').classList.contains('plv-on') && q('#d-title').value === '会议 B' && qa('#t-list .plv-turn').length === 0, JSON.stringify({ title: q('#d-title').value, turns: qa('#t-list .plv-turn').length }));
    window.space.service.call = origCall;
"""

SUITE_HISTORY = r"""
    await waitFor(() => q('#mlist .plv-mitem-more'), 3000);
    assert('each meeting has a more button', qa('#mlist .plv-mitem-more').length === 1, qa('#mlist .plv-mitem-more').length);

    // host theme drives page theme (no hard-coded light theme)
    const rs = document.documentElement.style;
    rs.setProperty('--background', '#111a18');
    rs.setProperty('--card', '#16211e');
    rs.setProperty('--foreground', '#e3ede9');
    rs.setProperty('--border', '#2a3833');
    rs.setProperty('--primary', '#66c2ae');
    rs.setProperty('--muted-foreground', '#8da39b');
    await waitFor(() => document.documentElement.getAttribute('data-plv-theme') === 'dark', 1500, 50);
    assert('dark host theme detected', document.documentElement.getAttribute('data-plv-theme') === 'dark', document.documentElement.getAttribute('data-plv-theme'));
    assert('page background follows host dark background', getComputedStyle(document.body).backgroundColor === 'rgb(17, 26, 24)', getComputedStyle(document.body).backgroundColor);
    rs.setProperty('--background', '#f5f5f7');
    rs.setProperty('--card', '#ffffff');
    rs.setProperty('--foreground', '#16181d');
    rs.setProperty('--border', '#e6e8ec');
    rs.setProperty('--primary', '#2563eb');
    rs.setProperty('--muted-foreground', '#8a919d');
    await waitFor(() => document.documentElement.getAttribute('data-plv-theme') === 'light', 1500, 50);
    assert('light host theme restores light palette', document.documentElement.getAttribute('data-plv-theme') === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(245, 245, 247)', document.documentElement.getAttribute('data-plv-theme') + ' / ' + getComputedStyle(document.body).backgroundColor);
    rs.removeProperty('--background');
    rs.removeProperty('--card');
    rs.removeProperty('--foreground');
    rs.removeProperty('--border');
    rs.removeProperty('--primary');
    rs.removeProperty('--muted-foreground');

    // three-dot row menu
    q('#mlist .plv-mitem-more').click();
    await wait(100);
    assert('row menu opens with rename / export / delete', !!q('#plv-row-menu') && !!q('#menu-rename') && !!q('#menu-export') && !!q('#menu-delete'));
    assert('row menu labels are Chinese', q('#menu-rename').textContent.indexOf('重命名') >= 0 && q('#menu-export').textContent.indexOf('导出') >= 0 && q('#menu-delete').textContent.indexOf('删除') >= 0, q('#plv-row-menu').textContent);
    q('#menu-rename').click();
    await waitFor(() => !q('#modal').hidden && !q('#modal-input').hidden, 2000);
    assert('rename modal opens with current title', q('#modal-input').value === '产品周会', q('#modal-input').value);
    q('#modal-input').value = '周会改名';
    q('#modal-ok').click();
    await waitFor(() => q('#mlist .plv-mitem-title') && q('#mlist .plv-mitem-title').textContent === '周会改名', 3000);
    assert('rename updates list title', q('#mlist .plv-mitem-title').textContent === '周会改名', q('#mlist .plv-mitem-title').textContent);
    const g = JSON.parse((await call('get_meeting', { id: '20261221-101500' })).content[0].text).data;
    assert('rename persisted to meta', g.meta.title === '周会改名', g.meta.title);

    // export modal and markdown export
    const lm = JSON.parse((await call('list_meetings')).content[0].text).data;
    assert('list reports no transcript before export', lm.meetings.length === 1 && lm.meetings[0].hasTranscript === false, JSON.stringify(lm.meetings[0]));
    const am = JSON.parse((await call('get_audio', { id: '20261221-101500' })).content[0].text);
    assert('service prepares playback copy', am.ok && am.data.size > 0 && am.data.chunkSize > 0 && /^audio\//.test(am.data.mime), JSON.stringify(am));
    const ac = JSON.parse((await call('get_audio_chunk', { id: '20261221-101500', offset: 0 })).content[0].text);
    assert('service returns a base64 playback chunk', ac.ok && ac.data.base64.length > 0 && ac.data.next > 0 && ac.data.done === (ac.data.next >= ac.data.size), JSON.stringify(ac).slice(0, 160));
    q('#mlist .plv-mitem-more').click();
    await wait(100);
    q('#menu-export').click();
    await waitFor(() => !q('#export-modal').hidden, 1500);
    assert('export modal lists grouped options', !q('#export-modal').hidden && qa('#export-modal .plv-export-opt').length === 7 && qa('#export-modal .plv-export-group').length === 3, qa('#export-modal .plv-export-opt').length + ' / ' + qa('#export-modal .plv-export-group').length);
    assert('empty meeting disables minutes and transcript exports', q('#export-min-md').disabled && q('#export-min-docx').disabled && q('#export-tr-md').disabled && q('#export-tr-srt').disabled && !q('#export-all-md').disabled, JSON.stringify({ min: q('#export-min-md').disabled, tr: q('#export-tr-srt').disabled, all: q('#export-all-md').disabled }));
    assert('export groups labelled in Chinese', q('#export-group-minutes').textContent === '纪要' && q('#export-group-transcript').textContent === '逐字稿' && q('#export-group-all').textContent === '全部', q('#export-modal .plv-export-opts').textContent.slice(0, 80));
    q('#export-all-md').click();
    const exported = await waitFor(() => sawToast('已导出'), 6000);
    assert('markdown export reports filename', !!exported && sawToast('.md'), JSON.stringify(window.__tlog));
    await waitFor(() => q('#export-modal').hidden, 2000);
    assert('export modal closes after choosing format', q('#export-modal').hidden);

    // delete with confirmation
    q('#mlist .plv-mitem-more').click();
    await wait(100);
    q('#menu-delete').click();
    await waitFor(() => !q('#modal').hidden, 1500);
    assert('delete asks for confirmation', q('#modal-title').textContent.indexOf('删除录音') >= 0, q('#modal-title').textContent);
    q('#modal-ok').click();
    await waitFor(() => qa('#mlist .plv-mitem').length === 0, 3000);
    assert('delete removes item from list', qa('#mlist .plv-mitem').length === 0 && !q('#mempty').hidden);
    assert('delete toast shown', sawToast('已删除'), JSON.stringify(window.__tlog));
    const g2 = JSON.parse((await call('list_meetings')).content[0].text).data;
    assert('delete persisted (list empty)', g2.meetings.length === 0, g2.meetings.length);
"""

SUITE_UNBOUND = r"""
    await wait(500);
    await waitFor(() => q('#mlist .plv-mitem'), 3000);
    q('#mlist .plv-mitem').click();
    await waitFor(() => q('#v-detail').classList.contains('plv-on'), 3000);
    assert('agent buttons hidden when no session bound', q('#btn-agent').hidden && q('#btn-agent-empty').hidden, q('#btn-agent').hidden + '/' + q('#btn-agent-empty').hidden);
    assert('empty minutes still offers manual write without save toolbar', !q('#btn-write-min').hidden && q('#btn-save-min').hidden && q('#min-bar').hidden);
"""


class Rpc:
    """Tiny JSON-RPC line client for the plugin service."""

    def __init__(self, env):
        self.proc = subprocess.Popen(
            [NODE, SERVICE], cwd=ROOT, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1,
        )
        self.lock = threading.Lock()
        self.next_id = 0
        self.waiters = {}
        self.notifications = []
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._drain_err, daemon=True).start()
        self._request("initialize", {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "page-test", "version": "1"},
        })
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def _drain_err(self):
        for _ in self.proc.stderr:
            pass

    def _send(self, obj):
        with self.lock:
            self.proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if "id" in msg and msg["id"] in self.waiters:
                ev, box = self.waiters.pop(msg["id"])
                box.append(msg)
                ev.set()
            elif "method" in msg:
                self.notifications.append(msg)

    def _request(self, method, params=None, timeout=40):
        with self.lock:
            self.next_id += 1
            my_id = self.next_id
        ev = threading.Event()
        box = []
        self.waiters[my_id] = (ev, box)
        self._send({"jsonrpc": "2.0", "id": my_id, "method": method, "params": params or {}})
        if not ev.wait(timeout):
            self.waiters.pop(my_id, None)
            raise RuntimeError("rpc timeout: " + method)
        msg = box[0]
        if "error" in msg:
            raise RuntimeError("rpc error: %s" % msg["error"])
        return msg.get("result")

    def call(self, tool, args):
        return self._request("tools/call", {"name": tool, "arguments": args or {}})


class State:
    def __init__(self):
        self.rpc = None
        self.suite_html = ""
        self.sent = []
        self.result = None
        self.result_evt = threading.Event()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n).decode("utf-8") if n else ""

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if os.environ.get("NOTANDA_TEST_DEBUG"):
            print("GET", self.path, flush=True)
        if self.path.startswith("/app.html"):
            self._send(200, self.server.state.suite_html, "text/html")
        elif self.path == "/fixture.wav":
            with open(TEST_WAV, "rb") as f:
                self._send(200, f.read(), "audio/wav")
        else:
            self._send(404, "{}")

    def do_POST(self):
        st = self.server.state
        raw = self._body()
        if self.path == "/call":
            try:
                req = json.loads(raw)
                if req.get("service") != "notanda-core":
                    self._send(200, json.dumps({"content": [{"type": "text", "text": json.dumps({"ok": False, "error": {"code": "service_not_found", "message": "unknown service"}})}]}))
                    return
                res = st.rpc.call(req.get("tool"), req.get("args") or {})
                self._send(200, json.dumps(res, ensure_ascii=False))
            except Exception as e:
                self._send(200, json.dumps({"content": [{"type": "text", "text": json.dumps({"ok": False, "error": {"code": "bridge", "message": str(e)}})}]}))
            return
        if self.path == "/__send":
            try:
                st.sent.append(json.loads(raw))
            except Exception:
                pass
            self._send(200, "{}")
            return
        if self.path == "/__result":
            st.result = raw
            st.result_evt.set()
            self._send(200, "{}")
            return
        self._send(404, "{}")


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def seed_app(app_dir, ready):
    os.makedirs(app_dir, exist_ok=True)
    if not ready:
        return True
    for name in ("runtime", "models"):
        src = os.path.join(REAL_APP, name)
        dst = os.path.join(app_dir, name)
        if not os.path.isdir(src):
            return False
        os.symlink(src, dst)
    return True


def seed_meeting(data_dir, mid, title):
    mdir = os.path.join(data_dir, mid)
    os.makedirs(os.path.join(mdir, "audio"), exist_ok=True)
    src = TEST_WAV
    if not os.path.exists(src):
        raise RuntimeError("missing test wav: " + src)
    shutil.copyfile(src, os.path.join(mdir, "audio", "system.wav"))
    meta = {
        "id": mid, "title": title, "createdAt": int(time.time() * 1000) - 3600 * 1000,
        "durationSec": 4.4, "source": "system", "tracks": ["system"], "status": "recorded",
        "error": None, "speakers": {}, "transcribedAt": None, "minutesUpdatedAt": None,
    }
    with open(os.path.join(mdir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    return mdir


def seed_nothing(data_dir):
    os.makedirs(data_dir, exist_ok=True)


def seed_switch_meetings(data_dir):
    mdir = seed_meeting(data_dir, "20261221-101500", "会议 A")
    rows = [{"start": 1.0, "end": 5.0, "speaker": "S1", "text": "这是会议 A 的内容。"}]
    with open(os.path.join(mdir, "transcript.jsonl"), "w", encoding="utf-8") as f:
        f.write("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n")
    with open(os.path.join(mdir, "transcript.md"), "w", encoding="utf-8") as f:
        f.write("# 转写稿 · 会议 A\n\n[00:01] 甲：这是会议 A 的内容。\n")
    meta_path = os.path.join(mdir, "meta.json")
    with open(meta_path, encoding="utf-8") as f:
        meta = json.load(f)
    meta["status"] = "transcribed"
    meta["speakers"] = {"S1": "甲"}
    meta["transcribedAt"] = int(time.time() * 1000)
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    seed_meeting(data_dir, "20261221-102000", "会议 B")


def run_suite(httpd, name, app_ready, body, bound=True, listen=False, seed_fn=None):
    st = httpd.state
    base = os.path.join(TMP, name)
    data_dir = os.path.join(base, "meetings")
    app_dir = os.path.join(base, "app")
    if os.path.exists(base):
        shutil.rmtree(base)
    os.makedirs(data_dir, exist_ok=True)
    if not seed_app(app_dir, app_ready):
        print("SKIP %s: real runtime/models not downloaded yet (%s)" % (name, REAL_APP))
        return 0, 0
    if seed_fn:
        seed_fn(data_dir)
    else:
        seed_meeting(data_dir, "20261221-101500", "产品周会")

    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": HOME,
        "TMPDIR": tempfile.gettempdir(),
        "PLUGIN_ROOT": ROOT,
        "NOTANDA_DIR": data_dir,
        "NOTANDA_APP_DIR": app_dir,
        "NOTANDA_EXPORT_DIR": os.path.join(base, "exports"),
        "NOTANDA_NO_REVEAL": "1",
    }
    st.rpc = Rpc(env)
    st.sent = []
    st.result = None
    st.result_evt.clear()

    page = open(os.path.join(UI, "app.html"), encoding="utf-8").read()
    harness = (
        page.replace("<body>", "<body>" + (STUB % json.dumps({"bound": bound})), 1)
            .replace("</body>", (WRAP % body) + "</body>", 1)
    )
    st.suite_html = harness

    port = httpd.server_address[1]
    profile = tempfile.mkdtemp(prefix="plv-chrome-", dir=TMP)
    url = "http://127.0.0.1:%d/app.html" % port
    args = [CHROME, "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-extensions",
            "--no-first-run", "--disable-background-networking", "--mute-audio",
            "--autoplay-policy=no-user-gesture-required",
            "--user-data-dir=" + profile, "--window-size=520,960"]
    args.append(url)
    log_path = os.path.join(TMP, "chrome-%s.log" % name)
    log_f = open(log_path, "w")
    proc = subprocess.Popen(args, stdout=log_f, stderr=log_f)
    ok = st.result_evt.wait(int(os.environ.get("NOTANDA_TEST_TIMEOUT", "150")))
    log_f.close()
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except Exception:
        proc.kill()
    shutil.rmtree(profile, ignore_errors=True)
    result = st.result
    st.rpc.proc.terminate()
    try:
        st.rpc.proc.wait(timeout=5)
    except Exception:
        st.rpc.proc.kill()

    if not ok or not result:
        print("== %s: NO RESULTS ==" % name)
        return 0, 1
    with open(os.path.join(TMP, "result-%s.txt" % name), "w", encoding="utf-8") as f:
        f.write(result)
    m = re.search(r"@@(.*)@@", result, flags=re.S)
    text = m.group(1).strip() if m else result
    lines = text.splitlines()
    passed = [l for l in lines if l.startswith("PASS ")]
    failed = [l for l in lines if l.startswith("FAIL ") or l.startswith("EXCEPTION")]
    errs = [l for l in lines if l.startswith("errors=")]
    if errs and errs[0] != "errors=[]":
        failed.append(errs[0])
    print("== %s: %d passed, %d failed ==" % (name, len(passed), len(failed)))
    for l in failed:
        print("  " + l)
    if st.sent and name not in ("flow", "switch"):
        print("  (unexpected session.send: %d)" % len(st.sent))
    return len(passed), len(failed)


def main():
    if not os.path.exists(CHROME):
        print("SKIP: Google Chrome not found at " + CHROME)
        return 0
    os.makedirs(TMP, exist_ok=True)
    state = State()
    httpd = Server(("127.0.0.1", 0), Handler)
    httpd.state = state
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    total_p, total_f = 0, 0
    try:
        suites = [
            ("empty-models", False, SUITE_EMPTY_MODELS, True, None),
            ("flow", True, SUITE_FLOW, True, None),
            ("history", True, SUITE_HISTORY, True, None),
            ("import", True, SUITE_IMPORT, True, seed_nothing),
            ("switch", True, SUITE_SWITCH, True, seed_switch_meetings),
            ("unbound", True, SUITE_UNBOUND, False, None),
        ]
        for name, ready, body, bound, seed_fn in suites:
            p, f = run_suite(httpd, name, ready, body, bound=bound, seed_fn=seed_fn)
            total_p += p
            total_f += f
    finally:
        httpd.shutdown()
    print("\nTOTAL: %d passed, %d failed" % (total_p, total_f))
    return 1 if total_f else 0


if __name__ == "__main__":
    sys.exit(main())