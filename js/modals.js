/* BrushConv notice & footer modals (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';

  const NOTICE_KEY = 'brushconv_notice_20261022_seen';

  function noticeHtml() {
    return '<h2>公告</h2>' +
      '<div class="modal-body">本工具<b>免费发布</b>，获取地址：<br>' +
      '<a href="https://xhslink.cn/o/3oISiVWckx3" target="_blank" rel="noopener">小红书发布页</a>　' +
      '<a data-quark-download href="https://pan.quark.cn/s/e9e0ef86c883" target="_blank" rel="noopener">夸克网盘下载</a><br>' +
      'GitHub：<a href="https://github.com/LostinTianyi0712" target="_blank" rel="noopener">LostinTianyi0712</a><br>' +
      'QQ：<b>941034827</b><br>' +
      '如付费获取，请联系商家退款。</div>' +
      '<div class="modal-extra" data-notice-extra>' +
        '<div class="modal-extra-tools">' +
          '<button type="button" class="btn ghost" data-notice-action="glossary">名词解释</button>' +
          '<button type="button" class="btn ghost" data-notice-action="log">导出日志</button>' +
        '</div>' +
        '<div class="modal-extra-legal" data-notice-legal></div>' +
      '</div>' +
      '<div class="modal-note">此公告仅在第一次打开时显示，之后可在页面底部点「公告」再次查看。</div>' +
      '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>';
  }

  function attachNoticeExtras(doc, card) {
    const legal = card && typeof card.querySelector === 'function' ? card.querySelector('[data-notice-legal]') : null;
    if (legal && typeof doc.getElementById === 'function' && typeof doc.createElement === 'function') {
      [
        ['mitLicense', 'MITNC-1.1 协议'],
        ['thirdPartyLicense', '第三方声明与素材说明']
      ].forEach(function (pair) {
        const src = doc.getElementById(pair[0]);
        if (!src) return;
        const details = doc.createElement('details');
        details.className = 'license-notice';
        const summary = doc.createElement('summary');
        summary.textContent = pair[1];
        const pre = doc.createElement('pre');
        pre.tabIndex = 0;
        pre.textContent = src.textContent;
        details.appendChild(summary);
        details.appendChild(pre);
        legal.appendChild(details);
      });
    }
    if (card && typeof card.addEventListener === 'function') {
      card.addEventListener('click', function (e) {
        const btn = e && e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-notice-action]') : null;
        if (!btn || typeof doc.getElementById !== 'function') return;
        const act = btn.getAttribute('data-notice-action');
        const target = doc.getElementById(act === 'glossary' ? 'btnGlossary' : 'btnLog');
        if (target && !target.disabled && typeof target.click === 'function') target.click();
      });
    }
  }

  function bindModalClose(doc, back, onClose) {
    let closed = false;
    function onKey(e) {
      if (back.isConnected === false) { close(); return; }
      if (e && e.key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        close();
      }
    }
    function close() {
      if (closed) return;
      closed = true;
      if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('keydown', onKey);
      if (typeof onClose === 'function') onClose();
      back.remove();
    }
    back._closeModal = close;
    if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('keydown', onKey);
    back.addEventListener('click', function (e) {
      if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) close();
    });
    return close;
  }

  function showNoticeModal(deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    const storage = (deps && deps.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!doc) return;
    const old = doc.querySelector('.modal-backdrop');
    if (old) { if (typeof old._closeModal === 'function') old._closeModal(); else old.remove(); }
    const back = doc.createElement('div');
    back.className = 'modal-backdrop';
    const card = doc.createElement('div');
    card.className = 'modal-card';
    card.innerHTML = noticeHtml();
    attachNoticeExtras(doc, card);
    const quark = root.BCApp?.updateUi?.PAN_URLS?.quark;
    if (quark) card.querySelector('[data-quark-download]').href = quark;
    back.appendChild(card);
    doc.body.appendChild(back);
    bindModalClose(doc, back, function () {
      try { if (storage) storage.setItem(NOTICE_KEY, '1'); } catch (err) { /* ignore */ }
    });
  }

  function initNotice(deps) {
    const win = (deps && deps.window) || (typeof window !== 'undefined' ? window : null);
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    const storage = (deps && deps.localStorage) || (typeof localStorage !== 'undefined' ? localStorage : null);
    // notice.js 已在页面加载早期处理过弹窗与页脚入口，避免重复
    if (win && win.__brushNotice) return;
    if (!doc) return;
    let seen = '';
    try { seen = (storage && storage.getItem(NOTICE_KEY)) || ''; } catch (e) { seen = ''; }
    if (!seen) showNoticeModal(deps);
    const footer = doc.querySelector('.footer-tools');
    if (footer && !doc.getElementById('showNotice')) {
      const a = doc.createElement('button');
      a.id = 'showNotice';
      a.type = 'button';
      a.className = 'btn ghost';
      a.textContent = '公告';
      a.addEventListener('click', function () { showNoticeModal(deps); });
      footer.insertBefore(a, footer.querySelector('#ver'));
    }
  }

  function openSimpleModal(html, deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const old = doc.querySelector('.modal-backdrop');
    if (old) { if (typeof old._closeModal === 'function') old._closeModal(); else old.remove(); }
    const back = doc.createElement('div');
    back.className = 'modal-backdrop';
    const card = doc.createElement('div');
    card.className = 'modal-card';
    card.innerHTML = html;
    back.appendChild(card);
    doc.body.appendChild(back);
    bindModalClose(doc, back);
  }

  /* 底部「名词解释」与「赞赏码」弹窗（与公告并列，点开查看） */
  function initFooterModals(deps) {
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const gBtn = doc.getElementById('btnGlossary');
    if (gBtn) {
      gBtn.addEventListener('click', function () {
        openSimpleModal(
          '<h2>名词解释</h2>' +
          '<dl class="glossary-modal-list">' +
            '<div><dt>笔尖</dt><dd>笔印的形状，最大边长限制的是图片分辨率而不是线宽。</dd></div>' +
            '<div><dt>纹理</dt><dd>笔迹里的颗粒或纸纹。同一笔尖换种纹理，质感也会变。</dd></div>' +
            '<div><dt>间距</dt><dd>连续两个笔印相隔多远。调小更连贯，调大更像印章。</dd></div>' +
            '<div><dt>压感</dt><dd>用力轻重对粗细、浓淡等参数的影响。</dd></div>' +
            '<div><dt>流量</dt><dd>每次笔印带出的墨量。调低后，多次重叠才会变浓。</dd></div>' +
            '<div><dt>不透明度</dt><dd>笔迹遮住底色的程度。数值越低，底色越明显。</dd></div>' +
            '<div><dt>原生双笔</dt><dd>主笔和副笔分别保留，由目标软件一起绘制。</dd></div>' +
            '<div><dt>兼容合成</dt><dd>把两层笔尖合成一个，不能再分别调整主副笔。</dd></div>' +
            '<div><dt>烘焙</dt><dd>需要时把效果固定在笔尖图里，相应参数不能再单独调。</dd></div>' +
          '</dl>' +
          '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>',
          deps
        );
      });
    }
    const rBtn = doc.getElementById('btnReward');
    if (rBtn) {
      rBtn.addEventListener('click', function () {
        openSimpleModal(
          '<h2>赞赏作者</h2>' +
          '<div class="reward-modal-box">' +
            '<img src="reward.jpg" alt="微信赞赏码">' +
            '<p>本工具永久免费（MITNC-1.1 协议）。如果帮到了你，欢迎微信扫码随缘赞赏支持作者继续维护（完全自愿）。</p>' +
          '</div>' +
          '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>',
          deps
        );
      });
    }
  }

  const api = { NOTICE_KEY, noticeHtml, showNoticeModal, initNotice, openSimpleModal, initFooterModals };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { modals: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
