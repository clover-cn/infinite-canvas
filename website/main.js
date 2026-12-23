(function () {
  'use strict';

  /* ---------- 1. 站点集中配置（支持 URL 参数 ?cloud=... 与 config.js 覆盖） ---------- */
  const queryParams = new URLSearchParams(window.location.search);
  const externalConfig = window.INFINITE_CANVAS_SITE_CONFIG || {};
  const queryChannel = queryParams.get('channel');
  const channel = ['stable', 'preview'].includes(queryChannel) ? queryChannel : externalConfig.releaseChannel;
  const SITE_CONFIG = {
    cloudServiceUrl: (queryParams.get('cloud') || externalConfig.cloudServiceUrl || '').replace(/\/+$/, ''),
    releaseChannel: channel === 'preview' ? 'preview' : 'stable',
    webAppUrl: externalConfig.webAppUrl || 'http://canvas.webpv.cn/',
    harmonyStoreUrl: externalConfig.harmonyStoreUrl || 'https://appgallery.huawei.com/',
    fallbackVersion: externalConfig.fallbackVersion || '1.0.0'
  };

  // 绑定外部链接配置
  document.getElementById('navLaunchBtn').href = SITE_CONFIG.webAppUrl;
  document.getElementById('heroWebCta').href = SITE_CONFIG.webAppUrl;

  /* ---------- 2. 通用 Toast 与剪贴板复制工具 ---------- */
  let toastTimer = null;
  const toastBox = document.getElementById('toastBox');
  const toastText = document.getElementById('toastText');

  function showToast(message) {
    toastText.textContent = message;
    toastBox.classList.remove('opacity-0', 'translate-y-2');
    toastBox.classList.add('opacity-100', 'translate-y-0');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastBox.classList.add('opacity-0', 'translate-y-2');
      toastBox.classList.remove('opacity-100', 'translate-y-0');
    }, 2400);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function copyText(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(successMsg),
        () => fallbackCopy(text, successMsg)
      );
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    try {
      const tempInput = document.createElement('textarea');
      tempInput.value = text;
      tempInput.setAttribute('readonly', '');
      tempInput.style.position = 'fixed';
      tempInput.style.left = '-9999px';
      document.body.appendChild(tempInput);
      tempInput.select();
      document.execCommand('copy');
      document.body.removeChild(tempInput);
      showToast(successMsg);
    } catch (_err) {
      showToast('复制失败，请手动选中复制');
    }
  }

  /* ---------- 3. 移动端导航与弹窗控制 ---------- */
  const mobileMenuBtn = document.getElementById('mobileMenuBtn');
  const mobileMenu = document.getElementById('mobileMenu');
  mobileMenuBtn.addEventListener('click', () => mobileMenu.classList.toggle('hidden'));
  document.querySelectorAll('.mobile-nav-link').forEach((link) => {
    link.addEventListener('click', () => mobileMenu.classList.add('hidden'));
  });

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }

  ['openDocsBtn', 'mobileDocsBtn', 'footerDocsBtn'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) {
      btn.addEventListener('click', () => {
        mobileMenu.classList.add('hidden');
        openModal('docsModal');
      });
    }
  });

  ['heroChangelogTrigger', 'openChangelogBtn', 'footerChangelogBtn'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', () => openModal('changelogModal'));
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });
  ['docsModal', 'changelogModal', 'previewModal'].forEach((id) => {
    const overlay = document.getElementById(id);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal(id);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      ['docsModal', 'changelogModal', 'previewModal'].forEach(closeModal);
    }
  });

  /* ---------- 4. 顶部「创作对话 / 实时协作画布」双模式切换 ---------- */
  const tabBtnCreate = document.getElementById('tabBtnCreate');
  const tabBtnCanvas = document.getElementById('tabBtnCanvas');
  const panelCreate = document.getElementById('panelCreate');
  const panelCanvas = document.getElementById('panelCanvas');

  function switchMainTab(tab) {
    const isCreate = tab === 'create';
    panelCreate.classList.toggle('hidden', !isCreate);
    panelCanvas.classList.toggle('hidden', isCreate);

    tabBtnCreate.setAttribute('aria-selected', String(isCreate));
    tabBtnCanvas.setAttribute('aria-selected', String(!isCreate));

    if (isCreate) {
      tabBtnCreate.className = 'px-7 py-2 rounded-full text-[13.5px] font-medium transition-all bg-ink text-white shadow-sm';
      tabBtnCanvas.className = 'px-7 py-2 rounded-full text-[13.5px] font-medium transition-all text-muted hover:text-ink';
    } else {
      tabBtnCanvas.className = 'px-7 py-2 rounded-full text-[13.5px] font-medium transition-all bg-ink text-white shadow-sm';
      tabBtnCreate.className = 'px-7 py-2 rounded-full text-[13.5px] font-medium transition-all text-muted hover:text-ink';
      requestAnimationFrame(() => renderCanvasEdges());
    }
  }

  tabBtnCreate.addEventListener('click', () => switchMainTab('create'));
  tabBtnCanvas.addEventListener('click', () => switchMainTab('canvas'));

  /* ---------- 5. 创作卡与真实 Agent 原地确认生成流（确认后原地出图，不跳转画布） ---------- */
  const composerInput = document.getElementById('composerInput');
  const refTileBtn = document.getElementById('refTileBtn');
  const refSampleCard = document.getElementById('refSampleCard');
  const refSampleName = document.getElementById('refSampleName');
  const removeRefBtn = document.getElementById('removeRefBtn');
  const addLocalAssetBtn = document.getElementById('addLocalAssetBtn');
  const sendComposerBtn = document.getElementById('sendComposerBtn');
  const selectedModelLabel = document.getElementById('selectedModelLabel');
  const composerModeHint = document.getElementById('composerModeHint').querySelector('span:last-child');
  const modelSelectorBtn = document.getElementById('modelSelectorBtn');
  const modelDropdown = document.getElementById('modelDropdown');
  const paramsDrawer = document.getElementById('paramsDrawer');
  const promptPickerDrawer = document.getElementById('promptPickerDrawer');
  const agentThreadSection = document.getElementById('agentThreadSection');
  const agentThreadBody = document.getElementById('agentThreadBody');
  const threadModeBadge = document.getElementById('threadModeBadge');

  let hasReference = false;
  let referenceTitle = '极简光影.png';
  let currentMode = 'agent';
  let currentModel = 'gpt-5.4';
  let selectedRatio = '16:9';
  let preferredQuickKind = null;
  let isExpanded = false;
  let activeTimers = [];
  let previewCandidateTitle = '极简光影.png';

  function clearPendingTimers() {
    activeTimers.forEach((t) => clearTimeout(t));
    activeTimers = [];
  }

  function setReferenceState(active, name) {
    hasReference = active;
    if (name) {
      referenceTitle = name;
      refSampleName.textContent = name;
    }
    refSampleCard.classList.toggle('hidden', !active);
    showToast(active ? `已挂载参考图：${referenceTitle}` : '已移除参考素材');
  }

  refTileBtn.addEventListener('click', () => setReferenceState(!hasReference));
  addLocalAssetBtn.addEventListener('click', () => setReferenceState(true, '极简光影.png'));
  removeRefBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setReferenceState(false);
  });

  document.getElementById('previewUseAsRefBtn').addEventListener('click', () => {
    closeModal('previewModal');
    setReferenceState(true, previewCandidateTitle);
    composerInput.focus();
  });

  document.getElementById('expandComposerBtn').addEventListener('click', () => {
    isExpanded = !isExpanded;
    composerInput.rows = isExpanded ? 5 : 2;
    composerInput.style.minHeight = isExpanded ? '132px' : '60px';
  });

  function updateSendButtonState() {
    const hasText = composerInput.value.trim().length > 0;
    sendComposerBtn.classList.toggle('bg-ink', hasText);
    sendComposerBtn.classList.toggle('bg-[#9CA3AF]', !hasText);
  }
  composerInput.addEventListener('input', () => {
    preferredQuickKind = null;
    updateSendButtonState();
  });

  const modeConfig = {
    agent: {
      label: 'Agent 模式',
      placeholder: '描述你想完成的创作任务，Agent 会先整理提示词并给出生成卡片，确认后在当前对话直接出图...',
      model: 'gpt-5.4',
      hint: '先给生成卡片 · 确认后原地出图 · 自动同步多端'
    },
    image: {
      label: '图片创作',
      placeholder: '输入画面构图、光影与质感描述，调用自带渠道或官方体验点输出高清成图...',
      model: 'gpt-image-2.5',
      hint: '高清静帧直出 · 支持 BYOK / 官方体验点'
    },
    video: {
      label: '视频创作',
      placeholder: '上传首尾帧或参考图并描述镜头运动轨迹，直接提交视频生成任务...',
      model: 'seedance-v2',
      hint: '首尾帧 / 全能参考 · 切页后台继续生成'
    },
    audio: {
      label: '音频创作',
      placeholder: '输入需要朗读或配音的文案，可接入参考音频自动切换声音克隆...',
      model: 'MiMo-VoiceClone',
      hint: '语音合成与声音克隆 · 语气独立控制'
    }
  };

  document.querySelectorAll('.mode-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentMode = btn.getAttribute('data-mode');
      document.querySelectorAll('.mode-pill').forEach((p) => {
        p.className = 'mode-pill px-3 py-1.5 rounded-full text-[12.5px] font-medium text-muted hover:text-ink border border-transparent transition-all whitespace-nowrap';
      });
      btn.className = 'mode-pill px-3 py-1.5 rounded-full text-[12.5px] font-medium bg-white text-ink shadow-pill border border-[#E5E7EB] transition-all whitespace-nowrap';

      const cfg = modeConfig[currentMode];
      composerInput.placeholder = cfg.placeholder;
      currentModel = cfg.model;
      selectedModelLabel.textContent = cfg.model;
      composerModeHint.textContent = cfg.hint;
    });
  });

  modelSelectorBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    modelDropdown.classList.toggle('hidden');
  });

  document.querySelectorAll('.model-option').forEach((opt) => {
    opt.addEventListener('click', () => {
      currentModel = opt.getAttribute('data-model');
      selectedModelLabel.textContent = currentModel;
      modelDropdown.classList.add('hidden');
      showToast('已切换模型：' + currentModel);
    });
  });

  document.addEventListener('click', (e) => {
    if (!modelDropdown.contains(e.target) && !modelSelectorBtn.contains(e.target)) {
      modelDropdown.classList.add('hidden');
    }
  });

  document.getElementById('toggleParamsBtn').addEventListener('click', () => {
    promptPickerDrawer.classList.add('hidden');
    paramsDrawer.classList.toggle('hidden');
  });
  document.getElementById('togglePromptsBtn').addEventListener('click', () => {
    paramsDrawer.classList.add('hidden');
    promptPickerDrawer.classList.toggle('hidden');
  });
  document.getElementById('closePromptPicker').addEventListener('click', () => {
    promptPickerDrawer.classList.add('hidden');
  });

  document.querySelectorAll('.ratio-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedRatio = btn.getAttribute('data-ratio');
      document.querySelectorAll('.ratio-btn').forEach((r) => {
        r.className = 'ratio-btn px-2.5 py-1 rounded-full bg-white border border-hairline text-muted hover:text-ink';
      });
      btn.className = 'ratio-btn px-2.5 py-1 rounded-full bg-ink text-white font-medium';
    });
  });

  function fillPrompt(text, kind) {
    composerInput.value = text;
    preferredQuickKind = kind || null;
    updateSendButtonState();
    promptPickerDrawer.classList.add('hidden');
    composerInput.focus();
  }

  document.querySelectorAll('.quick-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      fillPrompt(chip.getAttribute('data-quick'), chip.getAttribute('data-quick-kind'));
    });
  });
  document.querySelectorAll('.preset-card').forEach((card) => {
    card.addEventListener('click', () => {
      fillPrompt(card.getAttribute('data-preset'), card.getAttribute('data-preset-kind'));
    });
  });

  function inferGenerationKind(text) {
    if (currentMode !== 'agent') return currentMode;
    if (preferredQuickKind) return preferredQuickKind;
    if (/视频|运镜|首尾帧|短片|动画/.test(text)) return 'video';
    if (/配音|音频|旁白|朗读|语音|克隆|TTS/i.test(text)) return 'audio';
    return 'image';
  }

  const kindDefinitions = {
    image: {
      title: '生成图片',
      models: ['gpt-image-2.5', 'flux-2-pro', 'nano-banana-2.1'],
      defaultModel: 'gpt-image-2.5',
      countOptions: ['1 张', '2 张', '4 张'],
      defaultCount: '4 张',
      icon: '<svg class="w-3.5 h-3.5 text-muted shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>'
    },
    video: {
      title: '生成视频',
      models: ['seedance-v2', 'veo-3-fast', 'sora-2'],
      defaultModel: 'seedance-v2',
      countOptions: ['5 秒 · 720P', '8 秒 · 1080P'],
      defaultCount: '5 秒 · 720P',
      icon: '<svg class="w-3.5 h-3.5 text-muted shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2"></rect></svg>'
    },
    audio: {
      title: '生成音频',
      models: ['MiMo-VoiceClone', 'gpt-4o-mini-tts'],
      defaultModel: 'MiMo-VoiceClone',
      countOptions: ['沉稳旁白 · MP3', '温和叙述 · WAV'],
      defaultCount: '沉稳旁白 · MP3',
      icon: '<svg class="w-3.5 h-3.5 text-muted shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>'
    }
  };

  function buildArtworkSvg(variantIndex) {
    const svgs = [
      `<svg class="w-full h-full" viewBox="0 0 240 160" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="240" height="160" fill="#F6F7F9"/>
        <circle cx="176" cy="48" r="24" fill="#E5E7EB"/>
        <rect x="46" y="42" width="88" height="82" rx="16" fill="#0B0B0C"/>
        <circle cx="90" cy="83" r="22" stroke="#FFFFFF" stroke-width="2" stroke-opacity="0.88"/>
        <circle cx="90" cy="83" r="6" fill="#FFFFFF"/>
        <path d="M150 124H202" stroke="#111827" stroke-width="2" stroke-linecap="round" stroke-opacity="0.35"/>
        <path d="M150 112H188" stroke="#111827" stroke-width="2" stroke-linecap="round" stroke-opacity="0.18"/>
      </svg>`,
      `<svg class="w-full h-full" viewBox="0 0 240 160" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="240" height="160" fill="#111214"/>
        <rect x="64" y="34" width="112" height="92" rx="18" fill="#1E2024" stroke="#FFFFFF" stroke-opacity="0.16"/>
        <circle cx="120" cy="80" r="26" stroke="#FFFFFF" stroke-width="1.6"/>
        <path d="M94 80H146M120 54V106" stroke="#FFFFFF" stroke-opacity="0.25" stroke-width="1.4"/>
        <circle cx="120" cy="80" r="7" fill="#FFFFFF"/>
      </svg>`,
      `<svg class="w-full h-full" viewBox="0 0 240 160" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="240" height="160" fill="#F9FAFB"/>
        <path d="M40 126L98 44L142 104L168 72L204 126H40Z" fill="#0B0B0C" fill-opacity="0.88"/>
        <circle cx="174" cy="40" r="14" stroke="#0B0B0C" stroke-width="1.8"/>
      </svg>`,
      `<svg class="w-full h-full" viewBox="0 0 240 160" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="240" height="160" fill="#F3F4F6"/>
        <rect x="44" y="34" width="152" height="92" rx="14" fill="#FFFFFF" stroke="#D1D5DB"/>
        <rect x="62" y="54" width="52" height="52" rx="10" fill="#0B0B0C"/>
        <rect x="126" y="58" width="52" height="8" rx="4" fill="#111827" fill-opacity="0.8"/>
        <rect x="126" y="74" width="40" height="6" rx="3" fill="#9CA3AF"/>
        <rect x="126" y="88" width="46" height="6" rx="3" fill="#D1D5DB"/>
      </svg>`
    ];
    return svgs[variantIndex % svgs.length];
  }

  function renderGeneratedOutput(container, kind, state) {
    if (kind === 'image') {
      const count = parseInt(state.spec, 10) || 4;
      const labels = ['主视角 · 棚拍光影', '暗调微距 · 材质特写', '构图留白 · 视觉海报', '三视图 · 结构方案'];
      const cols = count === 1 ? 'grid-cols-1 max-w-sm' : count === 2 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-4';
      container.innerHTML = `
        <div class="animate-fade-up space-y-2.5">
          <div class="grid ${cols} gap-2.5">
            ${Array.from({ length: count }).map((_, idx) => `
              <div class="group relative rounded-2xl border border-hairline bg-white overflow-hidden shadow-pill hover:border-ink/40 transition-all">
                <button type="button" data-preview-idx="${idx}" class="preview-art-btn block w-full aspect-[3/2] overflow-hidden text-left">
                  ${buildArtworkSvg(idx)}
                </button>
                <div class="px-2.5 py-2 flex items-center justify-between gap-1 bg-white border-t border-[#F3F4F6]">
                  <span class="text-[11px] font-medium text-ink truncate">${labels[idx % labels.length]}</span>
                  <button type="button" data-ref-label="成图_${idx + 1}.png" class="use-as-ref-btn shrink-0 text-[10.5px] text-muted hover:text-ink transition-colors">作参考图</button>
                </div>
              </div>
            `).join('')}
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted pt-1">
            <span>${escapeHtml(state.model)} · ${escapeHtml(state.ratio)} · 共 ${count} 张 · 已同步至同账号各端</span>
            <div class="flex items-center gap-2">
              <button type="button" class="save-asset-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">加入我的资产</button>
              <button type="button" class="download-demo-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">下载原图</button>
            </div>
          </div>
        </div>
      `;

      container.querySelectorAll('.preview-art-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-preview-idx'));
          previewCandidateTitle = `成图_${idx + 1}.png`;
          document.getElementById('previewModalTitle').textContent = labels[idx % labels.length];
          document.getElementById('previewModalMeta').textContent = `${state.model} · ${state.ratio} · 概念演示作品`;
          document.getElementById('previewModalBody').innerHTML = `<div class="w-full aspect-[3/2] rounded-2xl overflow-hidden border border-hairline shadow-sm">${buildArtworkSvg(idx)}</div>`;
          openModal('previewModal');
        });
      });
      container.querySelectorAll('.use-as-ref-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          setReferenceState(true, btn.getAttribute('data-ref-label'));
          composerInput.focus();
        });
      });
      container.querySelector('.save-asset-btn').addEventListener('click', () => showToast('已保存到「我的资产」并实时加密同步'));
      container.querySelector('.download-demo-btn').addEventListener('click', () => showToast('本地原图已准备好下载（演示模式）'));
      return;
    }

    if (kind === 'video') {
      container.innerHTML = `
        <div class="animate-fade-up rounded-2xl border border-hairline bg-white overflow-hidden shadow-pill">
          <div class="relative aspect-[16/9] max-h-[240px] w-full bg-[#111214] flex flex-col items-center justify-center text-white p-5">
            <div class="w-12 h-12 rounded-full bg-white/15 border border-white/25 flex items-center justify-center mb-3">
              <svg class="w-5 h-5 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
            </div>
            <div class="text-xs font-medium text-white/90">视频已生成完毕 · ${escapeHtml(state.spec)} · ${escapeHtml(state.ratio)}</div>
            <div class="mt-3 w-full max-w-xs h-1 rounded-full bg-white/20 overflow-hidden">
              <div class="video-progress-bar h-full w-1/3 bg-white rounded-full transition-all duration-700"></div>
            </div>
            <button type="button" class="play-video-demo-btn mt-3 px-3 py-1 rounded-full bg-white/15 hover:bg-white/25 text-[11px] font-medium transition-colors">点击预览播放进度</button>
          </div>
          <div class="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted bg-white">
            <span>${escapeHtml(state.model)} · 原生播放器直出 · 已同步至同账号各端</span>
            <div class="flex items-center gap-2">
              <button type="button" class="save-asset-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">加入我的资产</button>
              <button type="button" class="download-demo-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">保存 MP4</button>
            </div>
          </div>
        </div>
      `;
      let playing = false;
      const playBtn = container.querySelector('.play-video-demo-btn');
      const bar = container.querySelector('.video-progress-bar');
      playBtn.addEventListener('click', () => {
        playing = !playing;
        bar.style.width = playing ? '100%' : '33%';
        playBtn.textContent = playing ? '播放中（点击重置）' : '点击预览播放进度';
      });
      container.querySelector('.save-asset-btn').addEventListener('click', () => showToast('视频已保存到「我的资产」'));
      container.querySelector('.download-demo-btn').addEventListener('click', () => showToast('已准备好保存 MP4 视频文件（演示模式）'));
      return;
    }

    container.innerHTML = `
      <div class="animate-fade-up rounded-2xl border border-hairline bg-white p-4 shadow-pill space-y-3">
        <div class="audio-player-box flex items-center gap-3.5">
          <button type="button" class="toggle-audio-demo w-10 h-10 rounded-full bg-ink text-white flex items-center justify-center shrink-0 hover:bg-neutral-800 transition-colors" aria-label="试听音频">
            <svg class="w-4 h-4 translate-x-[1px]" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
          </button>
          <div class="min-w-0 flex-1">
            <div class="flex items-center justify-between text-xs mb-1.5">
              <span class="font-semibold text-ink">合成音频 · ${escapeHtml(state.spec)}</span>
              <span class="font-mono text-[11px] text-muted">00:14</span>
            </div>
            <div class="flex items-center gap-1 h-5">
              ${[40, 72, 55, 90, 48, 84, 66, 95, 58, 76, 44, 88, 62, 78, 50, 70, 42, 60].map((h, i) => `
                <span class="eq-bar flex-1 rounded-full bg-ink/75 origin-bottom" style="height:${h}%; animation-delay:${(i % 5) * 0.14}s;"></span>
              `).join('')}
            </div>
          </div>
        </div>
        <div class="pt-2 border-t border-[#F3F4F6] flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted">
          <span>${escapeHtml(state.model)} · 可按需手动加入我的资产</span>
          <div class="flex items-center gap-2">
            <button type="button" class="save-asset-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">加入我的资产</button>
            <button type="button" class="download-demo-btn px-2.5 py-1 rounded-full bg-track hover:bg-[#ECEEF2] text-ink font-medium transition-colors">下载音频</button>
          </div>
        </div>
      </div>
    `;
    const playerBox = container.querySelector('.audio-player-box');
    const toggleAudioBtn = container.querySelector('.toggle-audio-demo');
    toggleAudioBtn.addEventListener('click', () => {
      const active = playerBox.classList.toggle('audio-playing');
      showToast(active ? '正在试听合成音频波形（演示模式）' : '已暂停试听');
    });
    container.querySelector('.save-asset-btn').addEventListener('click', () => showToast('音频已保存到「我的资产」'));
    container.querySelector('.download-demo-btn').addEventListener('click', () => showToast('已准备好下载音频文件（演示模式）'));
  }

  function runInlineGeneration(cardEl, outputSlot, planSlot, replySlot, kind, state) {
    const badge = cardEl.querySelector('.card-status-badge');
    const controls = cardEl.querySelector('.card-edit-controls');
    if (controls) controls.classList.add('hidden');

    badge.className = 'card-status-badge inline-flex shrink-0 items-center gap-1.5 rounded-full border border-hairline bg-white px-2.5 py-0.5 text-[11px] font-medium text-muted';
    badge.innerHTML = `<svg class="w-3 h-3 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg><span>生成中…</span>`;

    outputSlot.classList.remove('hidden');
    outputSlot.innerHTML = `
      <div class="animate-fade-up rounded-2xl border border-hairline bg-[#FAFAFB] p-4 space-y-3">
        <div class="flex items-center justify-between text-xs">
          <span class="font-medium text-ink flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-live animate-pulse"></span>
            正在由客户端直连 ${escapeHtml(state.model)} 生成中，完成后自动加密同步多端…
          </span>
          <span class="font-mono text-[11px] text-muted">${escapeHtml(state.ratio)} · ${escapeHtml(state.spec)}</span>
        </div>
        <div class="grid ${kind === 'image' ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1'} gap-2.5">
          ${Array.from({ length: kind === 'image' ? (parseInt(state.spec, 10) || 4) : 1 }).map(() => `
            <div class="${kind === 'image' ? 'aspect-[3/2]' : 'h-24'} rounded-xl skeleton-shimmer border border-hairline/70"></div>
          `).join('')}
        </div>
      </div>
    `;

    const timer = setTimeout(() => {
      badge.className = 'card-status-badge inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-600/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700';
      badge.innerHTML = `<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg><span>已完成</span>`;

      if (planSlot) {
        planSlot.querySelectorAll('.plan-step-icon').forEach((icon) => {
          icon.innerHTML = `<svg class="w-3.5 h-3.5 text-emerald-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
        });
        planSlot.querySelectorAll('.plan-step-text').forEach((txt) => {
          txt.classList.add('line-through', 'text-muted');
        });
        const planCount = planSlot.querySelector('.plan-count-label');
        if (planCount) planCount.textContent = '任务规划 3/3';
      }

      renderGeneratedOutput(outputSlot, kind, state);

      if (replySlot) {
        replySlot.classList.remove('hidden');
        replySlot.innerHTML = `
          <p class="animate-fade-up text-[13.5px] text-muted leading-relaxed">
            已完成本次生成并加密同步至同账号工作区。你可以点击大图预览、将任意成图<span class="text-ink font-medium">设为参考图</span>继续多轮追踪迭代，或切到顶部「实时协作画布」体验节点拖拽与手机直投。
          </p>
        `;
      }
      showToast('生成完成，结果已同步至当前创作流');
    }, 1150);
    activeTimers.push(timer);
  }

  function triggerCreateSubmission() {
    const text = composerInput.value.trim();
    if (!text) {
      fillPrompt('生成一组极简黑白风格的智能硬件产品海报，输出 4 张棚拍质感成图', 'image');
      showToast('已填入示例任务，再次点击发送即可体验完整流程');
      return;
    }

    clearPendingTimers();
    const kind = inferGenerationKind(text);
    const def = kindDefinitions[kind];
    const state = {
      model: currentMode === 'agent' ? def.defaultModel : currentModel,
      ratio: selectedRatio,
      spec: def.defaultCount
    };

    threadModeBadge.textContent = modeConfig[currentMode].label;
    agentThreadSection.classList.remove('hidden');

    const refinedPrompt = hasReference
      ? `参考已挂载素材「${referenceTitle}」的主体与光影结构，${text}，保持画面干净克制与高精细度细节。`
      : `${text}，采用极简高级构图、自然柔光质感与精准细节刻画。`;

    agentThreadBody.innerHTML = `
      <div class="flex justify-end">
        <div class="max-w-[88%] rounded-2xl rounded-tr-sm bg-ink text-white px-4 py-2.5 text-[13.5px] leading-relaxed shadow-pill">
          ${hasReference ? `<div class="mb-1.5 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-white/15 text-[11px] text-white/90">参考图：${escapeHtml(referenceTitle)}</div>` : ''}
          <div>${escapeHtml(text)}</div>
        </div>
      </div>
      <div id="agentWorkingRow" class="flex items-center gap-2 text-xs text-muted">
        <svg class="w-3.5 h-3.5 animate-spin text-ink" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>
        <span>${currentMode === 'agent' ? 'Agent 正在理解需求并整理生成确认卡片…' : '正在提交直连生成任务…'}</span>
      </div>
      <div id="agentPlanSlot" class="hidden"></div>
      <div id="agentGenCardSlot" class="hidden"></div>
      <div id="agentOutputSlot" class="hidden"></div>
      <div id="agentReplySlot" class="hidden"></div>
    `;

    const workingRow = document.getElementById('agentWorkingRow');
    const planSlot = document.getElementById('agentPlanSlot');
    const cardSlot = document.getElementById('agentGenCardSlot');
    const outputSlot = document.getElementById('agentOutputSlot');
    const replySlot = document.getElementById('agentReplySlot');

    if (currentMode === 'agent') {
      const t = setTimeout(() => {
        workingRow.classList.add('hidden');

        planSlot.classList.remove('hidden');
        planSlot.innerHTML = `
          <div class="animate-fade-up rounded-2xl border border-hairline bg-[#FAFAFB] px-4 py-3">
            <div class="flex items-center justify-between mb-2">
              <span class="plan-count-label text-xs font-semibold text-ink">任务规划 2/3</span>
              <span class="text-[11px] text-subtle">update_plan</span>
            </div>
            <ol class="space-y-1.5 text-xs">
              <li class="flex items-center gap-2">
                <span class="plan-step-icon"><svg class="w-3.5 h-3.5 text-emerald-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg></span>
                <span class="plan-step-text line-through text-muted">解析主体需求${hasReference ? '与参考图编号' : ''}</span>
              </li>
              <li class="flex items-center gap-2">
                <span class="plan-step-icon"><svg class="w-3.5 h-3.5 text-emerald-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg></span>
                <span class="plan-step-text line-through text-muted">整理生成提示词并沿用当前偏好参数</span>
              </li>
              <li class="flex items-center gap-2">
                <span class="plan-step-icon"><span class="inline-block w-2 h-2 ml-0.5 rounded-full bg-ink"></span></span>
                <span class="plan-step-text font-medium text-ink">等待在生成卡片中确认后原地出图</span>
              </li>
            </ol>
          </div>
        `;

        cardSlot.classList.remove('hidden');
        cardSlot.innerHTML = `
          <section class="animate-fade-up rounded-2xl border border-hairline bg-white overflow-hidden shadow-pill">
            <div class="flex items-center justify-between gap-3 border-b border-[#F1F3F6] bg-[#FAFAFB] px-4 py-2.5">
              <div class="flex items-center gap-2 min-w-0">
                ${def.icon}
                <span class="text-xs font-semibold text-ink">${def.title}</span>
                <span class="text-[11px] text-subtle">由 Agent 发起</span>
              </div>
              <span class="card-status-badge inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-600/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-700">
                待确认
              </span>
            </div>
            <div class="p-4 space-y-3">
              <p class="rounded-xl bg-track px-3.5 py-2.5 text-[13px] text-ink leading-relaxed">${escapeHtml(refinedPrompt)}</p>
              <div class="card-edit-controls flex flex-wrap items-center gap-2 pt-1">
                <select class="card-model-select h-8 rounded-full border border-hairline bg-white px-3 text-xs font-medium text-ink focus:outline-none focus:border-ink/40">
                  ${def.models.map((m) => `<option value="${m}" ${m === state.model ? 'selected' : ''}>${m}</option>`).join('')}
                </select>
                <select class="card-spec-select h-8 rounded-full border border-hairline bg-white px-3 text-xs font-medium text-ink focus:outline-none focus:border-ink/40">
                  ${def.countOptions.map((opt) => `<option value="${opt}" ${opt === state.spec ? 'selected' : ''}>${opt}</option>`).join('')}
                </select>
                ${kind !== 'audio' ? `
                  <select class="card-ratio-select h-8 rounded-full border border-hairline bg-white px-3 text-xs font-medium text-ink focus:outline-none focus:border-ink/40">
                    ${['16:9', '3:4', '1:1'].map((r) => `<option value="${r}" ${r === state.ratio ? 'selected' : ''}>比例 ${r}</option>`).join('')}
                  </select>
                ` : ''}
                <div class="ml-auto flex items-center gap-2">
                  <button type="button" class="card-reject-btn px-3 py-1.5 rounded-full text-xs font-medium text-muted hover:text-ink hover:bg-track transition-colors">拒绝</button>
                  <button type="button" class="card-confirm-btn px-4 py-1.5 rounded-full bg-ink text-white text-xs font-medium hover:bg-neutral-800 transition-colors">确认生成</button>
                </div>
              </div>
            </div>
          </section>
        `;

        const cardEl = cardSlot.querySelector('section');
        const modelSelect = cardEl.querySelector('.card-model-select');
        const specSelect = cardEl.querySelector('.card-spec-select');
        const ratioSelect = cardEl.querySelector('.card-ratio-select');

        modelSelect.addEventListener('change', () => { state.model = modelSelect.value; });
        specSelect.addEventListener('change', () => { state.spec = specSelect.value; });
        if (ratioSelect) {
          ratioSelect.addEventListener('change', () => { state.ratio = ratioSelect.value; });
        }

        cardEl.querySelector('.card-reject-btn').addEventListener('click', () => {
          const badge = cardEl.querySelector('.card-status-badge');
          badge.className = 'card-status-badge inline-flex shrink-0 items-center gap-1 rounded-full border border-hairline bg-white px-2.5 py-0.5 text-[11px] font-medium text-muted';
          badge.textContent = '已拒绝';
          cardEl.querySelector('.card-edit-controls').classList.add('hidden');
          replySlot.classList.remove('hidden');
          replySlot.innerHTML = `<p class="text-xs text-muted">已拒绝这张生成卡片，你可以调整上方输入要求让 Agent 重新规划。</p>`;
          showToast('已拒绝本次生成卡片');
        });

        cardEl.querySelector('.card-confirm-btn').addEventListener('click', () => {
          runInlineGeneration(cardEl, outputSlot, planSlot, replySlot, kind, state);
        });
      }, 380);
      activeTimers.push(t);
      return;
    }

    workingRow.classList.add('hidden');
    cardSlot.classList.remove('hidden');
    cardSlot.innerHTML = `
      <section class="animate-fade-up rounded-2xl border border-hairline bg-white overflow-hidden shadow-pill">
        <div class="flex items-center justify-between gap-3 border-b border-[#F1F3F6] bg-[#FAFAFB] px-4 py-2.5">
          <div class="flex items-center gap-2 min-w-0">
            ${def.icon}
            <span class="text-xs font-semibold text-ink">${def.title}</span>
            <span class="text-[11px] text-subtle">直接生成</span>
          </div>
          <span class="card-status-badge"></span>
        </div>
      </section>
    `;
    runInlineGeneration(cardSlot.querySelector('section'), outputSlot, null, replySlot, kind, state);
  }

  sendComposerBtn.addEventListener('click', triggerCreateSubmission);
  composerInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      triggerCreateSubmission();
    }
  });

  document.getElementById('clearThreadBtn').addEventListener('click', () => {
    clearPendingTimers();
    agentThreadSection.classList.add('hidden');
    agentThreadBody.innerHTML = '';
  });

  /* ---------- 6. Tab 2：迷你实时协作画布拖拽 + 手机灵感直投模拟 ---------- */
  const stage = document.getElementById('miniCanvasStage');
  const edgesSvg = document.getElementById('canvasEdgesSvg');
  const canvasNodes = Array.from(document.querySelectorAll('.canvas-node'));
  const miniCanvasSyncLog = document.getElementById('miniCanvasSyncLog');

  const defaultPositions = {
    prompt: { left: '4%', top: '13%' },
    ref: { left: '5%', top: '55%' },
    agent: { left: '38%', top: '33%' },
    output: { left: '69%', top: '23%' }
  };

  const edgeConnections = [
    ['node-prompt', 'node-agent'],
    ['node-ref', 'node-agent'],
    ['node-agent', 'node-output']
  ];

  function renderCanvasEdges() {
    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width === 0 || stageRect.height === 0) return;

    edgesSvg.setAttribute('viewBox', `0 0 ${stageRect.width} ${stageRect.height}`);
    edgesSvg.innerHTML = '';

    edgeConnections.forEach(([fromId, toId]) => {
      const fromEl = document.getElementById(fromId);
      const toEl = document.getElementById(toId);
      if (!fromEl || !toEl) return;

      const r1 = fromEl.getBoundingClientRect();
      const r2 = toEl.getBoundingClientRect();

      const x1 = r1.right - stageRect.left;
      const y1 = r1.top + r1.height / 2 - stageRect.top;
      const x2 = r2.left - stageRect.left;
      const y2 = r2.top + r2.height / 2 - stageRect.top;

      const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#111827');
      path.setAttribute('stroke-opacity', '0.28');
      path.setAttribute('stroke-width', '1.75');
      path.setAttribute('stroke-dasharray', '4 4');
      edgesSvg.appendChild(path);

      [[x1, y1], [x2, y2]].forEach(([cx, cy]) => {
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('cx', cx);
        dot.setAttribute('cy', cy);
        dot.setAttribute('r', '3.2');
        dot.setAttribute('fill', '#0B0B0C');
        edgesSvg.appendChild(dot);
      });
    });
  }

  let activeDragNode = null;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let zCounter = 10;

  canvasNodes.forEach((node) => {
    node.addEventListener('pointerdown', (e) => {
      activeDragNode = node;
      zCounter += 1;
      node.style.zIndex = zCounter;
      const rect = node.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      node.setPointerCapture(e.pointerId);
    });

    node.addEventListener('pointermove', (e) => {
      if (activeDragNode !== node) return;
      const stageRect = stage.getBoundingClientRect();
      let newLeft = e.clientX - stageRect.left - dragOffsetX;
      let newTop = e.clientY - stageRect.top - dragOffsetY;

      newLeft = Math.max(8, Math.min(stageRect.width - node.offsetWidth - 8, newLeft));
      newTop = Math.max(8, Math.min(stageRect.height - node.offsetHeight - 8, newTop));

      node.style.left = newLeft + 'px';
      node.style.top = newTop + 'px';
      renderCanvasEdges();
    });

    node.addEventListener('pointerup', (e) => {
      if (activeDragNode === node) {
        node.releasePointerCapture(e.pointerId);
        activeDragNode = null;
        if (miniCanvasSyncLog) {
          miniCanvasSyncLog.textContent = '刚刚：节点布局已通过 SSE 实时广播至 4 端';
        }
      }
    });
  });

  // 模拟手机灵感采集直投画布
  const mobilePushSamples = [
    {
      file: '木纹实拍_手机.jpg',
      prompt: '参考手机刚刚拍下的胡桃木自然纹理与暖调侧逆光，重新渲染这组桌面音箱。'
    },
    {
      file: '展厅灯光_速拍.jpg',
      prompt: '语音听写直投：保留金属倒角细节，改用展厅冷暖双色轮廓光，输出 4 张对比。'
    },
    {
      file: '手绘草图_笔记.png',
      prompt: '按草图比例调整机身弧度，保留极简哑光质感，生成多角度棚拍海报。'
    }
  ];
  let mobilePushIdx = 0;

  document.getElementById('simulateMobilePushBtn').addEventListener('click', () => {
    const sample = mobilePushSamples[mobilePushIdx % mobilePushSamples.length];
    mobilePushIdx += 1;

    const promptNode = document.getElementById('node-prompt');
    const refNode = document.getElementById('node-ref');
    document.getElementById('canvasPromptPreview').textContent = sample.prompt;
    document.getElementById('promptNodeTag').textContent = '手机直投';
    document.getElementById('refSourceBadge').textContent = 'P2P 直投原图';
    document.getElementById('refFileName').textContent = sample.file;
    document.getElementById('outputSyncStatus').textContent = '等待新一轮同步';
    if (miniCanvasSyncLog) {
      miniCanvasSyncLog.textContent = `刚刚：已接收手机投送「${sample.file}」并自动连线`;
    }

    [promptNode, refNode].forEach((el) => {
      el.classList.add('ring-2', 'ring-emerald-500/60');
      setTimeout(() => el.classList.remove('ring-2', 'ring-emerald-500/60'), 900);
    });
    setTimeout(() => {
      document.getElementById('outputSyncStatus').textContent = '4 端已同步';
    }, 950);
    showToast(`已收到手机直投灵感：${sample.file}`);
  });

  document.getElementById('resetCanvasBtn').addEventListener('click', () => {
    Object.keys(defaultPositions).forEach((key) => {
      const el = document.getElementById('node-' + key);
      if (el) {
        el.style.left = defaultPositions[key].left;
        el.style.top = defaultPositions[key].top;
      }
    });
    requestAnimationFrame(renderCanvasEdges);
    if (miniCanvasSyncLog) miniCanvasSyncLog.textContent = '最近同步：4 端状态一致';
    showToast('画布节点已恢复默认布局');
  });

  window.addEventListener('resize', () => {
    if (!panelCanvas.classList.contains('hidden')) renderCanvasEdges();
  });

  /* ---------- 7. 核心亮点一：四端实时云同步全景交互舞台 ---------- */
  const syncScenes = {
    cloud: {
      stageBadge: '同账号 4 端在线 · SSE 实时通道已连接',
      node1Role: 'Windows 桌面端',
      node1Tag: '正在编辑',
      node1Detail: '新增 4 张 2K 棚拍成图与自定义调用脚本',
      node1Meta: '本机工作区 · 已加密',
      hubTitle: 'SSE 实时推送 + P2P 直连',
      hubTag: '25s 心跳',
      hubDesc: '变更经 SSE 毫秒级广播；在线设备优先点对点直连拉取大素材，离线或跨网不通时自动回退加密云端副本。',
      hubFootLeft: 'Tink 1 MiB 流式密文',
      hubFootRight: '零知识盲区',
      peers: [
        { name: 'Web 浏览器', status: '已即时更新', desc: '免配对登录即接续，画布与偏好秒级刷新' },
        { name: 'Android 手机/平板', status: 'P2P 直连拉图', desc: '原生 1 MiB 磁盘流式解密，200 MiB 视频不爆内存' },
        { name: '鸿蒙 HarmonyOS', status: '常驻监听中', desc: '常驻原生网络会话，弱网稳定接续大素材' }
      ],
      latency: 'SSE 实时推送 · P2P 优先',
      eyebrow: 'PERSONAL CLOUD WORKSPACE',
      title: '登录一次账号，四端自动接续',
      summary: '基于 OPAQUE 零知识账号登录，换设备不再需要反复导包配对。在电脑上改到一半的画布、手机上聊了一半的 Agent 对话，甚至你配好的模型渠道与 API Key，打开另一台设备即刻到位。',
      bullets: [
        '优先同步模型渠道、API Key、自定义脚本与偏好设置，换机立刻能生成',
        'SSE 长连接即时接收远端变更，断线自动降级 30 秒轮询兜底',
        '同账号在线设备自动协商 P2P 点对点直连，大素材省流极速传输',
        '手机端自动跳过重型画布密文，专注轻快同步创作记录与资产库'
      ],
      footerBadge: '本地完整保存 · 重连自动合并',
      scope: '画布 · 对话 · 资产 · 渠道 · 偏好'
    },
    collab: {
      stageBadge: '独立协作工作区 · 3 名协作者实时在线',
      node1Role: '主创 · 桌面端（所有者）',
      node1Tag: '节点生成中',
      node1Detail: '正在生成主视觉分镜，其他成员自动看到锁定状态',
      node1Meta: '独立协作副本 · Epoch v2',
      hubTitle: '协同码邀请 + 状态广播',
      hubTag: 'ic1.… 24h',
      hubDesc: '仅同步主动复制到该协作区的画布与引用素材；撤销成员瞬间断开 SSE 并轮换工作区新密钥。',
      hubFootLeft: '单区默认上限 10 人',
      hubFootRight: '私人 Key 严格隔离',
      peers: [
        { name: '同事 A · Web 端', status: '同步锁定态', desc: '节点显示「对方生成中」，防止重复提交扣费' },
        { name: '同事 B · 桌面端', status: '实时调整连线', desc: '使用自己的模型渠道继续润色下游分镜' },
        { name: '外部评审 · 手机', status: '扫码入场', desc: '24 小时一次性协同码，随时可撤销踢出' }
      ],
      latency: '协作副本物理隔离 · 即时轮换密钥',
      eyebrow: 'SHARED COLLABORATION',
      title: '发一个协同码，团队实时共创同一块画布',
      summary: '无需共享整个个人账号。将需要协作的画布「复制为独立副本」放入协作工作区，生成 24 小时一次性协同码（支持手机扫码与 PC 输入），同事立刻加入一起改图。',
      bullets: [
        '物理复制隔离：只同步共享画布及其引用素材，私人画布与资产绝不外泄',
        'API Key 各自独立：同事使用自己的模型渠道或体验点，绝不接触你的密钥',
        '防冲突状态同步：一方正在生成节点时，另一端自动显示禁用态「生成中」',
        '一键撤销成员：服务端立即断开连接并递增代际轮换密钥，后续内容不可解'
      ],
      footerBadge: '随时撤销成员 · 本机副本留存',
      scope: '仅限协作区共享画布副本与引用素材'
    },
    lan: {
      stageBadge: '局域网工作区已开启 · 零云端纯内网',
      node1Role: 'Windows 桌面端（主机）',
      node1Tag: 'HTTPS 共享',
      node1Detail: '自动优选物理局域网网卡，提供自签名证书指纹校验',
      node1Meta: '192.168.x.x · 零账号',
      hubTitle: '局域网 HTTPS 双向直连',
      hubTag: '零公网流量',
      hubDesc: '同 Wi-Fi 下扫码或输入配对码即可双向同步；按键对账增量同步，断网各自独立保存，重连三方合并。',
      hubFootLeft: '证书指纹防中间人',
      hubFootRight: '与云同步互斥防套娃',
      peers: [
        { name: '平板 · 触控画布', status: '局域网直连', desc: '满速内网传输高清原图与视频，零带宽限制' },
        { name: '手机 · 随手创作', status: '按键对账中', desc: '自动跳过未变更画布，单条改动秒级同步' },
        { name: '另一台电脑 · Web', status: '三方合并就绪', desc: '断线各自改完不丢数据，重连自动合并' }
      ],
      latency: '纯内网满速传输 · 无需注册登录',
      eyebrow: 'LOCAL LAN SYNC',
      title: '不想上云？同 Wi-Fi 也能多端实时同步',
      summary: '在桌面端一键开启「局域网工作区」，完全不需要登录任何云端账号。同一局域网下的手机、平板和电脑扫码即可建立 HTTPS 加密直连，内网满速同步大素材。',
      bullets: [
        '零账号门槛、零公网流量，适合对内网保密要求极高的工作室与个人',
        '支持自签名证书指纹校验与设备随时撤销，防止陌生设备接入',
        '断线时各设备独立保存，重连后基于共同版本基线自动执行三方合并',
        '与云端同步实时三方互斥，彻底杜绝来回同步造成的套娃冲突'
      ],
      footerBadge: '断线独立保存 · 重连三方合并',
      scope: '画布 · 对话 · 资产 · 渠道 · 脚本 · 偏好'
    }
  };

  let activeSyncScene = 'cloud';
  let syncPulseTimers = [];

  function renderSyncScene(key) {
    activeSyncScene = key;
    const s = syncScenes[key];
    syncPulseTimers.forEach((t) => clearTimeout(t));
    syncPulseTimers = [];

    document.querySelectorAll('.sync-scene-btn').forEach((btn) => {
      const active = btn.getAttribute('data-sync-scene') === key;
      btn.className = active
        ? 'sync-scene-btn px-4 py-2 rounded-full text-xs sm:text-[13px] font-medium bg-ink text-white shadow-sm transition-all'
        : 'sync-scene-btn px-4 py-2 rounded-full text-xs sm:text-[13px] font-medium text-muted hover:text-ink transition-all';
    });

    document.getElementById('syncStageBadge').textContent = s.stageBadge;
    document.getElementById('syncNode1Role').textContent = s.node1Role;
    document.getElementById('syncNode1Tag').textContent = s.node1Tag;
    document.getElementById('syncNode1Detail').textContent = s.node1Detail;
    document.getElementById('syncNode1Meta').textContent = s.node1Meta;
    document.getElementById('syncHubTitle').textContent = s.hubTitle;
    document.getElementById('syncHubTag').textContent = s.hubTag;
    document.getElementById('syncHubDesc').textContent = s.hubDesc;
    document.getElementById('syncHubFootLeft').textContent = s.hubFootLeft;
    document.getElementById('syncHubFootRight').textContent = s.hubFootRight;

    const peerCards = document.querySelectorAll('.sync-peer-card');
    s.peers.forEach((peer, idx) => {
      const card = peerCards[idx];
      if (!card) return;
      document.getElementById(`syncPeer${idx + 1}Name`).textContent = peer.name;
      document.getElementById(`syncPeer${idx + 1}Desc`).textContent = peer.desc;
      const st = card.querySelector('.sync-peer-status');
      if (st) st.textContent = peer.status;
    });

    document.getElementById('syncLatencyTag').textContent = s.latency;
    document.getElementById('syncPanelEyebrow').textContent = s.eyebrow;
    document.getElementById('syncPanelTitle').textContent = s.title;
    document.getElementById('syncPanelSummary').textContent = s.summary;
    document.getElementById('syncPanelFooterBadge').textContent = s.footerBadge;
    document.getElementById('syncPanelScope').textContent = s.scope;

    document.getElementById('syncPanelBullets').innerHTML = s.bullets
      .map((item) => `
        <li class="flex items-start gap-2.5">
          <svg class="w-4 h-4 mt-0.5 text-emerald-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
          <span>${escapeHtml(item)}</span>
        </li>
      `)
      .join('');
  }

  document.querySelectorAll('.sync-scene-btn').forEach((btn) => {
    btn.addEventListener('click', () => renderSyncScene(btn.getAttribute('data-sync-scene')));
  });
  renderSyncScene('cloud');

  // 点击「模拟一次实时同步」触发四端波次联动动效
  document.getElementById('triggerSyncPulseBtn').addEventListener('click', () => {
    syncPulseTimers.forEach((t) => clearTimeout(t));
    syncPulseTimers = [];

    const primary = document.getElementById('syncDevicePrimary');
    const hub = document.getElementById('syncHubCard');
    const peers = Array.from(document.querySelectorAll('.sync-peer-card'));
    const scene = syncScenes[activeSyncScene];

    primary.classList.add('ring-2', 'ring-ink/50');
    document.getElementById('syncNode1Tag').textContent = '推送变更中…';

    syncPulseTimers.push(setTimeout(() => {
      primary.classList.remove('ring-2', 'ring-ink/50');
      document.getElementById('syncNode1Tag').textContent = scene.node1Tag;
      hub.classList.add('ring-2', 'ring-emerald-400/70');
    }, 280));

    peers.forEach((card, idx) => {
      const statusEl = card.querySelector('.sync-peer-status');
      syncPulseTimers.push(setTimeout(() => {
        if (idx === 0) hub.classList.remove('ring-2', 'ring-emerald-400/70');
        card.classList.add('border-emerald-400', 'bg-emerald-50/40');
        if (statusEl) statusEl.textContent = '接收同步中…';
      }, 480 + idx * 180));

      syncPulseTimers.push(setTimeout(() => {
        card.classList.remove('border-emerald-400', 'bg-emerald-50/40');
        if (statusEl) statusEl.textContent = '✓ ' + scene.peers[idx].status;
      }, 960 + idx * 180));
    });

    showToast('已模拟一次全端实时加密同步广播');
  });

  /* ---------- 8. 核心亮点二：多图对比滑杆微互动 ---------- */
  const miniCompareSlider = document.getElementById('miniCompareSlider');
  const miniCompareTop = document.getElementById('miniCompareTop');
  const miniCompareLine = document.getElementById('miniCompareLine');

  if (miniCompareSlider && miniCompareTop && miniCompareLine) {
    miniCompareSlider.addEventListener('input', () => {
      const val = Number(miniCompareSlider.value);
      miniCompareTop.style.clipPath = `inset(0 ${100 - val}% 0 0)`;
      miniCompareLine.style.left = `${val}%`;
    });
  }

  /* ---------- 9. 端到端加密与数据主权（按当前系统真实架构三档切换） ---------- */
  const privacyData = {
    personal: {
      step1Tag: '明文仅驻留本机',
      step1Title: '你的设备 · 本地存储',
      step1Desc: 'Web 持久化在浏览器 IndexedDB，桌面版保存在本机工作区目录，移动端写入应用私有目录；模型请求由设备或本机服务直接发起。',
      step2Tag: 'OPAQUE RFC 9807',
      step2Title: '零知识认证 + Tink 分块加密',
      step2Desc: '基于 OPAQUE 协议登录，明文密码永不离设备；媒体素材使用 Tink AES-GCM-HKDF Streaming（1 MiB 密文分块，单素材默认上限 200 MiB）流式加解密，多端同账号免配对自动接续。',
      step3Tag: '服务端盲区',
      step3Title: 'SSE 推送 + P2P 加速 · 仅存密文',
      step3Desc: '在线同账号设备优先 P2P 点对点直连下载加密素材；云服务仅存密文副本（默认本地磁盘自签限时链接，可选私有 S3），通过 SSE 实时推送变更，配额内长期保留、随时可清空。',
      specs: [
        'OPAQUE 零知识认证（令牌 15m · 最长续期 30d）',
        'Tink AES-GCM-HKDF · 1 MiB 密文块',
        '在线设备优先 P2P 直连 · 离线回退加密云端',
        '默认单区 1 GiB · 随时可一键清理云副本'
      ],
      syncTitle: '加密同步至个人云工作区（服务端仅见密文）',
      privateTitle: '严格留在本机（服务端永不可见）',
      cloud: [
        '画布项目、节点连线与画布助手聊天记录（端到端密文）',
        '我的资产库（图片 / 视频 / 音频 / 文本及文件夹）与 1 MiB 分块加密素材',
        '创作页历史记录、Agent 会话记录与工作台生成偏好设置',
        '个人模型渠道、API Key、模型调用方式与自定义调用脚本（仅本人账号密钥可解）'
      ],
      local: [
        '账号明文密码（OPAQUE 认证流程密码不出设备）',
        '一次性紧急恢复密钥（注册时仅展示一次，由你离线保管用于找回密码与解密）',
        '自带渠道的实时生图 / 视频 / 对话模型请求流量（直达你配置的模型服务）',
        '未开启云同步或断线期间的本地草稿与 WebP 缩略图缓存'
      ]
    },
    shared: {
      step1Tag: '物理复制隔离',
      step1Title: '复制画布副本 · 放入协作区',
      step1Desc: '新建独立协作工作区后，主动将要共享的画布「复制为独立副本」放入，系统自动带上该画布引用的素材副本；原个人画布与其他资产完全不动。',
      step2Tag: '一人一码 · 24h',
      step2Title: '一次性协同码 + 代际轮换密钥',
      step2Desc: '所有者生成 24 小时有效、仅可兑换一次的协同码（ic1.…，支持移动端扫码与 PC 输入）邀请同事。撤销成员时立即递增代际（Epoch）并轮换新工作区密钥。',
      step3Tag: '即时撤销阻断',
      step3Title: 'SSE 实时推送 · 仅转发共享副本',
      step3Desc: '云端通过 SSE 推送协作区画布变更与生成占用状态（避免双端重复提交）；移除成员后立刻断开连接并拒绝新读写与素材拉取，成员本机旧副本互不干扰。',
      specs: [
        '协作范围仅限共享画布及其引用素材（projects）',
        '协同码 ic1.… 24 小时有效 · 单次兑换',
        '单协作区默认上限 10 人 · 单账号 10 个协作区',
        '撤销成员即刻轮换密钥（Epoch 递增）'
      ],
      syncTitle: '进入协作工作区（仅协作成员可解）',
      privateTitle: '严格留在个人空间（绝不进入协作区）',
      cloud: [
        '主动复制到该协作工作区的共享画布副本（独立工作区密钥加密）',
        '共享画布内部所引用的图片、视频与音频素材副本',
        '协作成员的编辑变更与实时生成中状态同步',
        '协作区成员名单、角色权限（所有者 / 协作者）与多代际密钥封套'
      ],
      local: [
        '你的个人模型渠道、API Key 与计费凭据（同事各自使用自己的渠道生图）',
        '个人空间内的原画布、我的资产库与其他未共享项目',
        '个人创作历史记录、画布私聊与自定义调用脚本',
        '撤销成员后的所有后续写入（新代际密钥加密，已撤销成员无法解密）'
      ]
    },
    local: {
      step1Tag: '无需注册登录',
      step1Title: '纯本地离线 · 零账号门槛',
      step1Desc: '不登录任何云账号即可使用全部核心功能。纯 Web 数据存在浏览器，桌面版完整落在你指定的本机目录，模型凭据只留在本机工作区。',
      step2Tag: '局域网 HTTPS',
      step2Title: '本机一键共享 · 证书指纹配对',
      step2Desc: '在桌面版开启「局域网工作区」共享，同 Wi-Fi 下的 Android、鸿蒙、桌面与独立 Web 可通过扫码或配对码 + 证书指纹直连双向同步，并支持局域网手机灵感直投。',
      step3Tag: '三方互斥与合并',
      step3Title: '断线独立保存 · 重连三方合并',
      step3Desc: '局域网共享、局域网同步与云端同步实时三方互斥，杜绝套娃冲突。断网时各设备独立编辑保存，重连后基于共同版本基线执行三方合并。',
      specs: [
        '零云端账号 · 零公网中转流量',
        '局域网 HTTPS 证书指纹校验 + 设备随时撤销',
        '支持桌面版 MCP 连接 Codex 与 Claude Code',
        '局域网共享与云端同步自动互斥保护'
      ],
      syncTitle: '局域网已配对设备间双向同步',
      privateTitle: '仅留本机 · 不离设备与内网',
      cloud: [
        '画布项目、节点连线、我的资产库与文件夹结构',
        '创作页历史记录、Agent 对话、画布助手会话与偏好设置',
        '模型渠道配置、API Key、模型调用方式与自定义调用脚本',
        '图片、视频与音频原件（局域网内满速直接传输）'
      ],
      local: [
        '无任何云端副本与公网同步服务器依赖',
        '仅在本地生成的 WebP 缩略图缓存与画布视口偏好',
        '仅限本机访问的 MCP 工具通道（保护工作区文件与密钥安全）',
        '随时可手工导出备份的纯本地画布归档与工作区目录'
      ]
    }
  };

  const privacyButtons = {
    personal: document.getElementById('privacyModePersonal'),
    shared: document.getElementById('privacyModeShared'),
    local: document.getElementById('privacyModeLocal')
  };

  function renderPrivacyMode(mode) {
    const d = privacyData[mode];
    Object.entries(privacyButtons).forEach(([key, btn]) => {
      const active = key === mode;
      btn.className = active
        ? 'px-4 sm:px-5 py-2 rounded-full text-[13px] font-medium bg-ink text-white shadow-sm transition-all'
        : 'px-4 sm:px-5 py-2 rounded-full text-[13px] font-medium text-muted hover:text-ink transition-all';
    });

    document.getElementById('flowStep1Tag').textContent = d.step1Tag;
    document.getElementById('flowStep1Title').textContent = d.step1Title;
    document.getElementById('flowStep1Desc').textContent = d.step1Desc;
    document.getElementById('flowStep2Tag').textContent = d.step2Tag;
    document.getElementById('flowStep2Title').textContent = d.step2Title;
    document.getElementById('flowStep2Desc').textContent = d.step2Desc;
    document.getElementById('flowStep3Tag').textContent = d.step3Tag;
    document.getElementById('flowStep3Title').textContent = d.step3Title;
    document.getElementById('flowStep3Desc').textContent = d.step3Desc;

    document.getElementById('syncListTitle').textContent = d.syncTitle;
    document.getElementById('privateListTitle').textContent = d.privateTitle;

    document.getElementById('privacySpecBar').innerHTML = d.specs
      .map((spec) => `<span class="inline-flex items-center gap-1.5"><span class="w-1 h-1 rounded-full bg-ink/50"></span>${escapeHtml(spec)}</span>`)
      .join('');

    document.getElementById('cloudSyncList').innerHTML = d.cloud
      .map((item) => `<li class="flex items-start gap-2.5"><span class="mt-2 w-1.5 h-1.5 rounded-full bg-ink shrink-0"></span><span>${escapeHtml(item)}</span></li>`)
      .join('');

    document.getElementById('localOnlyList').innerHTML = d.local
      .map((item) => `<li class="flex items-start gap-2.5"><span class="mt-2 w-1.5 h-1.5 rounded-full bg-[#9CA3AF] shrink-0"></span><span>${escapeHtml(item)}</span></li>`)
      .join('');
  }

  Object.entries(privacyButtons).forEach(([key, btn]) => {
    btn.addEventListener('click', () => renderPrivacyMode(key));
  });
  renderPrivacyMode('personal');

  /* ---------- 10. 客户端下载中心（智能聚焦工作台 + 动态接入云服务 /v1/releases） ---------- */
  const PLATFORMS = ['desktop', 'web', 'android', 'harmony'];

  function detectRecommendedPlatform() {
    const ua = navigator.userAgent || '';
    if (/HarmonyOS|OpenHarmony/i.test(ua)) return 'harmony';
    if (/Android/i.test(ua)) return 'android';
    if (/Windows|Macintosh|Linux/i.test(ua) && !/Mobile/i.test(ua)) return 'desktop';
    return 'web';
  }

  const recommendedPlatform = detectRecommendedPlatform();
  let activePlatform = recommendedPlatform;
  let activeChannel = SITE_CONFIG.releaseChannel;
  let cloudConnected = false;
  let pendingPlatforms = new Set();

  const platformMeta = {
    desktop: {
      name: '桌面端',
      shortName: '桌面端',
      subtitle: 'Windows 桌面工作台 · 本地服务 + 局域网主机',
      desc: '完整形态的本地工作台，内置本地模型服务与磁盘工作区，支持云端实时同步、P2P 设备直连、局域网 HTTPS 共享、手机灵感直投以及 MCP 外部 Agent 接入。',
      bullets: [
        '本地服务独立保管模型密钥，不暴露给页面层，轻松管理海量原件',
        '一键开启「局域网工作区」共享与手机扫码采集，断网也能正常创作',
        '开放标准 MCP 接入 Codex / Claude Code，内置插件市场与多图盲选'
      ],
      icon: '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>'
    },
    web: {
      name: 'Web 工作台',
      shortName: 'Web',
      subtitle: '免安装网页版 · 打开浏览器即可实时同步',
      desc: '打开浏览器即可进入完整无限画布与创作页，登录云账号即刻开启四端实时云同步与 P2P 加速，也支持直接扫码绑定手机接收加密灵感直投。',
      bullets: [
        '免安装即开即用，桌面浏览器与平板触控均获完整支持',
        '支持多端同账号实时云同步、独立协作工作区与手机加密采集'
      ],
      icon: '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>'
    },
    android: {
      name: 'Android 客户端',
      shortName: 'Android',
      subtitle: '官方签名 APK · 手机灵感采集 + 平板触控画布',
      desc: '针对 Android 原生网络流、私有存储与系统分享深度适配：手机专注 Agent 创作、随拍/语音灵感直投和远程挑图；平板完整保留触控无限画布与双向离线直连。',
      bullets: [
        '1 MiB 分块原生磁盘流式加解密，轻松同步 200 MiB 高清视频不爆内存',
        '支持系统分享、拍照与语音听写直投画布，并实时接收批次成图挑图通知',
        '与 Web、桌面、鸿蒙同账号实时云同步，也支持局域网 HTTPS 满速同步'
      ],
      icon: '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2.5"></rect><line x1="12" y1="18" x2="12.01" y2="18"></line></svg>'
    },
    harmony: {
      name: '鸿蒙 HarmonyOS',
      shortName: 'HarmonyOS',
      subtitle: '纯血鸿蒙 ArkTS 原生适配 · 华为应用市场',
      desc: '针对 HarmonyOS 原生常驻网络会话、安全存储与系统合规导出深度适配，手机专注创作对话与灵感直投，平板畅享触控无限画布，通过华为应用市场分发更新。',
      bullets: [
        '原生 ArkTS 常驻会话与流式传输，弱网同步大素材不断线',
        '支持手机随拍/语音直投画布与远程挑图，离线即可随时启动',
        '接入华为应用市场 AppGallery Kit，系统级安全校验更新'
      ],
      icon: '<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="7"></circle><path d="M5 12h14"></path><circle cx="12" cy="12" r="2.2" fill="currentColor"></circle></svg>'
    }
  };

  let releaseState = {};

  function createDefaultReleaseState() {
    return {
      desktop: { version: SITE_CONFIG.fallbackVersion, source: 'fallback', downloadUrl: '', changelog: '' },
      web: { version: SITE_CONFIG.fallbackVersion, source: 'fallback', buildId: '', changelog: '' },
      android: { version: SITE_CONFIG.fallbackVersion, source: 'fallback', versionCode: null, apkUrl: '', sha256: '', changelog: '' },
      harmony: { version: SITE_CONFIG.fallbackVersion, source: 'fallback', versionCode: null, changelog: '' }
    };
  }

  async function fetchCloudReleases(channel) {
    const nextState = createDefaultReleaseState();
    releaseState = nextState;
    cloudConnected = false;
    pendingPlatforms = new Set(SITE_CONFIG.cloudServiceUrl ? PLATFORMS : []);
    renderDownloadSection();
    renderChangelogModal();

    await Promise.all([...pendingPlatforms].map(async (platform) => {
      const url = `${SITE_CONFIG.cloudServiceUrl}/v1/releases/${platform}/${channel}`;
      let data;
      try {
        const res = await fetch(url, { mode: 'cors', cache: 'no-cache' });
        if (res.ok && res.status !== 204) data = await res.json();
      } catch {
        // 该平台继续使用默认信息。
      }
      if (releaseState !== nextState) return;
      pendingPlatforms.delete(platform);
      if (data?.platform === platform && data.channel === channel && typeof data.version === 'string') {
        cloudConnected = true;
        releaseState[platform] = {
          ...releaseState[platform],
          ...data,
          version: data.version.replace(/^v/, ''),
          source: 'cloud'
        };
      }
      renderDownloadSection(platform === activePlatform);
      renderChangelogModal();
    }));
  }

  function computeHeadlineVersion() {
    for (const p of ['web', 'desktop', 'android', 'harmony']) {
      if (releaseState[p]?.source === 'cloud' && releaseState[p].version) {
        return releaseState[p].version;
      }
    }
    return SITE_CONFIG.fallbackVersion;
  }

  function renderActionBox(platform, rel) {
    const box = document.getElementById('dlActionBox');
    const versionLabel = `v${rel.version}`;

    if (pendingPlatforms.has(platform) && (platform === 'desktop' || platform === 'android')) {
      box.innerHTML = '<p class="text-xs text-muted" role="status">正在获取当前渠道的安装包信息…</p>';
      return;
    }

    if (platform === 'desktop') {
      const hasUrl = Boolean(rel.downloadUrl);
      box.innerHTML = `
        <div class="space-y-1">
          <div class="text-xs font-semibold text-ink">获取桌面端</div>
          <p class="text-xs text-muted leading-relaxed">${hasUrl ? '支持 Windows，点击下方获取官方桌面端安装包。' : '支持 Windows，当前渠道暂未开放直链安装包，可先使用 Web 工作台。'}</p>
        </div>
        ${hasUrl ? `
          <a href="${escapeHtml(rel.downloadUrl)}" target="_blank" rel="noopener noreferrer" class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-ink text-white text-xs font-medium hover:bg-neutral-800 transition-colors shadow-sm">
            <span>下载桌面端安装包（${escapeHtml(versionLabel)}）</span>
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
          </a>
        ` : `
          <button type="button" disabled class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-white border border-hairline text-muted text-xs font-medium cursor-not-allowed">
            <span>当前渠道暂未发布安装包</span>
          </button>
        `}
      `;
      return;
    }

    if (platform === 'web') {
      box.innerHTML = `
        <div class="space-y-1">
          <div class="text-xs font-semibold text-ink">立即开始创作</div>
          <p class="text-xs text-muted leading-relaxed">免安装、纯前端本地持久化，随时登录云账号实时接续手机或桌面端进度。</p>
        </div>
        <a href="${escapeHtml(SITE_CONFIG.webAppUrl)}" target="_blank" rel="noopener noreferrer" class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-ink text-white text-xs font-medium hover:bg-neutral-800 transition-colors shadow-sm">
          <span>打开 Web 工作台</span>
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="7" y1="17" x2="17" y2="7"></line><polyline points="7 7 17 7 17 17"></polyline></svg>
        </a>
        <div class="pt-2 border-t border-hairline flex items-center justify-between text-[11.5px] text-muted gap-2">
          <span>${rel.buildId ? '当前构建标识' : '运行方式'}</span>
          ${rel.buildId
            ? `<code class="font-mono text-ink truncate">${escapeHtml(rel.buildId)}</code>`
            : `<span class="font-medium text-ink">浏览器本地持久化 + 实时云同步</span>`}
        </div>
      `;
      return;
    }

    if (platform === 'android') {
      const hasApk = Boolean(rel.apkUrl);
      const shortSha = rel.sha256 ? `${rel.sha256.slice(0, 14)}…${rel.sha256.slice(-10)}` : '';
      box.innerHTML = `
        <div class="space-y-1">
          <div class="text-xs font-semibold text-ink">获取 Android 安装包</div>
          <p class="text-xs text-muted leading-relaxed">正式包名 <code class="font-mono text-ink">app.wanxiang.canvas.workshop</code>，内置原生更新签名与摘要校验。</p>
        </div>
        ${hasApk ? `
          <a href="${escapeHtml(rel.apkUrl)}" target="_blank" rel="noopener noreferrer" class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-ink text-white text-xs font-medium hover:bg-neutral-800 transition-colors shadow-sm">
            <span>下载${activeChannel === 'preview' ? '预览版' : '正式版'} APK（${escapeHtml(versionLabel)}）</span>
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
          </a>
        ` : `
          <button type="button" disabled class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-white border border-hairline text-muted text-xs font-medium cursor-not-allowed">
            <span>当前渠道暂未发布 APK</span>
          </button>
        `}
        ${rel.sha256 ? `
          <div class="p-2.5 rounded-2xl bg-white border border-hairline flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="text-[10px] text-subtle">SHA-256 校验码${rel.versionCode ? ` · Build ${rel.versionCode}` : ''}</div>
              <div class="text-[11px] font-mono text-ink truncate">${escapeHtml(shortSha)}</div>
            </div>
            <button id="copyAndroidShaBtn" type="button" class="shrink-0 px-2.5 py-1 rounded-lg bg-track border border-hairline text-[11px] font-medium text-ink hover:bg-[#ECEEF2] transition-colors">复制</button>
          </div>
        ` : `
          <div class="pt-2 border-t border-hairline flex items-center justify-between text-[11.5px] text-muted">
            <span>校验机制</span>
            <span class="font-medium text-ink">安装前自动校验 SHA-256 与签名</span>
          </div>
        `}
      `;
      const shaBtn = document.getElementById('copyAndroidShaBtn');
      if (shaBtn && rel.sha256) {
        shaBtn.addEventListener('click', () => copyText(rel.sha256, '已复制 Android APK SHA-256 校验码'));
      }
      return;
    }

    if (platform === 'harmony') {
      box.innerHTML = `
        <div class="space-y-1">
          <div class="text-xs font-semibold text-ink">华为应用市场官方获取</div>
          <p class="text-xs text-muted leading-relaxed">鸿蒙正式包通过 AppGallery 分发与合规检测，应用内直接调用系统更新弹窗升级。</p>
        </div>
        <a href="${escapeHtml(SITE_CONFIG.harmonyStoreUrl)}" target="_blank" rel="noopener noreferrer" class="w-full inline-flex items-center justify-center gap-2 py-3 px-4 rounded-full bg-ink text-white text-xs font-medium hover:bg-neutral-800 transition-colors shadow-sm">
          <span>前往华为应用市场</span>
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="7" y1="17" x2="17" y2="7"></line><polyline points="7 7 17 7 17 17"></polyline></svg>
        </a>
        <div class="pt-2 border-t border-hairline flex items-center justify-between text-[11.5px] text-muted">
          <span>${rel.versionCode ? '已发布版本代码' : '分发渠道'}</span>
          <span class="font-mono text-ink">${rel.versionCode ? `versionCode ${rel.versionCode}` : 'AppGallery Kit'}</span>
        </div>
      `;
      return;
    }
  }

  function renderDownloadSection(updateAction = true) {
    const releasesLoading = !cloudConnected && pendingPlatforms.size > 0;
    const headlineVersion = computeHeadlineVersion();
    const channelLabel = activeChannel === 'preview' ? '预览版' : '正式版';

    document.getElementById('heroReleasePillText').textContent = releasesLoading
      ? '正在获取版本信息…'
      : `v${headlineVersion} ${channelLabel} · 全端实时云同步、P2P 直连加速与手机灵感采集`;
    document.getElementById('releaseStatusSummary').textContent = releasesLoading
      ? `${channelLabel} · 正在获取版本信息…`
      : `${channelLabel} v${headlineVersion}${cloudConnected ? ' · 已同步云服务' : ''}`;

    document.querySelectorAll('.channel-btn').forEach((btn) => {
      const active = btn.getAttribute('data-channel') === activeChannel;
      btn.setAttribute('aria-pressed', String(active));
      btn.className = active
        ? 'channel-btn px-3 py-1 rounded-full bg-ink text-white font-medium transition-all'
        : 'channel-btn px-3 py-1 rounded-full text-muted hover:text-ink font-medium transition-all';
    });

    document.querySelectorAll('.platform-tab').forEach((btn) => {
      const p = btn.getAttribute('data-platform');
      const active = p === activePlatform;
      btn.setAttribute('aria-selected', String(active));
      btn.className = active
        ? 'platform-tab px-4 py-2 rounded-full text-[13px] font-medium bg-ink text-white shadow-sm transition-all flex items-center gap-2'
        : 'platform-tab px-4 py-2 rounded-full text-[13px] font-medium text-muted hover:text-ink hover:bg-white transition-all flex items-center gap-2';
    });

    const meta = platformMeta[activePlatform];
    const rel = releaseState[activePlatform] || createDefaultReleaseState()[activePlatform];
    document.getElementById('dlPlatformIcon').innerHTML = meta.icon;
    document.getElementById('dlPlatformTitle').textContent = meta.name;
    document.getElementById('dlPlatformSubtitle').textContent = meta.subtitle;
    document.getElementById('dlPlatformVersionBadge').textContent = pendingPlatforms.has(activePlatform) ? '获取中' : `v${rel.version}`;
    document.getElementById('dlRecommendedBadge').classList.toggle('hidden', activePlatform !== recommendedPlatform);
    document.getElementById('dlPlatformDesc').textContent = meta.desc;
    document.getElementById('dlPlatformBullets').innerHTML = meta.bullets
      .map((item) => `
        <li class="flex items-start gap-2.5">
          <svg class="w-4 h-4 mt-0.5 text-ink shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
          <span>${escapeHtml(item)}</span>
        </li>
      `)
      .join('');

    if (updateAction) renderActionBox(activePlatform, rel);

    const strip = document.getElementById('platformOverviewStrip');
    strip.innerHTML = PLATFORMS.map((p) => {
      const itemMeta = platformMeta[p];
      const itemRel = releaseState[p] || createDefaultReleaseState()[p];
      const active = p === activePlatform;
      return `
        <button type="button" data-overview-platform="${p}" class="overview-slot px-3 py-2 rounded-2xl text-left transition-all border ${active ? 'bg-white border-[#D5D9E0] shadow-pill' : 'bg-transparent border-transparent hover:bg-white/80'}">
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-semibold ${active ? 'text-ink' : 'text-muted'}">${itemMeta.shortName}</span>
            <span class="font-mono text-[10.5px] ${active ? 'text-ink' : 'text-subtle'}">${pendingPlatforms.has(p) ? '…' : 'v' + escapeHtml(itemRel.version)}</span>
          </div>
          <div class="text-[10.5px] text-subtle mt-0.5 truncate">${pendingPlatforms.has(p) ? '获取中' : itemRel.source === 'cloud' ? '云服务已发布' : (p === 'web' ? '即开即用' : p === 'harmony' ? 'AppGallery' : '待发布')}</div>
        </button>
      `;
    }).join('');

    strip.querySelectorAll('.overview-slot').forEach((btn) => {
      btn.addEventListener('click', () => {
        activePlatform = btn.getAttribute('data-overview-platform');
        renderDownloadSection();
      });
    });
  }

  function renderChangelogModal() {
    const badge = document.getElementById('changelogSourceBadge');
    const body = document.getElementById('changelogModalBody');
    if (pendingPlatforms.size && !PLATFORMS.some((p) => releaseState[p].changelog?.trim())) {
      badge.textContent = '正在获取';
      body.textContent = '正在获取当前渠道的版本说明…';
      return;
    }
    badge.textContent = cloudConnected ? `云服务 · ${activeChannel === 'preview' ? '预览版' : '正式版'}` : '默认版本说明';

    const cloudNotes = PLATFORMS
      .map((p) => ({ platform: p, rel: releaseState[p] }))
      .filter((item) => item.rel?.source === 'cloud' && item.rel.changelog?.trim());

    if (cloudNotes.length > 0) {
      body.innerHTML = cloudNotes.map(({ platform, rel }, idx) => `
        <div class="${idx > 0 ? 'pt-4 border-t border-hairline' : ''}">
          <div class="flex items-center gap-2 mb-2">
            <span class="px-2.5 py-0.5 rounded-full bg-ink text-white text-xs font-mono font-medium">v${escapeHtml(rel.version)}</span>
            <span class="text-xs font-medium text-ink">${platformMeta[platform].name}</span>
          </div>
          <p class="whitespace-pre-wrap text-[13px] text-muted leading-relaxed">${escapeHtml(rel.changelog.trim())}</p>
        </div>
      `).join('');
      return;
    }

    body.innerHTML = `
      <div>
        <div class="flex items-center gap-2 mb-2">
          <span class="px-2.5 py-0.5 rounded-full bg-ink text-white text-xs font-mono font-medium">最新进展</span>
          <span class="text-xs text-subtle">实时云同步、P2P 加速与手机灵感直投</span>
        </div>
        <ul class="space-y-1.5 text-[13px] text-muted list-disc pl-4">
          <li>新增画布「涂鸦草图」节点（电脑与平板通用）：支持手写笔压感与防误触、大画板 8 色绘制与上游底图描红，一键「草图生图」将手绘构图转为高清成图。</li>
          <li>新增交互式分步引导「画布场景模板」与提示词库「一键做同款」，内置电商、短片分镜、角色三视图、小红书图文与涂鸦大片 5 套引导工作流。</li>
          <li>全端实时云同步支持 SSE 长连接推送与同账号 P2P 设备直连加速，优先同步模型渠道、脚本与工作台偏好。</li>
          <li>新增手机灵感采集与远程挑图：支持拍照、系统分享与语音听写直投画布，并可在手机端实时接收批次成图通知提交挑图建议。</li>
          <li>画布新增多图并排、滑杆、闪切、局部放大与匿名盲选对比，音频节点支持接入参考音频自动切换声音克隆。</li>
          <li>新增云账号官方体验点、云端调用脚本一键下发更新与纯本地「图像工具」（印章/签名抠图）插件。</li>
        </ul>
      </div>
      <div class="pt-4 border-t border-hairline">
        <div class="flex items-center gap-2 mb-2">
          <span class="px-2.5 py-0.5 rounded-full bg-track border border-hairline text-ink text-xs font-mono font-medium">v1.0.0</span>
          <span class="text-xs text-subtle">新一代多端创作工作台</span>
        </div>
        <ul class="space-y-1.5 text-[13px] text-muted list-disc pl-4">
          <li>支持 OPAQUE 零知识账号同步、独立协作工作区与 24 小时一次性协同码，撤销成员即刻轮换密钥。</li>
          <li>开放插件 SDK v3、内置插件市场与标准 MCP 外部 Agent 连接。</li>
        </ul>
      </div>
    `;
  }

  document.querySelectorAll('.platform-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activePlatform = btn.getAttribute('data-platform');
      renderDownloadSection();
    });
  });

  document.querySelectorAll('.channel-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-channel');
      if (next === activeChannel) return;
      activeChannel = next;
      void fetchCloudReleases(activeChannel);
    });
  });

  void fetchCloudReleases(activeChannel);

  /* ---------- 12. 官网「手绘涂鸦草图生图」内置预设静态图展示 ---------- */
  (function initWebsiteSketchDemo() {
    const sketchImg = document.getElementById('websiteSketchImage');
    const resultImg = document.getElementById('websiteSketchResultImage');
    const resultCard = document.getElementById('sketchResultCard');
    const emptyPlaceholder = document.getElementById('sketchEmptyPlaceholder');
    const generatingMask = document.getElementById('sketchGeneratingMask');
    const presetMetaEl = document.getElementById('sketchPresetMeta');
    const promptPreviewEl = document.getElementById('sketchPromptPreview');
    const resultBadgeEl = document.getElementById('sketchResultBadge');
    const resultCaptionEl = document.getElementById('sketchResultCaption');
    const resultTagEl = document.getElementById('sketchResultTag');
    const pendingHintEl = document.getElementById('sketchPendingHint');
    if (!sketchImg || !resultImg) return;

    // 3 套内置手绘草图与对应真实静态成片资源
    const SKETCH_DEMOS = {
      house: {
        title: '穹顶小屋',
        sketchSrc: './assets/sketch/house-sketch.png',
        resultSrc: './assets/sketch/house-result.jpg',
        meta: '内置草图 · 4 色笔迹',
        prompt: '穹顶建筑 + 拱门圆窗 + 左右双树 + 右上新月',
        styleBadge: '建筑夜景实拍',
        caption: '暮色蓝调建筑实拍 · 1:1 还原草图构图',
        tag: '建筑实拍'
      },
      cat: {
        title: '围巾橘猫',
        sketchSrc: './assets/sketch/cat-sketch.png',
        resultSrc: './assets/sketch/cat-result.jpg',
        meta: '内置草图 · 4 色笔迹',
        prompt: '红围巾橘猫 + 左侧复古拱窗 + 右上暖光路灯',
        styleBadge: '治愈手绘动画',
        caption: '水彩电影感动画插画 · 精准锁定窗框与角色位置',
        tag: '手绘动画'
      },
      speaker: {
        title: '工业音箱',
        sketchSrc: './assets/sketch/speaker-sketch.png',
        resultSrc: './assets/sketch/speaker-result.jpg',
        meta: '内置草图 · 4 色笔迹',
        prompt: '圆角机身 + 顶部提手 + 双低音单元 + 顶部红旋钮',
        styleBadge: '工业产品棚拍',
        caption: '自然光影商业棚拍 · 精确保留双单元与旋钮比例',
        tag: '产品棚拍'
      }
    };

    let activeKey = 'house';
    let demoTimer = null;

    function setPresetButtonActive(key) {
      document.querySelectorAll('.sketch-preset-btn').forEach((btn) => {
        const isCurrent = btn.getAttribute('data-sketch-preset') === key;
        btn.className = isCurrent
          ? 'sketch-preset-btn px-3 py-1.5 rounded-full text-xs font-medium bg-ink text-white shadow-sm transition-all'
          : 'sketch-preset-btn px-3 py-1.5 rounded-full text-xs font-medium bg-white border border-hairline text-muted hover:text-ink transition-all';
      });
    }

    function applySketchCard(demo, showResultImmediately) {
      sketchImg.src = demo.sketchSrc;
      sketchImg.alt = `${demo.title}手绘草图`;
      if (presetMetaEl) presetMetaEl.textContent = demo.meta;
      if (promptPreviewEl) promptPreviewEl.textContent = demo.prompt;
      if (resultTagEl) resultTagEl.textContent = demo.tag;
      if (pendingHintEl) pendingHintEl.textContent = `草图构图：${demo.prompt}`;

      if (showResultImmediately) {
        resultImg.src = demo.resultSrc;
        resultImg.alt = `${demo.title}草图生成效果图`;
        resultImg.classList.remove('opacity-0');
        if (emptyPlaceholder) emptyPlaceholder.classList.add('hidden');
        if (resultBadgeEl) {
          resultBadgeEl.textContent = `${demo.styleBadge} · 已出图`;
          resultBadgeEl.className = 'px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-medium';
        }
        if (resultCaptionEl) resultCaptionEl.textContent = demo.caption;
        if (resultCard) {
          resultCard.classList.remove('border-[#DCE0E8]');
          resultCard.classList.add('border-2', 'border-blue-500/80');
        }
      } else {
        resultImg.classList.add('opacity-0');
        if (emptyPlaceholder) emptyPlaceholder.classList.remove('hidden');
        if (resultBadgeEl) {
          resultBadgeEl.textContent = '待生成 · 点击左侧按钮';
          resultBadgeEl.className = 'px-2 py-0.5 rounded-full bg-track text-muted font-medium';
        }
        if (resultCaptionEl) resultCaptionEl.textContent = '已连线草图节点，点击「草图生图」加载成片';
        if (resultCard) {
          resultCard.classList.remove('border-2', 'border-blue-500/80');
          resultCard.classList.add('border', 'border-[#DCE0E8]');
        }
      }
    }

    function triggerGenerate(notify) {
      const demo = SKETCH_DEMOS[activeKey];
      if (!demo) return;
      clearTimeout(demoTimer);

      // 预先加载静态成片，保证遮罩淡出时瞬间展示高清画面
      const preload = new Image();
      preload.src = demo.resultSrc;

      if (emptyPlaceholder) emptyPlaceholder.classList.add('hidden');
      if (generatingMask) generatingMask.classList.remove('hidden');
      if (resultBadgeEl) {
        resultBadgeEl.textContent = '草图生成中…';
        resultBadgeEl.className = 'px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 font-medium';
      }

      demoTimer = setTimeout(() => {
        applySketchCard(demo, true);
        if (generatingMask) generatingMask.classList.add('hidden');
        if (notify) showToast(`已加载「${demo.title}」草图生图实测成片`);
      }, 460);
    }

    document.querySelectorAll('.sketch-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-sketch-preset');
        if (!SKETCH_DEMOS[key] || key === activeKey) return;
        clearTimeout(demoTimer);
        if (generatingMask) generatingMask.classList.add('hidden');
        activeKey = key;
        setPresetButtonActive(key);
        applySketchCard(SKETCH_DEMOS[key], false);
      });
    });

    document.getElementById('runSketchDemoBtn')?.addEventListener('click', () => triggerGenerate(true));
    emptyPlaceholder?.addEventListener('click', () => triggerGenerate(true));

    // 首屏默认直接展示「穹顶小屋」的草图与真实成片对照效果
    setPresetButtonActive('house');
    applySketchCard(SKETCH_DEMOS.house, true);
  })();

  /* ---------- 11. FAQ 手风琴交互 ---------- */
  document.querySelectorAll('.accordion-trigger').forEach((trigger) => {
    trigger.addEventListener('click', () => {
      const item = trigger.closest('.accordion-item');
      const nextOpen = item.getAttribute('data-open') !== 'true';
      document.querySelectorAll('.accordion-item').forEach((el) => {
        el.setAttribute('data-open', 'false');
        const btn = el.querySelector('.accordion-trigger');
        if (btn) btn.setAttribute('aria-expanded', 'false');
      });
      item.setAttribute('data-open', String(nextOpen));
      trigger.setAttribute('aria-expanded', String(nextOpen));
    });
  });
})();
